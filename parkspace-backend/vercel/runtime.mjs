import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
let loaded;
export default async function backend() {
  return loaded ||= (async () => {
    process.env.NODE_ENV = 'production';
    process.env.PARKSPACE_DATA_DIR = '/tmp/parkspace';
    process.env.PARKSPACE_TRUSTED_PROXIES = '';
    // Keep the existing CommonJS modules and their dynamic filesystem imports.
    const api = require('../server.js');
    await api.initialize();
    return api;
  })().catch(error => { loaded = null; throw error; });
}
