'use strict';
const crypto=require('node:crypto');
const {HttpError}=require('./security');
const hash=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
class Notifications {
  constructor({store,sender,readBooking,readHost,apnsConfigured=process.env.ZONR_APNS_CONFIGURED==='true'}){this.apnsConfigured=apnsConfigured;Object.assign(this,{store,sender,readBooking,readHost});this.running=null;}
  async register(user,req,data){
    if(!this.store)throw new HttpError(503,'Phone alerts require the database');
    if(typeof data.token!=='string'||data.token.length<20||data.token.length>4096||!/^[a-f0-9-]{36}$/.test(data.installationId)||!['android','ios'].includes(data.platform))throw new HttpError(400,'Invalid notification device');
    const sessionHash=hash((req.headers.authorization||'').replace(/^Bearer /i,''));
    await this.store.operation(session=>this.store.db.collection('push_devices').updateOne({_id:hash(data.token)},{$set:{recipientId:user.id,sessionHash,installationId:data.installationId,token:data.token,platform:data.platform,reviewActions:data.reviewActions===true&&data.platform==='android',updatedAt:new Date(),expiresAt:new Date(Date.now()+90*86400000)}},{upsert:true,session}));
    // A reinstall or account switch must not leave an old token bound to this device.
    await this.store.operation(session=>this.store.db.collection('push_devices').deleteMany({installationId:data.installationId,_id:{$ne:hash(data.token)}},{session}));
    return {registered:true,deliveryConfigured:this.sender.enabled&&(data.platform!=='ios'||this.apnsConfigured)};
  }
  async unregister(user,data){if(!this.store)return; if(typeof data.installationId!=='string')throw new HttpError(400,'Device required');await this.store.operation(session=>this.store.db.collection('push_devices').deleteMany({recipientId:user.id,installationId:data.installationId},{session}));}
  async list(user,{history=false,page=1}={}){if(!this.store)return [];if(!Number.isSafeInteger(page)||page<1||page>100000)throw new HttpError(400,'Invalid notification page');return this.store.db.collection('notifications').find({recipientId:user.id,...(history?{}:{createdAt:{$gte:new Date(Date.now()-86400000)}})},{projection:{_id:1,bookingId:1,resourceType:1,resourceId:1,role:1,title:1,body:1,createdAt:1,readAt:1,posterPath:1}}).sort({createdAt:-1,_id:1}).skip((page-1)*100).limit(100).map(e=>({id:e._id,bookingId:e.bookingId,resourceType:e.resourceType,resourceId:e.resourceId,role:e.role,title:e.title,body:e.body,createdAt:e.createdAt,read:e.readAt!=null,posterPath:e.posterPath})).toArray();}
  async markRead(user,id){if(!this.store)return;if(!/^[a-f0-9]{64}$/.test(id))throw new HttpError(400,'Invalid notification');await this.store.operation(session=>this.store.db.collection('notifications').updateOne({_id:id,recipientId:user.id},{$set:{readAt:new Date()}},{session}));}
  async enqueue(booking,host){
    if(!this.store)return;
    const role=['pending','cancelled'].includes(booking.status)?'host':'customer',recipientId=role==='host'?host?.ownerId:booking.customerId;if(!recipientId)return;
    const titles={pending:'New parking request',confirmed:'Parking request accepted',declined:'Parking request declined',cancelled:'Parking request cancelled'};if(!titles[booking.status])return;
    const event={_id:hash(booking.id+':'+booking.status+':'+recipientId),recipientId,bookingId:booking.id,bookingStatus:booking.status,role,title:titles[booking.status],body:role==='host'?'Open ZONR to view the booking details.':'Open ZONR to view your booking update.',createdAt:new Date(),expiresAt:new Date(Date.now()+90*86400000)};
    await this.store.operation(session=>this.store.db.collection('notifications').updateOne({_id:event._id},{$setOnInsert:event},{upsert:true,session}));
    await this.store.operation(session=>this.store.db.collection('push_jobs').updateOne({_id:event._id},{$setOnInsert:{...event,expiresAt:new Date(Date.now()+86400000),status:'pending',nextAttempt:new Date(),attempts:0,leaseUntil:new Date(0)}},{upsert:true,session}));
    const other=role==='host'?booking.customerId:host?.ownerId;
    if(other)await this.resource('booking',{...booking,ownerId:other,noticeRole:role==='customer'?'host':'customer'},booking.status);
    this.store.afterCommit(()=>{this.flush().catch(()=>console.error(JSON.stringify({event:'push_worker_unavailable'})));});
  }
  async resource(type,record,state,version='') {
    if(!this.store||!record?.ownerId)return;
    const labels={vehicle:{pending:'Vehicle submitted for review',approved:'Vehicle approved',rejected:'Vehicle needs changes'},host:{pricing:'Parking prices updated by ZONR',deactivate:'Hosting inactive — contact ZONR to reactivate',reactivated:'Hosting reactivated — your parking space is live',pending:'Parking space submitted for review',approved:'Host application approved',rejected:'Parking space needs changes',more_info:'More listing information needed',ready_for_publication:'Listing ready for final review',published:'Your parking space is live',revision_pending:'Listing changes submitted',revision_approved:'Listing changes approved',revision_rejected:'Listing changes need attention',payout:'Private payout details updated'},payment:{refunded:'Refund transfer recorded',host_transfer:'Host transfer recorded',not_verified:'Payment bank check needs your attention',reconciled:'Payment received',review_required:'Payment verification in progress',failed:'Payment needs attention'},charging:{active:'Charging started',awaiting_customer:'Charging bill ready',accepted:'Charging bill accepted',disputed:'Charging bill disputed'},booking:{time_pending:'Booking time-change request awaiting host',time_approved:'Booking time change approved',time_denied:'Booking time change declined',cash_due:'Cash booking selected — pay the host on arrival',cash_collected:'Host recorded cash collection',cash_cancelled:'Cash booking cancelled',arrived:'Host confirmed your parking arrival',pending:'Parking request sent',confirmed:'Parking request accepted',declined:'Parking request declined',cancelled:'Parking request cancelled',current:'Your parking stay has started',completed:'Your parking stay has ended'},support:{submitted:'Support request received',reply:'Support replied'}};
    const title=labels[type]?.[state];if(!title)return;
    const role=record.noticeRole==='host'?'host':type==='host'?'host':type==='vehicle'?'vehicle':type==='support'?'support':'customer';
    const event={_id:hash([type,record.id,state,version,record.ownerId].join(':')),recipientId:record.ownerId,resourceType:type,resourceId:record.id,role,title,body:'Open ZONR to view the update in your account.',createdAt:new Date(),expiresAt:new Date(Date.now()+90*86400000)};
    await this.store.operation(session=>this.store.db.collection('notifications').updateOne({_id:event._id},{$setOnInsert:event},{upsert:true,session}));
    await this.store.operation(session=>this.store.db.collection('push_jobs').updateOne({_id:event._id},{$setOnInsert:{...event,expiresAt:new Date(Date.now()+86400000),status:'pending',nextAttempt:new Date(),attempts:0,leaseUntil:new Date(0)}},{upsert:true,session}));
    this.store.afterCommit(()=>{this.flush().catch(()=>console.error(JSON.stringify({event:'push_worker_unavailable'})));});
  }
  async promotion(c,recipientId){
    const event={_id:hash('promotion:'+c.id+':'+recipientId),recipientId,resourceType:'promotion',resourceId:c.id,role:'promotion',title:c.title,body:c.body,...(c.hasPoster?{posterPath:'/api/promotions/'+c.id+'/poster'}:{}),createdAt:new Date(),expiresAt:new Date(Date.now()+90*86400000)};
    await this.store.operation(session=>this.store.db.collection('notifications').updateOne({_id:event._id},{$setOnInsert:event},{upsert:true,session}));
    await this.store.operation(session=>this.store.db.collection('push_jobs').updateOne({_id:event._id},{$setOnInsert:{...event,status:'pending',nextAttempt:new Date(),attempts:0,leaseUntil:new Date(0),expiresAt:new Date(Date.now()+86400000)}},{upsert:true,session}));
  }
  async lifecycle() {
    if(!this.store||this.nextLifecycleAt>Date.now())return;
    this.nextLifecycleAt=Date.now()+60000;
    const budget=await this.store.rateLimit('notifications:lifecycle',1,60000);
    if(!budget.allowed)return;
    const now=new Date(),since=new Date(Date.now()-86400000).toISOString();
    const rows=await this.store.db.collection('bookings').find({'value.status':'confirmed',$or:[{'value.start':{$gte:since,$lte:now.toISOString()}},{'value.end':{$gte:since,$lte:now.toISOString()}}]}).sort({'value.start':-1}).limit(200).toArray();
    for(const row of rows) {
      const b=row.value,state=Date.parse(b.end)<=Date.now()?'completed':'current';
      await this.resource('booking',{...b,ownerId:b.customerId},state);
      const host=await this.readHost(b.spaceId);
      if(host?.ownerId)await this.resource('booking',{...b,ownerId:host.ownerId,noticeRole:'host'},state);
    }
  }
  async flush(){if(!this.store||!this.sender.enabled)return;if(this.running)return this.running;this.running=this.deliver().finally(()=>this.running=null);return this.running;}
  async deliver(){
    for(let i=0;i<8;i++){
      const now=new Date();const event=await this.store.db.collection('push_jobs').findOneAndUpdate({status:'pending',nextAttempt:{$lte:now},leaseUntil:{$lte:now},expiresAt:{$gt:now},attempts:{$lt:5}},{$set:{leaseUntil:new Date(Date.now()+60000)},$inc:{attempts:1}},{returnDocument:'after'});if(!event)return;
      try {
        if(event.resourceType==='promotion'){
          const campaign=await this.store.db.collection('campaigns').findOne({_id:event.resourceId});
          if(!campaign||!['sending','sent'].includes(campaign.value.status)||campaign.value.audience==='selected'&&!campaign.value.recipients.includes(event.recipientId)){await this.finish(event,'superseded');continue;}
        }else if(event.resourceType){
          const collection={vehicle:'vehicles',host:'hosts',payment:'bookings',charging:'bookings',booking:'bookings',support:'support'}[event.resourceType];
          const resource=collection?await this.store.db.collection(collection).findOne({_id:event.resourceId}):null;
          const value=resource?.value;
          const allowed=value&&(value.ownerId===event.recipientId||value.customerId===event.recipientId||(['payment','charging','booking'].includes(event.resourceType)&&(await this.readHost(value.spaceId))?.ownerId===event.recipientId));
          if(!allowed){await this.finish(event,'superseded');continue;}
        }else{
          const booking=await this.readBooking(event.bookingId);const host=booking?await this.readHost(booking.spaceId):null;
          if(!booking||booking.status!==event.bookingStatus||Date.parse(booking.end)<=Date.now()||(event.bookingStatus==='pending'&&Date.parse(booking.start)<=Date.now())||(event.role==='host'&&host?.ownerId!==event.recipientId)){await this.finish(event,'superseded');continue;}
        }
        const account=await this.store.db.collection('accounts').findOne({'value.id':event.recipientId});
        if(!account||(event.resourceType==='promotion'?account.value.marketingEnabled!==true:account.value.notificationsEnabled===false)){await this.finish(event,'suppressed');continue;}
        const devices=await this.store.db.collection('push_devices').find({recipientId:event.recipientId,expiresAt:{$gt:now}}).toArray();
        for(const device of devices){
          if(device.platform==='ios'&&!this.apnsConfigured)continue;
          if(!(account.value.sessions||[]).some(s=>s.hash===device.sessionHash&&s.expires>Date.now())){await this.store.db.collection('push_devices').deleteOne({_id:device._id,sessionHash:device.sessionHash});continue;}
          const receipt=await this.sender.send(device.token,event,{actions:device.platform==='android'&&device.reviewActions===true});if(receipt.invalid)await this.store.db.collection('push_devices').deleteOne({_id:device._id,token:device.token});
        }
        await this.finish(event,'sent');
      }catch{await this.store.db.collection('push_jobs').updateOne({_id:event._id},{$set:{nextAttempt:new Date(Date.now()+Math.min(900000,30000*2**event.attempts)),leaseUntil:new Date(0),...(event.attempts>=5?{status:'failed'}:{})}});}
    }
  }
  finish(event,status){return this.store.db.collection('push_jobs').updateOne({_id:event._id},{$set:{status,finishedAt:new Date()}});}
}
module.exports={Notifications};
