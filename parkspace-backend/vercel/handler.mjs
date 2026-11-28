import {timingSafeEqual} from 'node:crypto';
import {createFetchHandler} from '../platform/fetch-adapter.mjs';

export function createVercelHandler({backend, getIp, waitUntil, cronSecret = () => process.env.CRON_SECRET}) {
  const invoke = createFetchHandler({
    initialize: backend,
    handler: async (req, res) => (await backend()).handler(req, res),
    afterResponse: async () => (await backend()).flushBackground(),
  });
  return async request => {
    const path = new URL(request.url).pathname;
    if (path === '/api/internal/background') {
      const secret = cronSecret();
      const received = Buffer.from(request.headers.get('authorization') || '');
      const expected = Buffer.from(`Bearer ${secret || ''}`);
      if (!secret || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        return new Response(null, {status: 401, headers: {'Cache-Control': 'no-store'}});
      }
      if (request.method !== 'GET') return new Response(null, {status: 405, headers: {Allow:'GET'}});
      try {
        await (await backend()).flushBackground();
        return new Response(null, {status: 204, headers: {'Cache-Control': 'no-store'}});
      } catch {
        console.error(JSON.stringify({event:'background_worker_failed'}));
        return Response.json({error:'Background processing is temporarily unavailable.'}, {status:503});
      }
    }
    return invoke(request, {ip: getIp(request) || '127.0.0.1', waitUntil});
  };
}
