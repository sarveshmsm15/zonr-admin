import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
let loaded;
export default async function backend() {
  return loaded ||= (async () => {
    process.env.NODE_ENV = 'production';
    process.env.PARKSPACE_DATA_DIR = '/tmp/parkspace';
    process.env.PARKSPACE_TRUSTED_PROXIES = '';
    // Keep the legacy CommonJS API external to the ESM entry point. Dynamic
    // filesystem imports in that API must retain Node's require and __dirname.
    const root = process.env.LAMBDA_TASK_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const api = require(path.join(root, 'server.js'));
    await api.initialize();
    return api;
  })().catch(error => { loaded = null; throw error; });
}
