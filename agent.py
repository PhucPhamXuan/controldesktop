import os
import sys
import json
import time
import socket
import platform
import uuid
import subprocess
import base64
import io

import requests

SERVER_URL = "https://controldesktop.vercel.app/"
TOKEN = "pcdReKkd7JoIuOul4Yl71mNvze6HBiKsqUXzQ94mM+w="
DEVICE_ID = os.environ.get('DEVICE_ID') or str(uuid.uuid4())
POLL_INTERVAL = int(os.environ.get('POLL_INTERVAL', '5'))
HTTP_TIMEOUT = 60
DEFAULT_CMD = 'dir' if os.name == 'nt' else 'ls -la'
HEADERS = {'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json'}


def info():
    return {
        'hostname': socket.gethostname(),
        'os': platform.platform(),
        'user': os.environ.get('USER') or os.environ.get('USERNAME') or '?',
        'arch': platform.machine(),
        'cwd': os.getcwd(),
    }


def run_shell(cmd):
    try:
        r = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=25)
        return {'cmd': cmd, 'stdout': r.stdout, 'stderr': r.stderr, 'returncode': r.returncode}
    except Exception as e:
        return {'cmd': cmd, 'error': str(e)}


def capture_screen(quality=70):
    try:
        import mss
        from PIL import Image
    except ImportError as e:
        return {'error': f'missing dependency: {e}'}
    try:
        with mss.mss() as sct:
            mon = sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]
            shot = sct.grab(mon)
            img = Image.frombytes('RGB', shot.size, shot.bgra, 'raw', 'BGRX')
            buf = io.BytesIO()
            img.save(buf, format='JPEG', quality=quality)
            return {
                'image': base64.b64encode(buf.getvalue()).decode(),
                'format': 'jpeg',
                'size': list(shot.size),
            }
    except Exception as e:
        return {'error': str(e)}


def list_files(path):
    try:
        items = []
        for e in os.scandir(path):
            try:
                st = e.stat()
                items.append({'name': e.name, 'is_dir': e.is_dir(),
                              'size': st.st_size, 'mtime': int(st.st_mtime)})
            except Exception:
                items.append({'name': e.name, 'is_dir': e.is_dir()})
        items.sort(key=lambda x: (not x['is_dir'], x['name'].lower()))
        return {'path': os.path.abspath(path), 'items': items}
    except Exception as e:
        return {'error': str(e)}


def upload_file(path):
    if not os.path.isfile(path):
        return {'error': f'not a file: {path}'}
    size = os.path.getsize(path)
    if size > 3 * 1024 * 1024:
        return {'error': f'file too large ({size} B), server limit ~3MB'}
    try:
        with open(path, 'rb') as f:
            data = base64.b64encode(f.read()).decode()
        payload = {
            'device_id': DEVICE_ID,
            'path': path,
            'filename': os.path.basename(path),
            'data': data,
        }
        r = requests.post(f'{SERVER_URL}/api/agent/upload', json=payload,
                          headers=HEADERS, timeout=HTTP_TIMEOUT)
        r.raise_for_status()
        return r.json()
    except Exception as e:
        return {'error': str(e)}


def execute(op, args):
    if op == 'shell':     return run_shell(args.get('cmd') or DEFAULT_CMD)
    if op == 'screen':    return capture_screen(int(args.get('quality', 70)))
    if op == 'files':     return list_files(args.get('path') or '.')
    if op == 'download':  return upload_file(args.get('path'))
    if op == 'ping':      return {'pong': time.time()}
    return {'error': f'unknown op: {op}'}


def poll(pending_results=None):
    body = {'device_id': DEVICE_ID, 'info': info(), 'results': pending_results or []}
    r = requests.post(f'{SERVER_URL}/api/agent/poll', json=body, headers=HEADERS, timeout=HTTP_TIMEOUT)
    r.raise_for_status()
    return r.json().get('commands', [])


def main():
    print(f'[*] device_id: {DEVICE_ID}')
    print(f'[*] server:    {SERVER_URL}')
    while True:
        try:
            commands = poll()
            if commands:
                results = []
                for cmd in commands:
                    op = cmd.get('op')
                    args = cmd.get('args') or {}
                    print(f'[>] {op} {args}')
                    try:
                        data = execute(op, args)
                    except Exception as e:
                        data = {'error': str(e)}
                    results.append({'req_id': cmd.get('req_id'), 'data': data})
                poll(results)
        except Exception as e:
            print(f'[!] {e}', file=sys.stderr)
        time.sleep(POLL_INTERVAL)


if __name__ == '__main__':
    main()