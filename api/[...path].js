import { Redis } from '@upstash/redis';
import { put } from '@vercel/blob';
import crypto from 'crypto';

const redis = new Redis({
  url: process.env.KV_REST_API_URL,
  token: process.env.KV_REST_API_TOKEN,
});

const TOKEN = process.env.RAT_TOKEN;
const DEVICE_TTL_MS = 2 * 60 * 1000;   // 2 phút không poll = offline
const RESULT_TTL = 300;                 // giây
const CMD_TTL = 600;
const MAX_UPLOAD = 3 * 1024 * 1024;     // 3MB (Vercel body ~4.5MB, base64 +33%)

function authorized(req, res) {
  const h = req.headers.authorization || '';
  if (!TOKEN || h !== `Bearer ${TOKEN}`) {
    res.status(401).json({ error: 'unauthorized' });
    return false;
  }
  return true;
}

async function agentPoll(req, res) {
  const { device_id, info, results } = req.body || {};
  if (!device_id) return res.status(400).json({ error: 'device_id required' });

  const now = Date.now();
  const payload = { ...(info || {}), id: device_id, last_seen: now };
  await redis.set(`device:${device_id}`, JSON.stringify(payload), { ex: Math.ceil(DEVICE_TTL_MS / 1000) });
  await redis.zadd('devices', { score: now, member: device_id });
  await redis.zremrangebyscore('devices', 0, now - 10 * DEVICE_TTL_MS);

  if (Array.isArray(results) && results.length) {
    const pipe = redis.pipeline();
    for (const r of results) {
      if (r && r.req_id) {
        pipe.set(`result:${r.req_id}`, JSON.stringify({ done: true, data: r.data }), { ex: RESULT_TTL });
      }
    }
    await pipe.exec();
  }

  const commands = [];
  for (let i = 0; i < 5; i++) {
    const raw = await redis.lpop(`cmd:${device_id}`);
    if (!raw) break;
    commands.push(typeof raw === 'string' ? JSON.parse(raw) : raw);
  }
  return res.status(200).json({ commands });
}

async function agentUpload(req, res) {
  const { device_id, filename, data } = req.body || {};
  if (!device_id || !data) return res.status(400).json({ error: 'bad request' });

  const buf = Buffer.from(data, 'base64');
  if (buf.length > MAX_UPLOAD) {
    return res.status(413).json({ error: `file too large (${buf.length}B > ${MAX_UPLOAD}B)` });
  }
  const safe = String(filename || 'file').replace(/[^\w.\- ]/g, '_').slice(0, 120);
  const name = `uploads/${device_id}/${Date.now()}_${safe}`;
  const blob = await put(name, buf, { access: 'public', addRandomSuffix: false });
  return res.status(200).json({ url: blob.url, size: buf.length, filename: safe });
}

async function listDevices(req, res) {
  const ids = await redis.zrange('devices', Date.now() - DEVICE_TTL_MS, '+inf', { byScore: true });
  const out = [];
  for (const id of ids) {
    const raw = await redis.get(`device:${id}`);
    if (raw) out.push(typeof raw === 'string' ? JSON.parse(raw) : raw);
  }
  return res.status(200).json({ devices: out });
}

async function enqueue(req, res) {
  const { device_id, op, args } = req.body || {};
  if (!device_id || !op) return res.status(400).json({ error: 'device_id and op required' });

  const req_id = crypto.randomUUID();
  await redis.rpush(`cmd:${device_id}`, JSON.stringify({ req_id, op, args: args || {} }));
  await redis.expire(`cmd:${device_id}`, CMD_TTL);
  await redis.set(`result:${req_id}`, JSON.stringify({ done: false }), { ex: RESULT_TTL });
  return res.status(200).json({ req_id });
}

async function getResult(req, res) {
  const req_id = req.query.req_id;
  if (!req_id) return res.status(400).json({ error: 'req_id required' });
  const raw = await redis.get(`result:${req_id}`);
  if (!raw) return res.status(404).json({ error: 'not found or expired' });
  return res.status(200).json(typeof raw === 'string' ? JSON.parse(raw) : raw);
}

export default async function handler(req, res) {
  let parts = req.query.path;
  if (!Array.isArray(parts)) {
    const u = new URL(req.url, 'http://x');
    parts = u.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  }
  const route = parts.join('/');

  try {
    if (route === 'agent/poll' && req.method === 'POST') { if (!authorized(req, res)) return; return agentPoll(req, res); }
    if (route === 'agent/upload' && req.method === 'POST') { if (!authorized(req, res)) return; return agentUpload(req, res); }
    if (route === 'devices' && req.method === 'GET') { if (!authorized(req, res)) return; return listDevices(req, res); }
    if (route === 'command' && req.method === 'POST') { if (!authorized(req, res)) return; return enqueue(req, res); }
    if (route === 'result' && req.method === 'GET') { if (!authorized(req, res)) return; return getResult(req, res); }
    return res.status(404).json({ error: 'not found', route });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
}   