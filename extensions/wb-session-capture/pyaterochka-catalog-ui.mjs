import {mountX5Catalog} from './x5-catalog-ui.mjs';
export {validPending} from './x5-catalog-ui.mjs';
export const PYATEROCHKA_PENDING='localcart.pyaterochka.catalog.pending.v1';
export const mountPyaterochkaCatalog=(api,doc,options)=>mountX5Catalog('pyaterochka',api,doc,options);
if(typeof document!=='undefined'&&typeof chrome!=='undefined')void mountPyaterochkaCatalog(chrome,document);
