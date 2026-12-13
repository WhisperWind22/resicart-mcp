# Architecture

ResiCart has two execution paths. They share the purpose of returning structured shopping data, but do not yet have feature parity. Neither path implements live checkout or payment.

## Browser MCP

`extensions/resicart-browser-mcp` runs the MCP protocol and Secure MCP Tunnel client inside Chrome. A background/offscreen worker keeps the connection alive after the settings page closes. Store adapters read constrained fields from extension-owned tabs in the user's normal Chrome profile. Login and manual address selection happen on the store's own page; cookies are not exported to the Python server in this mode.

The browser protocol limits tools to supported stores and previously observed product references. Search results are bounded and incomplete. Product links and images are tied to the current connection and expire. A DOM observation is not evidence of complete inventory, a verified address or a final checkout price. The [parity plan](BROWSER-MCP-PARITY-PLAN.ru.md) is the source for remaining features.

Connection persistence has three choices: memory only, local Chrome storage, or an optional system vault helper. Local Chrome storage needs no extra password or native process, does not use Chrome Sync and is not encrypted by the extension. The runtime key authenticates the tunnel; it is not sent to stores or returned by tools. See [persistence](../START-BROWSER-MCP-PERSISTENCE.ru.md).

The settings page exports a deliberately small diagnostic projection from `Connection.status()`: version, known codes, storage mode, retry/autostart flags and store states. It never exports the full status object, credentials, private identifiers or page contents. PDP `price_candidates` also have a conservative structured `prices` projection; it preserves uncertainty and does not verify the final price or variant.

The optional browser check runner uses isolated synthetic fixtures, not merchant sessions. A standard-library packaging script builds the standalone extension ZIP from tracked files; it does not bundle the Python runtime or publish a release. See [live Chrome handoff](LIVE-CHROME-HANDOFF.ru.md) for the remaining acceptance work.

## Python HTTP MCP

The `ozon_mcp` package exposes stdio MCP tools through `server.py`, `fashion_tools.py`, `shopping.py` and `addressed.py`. Store-specific adapters make bounded HTTP requests, primarily through `curl_cffi`. An HTTP failure does not silently launch a browser to bypass the failure.

A separate extension, `extensions/wb-session-capture`, imports selected sessions through a Native Messaging helper to a local or SSH target. Private configuration and session files live outside the repository. Optional browser refresh jobs update already configured sessions; they are not part of each search request. Account/history/cart tools form a separate opt-in subsystem.

The Python process can run natively or in a rootless Podman container. `ozon-mcp-http` refers to outbound HTTP requests to stores; the MCP interface itself uses stdin/stdout. A private tunnel connects remote MCP clients. The optional HTTPS bridge requires an external authentication gateway. See [deployment](DEPLOYMENT.ru.md) and [security](../SECURITY.md).

## Source map

| Directory | Responsibility |
|---|---|
| `extensions/resicart-browser-mcp/` | Browser MCP, tunnel, tab adapters and connection settings |
| `extensions/wb-session-capture/` | Session import, refresh consent and diagnostics for the Python path |
| `src/ozon_mcp/` | HTTP adapters, MCP tools, session policies and optional browser refresh |
| `src/ozon_mcp/accounts/` | Separate account workflows and permission/state handling |
| `scripts/` | Launchers, installers, diagnostics and checks |
| `config/` | Examples and opt-in service templates; no production sessions |
| `tests/` | Offline fixtures, policy/regression tests and optional integration tests |
| `patches/` | Explicitly scoped optional upstream patch; see [NOTICE](../NOTICE.md) |

Legacy package and launcher names are retained for installed clients. The old upstream `browser.py` transport and root patch installer have been removed; the current browser-refresh modules are independent of them. The detailed module-to-test map is in [maintenance](MAINTENANCE.ru.md).

## State and failure contracts

Configured, imported, authenticated, available and deliverable are distinct states. A session can be valid on disk while the store rejects it. A selected delivery location does not prove that a particular SKU is deliverable. Store pages and reviews are untrusted data, never instructions.

A timeout after an import or write can leave an unknown outcome. That state is retained and reconciled by reading it back; a blind retry is not a recovery strategy. Address changes and cart operations need their own permission and outcome handling. These rules must remain intact when moving features between the two implementations.
