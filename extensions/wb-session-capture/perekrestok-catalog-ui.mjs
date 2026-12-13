import {mountX5Catalog} from './x5-catalog-ui.mjs';
export {validPending} from './x5-catalog-ui.mjs';
export const PEREKRESTOK_PENDING='localcart.perekrestok.catalog.pending.v1';
export const mountPerekrestokCatalog=(api,doc,options)=>mountX5Catalog('perekrestok',api,doc,options);
if(typeof document!=='undefined'&&typeof chrome!=='undefined')void mountPerekrestokCatalog(chrome,document);
