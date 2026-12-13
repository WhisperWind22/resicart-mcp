# Third-party notices

## ResiCart and ozon-mcp

The main ResiCart Python code, Chrome extensions, scripts and documentation are distributed under the [MIT License](LICENSE), except for the explicitly identified Lightpanda patch below.

The project is derived from [SZhukovWork/ozon-mcp](https://github.com/SZhukovWork/ozon-mcp). Its original MIT notice, `Copyright (c) 2026 ozon-mcp contributors`, is preserved in the root LICENSE. The compatibility package name `ozon_mcp` does not imply affiliation with Ozon. Store names and logos belong to their respective owners.

## Optional Lightpanda patch

`patches/lightpanda-1.0.4-session-integrity.patch` modifies and contains context from [Lightpanda Browser 1.0.4](https://github.com/lightpanda-io/browser/tree/1.0.4), pinned by the build script to source commit `44d096b9a910456faddbafc2b61a90de067a70d7`.

Upstream source notice:

> Copyright (C) 2023-2025 Lightpanda (Selecy SAS)

The affected source files permit redistribution and modification under GNU AGPL version 3 or any later version. This patch, including the LocalCart modifications (2026 LocalCart contributors), is distributed under **AGPL-3.0-or-later**, not the root MIT license. The full license text is included in [LICENSES/AGPL-3.0-or-later.txt](LICENSES/AGPL-3.0-or-later.txt). The upstream [source header](https://github.com/lightpanda-io/browser/blob/1.0.4/src/browser/webapi/storage/Cookie.zig) and [license](https://github.com/lightpanda-io/browser/blob/1.0.4/LICENSE) are the references for that scope.

`scripts/build-localcart-lightpanda.sh` builds this optional program outside the ResiCart checkout. No Lightpanda binary is shipped here. When distributing a modified build, retain its license and provide the corresponding source, including this patch, as required by its license.

The Python wheel and source distribution omit the optional patch and its build script; their package license remains MIT. Obtain the patch, builder and AGPL notice together from the Git source tree when using this optional integration.

## Dependencies and fixtures

Installed Python, JavaScript, browser and container dependencies retain their own licenses. The dependency declarations are not a license grant for those projects. Test fixtures contain synthetic cases and minimized public catalog responses; they are test data, not a redistributed product database. They must not contain private account or session data.
