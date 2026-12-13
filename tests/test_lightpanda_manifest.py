"""The patched-engine contract must never silently apply to stock or substituted binaries."""
import hashlib
import json
import os

import pytest

from ozon_mcp import lightpanda_refresh as lp
from ozon_mcp import server_refresh as policy


def installed(tmp_path):
    binary = tmp_path / 'lightpanda'
    binary.write_bytes(b'fixture-only executable, never launched')
    binary.chmod(0o755)
    manifest = tmp_path / 'capabilities.json'
    value = dict(version=1, engine='lightpanda',
                 source_commit='44d096b9a910456faddbafc2b61a90de067a70d7',
                 patch_sha256='a' * 64, binary_sha256=hashlib.sha256(binary.read_bytes()).hexdigest(),
                 capabilities=['cdp_cookie_header_exact', 'reject_partitioned_cookie'])
    manifest.write_text(json.dumps(value)); manifest.chmod(0o644)
    return {'lightpanda_binary': str(binary), 'lightpanda_manifest': str(manifest)}, binary, manifest


def test_stock_engine_has_no_compatibility_capabilities():
    assert lp.verified_capabilities({'lightpanda_binary': '/not-opened'}) == frozenset()


def test_manifest_binds_capabilities_to_the_exact_binary(tmp_path):
    config, binary, _ = installed(tmp_path)
    assert lp.verified_capabilities(config) == {'cdp_cookie_header_exact', 'reject_partitioned_cookie'}
    binary.write_bytes(b'substituted engine')
    with pytest.raises(policy.ServerRefreshError, match='^POLICY_DENIED$'):
        lp.verified_capabilities(config)


@pytest.mark.parametrize('mutation', ['writable', 'symlink', 'fifo', 'duplicate', 'unknown_capability'])
def test_manifest_refuses_unsafe_or_ambiguous_metadata(tmp_path, mutation):
    config, _, manifest = installed(tmp_path)
    if mutation == 'writable':
        manifest.chmod(0o666)
    elif mutation == 'symlink':
        link = tmp_path / 'manifest-link'; link.symlink_to(manifest)
        config['lightpanda_manifest'] = str(link)
    elif mutation == 'fifo':
        manifest.unlink(); os.mkfifo(manifest, 0o600)
    elif mutation == 'duplicate':
        manifest.write_text('{"version":1,' + manifest.read_text()[1:])
    else:
        value = json.loads(manifest.read_text()); value['capabilities'].append('skip_cookie_checks')
        manifest.write_text(json.dumps(value))
    with pytest.raises(policy.ServerRefreshError, match='^POLICY_DENIED$'):
        lp.verified_capabilities(config)
