import backend from '../runtime.mjs';
import {createFetchHandler} from '../fetch-adapter.mjs';

export default createFetchHandler({
  initialize: backend,
  handler: async (request, response) => (await backend()).handler(request, response),
  afterResponse: async () => (await backend()).flushBackground(),
});
