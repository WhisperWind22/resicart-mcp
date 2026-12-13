"""Bounded product photographs, fetched without account cookies or ambient proxies.

Only adapter-derived CDN URLs are accepted. DNS is checked AND pinned for the TLS
connection; redirects are never followed. Pillow is imported only for image calls.
"""
from __future__ import annotations
import base64
import http.client
import io
import json
import ipaddress
import socket
import ssl
import threading
import time
import warnings
from contextlib import contextmanager
from urllib.parse import urlencode, urlsplit
from .fashion import image_url
from .grocery import StoreError

MAX_BYTES = 4 * 1024 * 1024
MAX_PIXELS = 8_000_000
MAX_OUTPUT = 300 * 1024
SLOT = threading.BoundedSemaphore(1)


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0: raise TimeoutError("request deadline exceeded")
    return remaining


def _read_exact(sock, length, deadline):
    data = bytearray()
    while len(data) < length:
        sock.settimeout(_remaining(deadline))
        part = sock.recv(length - len(data))
        if not part: raise OSError("short SOCKS reply")
        data.extend(part)
    return bytes(data)


def _proxy_connect(proxy, address, port, timeout, deadline=None):
    """SOCKS5 CONNECT to an already validated numeric address, never a hostname."""
    target = ipaddress.ip_address(address)
    u = urlsplit(proxy)
    deadline = min(deadline, time.monotonic() + timeout) if deadline is not None else time.monotonic() + timeout
    sock = socket.create_connection((u.hostname, u.port), timeout=_remaining(deadline))
    try:
        sock.settimeout(_remaining(deadline))
        sock.sendall(b"\x05\x01\x00")
        if _read_exact(sock, 2, deadline) != b"\x05\x00": raise OSError("SOCKS auth rejected")
        atyp = b"\x01" if target.version == 4 else b"\x04"
        sock.settimeout(_remaining(deadline))
        sock.sendall(b"\x05\x01\x00" + atyp + target.packed + port.to_bytes(2, "big"))
        head = _read_exact(sock, 4, deadline)
        if head[:3] != b"\x05\x00\x00": raise OSError("SOCKS connect rejected")
        if head[3] == 1: size = 4
        elif head[3] == 4: size = 16
        elif head[3] == 3: size = _read_exact(sock, 1, deadline)[0]
        else: raise OSError("invalid SOCKS address type")
        _read_exact(sock, size + 2, deadline)
        _remaining(deadline)
        return sock
    except Exception:
        sock.close()
        raise


class PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, address, timeout, proxy=None, deadline=None):
        super().__init__(host, timeout=timeout, context=ssl.create_default_context())
        self.address = address
        self.proxy = proxy
        self.deadline = deadline

    def connect(self):
        # The hostname is retained for SNI and certificate validation; only the
        # previously validated IP is used to connect. There is no second DNS lookup.
        sock = (_proxy_connect(self.proxy, self.address, 443, self.timeout, self.deadline) if self.proxy
                else socket.create_connection((self.address, 443), timeout=(min(self.timeout, _remaining(self.deadline))
                                                    if self.deadline is not None else self.timeout)))
        try:
            if self.deadline is not None: sock.settimeout(_remaining(self.deadline))
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
            if self.deadline is not None: _remaining(self.deadline)
        except Exception:
            (self.sock or sock).close(); self.sock = None; raise


@contextmanager
def _deadline_watchdog(conn, deadline):
    """Interrupt trickling HTTP status, headers or body at the operation deadline."""
    held = [None]
    expired = threading.Event()
    def abort():
        expired.set()
        sock = held[0] or conn.sock
        if sock is not None:
            try: sock.shutdown(socket.SHUT_RDWR)
            except OSError: pass
    timer = threading.Timer(_remaining(deadline), abort)
    timer.daemon = True
    timer.start()
    def capture():
        held[0] = conn.sock
        if expired.is_set(): raise TimeoutError('request deadline exceeded')
        _remaining(deadline)
    try:
        yield capture
        if expired.is_set(): raise TimeoutError('request deadline exceeded')
        _remaining(deadline)
    finally:
        timer.cancel()
        conn.close()
        if held[0] is not None: held[0].close()


