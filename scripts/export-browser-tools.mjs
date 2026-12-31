// Ship the extension's public contract in Python wheels without requiring Node at runtime.
import {writeFile} from 'node:fs/promises';
import {bridgeTools} from '../extensions/resicart-browser-mcp/bridge-tools.mjs';
import {VERSION} from '../extensions/resicart-browser-mcp/schema.mjs';
import {gallery,galleryHTML} from '../extensions/resicart-browser-mcp/product-gallery.mjs';

const target=new URL('../src/ozon_mcp/browser_tools.json',import.meta.url);
await writeFile(target, JSON.stringify({version:VERSION,tools:bridgeTools,gallery,galleryHTML},null,2)+'\n');
