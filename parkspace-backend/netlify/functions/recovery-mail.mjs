import backend from '../runtime.mjs';

// Only Netlify's scheduler can invoke this function. Normal web requests are disabled.
export default async () => {
  try {
    await (await backend()).flushBackground();
    return new Response(null, {status: 204});
  } catch {
    console.error(JSON.stringify({event: 'recovery_worker_failed'}));
    return new Response(null, {status: 503});
  }
};
export const config = {schedule: '* * * * *'};