def _proxy_dns(host: str, proxy: str, deadline: float) -> list[str]:
    # The resolver is itself reached through SOCKS. Pin its IP while validating
    # the resolver's TLS identity; the returned addresses are independently
    # checked and then pinned in the CDN connection.
    addresses = []
    for record_type in ('A', 'AAAA'):
        left = deadline - time.monotonic()
        if left <= 0: raise StoreError('IMAGE_BUDGET_EXCEEDED')
        conn = PinnedHTTPS('cloudflare-dns.com', '1.1.1.1', min(10, left), proxy, deadline)
        with _deadline_watchdog(conn, deadline) as capture:
            query = urlencode({'name': host, 'type': record_type})
            conn.request('GET', '/dns-query?' + query, headers={'Accept': 'application/dns-json'})
            capture()
            response = conn.getresponse()
            if response.status != 200: raise ValueError('resolver status')
            body = response.read(65537)
            if len(body) > 65536: raise ValueError('resolver response too large')
            _remaining(deadline)
            data = json.loads(body)
            if not isinstance(data, dict) or type(data.get('Status')) is not int or data['Status'] != 0:
                raise ValueError('resolver response invalid')
            answers = data.get('Answer', [])
            if not isinstance(answers, list): raise ValueError('resolver answers invalid')
            for answer in answers:
                if not isinstance(answer, dict) or type(answer.get('type')) is not int: raise ValueError('invalid answer')
                if answer['type'] in (1, 28):
                    address = ipaddress.ip_address(answer.get('data'))
                    if (answer['type'] == 1) != (address.version == 4): raise ValueError('address type mismatch')
                    addresses.append(str(address))
    return list(dict.fromkeys(addresses))


def public_address(host: str, proxy: str | None = None, *, deadline: float | None = None) -> str:
    try:
        if proxy:
            addresses = _proxy_dns(host, proxy, deadline if deadline is not None else time.monotonic() + 20)
        else:
            answers = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
            addresses = list(dict.fromkeys(a[4][0] for a in answers))
        if not addresses: raise ValueError
        for raw in addresses:
            ip = ipaddress.ip_address(raw)
            if not ip.is_global or getattr(ip, 'ipv4_mapped', None) or getattr(ip, 'sixtofour', None) or getattr(ip, 'teredo', None):
                raise ValueError
        return addresses[0]
    except StoreError: raise
    except (OSError, ValueError, TypeError, http.client.HTTPException):
        raise StoreError('IMAGE_DNS_DENIED_OR_UNAVAILABLE') from None


