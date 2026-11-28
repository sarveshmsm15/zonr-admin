'use strict';
const crypto=require('node:crypto');
class FcmSender {
  constructor(env=process.env,{fetcher=fetch}={}){this.project=env.ZONR_FCM_PROJECT_ID||'';this.fetcher=fetcher;try{this.key=JSON.parse(Buffer.from(env.ZONR_FCM_SERVICE_ACCOUNT_BASE64||'','base64'));}catch{}this.enabled=!!(this.key?.private_key&&this.key.project_id===this.project&&/^[a-z][a-z0-9-]+$/.test(this.project));}
  async accessToken(){
    if(this.cached&&this.until>Date.now()+60000)return this.cached;
    const now=Math.floor(Date.now()/1000),enc=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
    const message=enc({alg:'RS256',typ:'JWT'})+'.'+enc({iss:this.key.client_email,scope:'https://www.googleapis.com/auth/firebase.messaging',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600});
    const assertion=message+'.'+crypto.sign('RSA-SHA256',Buffer.from(message),this.key.private_key).toString('base64url');
    const response=await this.fetcher('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}),signal:AbortSignal.timeout(8000)});
    const data=await response.json();if(!response.ok||!data.access_token)throw Error('Push authorization unavailable');this.cached=data.access_token;this.until=Date.now()+Number(data.expires_in||3600)*1000;return this.cached;
  }
  async send(token,event,{actions=false}={}){
    if(!this.enabled)return {disabled:true};
    const response=await this.fetcher(`https://fcm.googleapis.com/v1/projects/${this.project}/messages:send`,{method:'POST',headers:{Authorization:'Bearer '+await this.accessToken(),'Content-Type':'application/json'},body:JSON.stringify({message:{token,...(actions?{}:{notification:{title:event.title,body:event.body}}),data:{title:event.title,body:event.body,bookingStatus:event.bookingStatus||'',eventId:event._id,bookingId:event.bookingId||'',resourceType:event.resourceType||'booking',resourceId:event.resourceId||event.bookingId||'',recipientId:event.recipientId,role:event.role},android:{priority:event.role==='promotion'?'NORMAL':'HIGH',ttl:event.role==='promotion'?'86400s':'300s',collapse_key:event.resourceId||event.bookingId,...(actions?{}:{notification:{channel_id:event.role==='promotion'?'zonr_promotions':'zonr_bookings',icon:'parking_notification',tag:event.resourceId||event.bookingId}})},apns:{headers:{'apns-priority':'10','apns-collapse-id':event.resourceId||event.bookingId},payload:{aps:{alert:{title:event.title,body:event.body},sound:'default',...(event.role==='host'&&event.bookingStatus==='pending'?{category:'ZONR_HOST_REQUEST'}:{})}}}}}),signal:AbortSignal.timeout(8000)});
    const data=await response.json();if(response.ok)return {sent:true};
    const invalid=(data.error?.details||[]).some(d=>d.errorCode==='UNREGISTERED');if(invalid)return {invalid:true};throw Error('Push delivery unavailable');
  }
}
module.exports={FcmSender};
