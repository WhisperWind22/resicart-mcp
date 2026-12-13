import {createX5Catalog} from './x5-catalog.mjs';
const catalog=createX5Catalog('perekrestok');
export const PEREKRESTOK_SOURCE=catalog.source;
export const perekrestokImageURL=catalog.imageURL, perekrestokRequest=catalog.request, projectPerekrestok=catalog.project, perekrestokPage=catalog.page;
export const createPerekrestokPairer=catalog.createPairer, capturePerekrestok=catalog.capture, sendPerekrestok=catalog.send, readPerekrestokReceipt=catalog.readReceipt;
