import {createX5Catalog} from './x5-catalog.mjs';
const catalog=createX5Catalog('pyaterochka');
export const PYATEROCHKA_SOURCE=catalog.source;
export const pyaterochkaImageURL=catalog.imageURL, pyaterochkaRequest=catalog.request, projectPyaterochka=catalog.project, pyaterochkaPage=catalog.page;
export const createPyaterochkaPairer=catalog.createPairer, capturePyaterochka=catalog.capture, sendPyaterochka=catalog.send, readPyaterochkaReceipt=catalog.readReceipt;