def download(store: str, url: str, *, deadline: float) -> tuple[bytes, str]:
    url = image_url(store, url)
    u = urlsplit(url)
    from .store_proxy import store_proxy
    proxy = store_proxy()
    address = public_address(u.hostname, proxy, deadline=deadline) if proxy else public_address(u.hostname)
    remaining = deadline - time.monotonic()
    if remaining <= 0: raise StoreError('IMAGE_BUDGET_EXCEEDED')
    connection = PinnedHTTPS(u.hostname, address, min(10, remaining), proxy, deadline)
    try:
      with _deadline_watchdog(connection, deadline) as capture:
        # image_url already restricts queries to the observed store/route forms.
        path = (u.path or '/') + ('?' + u.query if u.query else '')
        connection.request('GET', path, headers={
            'Accept': 'image/jpeg,image/png,image/webp', 'Accept-Encoding': 'identity',
            'User-Agent': 'ResiCart-ProductMedia/1.0'})
        capture()
        response = connection.getresponse()
        if response.status != 200: raise StoreError('IMAGE_HTTP_ERROR')
        mime = response.getheader('Content-Type', '').split(';')[0].strip().lower()
        if mime not in {'image/jpeg', 'image/png', 'image/webp'}:
            raise StoreError('IMAGE_TYPE_DENIED')
        length = response.getheader('Content-Length')
        if length is not None and (not length.isdigit() or int(length) > MAX_BYTES):
            raise StoreError('IMAGE_TOO_LARGE')
        chunks, size = [], 0
        while True:
            left = deadline - time.monotonic()
            if left <= 0: raise StoreError('IMAGE_BUDGET_EXCEEDED')
            if connection.sock is not None: connection.sock.settimeout(min(10, left))
            chunk = response.read(min(65536, MAX_BYTES + 1 - size))
            if not chunk: break
            size += len(chunk)
            if size > MAX_BYTES: raise StoreError('IMAGE_TOO_LARGE')
            chunks.append(chunk)
        return b''.join(chunks), mime
    except StoreError: raise
    except (OSError, ValueError, http.client.HTTPException):
        if time.monotonic() >= deadline: raise StoreError('IMAGE_BUDGET_EXCEEDED') from None
        raise StoreError('IMAGE_DOWNLOAD_FAILED') from None


def normalize(raw: bytes, mime: str) -> tuple[bytes, int, int]:
    if len(raw) > MAX_BYTES: raise StoreError('IMAGE_TOO_LARGE')
    try:
        from PIL import Image, ImageOps, UnidentifiedImageError
    except ImportError:
        raise StoreError('VISION_EXTRA_REQUIRED: install the project with [vision]') from None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as source:
                if (source.format not in {'JPEG', 'PNG', 'WEBP'} or Image.MIME.get(source.format) != mime
                        or getattr(source, 'n_frames', 1) != 1):
                    raise StoreError('IMAGE_TYPE_MISMATCH')
                if not 0 < source.width * source.height <= MAX_PIXELS:
                    raise StoreError('IMAGE_PIXEL_LIMIT')
                source.load()
                image = ImageOps.exif_transpose(source)
                image.thumbnail((768, 768), Image.Resampling.LANCZOS)
                if image.mode in ('RGBA', 'LA') or 'transparency' in image.info:
                    rgba = image.convert('RGBA')
                    clean = Image.new('RGB', rgba.size, 'white')
                    clean.paste(rgba, mask=rgba.getchannel('A'))
                else: clean = image.convert('RGB')
                # New image means no EXIF, GPS, text or ICC metadata is forwarded.
                clean.info.clear()
                for quality in (80, 60, 40):
                    result = io.BytesIO(); clean.save(result, 'JPEG', quality=quality)
                    data = result.getvalue()
                    if len(data) <= MAX_OUTPUT: return data, clean.width, clean.height
                raise StoreError('IMAGE_OUTPUT_TOO_LARGE')
    except StoreError: raise
    except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombWarning, Image.DecompressionBombError):
        raise StoreError('IMAGE_INVALID') from None


def load_images(store: str, urls: list[str], maximum: int = 3, *, fetch=download) -> tuple[list[dict], list[dict]]:
    if type(maximum) is not int or not 1 <= maximum <= 4: raise StoreError('INVALID_IMAGE_LIMIT')
    if not SLOT.acquire(timeout=1): raise StoreError('IMAGE_PROCESSOR_BUSY')
    try:
        output, errors = [], []
        deadline = time.monotonic() + 35
        for index, url in enumerate(urls[:maximum]):
            try:
                raw, mime = fetch(store, url, deadline=deadline)
                jpeg, width, height = normalize(raw, mime)
                output.append({'index': index + 1, 'source': url, 'width': width, 'height': height,
                               'data': base64.b64encode(jpeg).decode('ascii')})
            except StoreError as exc:
                errors.append({'index': index + 1, 'code': str(exc)})
        return output, errors
    finally: SLOT.release()
