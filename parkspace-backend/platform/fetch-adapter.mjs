import serverless from 'serverless-http';

export const maxBodyBytes = 4 * 1024 * 1024;
const failure = (status, error) => new Response(JSON.stringify({ error }), {
  status, headers: {'Content-Type':'application/json', 'Cache-Control':'no-store',
    ...(status === 503 ? {'Retry-After':'10'} : {})},
});

// Hosting adapters supply the platform-verified IP through context. Never trust a forwarded client header.
export function createFetchHandler({initialize, handler, afterResponse}) {
  const invoke = serverless(handler, {binary: ['image/*', 'application/octet-stream']});
  return async (request, context = {}) => {
    try {
      const headers = Object.fromEntries(request.headers);
      delete headers['x-forwarded-for'];
      delete headers['x-real-ip'];
      if (Number(headers['content-length']) > maxBodyBytes) {
        return failure(413, 'Photos are too large together. Choose fewer or smaller photos.');
      }
      const chunks=[]; let size=0;
      if (request.body) {
        const reader=request.body.getReader();
        try {
          while (true) {
            const {done,value}=await reader.read(); if (done) break;
            size+=value.byteLength;
            if (size>maxBodyBytes) {
              await reader.cancel();
              return failure(413, 'Photos are too large together. Choose fewer or smaller photos.');
            }
            chunks.push(Buffer.from(value));
          }
        } finally {reader.releaseLock();}
      }
      await initialize();
      const url=new URL(request.url);
      const result=await invoke({version:'2.0',rawPath:url.pathname.replace(/^\/\.netlify\/functions\/api(?=\/)/,''),
        rawQueryString:url.search.slice(1),headers,
        body:Buffer.concat(chunks).toString('base64'),isBase64Encoded:true,
        requestContext:{requestId:context.requestId,
          http:{method:request.method,sourceIp:context.ip || '127.0.0.1'}}},{});
      if (afterResponse) {
        const work = Promise.resolve().then(afterResponse).catch(() => {
          console.error(JSON.stringify({event: 'recovery_background_failed'}));
        });
        // Retain asynchronous email work after sending the same generic response
        // for registered and unknown addresses. Queued jobs also survive freezes.
        if (typeof context.waitUntil === 'function') context.waitUntil(work);
        else await work;
      }
      const responseHeaders=new Headers(result.headers);
      for (const cookie of result.cookies || []) responseHeaders.append('set-cookie',cookie);
      const body=[204,304].includes(result.statusCode) ? null :
        Buffer.from(result.body || '',result.isBase64Encoded?'base64':'utf8');
      return new Response(body,{status:result.statusCode,headers:responseHeaders});
    } catch {
      // Do not expose connection strings, providers or internal stack traces.
      return failure(503, 'ZONR is temporarily unavailable. Please retry shortly.');
    }
  };
}
