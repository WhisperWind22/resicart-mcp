#!/usr/bin/env python3
"""Bounded stdio MCP diagnosis. Prints status codes, never raw tool output or stderr."""
from __future__ import annotations
import argparse
import base64
import hashlib
import io
import json
import os
import queue
import re
import signal
import subprocess
import threading
import time

MAX_LINE = 10 * 1024 * 1024
NAME = re.compile(r'[A-Za-z0-9_-]{1,80}')
KNOWN = {'WB_TOKEN_EXPIRED', 'WB_SESSION_EXPIRED', 'WB_SESSION_INVALID',
         'WB_SESSION_COOKIE_MISMATCH', 'WB_AUTH_CONTEXT_MISSING', 'CONFIG_MISSING',
         'SESSION_EXPIRED', 'SESSION_EXPIRED_OR_WRONG_CONTEXT', 'HTTP_ONLY_BLOCKED',
         'CHALLENGE_REQUIRED', 'HTTP_REQUEST_FAILED', 'STORE_COOLDOWN',
         'COOLDOWN_ACTIVE', 'WB_DEST_REQUIRED', 'REQUEST_BUDGET_EXCEEDED',
         'PRODUCT_NOT_FOUND', 'SSR_DATA_UNAVAILABLE', 'VISION_DEPENDENCY_MISSING'}


class Failure(Exception):
    pass


class MCP:
    def __init__(self, command: list[str], timeout: float):
        self.deadline = time.monotonic() + timeout
        env = dict(os.environ)
        for k in ('CONTROL_PLANE_API_KEY', 'OPENAI_API_KEY', 'OPENAI_ADMIN_KEY'):
            env.pop(k, None)
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, env=env, bufsize=0,
                                        start_new_session=os.name != 'nt')
        self.messages = queue.Queue(maxsize=2)
        self.next_id = 0
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self):
        try:
            while True:
                line = self.process.stdout.readline(MAX_LINE + 1)
                if not line:
                    self.messages.put(Failure('MCP_PROCESS_CLOSED')); return
                if len(line) > MAX_LINE or not line.endswith(b'\n'):
                    self.messages.put(Failure('MCP_FRAME_TOO_LARGE_OR_INCOMPLETE')); return
                try:
                    value = json.loads(line)
                    if not isinstance(value, dict) or value.get('jsonrpc') != '2.0': raise ValueError
                except (ValueError, UnicodeError, RecursionError):
                    self.messages.put(Failure('MCP_INVALID_STDOUT')); return
                self.messages.put(value)
        except (OSError, ValueError):
            self.messages.put(Failure('MCP_PIPE_ERROR'))

    def send(self, message):
        try:
            self.process.stdin.write((json.dumps(message) + '\n').encode())
            self.process.stdin.flush()
        except (OSError, ValueError):
            raise Failure('MCP_PIPE_ERROR') from None

    def request(self, method: str, params: dict):
        self.next_id += 1
        identity = self.next_id
        self.send({'jsonrpc': '2.0', 'id': identity, 'method': method, 'params': params})
        for _ in range(128):
            remaining = self.deadline - time.monotonic()
            if remaining <= 0: raise Failure('MCP_TIMEOUT')
            try: message = self.messages.get(timeout=remaining)
            except queue.Empty: raise Failure('MCP_TIMEOUT') from None
            if isinstance(message, Failure): raise message
            if 'method' in message:
                if 'id' in message:
                    if message['method'] == 'ping':
                        self.send({'jsonrpc': '2.0', 'id': message['id'], 'result': {}})
                    else:
                        self.send({'jsonrpc': '2.0', 'id': message['id'],
                                   'error': {'code': -32601, 'message': 'Unsupported by diagnostic client'}})
                continue
            if message.get('id') != identity: raise Failure('MCP_UNEXPECTED_RESPONSE')
            if 'error' in message: raise Failure('MCP_RPC_ERROR')
            if not isinstance(message.get('result'), dict): raise Failure('MCP_INVALID_RESULT')
            return message['result']
        raise Failure('MCP_NOTIFICATION_LIMIT')

    def call(self, name, arguments):
        result = self.request('tools/call', {'name': name, 'arguments': arguments})
        if result.get('isError') or result.get('is_error'):
            # Match only known value-free error codes; never echo an arbitrary server sentence.
            for item in result.get('content', []):
                if isinstance(item, dict) and item.get('type') == 'text':
                    text = item.get('text', '')
                    if isinstance(text, str):
                        for code in sorted(KNOWN):
                            if re.search(r'(?<![A-Z0-9_])' + code + r'(?![A-Z0-9_])', text[:2048]):
                                raise Failure(code)
            raise Failure('MCP_TOOL_ERROR')
        return result

    def close(self):
        try: self.process.stdin.close()
        except (OSError, ValueError): pass
        if self.process.poll() is None:
            try:
                if os.name == 'nt': self.process.terminate()
                else: os.killpg(self.process.pid, signal.SIGTERM)
                self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                if os.name == 'nt': self.process.kill()
                else: os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait(timeout=2)
            except ProcessLookupError: pass
        try: self.process.stdout.close()
        except (OSError, ValueError): pass


def payload(result: dict) -> dict:
    value = result.get('structuredContent', result.get('structured_content'))
    if isinstance(value, dict): return value
    for item in result.get('content', []):
        if isinstance(item, dict) and item.get('type') == 'text':
            text = item.get('text')
            if isinstance(text, str):
                try: value = json.loads(text)
                except (ValueError, RecursionError): continue
                if isinstance(value, dict): return value
    raise Failure('MCP_PAYLOAD_SCHEMA')


