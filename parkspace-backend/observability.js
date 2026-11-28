'use strict';
class Observability {
  constructor(store){this.store=store;this.pending=new Set();}
  record({requestId,status,durationMs,category}){
    if(status<500&&durationMs<1500)return;
    const event={requestId,status,durationMs:Math.min(120000,Math.max(0,Math.round(durationMs))),category:['auth','admin','routing','booking','discovery','other'].includes(category)?category:'other',at:new Date(),expiresAt:new Date(Date.now()+7*86400000)};
    console.error(JSON.stringify({event:status>=500?'api_error':'slow_request',...event}));
    if(!this.store||this.pending.size>=16)return;
    const task=this.store.db.collection('system_events').insertOne(event).catch(()=>{}).finally(()=>this.pending.delete(task));this.pending.add(task);
  }
  async flush(){await Promise.allSettled([...this.pending]);}
  async status(){
    if(!this.store)return {database:'development-files',generatedAt:new Date().toISOString(),alerts:['Durable monitoring requires MongoDB.'],recentErrors:0,recentSlow:0,failedPush:0,failedEmail:0};
    await this.store.ping();
    const [errors,slow,failedPush,failedEmail,delayedPush]=await Promise.all([
      this.store.db.collection('system_events').countDocuments({at:{$gte:new Date(Date.now()-900000)},status:{$gte:500}}),
      this.store.db.collection('system_events').countDocuments({at:{$gte:new Date(Date.now()-900000)},durationMs:{$gte:1500}}),
      this.store.db.collection('push_jobs').countDocuments({status:'failed'}),this.store.db.collection('email_outbox').countDocuments({status:'failed'}),
      this.store.db.collection('push_jobs').countDocuments({status:'pending',createdAt:{$lt:new Date(Date.now()-600000)},expiresAt:{$gt:new Date()}}),
    ]);
    const alerts=[];if(errors)alerts.push(`${errors} server errors in the last 15 minutes.`);if(slow)alerts.push(`${slow} slow requests in the last 15 minutes.`);if(failedPush)alerts.push(`${failedPush} failed notification jobs need investigation.`);if(failedEmail)alerts.push(`${failedEmail} failed recovery emails need investigation.`);if(delayedPush)alerts.push(`${delayedPush} notification jobs have waited over ten minutes.`);
    return {database:'mongodb',generatedAt:new Date().toISOString(),alerts,recentErrors:errors,recentSlow:slow,failedPush,failedEmail,delayedPush,retentionDays:7};
  }
}
module.exports={Observability};
