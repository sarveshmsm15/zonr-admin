'use strict';
// Bound work before allocating uploads or opening MongoDB transactions. A busy
// API returns retryable HTTP 503 instead of growing an unlimited request queue.
class Admission {
  constructor({active=64,queued=256,waitMs=10000}={}) {
    this.limit=active;this.queueLimit=queued;this.waitMs=waitMs;
    this.active=0;this.queue=[];this.rejected=0;
  }
  acquire(signal) {
    if(signal?.aborted)return Promise.resolve(null);
    if(this.active<this.limit){this.active++;return Promise.resolve(this.release());}
    if(this.queue.length>=this.queueLimit){this.rejected++;return Promise.resolve(null);}
    return new Promise(resolve=>{
      const item={resolve,signal};
      const cancel=()=>{
        const index=this.queue.indexOf(item);
        if(index<0)return;
        this.queue.splice(index,1);clearTimeout(item.timer);
        signal?.removeEventListener('abort',item.cancel);
        this.rejected++;resolve(null);
      };
      item.cancel=cancel;item.timer=setTimeout(cancel,this.waitMs);item.timer.unref();
      this.queue.push(item);signal?.addEventListener('abort',cancel,{once:true});
    });
  }
  release() {
    let released=false;
    return ()=>{
      if(released)return;released=true;
      const next=this.queue.shift();
      if(next){clearTimeout(next.timer);next.signal?.removeEventListener('abort',next.cancel);next.resolve(this.release());}
      else this.active--;
    };
  }
  stats(){return {active:this.active,queued:this.queue.length,rejected:this.rejected,limit:this.limit,queueLimit:this.queueLimit};}
}
// Share one parsed-path classification between admission and durable quotas.
// Query strings must not change the image-processing budget.
function isImageUpload(method, pathname) {
  return method==='POST' && (
    ['/api/hosts','/api/verifications','/api/admin/promotions','/api/admin/posters','/api/accounts/photo','/api/admin/tax/receipt-logo'].includes(pathname) ||
    /^\/api\/hosts\/[a-f0-9-]{36}\/(?:listing|revision)$/.test(pathname) ||
    /^\/api\/verifications\/[a-f0-9-]{36}\/resubmit$/.test(pathname)
    || /^\/api\/bookings\/[a-f0-9-]{36}\/vehicle-location$/.test(pathname)
  );
}
module.exports={Admission,isImageUpload,createAbortController:()=>new AbortController()};
