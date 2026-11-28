import {ipAddress, waitUntil} from '@vercel/functions';
import backend from '../vercel/runtime.mjs';
import {createVercelHandler} from '../vercel/handler.mjs';
const fetch = createVercelHandler({backend, getIp:ipAddress, waitUntil});
export default {fetch};
