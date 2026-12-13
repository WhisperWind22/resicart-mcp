"""Native host regressions: a rejection before dispatch is never an unknown write."""
import importlib.util
import io
import json
from pathlib import Path
import struct
from types import SimpleNamespace
import uuid
import pytest

PATH = Path(__file__).resolve().parents[1] / 'scripts/localcart-wb-native.py'
spec = importlib.util.spec_from_file_location('recovery_native', PATH)
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)


def request():
    return dict(version=1, operation='import_wb', request_id=str(uuid.uuid4()),
                context_id='home', snapshot={'captured_at': 1700000000.25})


def test_pre_dispatch_rejection_keeps_capture_correlation():
    message = request()
    def reject(*a):
        raise ValueError('private-cookie-must-not-leak')
    reply = native.handle(message, SimpleNamespace(normalize_capture=reject))
    assert reply['imported'] is False
    assert reply.get('captured_at') == message['snapshot']['captured_at']
    assert reply['request_id'] == message['request_id']
    assert reply['error'] == 'WB_NATIVE_INPUT_INVALID'
    assert 'private-cookie' not in json.dumps(reply)


@pytest.mark.parametrize('bad', [None, 'secret', True, float('nan'), float('inf'), -1])
def test_invalid_capture_timestamp_is_not_echoed(bad):
    message = request(); message['snapshot']['captured_at'] = bad
    def reject(*a):
        raise ValueError('bad')
    reply = native.handle(message, SimpleNamespace(normalize_capture=reject))
    assert 'captured_at' not in reply
    assert reply['imported'] is False
    json.dumps(reply, allow_nan=False)


def test_post_dispatch_failure_remains_unknown():
    message = request()
    def lost(*a, **kw):
        raise TimeoutError('private SSH details')
    sync = SimpleNamespace(normalize_capture=lambda *a: None,
                           encode=lambda x: json.dumps(x).encode(), MAX_CAPTURE=10000,
                           sync_capture=lost)
    reply = native.handle(message, sync)
    assert reply['captured_at'] == message['snapshot']['captured_at']
    assert reply['imported'] is None
    assert reply['error'] == 'WB_SYNC_OUTCOME_UNKNOWN'
    assert 'private' not in json.dumps(reply)


def test_native_framing_preserves_confirmed_rejection():
    message = request(); raw = json.dumps(message).encode()
    def reject(*a): raise ValueError('private')
    output = io.BytesIO()
    rc = native.serve('a'*32, 'chrome-extension://'+'a'*32+'/',
                      io.BytesIO(struct.pack('=I',len(raw))+raw), output,
                      SimpleNamespace(normalize_capture=reject))
    raw = output.getvalue(); size, = struct.unpack('=I',raw[:4])
    reply = json.loads(raw[4:]); assert size == len(raw)-4 and rc == 2
    assert reply.get('captured_at') == message['snapshot']['captured_at']
    assert reply['imported'] is False