def check_images(result: dict) -> dict:
    try:
        from PIL import Image
    except ImportError:
        raise Failure('INSTALL_VISION_EXTRA') from None
    found = []
    for item in result.get('content', []):
        if not isinstance(item, dict) or item.get('type') != 'image': continue
        data = item.get('data')
        if (item.get('mimeType', item.get('mime_type')) != 'image/jpeg'
                or not isinstance(data, str) or len(data) > 420000):
            raise Failure('IMAGE_CONTENT_INVALID')
        try:
            raw = base64.b64decode(data, validate=True)
            with Image.open(io.BytesIO(raw), formats=['JPEG']) as image:
                if image.width > 768 or image.height > 768: raise ValueError
                image.load()
                found.append({'bytes': len(raw), 'width': image.width, 'height': image.height})
        except Exception:
            raise Failure('IMAGE_DECODE_FAILED') from None
    if not found: raise Failure('IMAGE_CONTENT_MISSING')
    return {'images_decoded': len(found), 'images': found, 'model_vision_verified': False}


def diagnose(command: list[str], *, timeout: float = 90, expected: set[str] | None = None,
             live: bool = False, store: str = 'wildberries', context: str = 'home',
             query: str = 'футболка', product: str | None = None, images: bool = False) -> dict:
    report = {'ok': False, 'stages': [], 'live_requested': live}
    client = None
    phase = 'launch'
    try:
        client = MCP(command, timeout)
        phase = 'initialize'
        client.request('initialize', {'protocolVersion': '2025-06-18', 'capabilities': {},
                                      'clientInfo': {'name': 'localcart-doctor', 'version': '1.0'}})
        client.send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
        report['stages'].append({'stage': phase, 'ok': True})
        phase = 'tools_list'
        tools, cursor, seen = [], None, set()
        for _ in range(10):
            result = client.request('tools/list', {'cursor': cursor} if cursor else {})
            page = result.get('tools')
            if not isinstance(page, list) or len(page) > 256: raise Failure('TOOLS_SCHEMA_INVALID')
            tools.extend(page)
            if len(tools) > 256: raise Failure('TOOLS_COUNT_LIMIT')
            cursor = result.get('nextCursor')
            if not cursor: break
            if not isinstance(cursor, str) or len(cursor) > 4096 or cursor in seen: raise Failure('TOOLS_CURSOR_INVALID')
            seen.add(cursor)
        else: raise Failure('TOOLS_PAGE_LIMIT')
        names = [t.get('name') for t in tools if isinstance(t, dict)]
        if len(names) != len(tools) or any(not isinstance(n, str) or not NAME.fullmatch(n) for n in names):
            raise Failure('TOOLS_SCHEMA_INVALID')
        if len(set(names)) != len(names): raise Failure('TOOLS_SCHEMA_INVALID')
        contract = [{'name': t['name'], 'inputSchema': t.get('inputSchema'), 'annotations': t.get('annotations')}
                    for t in sorted(tools, key=lambda t: t['name'])]
        report.update(tool_count=len(names), tools=sorted(names),
                      schema_sha256=hashlib.sha256(json.dumps(contract, sort_keys=True).encode()).hexdigest())
        if expected and not expected.issubset(names):
            report['missing_tools'] = sorted(expected - set(names)); raise Failure('TOOLS_MISSING')
        report['stages'].append({'stage': phase, 'ok': True})
        if live:
            # Session errors come from the requested operation, not a separate status tool.
            phase = 'search'
            if 'search_fashion_products' not in names: raise Failure('TOOLS_MISSING')
            client.call('search_fashion_products', {'store': store, 'query': query, 'context_id': context, 'limit': 1})
            report['stages'].append({'stage': phase, 'ok': True, 'delivery_verified': False})
            if product:
                phase = 'card'
                client.call('get_fashion_product', {'store': store, 'product': product, 'context_id': context})
                report['stages'].append({'stage': phase, 'ok': True})
                if images:
                    phase = 'image'
                    info = check_images(client.call('view_product_images', {'store': store, 'product': product,
                                                                         'context_id': context, 'max_images': 1}))
                    report['stages'].append({'stage': phase, 'ok': True, **info})
        report['ok'] = True
    except Failure as exc:
        report.update(failed_stage=phase, error=str(exc))
    except Exception:
        report.update(failed_stage=phase, error='LOCAL_DIAGNOSTIC_FAILURE')
    finally:
        if client: client.close()
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--timeout', type=float, default=90)
    parser.add_argument('--expected-tools', default='search_fashion_products,get_fashion_product,view_product_images')
    parser.add_argument('--live', action='store_true')
    parser.add_argument('--store', choices=['wildberries', 'lamoda', 'aliexpress'], default='wildberries')
    parser.add_argument('--context', default='home')
    parser.add_argument('--query', default='футболка')
    parser.add_argument('--product')
    parser.add_argument('--images', action='store_true')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    expected = set(filter(None, args.expected_tools.split(',')))
    if not command or not 1 <= args.timeout <= 300 or any(not NAME.fullmatch(n) for n in expected):
        parser.error('Provide a command after --, valid tool names and a timeout in [1, 300].')
    if args.images and (not args.live or not args.product): parser.error('--images requires --live and --product.')
    result = diagnose(command, timeout=args.timeout, expected=expected, live=args.live, store=args.store,
                      context=args.context, query=args.query, product=args.product, images=args.images)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    raise SystemExit(0 if result['ok'] else 2)


if __name__ == '__main__':
    main()
