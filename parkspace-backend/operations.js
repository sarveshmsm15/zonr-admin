'use strict';
const path=require('node:path');
const {bookingReference,transactionReferences}=require('./references');
const {HttpError}=require('./security');
const lifecycle=(b,now=Date.now())=>b.status==='confirmed'?(Date.parse(b.end)<=now?'completed':Date.parse(b.start)<=now?'current':'upcoming'):b.status;
const escapeRegex=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const accountView=a=>a?{id:a.id,name:a.profile?.name||'',email:a.contactEmail||a.email||'',phone:a.verifiedPhone||a.profile?.phone||''}:null;
class Operations {
  constructor({store,fs,root,bookings,hosts,readVehicle,payments,reportingStart=async()=>null}){Object.assign(this,{store,fs,root,bookings,hosts,readVehicle,payments,reportingStart});}
  async accounts() {
    if(this.store)return this.store.db.collection('accounts').find({},{projection:{'value.id':1,'value.email':1,'value.contactEmail':1,'value.profile':1,'value.verifiedPhone':1,'value.role':1,'value.createdAt':1}}).map(d=>d.value).toArray();
    const files=await this.fs.readdir(path.join(this.root,'accounts')).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
    return Promise.all(files.filter(f=>/^[a-f0-9]{64}\.json$/.test(f)).map(async f=>JSON.parse(await this.fs.readFile(path.join(this.root,'accounts',f),'utf8'))));
  }
  async customer(id) {
    if(this.store){const row=await this.store.db.collection('accounts').findOne({'value.id':id},{projection:{'value.id':1,'value.email':1,'value.contactEmail':1,'value.profile':1,'value.verifiedPhone':1}});return accountView(row?.value);}
    return accountView((await this.accounts()).find(a=>a.id===id));
  }
  params(url) {
    const page=Number(url.searchParams.get('page')||1),limit=Number(url.searchParams.get('limit')||25),status=url.searchParams.get('status')||'all',q=(url.searchParams.get('q')||'').trim();
    if(!Number.isSafeInteger(page)||page<1||page>10000||!Number.isSafeInteger(limit)||limit<1||limit>100||q.length>100||!['all','pending','upcoming','current','completed','cancelled','declined'].includes(status))throw new HttpError(400,'Check the booking filters');
    return {page,limit,status,q};
  }
  row(b,host,customer,vehicle,now) {
    return {id:b.id,reference:bookingReference(b),spaceId:b.spaceId,spaceName:b.spaceName,address:host?.address||'',
      host:{id:host?.id||b.spaceId,ownerId:host?.ownerId||null,name:host?.name||'',phone:host?.phone||''},customer:accountView(customer),
      vehicle:{id:b.vehicleId,type:vehicle?.vehicleType||'',plate:vehicle?.plate||'',label:b.vehicle,status:vehicle?.status||null},
      arrival:b.arrival?{at:b.arrival.at,method:b.arrival.method}:null,vehicleLocationSaved:!!b.vehicleLocation,charging:b.charging||null,status:lifecycle(b,now),bookingStatus:b.status,start:b.start,end:b.end,total:b.total,billingUnit:b.billingUnit||'hourly',units:b.units||null,platformFeePaise:b.platformFeePaise||0,
      createdAt:b.createdAt,decidedAt:b.decidedAt||null,payment:this.payments.view(b),
      paymentAttempts:(b.payments||[]).map(p=>({...transactionReferences(b,p),orderId:p.orderId,paymentId:p.paymentId||null,status:p.status,amountPaise:p.amountPaise,baseAmountPaise:p.baseAmountPaise??p.amountPaise,platformFeePaise:p.platformFeePaise??0,utr:p.utr||null,extraReferences:p.extraReferences||[],createdAt:new Date(p.createdAt).toISOString(),reconciliation:p.reconciliation||null}))};
  }
  async bookingList(url) {
    const {page,limit,status,q}=this.params(url),now=Date.now(),instant=new Date(now).toISOString(),from=await this.reportingStart();
    if(this.store) {
      const match=from?{'value.createdAt':{$gte:from}}:{};
      if(['pending','cancelled','declined'].includes(status))match['value.status']=status;
      if(['upcoming','current','completed'].includes(status)){match['value.status']='confirmed';if(status==='upcoming')match['value.start']={$gt:instant};else if(status==='current'){match['value.start']={$lte:instant};match['value.end']={$gt:instant};}else match['value.end']={$lte:instant};}
      const pipeline=[{$match:match},{$lookup:{from:'hosts',localField:'value.spaceId',foreignField:'_id',as:'host'}},{$lookup:{from:'vehicles',localField:'value.vehicleId',foreignField:'_id',as:'vehicle'}},{$lookup:{from:'accounts',let:{customer:'$value.customerId'},pipeline:[{$match:{$expr:{$eq:['$value.id','$$customer']}}},{$project:{'value.id':1,'value.profile':1,'value.email':1,'value.contactEmail':1,'value.verifiedPhone':1}}],as:'customer'}}];
      if(q){const regex={$regex:escapeRegex(q),$options:'i'};const fields=['value.id','value.reference','value.spaceName','value.vehicle','host.value.name','host.value.phone','host.value.address','customer.value.profile.name','customer.value.email','vehicle.value.plate'].map(key=>({[key]:regex}));const legacy=/^ZNR-\d{6}-([A-F0-9]{12})$/i.exec(q);if(legacy)fields.push({$expr:{$regexMatch:{input:{$replaceAll:{input:'$value.id',find:'-',replacement:''}},regex:'^'+legacy[1],options:'i'}}});pipeline.push({$match:{$or:fields}});}
      // Join only the selected page when no cross-record search is requested.
      // Joining every order before pagination makes large admin queues time out.
      const pageJoins=q?[]:pipeline.splice(1);
      pipeline.push({$facet:{items:[{$sort:{'value.createdAt':-1,_id:-1}},{$skip:(page-1)*limit},{$limit:limit},...pageJoins],count:[{$count:'total'}]}});
      const [result]=await this.store.db.collection('bookings').aggregate(pipeline,{maxTimeMS:10000}).toArray();
      return {page,limit,total:result.count[0]?.total||0,items:result.items.map(d=>this.row(d.value,d.host[0]?.value,d.customer[0]?.value,d.vehicle[0]?.value,now))};
    }
    const [rows,places,accounts]=await Promise.all([this.bookings(),this.hosts(),this.accounts()]);
    const joined=await Promise.all(rows.filter(b=>!from||b.createdAt>=from).map(async b=>this.row(b,places.find(h=>h.id===b.spaceId),accounts.find(a=>a.id===b.customerId),await this.readVehicle(b.vehicleId),now)));
    const filtered=joined.filter(b=>(status==='all'||b.status===status)&&(!q||JSON.stringify(b).toLowerCase().includes(q.toLowerCase()))).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)));
    return {page,limit,total:filtered.length,items:filtered.slice((page-1)*limit,page*limit)};
  }
  async hostDirectory() {
    const [allPlaces,accounts]=await Promise.all([this.hosts(),this.accounts()]);
    const places=allPlaces.filter(h=>['approved','ready_for_publication','published'].includes(h.status));
    return accounts.filter(a=>places.some(h=>h.ownerId===a.id)).map(a=>({...accountView(a),name:a.profile?.name||places.find(h=>h.ownerId===a.id)?.name||'',createdAt:a.createdAt,role:a.role,listings:places.filter(h=>h.ownerId===a.id).map(h=>({id:h.id,title:h.title||h.address,status:h.status,capacity:h.capacity,address:h.address,phone:h.phone}))}));
  }
  async overview() {
    let states,quotedPaise=0,reconciledPaise=0;const from=await this.reportingStart();
    if(this.store) {
      const now=new Date().toISOString();
      const [result]=await this.store.db.collection('bookings').aggregate([...(from?[{$match:{'value.createdAt':{$gte:from}}}]:[]),{$facet:{states:[{$project:{state:{$cond:[{$eq:['$value.status','confirmed']},{$cond:[{$lte:['$value.end',now]},'completed',{$cond:[{$lte:['$value.start',now]},'current','upcoming']}]},'$value.status']}}},{$group:{_id:'$state',count:{$sum:1}}}],quotes:[{$group:{_id:null,total:{$sum:{$multiply:['$value.total',100]}}}}],receipts:[{$set:{'value.payments':{$concatArrays:[{$ifNull:['$value.payments',[]]},{$cond:[{$ne:[{$ifNull:['$value.charging.payment',null]},null]},['$value.charging.payment'],[]]}]}}},{$unwind:'$value.payments'},{$match:{'value.payments.status':'reconciled'}},{$group:{_id:null,total:{$sum:'$value.payments.amountPaise'}}}]}}]).toArray();
      states=Object.fromEntries(result.states.map(r=>[r._id,r.count]));quotedPaise=result.quotes[0]?.total||0;reconciledPaise=result.receipts[0]?.total||0;
    } else {
      states={};for(const b of await this.bookings()){if(from&&!(b.createdAt>=from))continue;const key=lifecycle(b);states[key]=(states[key]||0)+1;quotedPaise+=b.total*100;for(const p of [...(b.payments||[]),...(b.charging?.payment?[b.charging.payment]:[])])if(p.status==='reconciled')reconciledPaise+=p.amountPaise;}
    }
    const places=await this.hosts();
    const vehicles=this.store?await this.store.db.collection('vehicles').countDocuments(): (await this.fs.readdir(this.root,{withFileTypes:true})).filter(r=>r.isDirectory()&&/^[a-f0-9-]{36}$/.test(r.name)).length;
    return {reportingStart:from,generatedAt:new Date().toISOString(),bookings:{total:Object.values(states).reduce((a,b)=>a+b,0),pending:0,upcoming:0,current:0,completed:0,cancelled:0,declined:0,...states},parkingPartners:places.length,published:places.filter(h=>h.status==='published').length,hosts:new Set(places.map(h=>h.ownerId).filter(Boolean)).size,vehicles,quotedPaise,reconciledPaise};
  }
}
module.exports={Operations,lifecycle};
