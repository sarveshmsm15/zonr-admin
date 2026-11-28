// Local development server: node parkspace-backend/server.js
const http = require('node:http');
const paymentHistory=require(require('node:path').join(__dirname,'payment-history'));
const disk = require('node:fs/promises');
const path = require('node:path');
const {publicOrigin}=require(path.join(__dirname,'public-origin'));
const supportAssistant=require(path.join(__dirname,'support-assistant'));
const capabilities=require(path.join(__dirname,'capabilities'));
const payouts=new (require(path.join(__dirname,'payouts')).Payouts)(process.env);
const crypto = require('node:crypto');
const Accounts = require('./accounts');
const security = require(path.join(__dirname,'security'));
const production = process.env.NODE_ENV === 'production';
const {Admission,isImageUpload,createAbortController}=require(path.join(__dirname,'admission'));
const admission=new Admission();
const uploadAdmission=new Admission({active:2,queued:8});
const journey = require('./journey');
const {bookingReference,nextBookingReference,transactionReferences}=require(path.join(__dirname,'references'));
const pricing = require(path.join(__dirname,'pricing'));
const smartParking = require(path.join(__dirname,'smart-parking'));
const taxPolicy = require(path.join(__dirname,'tax-policy'));
const root = path.resolve(process.env.PARKSPACE_DATA_DIR || path.join(__dirname, 'data'));
const hostRoot = path.join(root,'hosts');
const bookingRoot = path.join(root,'bookings');
const bookingLocks = new Map();
const port = Number(process.env.PARKSPACE_PORT || 8787);
const store = process.env.PARKSPACE_MONGODB_URI
  ? new (require(path.join(__dirname,'persistence')).MongoPersistence)(root,process.env.PARKSPACE_MONGODB_URI,process.env.PARKSPACE_MONGODB_DATABASE || 'parkspace') : null;
const fs = store || disk;
async function featureSettings(name, fallback) {
  if(store)return (await store.db.collection('program_settings').findOne({_id:name}))?.value || fallback;
  try{return JSON.parse(await disk.readFile(path.join(root,'feature-'+name+'.json'),'utf8'));}
  catch(e){if(e.code==='ENOENT')return fallback;throw e;}
}
async function saveFeatureSettings(name,value,actorId) {
  if(store){await store.db.collection('program_settings').updateOne({_id:name},{$set:{value}},{upsert:true});await store.db.collection('audit').insertOne({actorId,action:'feature-settings',feature:name,at:new Date(),version:value.updatedAt});}
  else {await disk.mkdir(root,{recursive:true});await disk.writeFile(path.join(root,'feature-'+name+'.json'),JSON.stringify(value),{mode:0o600});}
}
const assistantLocalLimits=new Map();
const accounts = new Accounts(root,store ? {store} : {});
const identity = new (require(path.join(__dirname,'identity')).Identity)(accounts,{root:path.join(root,'auth-challenges'),config:process.env});
const {YoupiPayments,readWebhook}=require(path.join(__dirname,'payments'));
const payments=new YoupiPayments({env:process.env,readBooking,saveBooking,locked:withSpaceLock,fs,root});
const operations=new (require(path.join(__dirname,'operations')).Operations)({store,fs,root,bookings,hosts,readVehicle:read,payments,reportingStart:async()=>(await featureSettings('admin-reporting-period',{})).startsAt||null});
const notifications=new (require(path.join(__dirname,'notifications')).Notifications)({store,sender:new (require(path.join(__dirname,'fcm')).FcmSender)(),readBooking,readHost});
const promotions=new (require(path.join(__dirname,'promotions')).Promotions)({store,fs,root,locked:withSpaceLock,notify:(campaign,id)=>notifications.promotion(campaign,id)});
const community=new (require(path.join(__dirname,'community')).Community)({store,fs,root,accounts,promotions,locked:withSpaceLock,bookings,hosts});
async function hostBookingView(b){return {...await bookingView(b),customer:await operations.customer(b.customerId)};}
const arrivals=new (require(path.join(__dirname,'arrivals')).Arrivals)({store,fs,root,readBooking,readHost,readCustomer:id=>operations.customer(id),saveBooking,locked:withSpaceLock});
const cashChanges=new (require(path.join(__dirname,'cash-and-changes')).CashAndChanges)({store,fs,root,readBooking,readHost,saveBooking,locked:withSpaceLock,bookings,hosts,customer:id=>operations.customer(id),payments,access:b=>arrivals.access(b),open:withinOpeningHours,capacity:remainingCapacity});
const telemetry=new (require(path.join(__dirname,'observability')).Observability)(store);
const limiter = security.createRateLimiter({trustedProxyAddresses:(process.env.PARKSPACE_TRUSTED_PROXIES || '').split(',').filter(Boolean)});
let adminKey;
const recoveryRates = new Map();
const runtimeMetrics={startedAt:Date.now(),requests:0,clientErrors:0,serverErrors:0,totalLatencyMs:0};
function allowRecovery(req) {
  const now=Date.now(), key=req.socket.remoteAddress || 'local';
  for(const [ip,item] of recoveryRates) if(item.until<=now)recoveryRates.delete(ip);
  const entry=recoveryRates.get(key)||{count:0,until:now+15*60000};
  if(entry.count>=30 || (!recoveryRates.has(key)&&recoveryRates.size>=1000))return false;
  entry.count++; recoveryRates.set(key,entry); return true;
}

function json(res, code, data) {
  const reply=()=>{res.writeHead(code, {'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
  if(store?.deferReply(reply))return;
  reply();
}
async function input(req, maxBytes = 16 * 1024) {
  // Transactions may retry; consume and validate a request body only once.
  return await (req.parkspaceInput ||= security.readJson(req,maxBytes));
}
const image = security.sanitizeImage;
function validPercent(v){if(v===undefined||v===null||v==='')return null;const n=typeof v==='string'?Number(v):v;if(!Number.isFinite(n)||n<0||n>100)throw new security.HttpError(400,'Battery percentage must be 0–100');return n;}
async function parkingPhotos(data) {
  const values=data.photos===undefined?[data.photo]:data.photos;
  if(!Array.isArray(values)||values.length<1||values.length>4) {
    throw new security.HttpError(400,'Choose 1–4 parking photos');
  }
  const photos=[];
  for(const value of values)photos.push(await image(value));
  return photos;
}
async function isAdmin(req) {
  const user=await accounts.authenticate(req);
  if(user?.role==='admin'){req.adminId=user.id;return true;}
  return !production && typeof adminKey==='string' && !!adminKey &&
    security.constantTimeEqual(req.headers['x-admin-key'],adminKey);
}
const {inIndia,cityFor}=require(path.join(__dirname,'india'));
const text=(value,max)=>typeof value==='string' && value.trim().length<=max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
const profileView=user=>({email:accounts.publicAccount(user).email,name:user.profile?.name||'',phone:user.profile?.phone||'',
  savedSpaces:user.savedSpaces||[],hostDraft:user.hostDraft||{},notificationsEnabled:user.notificationsEnabled!==false,marketingEnabled:user.marketingEnabled===true,photoUrl:user.profile?.photoVersion?'/api/people/'+user.id+'/photo?v='+user.profile.photoVersion:null,referralCode:user.referralCode||'',referredBy:user.referredBy||null,id:user.id,joinedAt:user.createdAt});
async function supportRows(ownerId){
  if(store)return store.records('support',ownerId?{'value.ownerId':ownerId}:{});
  const files=await fs.readdir(path.join(root,'support'));
  return (await Promise.all(files.filter(f=>/^[a-f0-9-]{36}\.json$/.test(f)).map(async file=>JSON.parse(await fs.readFile(path.join(root,'support',file),'utf8')))));
}
function same(a, b) {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x,y);
}
async function read(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return null;
  try { return JSON.parse(await fs.readFile(path.join(root,id,'record.json'),'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function readHost(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return null;
  try { return JSON.parse(await fs.readFile(path.join(hostRoot,id,'record.json'),'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function readBooking(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) return null;
  try { return JSON.parse(await fs.readFile(path.join(bookingRoot,id+'.json'),'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function bookings({spaceId,customerId,requestId,activeStart,activeEnd,reviewsOnly=false}={}) {
  const filter={};
  if(spaceId)filter['value.spaceId']=spaceId;
  if(customerId)filter['value.customerId']=customerId;
  if(requestId)filter['value.requestId']=requestId;
  if(activeEnd)filter['value.start']={$lt:new Date(activeEnd).toISOString()};
  if(activeStart){filter['value.end']={$gt:new Date(activeStart).toISOString()};filter['value.status']={$in:['pending','confirmed']};}
  if(reviewsOnly)filter['value.review']={$exists:true};
  if(store)return store.records('bookings',filter);
  const files = await fs.readdir(bookingRoot);
  const rows=(await Promise.all(files.filter(f=>/^[a-f0-9-]{36}\.json$/.test(f))
    .map(f=>readBooking(f.slice(0,-5))))).filter(Boolean);
  return rows.filter(b=>(!spaceId||b.spaceId===spaceId)&&(!customerId||b.customerId===customerId)&&
    (!requestId||b.requestId===requestId)&&(!activeEnd||Date.parse(b.start)<activeEnd)&&
    (!activeStart||Date.parse(b.end)>activeStart&&['pending','confirmed'].includes(b.status))&&(!reviewsOnly||b.review));
}
async function hosts(filter={}) {
  if(store)return store.records('hosts',Object.fromEntries(Object.entries(filter).map(([key,value])=>['value.'+key,value])));
  const entries=await fs.readdir(hostRoot,{withFileTypes:true});
  return (await Promise.all(entries.filter(e=>e.isDirectory()).map(e=>readHost(e.name))))
    .filter(r=>r && Object.entries(filter).every(([key,value])=>r[key]===value));
}
async function saveBooking(record) {
  const file = path.join(bookingRoot,record.id+'.json');
  const temp = file+'.'+crypto.randomUUID()+'.tmp';
  try {
    await fs.writeFile(temp,JSON.stringify(record),{mode:0o600,flag:'wx'});
    await fs.rename(temp,file);
    if(record.timeChange){const h=await readHost(record.spaceId);for(const [id,role] of [[record.customerId,'customer'],[h?.ownerId,'host']])if(id)await notifications.resource('booking',{...record,ownerId:id,noticeRole:role},'time_'+record.timeChange.status,record.timeChange.id);}
    if(record.cash){const h=await readHost(record.spaceId);for(const [id,role] of [[record.customerId,'customer'],[h?.ownerId,'host']])if(id)await notifications.resource('booking',{...record,ownerId:id,noticeRole:role},'cash_'+record.cash.status,record.cash.collectedAt||record.cash.selectedAt);}
    if(record.arrival){await notifications.resource('booking',{...record,ownerId:record.customerId},'arrived',record.arrival.at);}
    for(const payment of [...(record.payments||[]),...(record.charging?.payment?[record.charging.payment]:[])]) {
      if(['reconciled','review_required','failed','not_verified','refunded'].includes(payment.status)) {
        await notifications.resource('payment',{...record,ownerId:record.customerId},payment.status,payment.orderId);
        if(payment.status==='reconciled') { const host=await readHost(record.spaceId); if(host?.ownerId) await notifications.resource('payment',{...record,ownerId:host.ownerId,noticeRole:'host'},payment.status,payment.orderId); }
      }
    }
  } finally {
    await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});
  }
}
async function bookingView(b) {
  const host = await readHost(b.spaceId);
  const unlocked = b.status==='confirmed' && arrivals.access(b);
  const entrance = unlocked ? b.entrance || host?.entrance || null : null;
  return {id:b.id,reference:bookingReference(b),spaceId:b.spaceId,spaceName:b.spaceName,entrance,directionsUnlocked:unlocked,cancellationRefundPercent:b.refundPolicy?.customerCancellationPercent??null,
    cash:b.cash||null,timeChange:b.timeChange||null,arrival:b.arrival?{at:b.arrival.at}:null,hostPayouts:Object.fromEntries(Object.entries(b.hostPayouts||{}).map(([k,p])=>[k,{status:p.status,amountPaise:p.amountPaise,at:p.at}])),start:b.start,end:b.end,vehicle:b.vehicle,electric:b.electric===true,status:b.status,
    space:{address:unlocked?host?.address||'':publicArea(host),photoUrl:host?.status==='published'?'/api/spaces/'+b.spaceId+'/photo':null,covered:host?.covered===true,hours:host?.hours||''},
    ...(b.status==='confirmed'&&arrivals.access(b)?{hostContact:{name:host?.name||'',phone:host?.phone||'',address:host?.address||''}}:{}),
    customerId:b.customerId,hostId:host?.ownerId,customerRated:!!b.customerRating,platformFeePaise:b.platformFeePaise||0,
    total:b.total,...(b.couponCode?{couponCode:b.couponCode,originalTotal:b.originalTotal,discount:b.discount}:{}),billingUnit:b.billingUnit||'hourly',units:b.units||null,
    chargers:host?.chargers||[],charging:b.charging||null,unitPrice:b.unitPrice||null,reviewed:!!b.review,
    canReview:b.status==='confirmed' && Date.parse(b.end)<=Date.now() && !b.review && b.customerId!==host?.ownerId,
    ...(payments.config.enabled||b.payments?.length?{payment:payments.view(b)}:{}),createdAt:b.createdAt};
}
function remainingCapacity(rows, spaceId, start, end, capacity) {
  const events = [];
  for (const b of rows) {
    if (b.spaceId !== spaceId || !['pending','confirmed'].includes(b.status)) continue;
    const from = Date.parse(b.start), to = Date.parse(b.end);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= end || to <= start) continue;
    events.push([Math.max(from,start),1], [Math.min(to,end),-1]);
  }
  // End events precede starts: adjoining reservations do not overlap.
  events.sort((a,b)=>a[0]-b[0] || a[1]-b[1]);
  let occupied = 0, peak = 0;
  for (const [,change] of events) { occupied += change; peak = Math.max(peak,occupied); }
  return Math.max(0,capacity-peak);
}
const validWindow = pricing.validWindow;
function parseOpeningHours(value) {
  if (value === '24/7') return {always:true};
  if (typeof value !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  const open = Number(match[1])*60+Number(match[2]);
  const close = Number(match[3])*60+Number(match[4]);
  return open === close ? null : {open,close};
}
function withinOpeningHours(hours,start,end) {
  const schedule = parseOpeningHours(hours);
  if (!schedule) return null; // Published legacy listings have free-text hours.
  if (schedule.always) return true;
  // India: store booking instants in UTC, interpret daily hours in IST.
  const ist = 330*60000, dayMs = 86400000;
  const localMidnight = Math.floor((start+ist)/dayMs)*dayMs;
  for (const day of [localMidnight-dayMs,localMidnight]) {
    const open = day+schedule.open*60000-ist;
    const close = day+(schedule.close <= schedule.open
      ? schedule.close+1440 : schedule.close)*60000-ist;
    if (start >= open && end <= close) return true;
  }
  return false;
}
async function withSpaceLock(id, fn) {
  if(store)return store.locked('space:'+id,fn);
  const previous = bookingLocks.get(id) || Promise.resolve();
  let release;
  const current = new Promise(resolve=>{release=resolve;});
  bookingLocks.set(id,current);
  await previous;
  try { return await fn(); }
  finally { release(); if (bookingLocks.get(id) === current) bookingLocks.delete(id); }
}
const hashToken = token => crypto.createHash('sha256').update(String(token||'')).digest('hex');
async function hostAccess(req, host) {
  const user=await accounts.authenticate(req);
  if (host.ownerId) return user?.id===host.ownerId;
  return !production && same(host.tokenHash,hashToken(req.headers['x-verification-token']));
}
async function customerAccess(req, booking) {
  const user=await accounts.authenticate(req);
  if (booking.customerId) return user?.id===booking.customerId;
  return !production && same(booking.customerHash,hashToken(req.headers['x-verification-token']));
}
function publicationProblems(r) {
  const issues=[];
  if(!r.title?.trim())issues.push('Public parking name');
  if(!r.entrance||!inIndia(r.entrance.latitude,r.entrance.longitude))issues.push('Entrance pin inside India');
  if(!(r.publicPhotoFiles?.length||r.publicPhotoFile||r.photoFiles?.length||r.photoFile))issues.push('At least one parking photo');
  if(!Number.isInteger(r.capacity)||r.capacity<1)issues.push('Parking capacity');
  if(!parseOpeningHours(r.hours))issues.push('Opening hours');
  try{pricing.validateRates(pricing.ratesFor(r));if(!pricing.compatibleSchedule(pricing.ratesFor(r),r.hours))issues.push('Prices compatible with opening hours');}catch{issues.push('Parking prices');}
  try{capabilities.validate(r);}catch{issues.push('Vehicle and charger details');}
  return issues;
}
const hostSummary = r => ({id:r.id,ownerId:r.ownerId,availabilityGroup:r.availabilityGroup||null,name:r.name,phone:r.phone,address:r.address,
  authority:r.authority,hours:r.hours,capacity:r.capacity,price:r.price,rates:pricing.ratesFor(r),vehicleRates:r.vehicleRates||{},title:r.title||'',description:r.description||'',publicationIssues:publicationProblems(r),
  ...capabilities.publicView(r),covered:r.covered,ev:r.ev,platformFeePaise:r.platformFeePaise||0,status:r.status,reason:r.reason||'',createdAt:r.createdAt,
  entrance:r.entrance||null,revision:r.revision||null,hostingActive:r.status==='published',contactAttempts:r.contactAttempts||[],reactivationRequestedAt:r.reactivationRequestedAt||null,
  activity:(r.adminChanges||[]).slice(-50).map(c=>({action:c.action,at:c.at,reason:c.reason||''})),photoCount:(r.photoFiles||[r.photoFile]).filter(Boolean).length,publicPhotoCount:(r.publicPhotoFiles?.length?r.publicPhotoFiles:r.publicPhotoFile?[r.publicPhotoFile]:r.photoFiles||[r.photoFile]).filter(Boolean).length,
  revisionNote:r.revisionNote||'',payout:payouts.summary(r)});
const publicArea = r => {const c=r?.entrance?cityFor(r.entrance.latitude,r.entrance.longitude):null;return c?[c.name,c.state].filter(Boolean).join(', '):'Parking area · exact entrance after payment verification';};
const publicSpace = (r,rows=[],charging=[]) => ({id:r.id,title:r.title,address:publicArea(r),description:r.description||'',
  city:cityFor(r.entrance.latitude,r.entrance.longitude),
  latitude:Number(r.entrance.latitude.toFixed(3)),longitude:Number(r.entrance.longitude.toFixed(3)),locationPrecision:'approximate',
  hours:r.hours,capacity:r.capacity,price:r.price,rates:pricing.ratesFor(r),vehicleRates:r.vehicleRates||{},
  ...reviewStats(rows,r.id),
  ...capabilities.publicView(r,charging),covered:r.covered,ownerId:r.ownerId,platformFeePaise:r.platformFeePaise||0,photoUrl:'/api/spaces/'+r.id+'/photo?v='+(r.photoVersion||r.publishedAt||'1'),
  photoUrls:(r.publicPhotoFiles?.length?r.publicPhotoFiles:r.publicPhotoFile?[r.publicPhotoFile]:r.photoFiles||[r.photoFile]).filter(Boolean).map((_,i)=>'/api/spaces/'+r.id+'/photo?index='+i+'&v='+(r.photoVersion||r.publishedAt||'1'))});
function visibleReviews(rows,spaceId) {
  return rows.filter(b=>b.spaceId===spaceId && b.status==='confirmed' && Date.parse(b.end)<=Date.now() && b.review && b.review.visible!==false);
}
function reviewStats(rows,spaceId) {
  const reviews=visibleReviews(rows,spaceId);
  return {reviewCount:reviews.length,averageRating:reviews.length?Number((reviews.reduce((sum,b)=>sum+b.review.rating,0)/reviews.length).toFixed(2)):null};
}
const summary = r => ({rcSubmitted:!!r.rcFile,id:r.id,name:r.name,country:r.country,status:r.status,
  vehicleType:r.vehicleType||null,electric:r.electric===true,evDetails:r.evDetails||null,plate:r.plate||null,reason:r.reason||'',
  createdAt:r.createdAt});
const vehicleView = r => ({rcSubmitted:!!r.rcFile,id:r.id,name:r.name,country:r.country,electric:r.electric===true,vehicleType:r.vehicleType,evDetails:r.evDetails||null,plate:r.plate,
  status:r.status,reason:r.reason||'',createdAt:r.createdAt});
// Independent spaces can commit concurrently. Every mutation of a listing or
// its bookings uses the same space guard; nested request/account guards remain
// part of that transaction. Routing calls never hold a transaction over HTTP.
async function mutationKey(req) {
  const route=new URL(req.url,'http://localhost').pathname;
  if(route==='/api/payments/youpi/webhook'||/^\/api\/bookings\/[a-f0-9-]{36}\/payment$/.test(route))return null;
  if(!await accounts.authenticate(req))return null;
  if(route==='/api/bookings') {
    const data=await input(req);
    const host=typeof data.spaceId==='string'?await readHost(data.spaceId):null;
    return host ? 'space:'+host.id : null;
  }
  const host=/^\/api\/(?:admin\/)?hosts\/([a-f0-9-]{36})/.exec(route);
  if(host)return await readHost(host[1])?'space:'+host[1]:null;
  const booking=/^\/api\/(?:(?:admin|host)\/)?bookings\/([a-f0-9-]{36})/.exec(route);
  if(booking) {
    if(route.endsWith('/journey'))return null;
    const record=await readBooking(booking[1]);
    return record ? 'space:'+record.spaceId : null;
  }
  return 'other-mutations';
}
async function handler(req,res) {
  let release, releaseUpload;
  const disconnected=createAbortController();
  const aborted=()=>disconnected.abort();
  req.once('aborted',aborted);
  try {
    const pathname=new URL(req.url,'http://localhost').pathname;
    const upload=isImageUpload(req.method,pathname);
    if(!['/api/health','/api/ready'].includes(req.url)) {
      // Reserve the smaller image-processing budget before general API capacity.
      if(upload) {
        releaseUpload=await uploadAdmission.acquire(disconnected.signal);
        if(!releaseUpload){security.applyHeaders(req,res,{production});res.setHeader('Retry-After','10');return json(res,503,{error:'Uploads are busy. Please retry shortly.'});}
      }
      release=await admission.acquire(disconnected.signal);
      if(!release){security.applyHeaders(req,res,{production});res.setHeader('Retry-After','10');return json(res,503,{error:'ZONR is busy. Please retry shortly.'});}
    }
    if(store && req.method==='POST' && (upload||!pathname.startsWith('/api/accounts/'))) {
      const user=await accounts.authenticate(req);
      if(user){
        const route=pathname;
        const limit=await store.rateLimit('mutate:'+user.id+':'+(upload?'upload':route==='/api/bookings'?'booking':'other'),upload?15:route==='/api/bookings'?15:120,upload?900000:60000);
        if(!limit.allowed){security.applyHeaders(req,res,{production});res.setHeader('Retry-After',String(limit.retryAfter));return json(res,429,{error:'Too many requests. Please wait and try again.'});}
      }

      const key=await mutationKey(req);
      if(key)return await store.locked(key,()=>handleRequest(req,res));
    }
    return await handleRequest(req,res);
  } catch(e) {
    if(res.headersSent){res.destroy();return;}
    security.applyHeaders(req,res,{production});
    const safe=security.safeError(e);
    if(safe.status===413)res.setHeader('Connection','close');
    if(safe.status>=500)console.error(JSON.stringify({event:'request_failed',code:'INTERNAL_ERROR'}));
    return json(res,safe.status,safe.body);
  } finally {release?.();releaseUpload?.();req.removeListener('aborted',aborted);}
}
async function handleRequest(req,res) {
  security.applyHeaders(req,res,{production});
  req.parkspaceRequestId ||= crypto.randomUUID();
  req.parkspaceStarted ||= Date.now();
  const requestId=req.parkspaceRequestId;res.setHeader('X-Request-ID',requestId);
  const started=req.parkspaceStarted;
  const url = new URL(req.url,'http://localhost');
  try {
    if(!security.applyCors(req,res,{production,port}))return;
    if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
    if(store && !['/api/health','/api/ready'].includes(url.pathname)) {const maintenance=await store.db.collection('settings').findOne({_id:'application-reset',active:true,until:{$gt:new Date()}});if(maintenance){res.setHeader('Retry-After','30');return json(res,503,{error:'ZONR is being refreshed. Please retry shortly.'});}}
    const limit=req.parkspaceLimit ||= limiter.check(req,url.pathname);
    if(!limit.allowed){res.setHeader('Retry-After',String(limit.retryAfter));return json(res,429,{error:'Too many requests. Please try again later.'});}
    if(store && req.method==='POST' && url.pathname.startsWith('/api/accounts/')) {
      const scope=url.pathname.split('/').pop();
      const max=scope==='register'?8:scope==='phone-code'?8:['login','social','phone-verify','challenge'].includes(scope)?20:30;
      const address=security.clientAddress(req,(process.env.PARKSPACE_TRUSTED_PROXIES||'').split(',').filter(Boolean));
      const shared=await store.rateLimit(crypto.createHash('sha256').update(address+':'+scope).digest('hex'),max,900000);
      if(!shared.allowed){res.setHeader('Retry-After',String(shared.retryAfter));return json(res,429,{error:'Too many attempts. Please try again later.'});}
    }
    if(!req.parkspaceMetricsAttached) {
    req.parkspaceMetricsAttached=true;
    res.once('finish',()=>{
      runtimeMetrics.requests++;
      runtimeMetrics.totalLatencyMs+=Date.now()-started;
      telemetry.record({requestId,status:res.statusCode,durationMs:Date.now()-started,category:url.pathname.includes('/journey')?'routing':url.pathname.startsWith('/api/admin/')?'admin':url.pathname.startsWith('/api/accounts/')?'auth':url.pathname.includes('bookings')?'booking':url.pathname.startsWith('/api/spaces')?'discovery':'other'});
      if(res.statusCode>=500)runtimeMetrics.serverErrors++;
      else if(res.statusCode>=400)runtimeMetrics.clientErrors++;
      if(store && req.method==='POST' && (url.pathname.startsWith('/api/admin/') || /\/api\/verifications\/[^/]+\/(review|approve)$/.test(url.pathname))) {
        store.db.collection('audit').insertOne({requestId,actorId:req.adminId||null,path:url.pathname,status:res.statusCode,at:new Date(),durationMs:Date.now()-started})
          .catch(()=>console.error(JSON.stringify({event:'audit_write_failed',requestId})));
      }
    });
    }
    if(url.pathname==='/api/health' && req.method==='GET')return json(res,200,{status:'ok',service:'parkspace'});
    if(url.pathname==='/api/ready' && req.method==='GET'){
      if(store)await store.ping();return json(res,200,{status:'ready'});
    }
    if(url.pathname==='/api/admin/reporting-period'&&['GET','POST'].includes(req.method)){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      if(req.method==='GET')return json(res,200,await featureSettings('admin-reporting-period',{}));
      const data=await input(req,512);if(data.confirm!=='START_FRESH_ADMIN_PERIOD')return json(res,400,{error:'Confirm the fresh reporting period'});
      const period={startsAt:new Date().toISOString(),updatedAt:new Date().toISOString(),actorId:req.adminId};
      await saveFeatureSettings('admin-reporting-period',period,req.adminId);
      return json(res,200,{...period,message:'Admin reporting period updated. Booking records, app history and outstanding balances are preserved.'});
    }
    if(['/api/admin/bookings','/api/admin/overview','/api/admin/host-directory'].includes(url.pathname)&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      return json(res,200,url.pathname.endsWith('/bookings')?await operations.bookingList(url):url.pathname.endsWith('/overview')?await operations.overview():await operations.hostDirectory());
    }
    if(url.pathname==='/api/app/download' && req.method==='GET'){
      const user=req.headers.authorization?await accounts.authenticate(req):null;
      try {await community.downloadRequest(user);}catch {telemetry.record({category:'download_analytics',status:503,durationMs:0});}
      res.writeHead(302,{Location:'/downloads/ZONR.apk','Cache-Control':'no-store'});return res.end();
    }
    const adminFinancial=/^\/api\/admin\/(?:users|host-management)\/([a-f0-9-]{36})\/financials$/.exec(url.pathname);
    if(adminFinancial&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const id=adminFinancial[1],owned=await hosts({ownerId:id});
      const report=require('./financial-report').accumulator({accountId:id,hostSpaceIds:owned.map(h=>h.id),arrivals,fromDate:(await featureSettings('admin-reporting-period',{})).startsAt||null});
      if(store){
        const cursor=store.db.collection('bookings').find({$or:[{'value.customerId':id},{'value.spaceId':{$in:owned.map(h=>h.id)}},{'value.hostPayouts.parking.hostOwnerId':id},{'value.hostPayouts.charging.hostOwnerId':id}]},{projection:{value:1}});
        for await(const row of cursor)report.add(row.value);
      }else for(const b of await bookings())report.add(b);
      return json(res,200,{...report.result,definition:'Completed, scanned-arrival and bank-verified eligible parking/energy revenue. Current payout rules do not deduct an additional host fee; platform fees are separate customer charges. Open/ambiguous refunds or duplicate reports are excluded from entitlement. Paid-out totals use recorded transfer recipient ownership; unattributed legacy transfers are excluded.'});
    }
    const adminHostDetail=/^\/api\/admin\/host-management\/([a-f0-9-]{36})$/.exec(url.pathname);
    if(adminHostDetail&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const id=adminHostDetail[1],page=Number(url.searchParams.get('page')||1);if(!Number.isSafeInteger(page)||page<1||page>10000)return json(res,400,{error:'Invalid page'});
      let owned=await hosts({ownerId:id});let legacy=false;if(!owned.length){const h=await readHost(id);if(!h||h.ownerId)return json(res,404,{error:'Host not found'});owned=[h];legacy=true;}
      const filter={'value.spaceId':{$in:owned.map(h=>h.id)}},offset=(page-1)*25;
      const rows=store?await store.db.collection('bookings').find(filter,{projection:{value:1}}).sort({'value.createdAt':-1}).skip(offset).limit(26).map(r=>r.value).toArray():(await bookings()).filter(b=>owned.some(h=>h.id===b.spaceId)).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))).slice(offset,offset+26);
      return json(res,200,{ownerId:legacy?null:id,legacy,listings:owned.map(hostSummary),page,hasMore:rows.length>25,bookings:rows.slice(0,25).map(b=>({id:b.id,reference:bookingReference(b),spaceId:b.spaceId,spaceName:b.spaceName,status:b.status,start:b.start,end:b.end,arrivalAt:b.arrival?.at||null,charging:b.charging?{status:b.charging.status,energyWh:b.charging.energyWh,amountPaise:b.charging.amountPaise}:null,payments:(b.payments||[]).map(p=>({paymentReference:transactionReferences(b,p).paymentReference,status:p.status,amountPaise:p.amountPaise,refund:p.refund?{status:p.refund.status,amountPaise:p.refund.amountPaise}:null})),transfers:Object.values(b.hostPayouts||{}).map(p=>({kind:p.kind,status:p.status,amountPaise:p.amountPaise,at:p.at,hostOwnerId:p.hostOwnerId}))}))});
    }
    if(url.pathname==='/api/admin/users'&&req.method==='GET'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});return json(res,200,await community.users(url));}
    const adminPass=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/entry-pass$/.exec(url.pathname);
    if(adminPass&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const b=await readBooking(adminPass[1]);if(!b)return json(res,404,{error:'Booking not found'});
      const pass=await arrivals.pass(b.id,{id:b.customerId});
      const svg=await require('qrcode').toString(pass.qr,{type:'svg',errorCorrectionLevel:'M',margin:4,width:320});
      return json(res,200,{reference:pass.reference,validFrom:pass.validFrom,validUntil:pass.validUntil,svg});
    }
    const passRoute=/^\/api\/bookings\/([a-f0-9-]{36})\/entry-pass$/.exec(url.pathname);
    if(passRoute&&req.method==='GET'){const u=await accounts.authenticate(req);if(!u)return json(res,401,{error:'Sign in required'});return json(res,200,await arrivals.pass(passRoute[1],u));}
    if(url.pathname==='/api/host/arrivals/scan'&&req.method==='POST'){const u=await accounts.authenticate(req);if(!u)return json(res,401,{error:'Sign in required'});return json(res,200,await arrivals.scan((await input(req,2048)).qr,u));}
    if(url.pathname==='/api/admin/host-payouts'&&req.method==='GET'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});return json(res,200,await arrivals.list(url));}
    const originalRecipient=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/host-transfer\/(parking|charging)\/recipient$/.exec(url.pathname);
    if(originalRecipient&&req.method==='POST'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});const b=await readBooking(originalRecipient[1]),transfer=b?.hostPayouts?.[originalRecipient[2]];if(!transfer?.recipientSnapshot)return json(res,404,{error:'Transfer recipient history unavailable'});return json(res,200,{details:payouts.open({id:b.spaceId,ownerId:transfer.hostOwnerId,payout:transfer.recipientSnapshot})});}
    const hostTransfer=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/host-transfer$/.exec(url.pathname),rejectPayment=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/payment\/not-verified$/.exec(url.pathname);
    if((hostTransfer||rejectPayment)&&req.method==='POST'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});const data=await input(req);if(hostTransfer){const result=await arrivals.transfer(hostTransfer[1],data,req.adminId),b=await readBooking(hostTransfer[1]),h=await readHost(b.spaceId);await notifications.resource('payment',{...b,ownerId:h.ownerId,noticeRole:'host'},'host_transfer',result.utr);return json(res,200,result);}return json(res,200,await arrivals.reject(rejectPayment[1],data,req.adminId));}
    const adminPerson=/^\/api\/admin\/users\/([a-f0-9-]{36})$/.exec(url.pathname);
    if(adminPerson&&req.method==='GET'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});return json(res,200,await community.details(adminPerson[1],url));}
    if(url.pathname==='/api/account/deletion-request'&&req.method==='POST'){
      const data=await input(req,4096);
      const email=String(data.email||'').trim().toLowerCase().slice(0,254);
      const phone=String(data.phone||'').trim().slice(0,30);
      const reason=String(data.reason||'').trim().slice(0,500);
      if(!email&&!phone)return json(res,400,{error:'Please provide your registered email address or phone number.'});
      let matchedUser=null;
      if(email){try{matchedUser=await accounts.read(email);}catch(_){}}
      const now=new Date(),scheduled=new Date(now.getTime()+30*24*60*60*1000);
      const record={id:crypto.randomUUID(),email:email||matchedUser?.email||'',phone:phone||matchedUser?.profile?.phone||'',userId:matchedUser?.id||null,userName:matchedUser?.profile?.name||'',reason,status:'pending',requestedAt:now.toISOString(),scheduledDeleteAt:scheduled.toISOString(),deletedAt:null,deletedBy:null};
      if(store){await store.db.collection('deletion_requests').insertOne({_id:record.id,value:record});}
      else{const file=path.join(root,'deletion-requests.json');let list=[];try{list=JSON.parse(await fs.readFile(file,'utf8'));}catch(_){}list.unshift(record);await fs.writeFile(file,JSON.stringify(list,null,2));}
      return json(res,201,{id:record.id,status:record.status,requestedAt:record.requestedAt,scheduledDeleteAt:record.scheduledDeleteAt,message:'Your account and data deletion request has been recorded. Your data will be permanently deleted within 30 days.'});
    }
    if(url.pathname==='/api/admin/deletion-requests'&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      let rows=[];
      if(store){rows=await store.db.collection('deletion_requests').find({},{projection:{value:1}}).sort({'value.requestedAt':-1}).map(r=>r.value).toArray();}
      else{try{rows=JSON.parse(await fs.readFile(path.join(root,'deletion-requests.json'),'utf8'));}catch(_){rows=[];}}
      return json(res,200,{requests:rows});
    }
    const deletionAction=/^\/api\/admin\/deletion-requests\/([a-f0-9-]{36})\/(delete|cancel)$/.exec(url.pathname);
    if(deletionAction&&req.method==='POST'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const[,reqId,action]=deletionAction;
      const nowIso=new Date().toISOString();
      let record=null;
      if(store){const doc=await store.db.collection('deletion_requests').findOne({_id:reqId});record=doc?.value||null;}
      else{const file=path.join(root,'deletion-requests.json');let list=[];try{list=JSON.parse(await fs.readFile(file,'utf8'));}catch(_){}record=list.find(r=>r.id===reqId)||null;}
      if(!record)return json(res,404,{error:'Deletion request not found'});
      if(action==='delete'){
        if(record.email){try{if(store){await store.db.collection('accounts').deleteOne({_id:record.email.toLowerCase()});}else{await fs.unlink(accounts.file(record.email)).catch(()=>{});}}catch(_){}}
        if(record.userId&&store){await store.db.collection('notifications').deleteMany({recipientId:record.userId}).catch(()=>{});}
        record.status='deleted';record.deletedAt=nowIso;record.deletedBy=req.adminId||'admin';
      }else{
        record.status='cancelled';record.cancelledAt=nowIso;record.cancelledBy=req.adminId||'admin';
      }
      if(store){await store.db.collection('deletion_requests').updateOne({_id:reqId},{$set:{value:record}});}
      else{const file=path.join(root,'deletion-requests.json');let list=[];try{list=JSON.parse(await fs.readFile(file,'utf8'));}catch(_){}const idx=list.findIndex(r=>r.id===reqId);if(idx>=0)list[idx]=record;await fs.writeFile(file,JSON.stringify(list,null,2));}
      return json(res,200,record);
    }
    const couponUsage=/^\/api\/admin\/coupons\/([-A-Z0-9]{3,30})\/history$/.exec(url.pathname);
    if(couponUsage&&req.method==='GET'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});return json(res,200,await community.couponHistory(couponUsage[1],url));}
    if(url.pathname==='/api/accounts/photo'&&req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const data=await input(req,7*1024*1024),[bytes]=await image(data.photo);
      return await accounts.locked(user.email,async()=>{const a=await accounts.read(user.email);a.profile||={};a.profile.photoVersion=crypto.randomBytes(8).toString('hex');await fs.mkdir(path.join(root,'profile-photos'),{recursive:true});await fs.writeFile(path.join(root,'profile-photos',a.id+'.jpg'),bytes);await accounts.writeJson(accounts.file(a.email),a);return json(res,200,profileView(a));});
    }
    const person=/^\/api\/people\/([a-f0-9-]{36})(\/photo)?$/.exec(url.pathname);
    if(person&&req.method==='GET'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});const a=await community.account(person[1]);if(!a)return json(res,404,{error:'Profile not found'});
      if(person[2]){if(!a.profile?.photoVersion)return json(res,404,{error:'Photo unavailable'});res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private, no-store'});return res.end(await fs.readFile(path.join(root,'profile-photos',a.id+'.jpg')));}
      return json(res,200,{id:a.id,name:a.profile?.name||'ZONR member',photoUrl:profileView(a).photoUrl,ratings:await community.rating(a.id),joinedAt:a.createdAt});
    }
    if(url.pathname==='/api/admin/posters'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      if(req.method==='GET')return json(res,200,await community.posters());
      if(req.method==='POST'){const d=await input(req,7*1024*1024),[bytes]=await image(d.image);return json(res,201,await community.createPoster(d,bytes,req.adminId));}
    }
    const posterPreview=/^\/api\/admin\/posters\/([a-f0-9-]{36})\/image$/.exec(url.pathname);
    if(posterPreview&&req.method==='GET'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});const row=store?await store.db.collection('posters').findOne({_id:posterPreview[1]}):null;if(!row)return json(res,404,{error:'Poster not found'});res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private,no-store'});return res.end(await fs.readFile(path.join(root,'home-posters',posterPreview[1]+'.jpg')));}
    const posterAction=/^\/api\/admin\/posters\/([a-f0-9-]{36})\/disable$/.exec(url.pathname);
    if(posterAction&&req.method==='POST'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});await store.db.collection('posters').updateOne({_id:posterAction[1]},{$set:{'value.active':false}});return json(res,200,{disabled:true});}
    if(url.pathname==='/api/posters'&&req.method==='GET'){const u=await accounts.authenticate(req);if(!u)return json(res,401,{error:'Sign in required'});return json(res,200,await community.activePosters(u));}
    const posterView=/^\/api\/posters\/([a-f0-9-]{36})\/(seen|image|dismiss)$/.exec(url.pathname);
    if(posterView){const u=await accounts.authenticate(req);if(!u)return json(res,401,{error:'Sign in required'});const row=store?await store.db.collection('posters').findOne({_id:posterView[1]}):null;if(!row||!row.value.active||Date.parse(row.value.expiresAt)<=Date.now())return json(res,404,{error:'Poster expired'});if(posterView[2]==='dismiss'&&req.method==='POST')return json(res,200,await community.dismissPoster(u,posterView[1]));if(row.value.startsAt&&Date.parse(row.value.startsAt)>Date.now())return json(res,404,{error:'Poster is not active yet'});if(posterView[2]==='seen'&&req.method==='POST')return json(res,200,await community.seenPoster(u,posterView[1]));if(posterView[2]==='image'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private,no-store'});return res.end(await fs.readFile(path.join(root,'home-posters',posterView[1]+'.jpg')));}}
    if(url.pathname==='/api/referrals'&&req.method==='POST'){const u=await accounts.authenticate(req);if(!u)return json(res,401,{error:'Sign in required'});return json(res,200,await community.referral(u));}
    if(url.pathname==='/api/admin/referrals'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      if(req.method==='GET')return json(res,200,{settings:await community.referralSettings(),...await community.referralReport(url)});
      if(req.method==='POST')return json(res,200,await community.setReferralSettings(await input(req)));
    }
    const referralLink=/^\/r\/(Z[A-F0-9]{9})$/.exec(url.pathname),refDownload=/^\/api\/referrals\/(Z[A-F0-9]{9})\/download$/.exec(url.pathname);
    if((referralLink||refDownload)&&req.method==='GET'){const code=(referralLink||refDownload)[1];await community.traffic(code,referralLink?'visits':'downloads');res.writeHead(302,{Location:referralLink?'/app/?ref='+code:'/downloads/ZONR.apk','Cache-Control':'no-store'});return res.end();}
    const customerRating=/^\/api\/host\/bookings\/([a-f0-9-]{36})\/customer-rating$/.exec(url.pathname);
    if(customerRating&&req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});const initial=await readBooking(customerRating[1]);const h=initial?await readHost(initial.spaceId):null;if(!h||h.ownerId!==user.id)return json(res,404,{error:'Booking not found'});
      return await withSpaceLock(h.id,async()=>{const b=await readBooking(initial.id),d=await input(req);if(b.status!=='confirmed'||Date.parse(b.end)>Date.now()||b.customerId===user.id)return json(res,409,{error:'Rate a customer only after a completed stay'});if(b.customerRating)return json(res,409,{error:'This stay was already rated'});if(!Number.isInteger(d.rating)||d.rating<1||d.rating>5||typeof d.comment!=='string'||d.comment.trim().length<10||d.comment.length>500||/[<>\x00-\x1f]/.test(d.comment))return json(res,400,{error:'Choose 1–5 stars and feedback of 10–500 characters'});b.customerRating={rating:d.rating,comment:d.comment.trim(),createdAt:new Date().toISOString(),authorId:user.id};await saveBooking(b);return json(res,200,b.customerRating);});
    }
    if(url.pathname==='/api/admin/tax/receipt-logo'&&req.method==='POST'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const d=await input(req,1024*1024);let logo=null;
      if(d.clear!==true){const [bytes]=await image(d.image);const png=await require('sharp')(bytes).resize(192,192,{fit:'inside',withoutEnlargement:true}).png().toBuffer();logo='data:image/png;base64,'+png.toString('base64');}
      const config={...await featureSettings('tax',taxPolicy.defaults),receiptLogo:logo,updatedAt:new Date().toISOString()};
      await saveFeatureSettings('tax',config,req.adminId||'local-admin');return json(res,200,{receiptLogo:logo});
    }
    if(url.pathname==='/api/admin/tax'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const registrationVerified=process.env.ZONR_GST_REGISTRATION_VERIFIED==='true';
      if(req.method==='GET')return json(res,200,{config:await featureSettings('tax',taxPolicy.defaults),registrationVerified,collectionReady:false,notice:'Wildarion Technologies is not registered in the supplied business information. GST is not collected. Activation also requires verified service classification, place-of-supply collection and payout/accounting approval.'});
      if(req.method==='POST'){
        const config=taxPolicy.validate(await input(req),{registrationVerified});
        config.receiptLogo=(await featureSettings('tax',taxPolicy.defaults)).receiptLogo||null;
        // Do not enable collection with incomplete verified business requirements.
        if(config.enabled)return json(res,409,{error:'Tax collection is gated until supplier registration, service treatment, place-of-supply collection and accounting are verified. Save a disabled draft instead.'});
        config.updatedAt=new Date().toISOString();await saveFeatureSettings('tax',config,req.adminId||'local-admin');return json(res,200,config);
      }
    }
    if(url.pathname==='/api/payment-receipts'&&req.method==='GET'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in to view your payment history'});
      const page=Number(url.searchParams.get('page')||1),filter=url.searchParams.get('status')||'all',bookingId=url.searchParams.get('bookingId');
      const statuses={all:null,pending:['creating','pending','review_required'],verified:['reconciled'],failed:['failed','expired','cancelled','not_verified'],refunded:['refunded']};
      if(!Number.isSafeInteger(page)||page<1||page>10000||!Object.hasOwn(statuses,filter)||bookingId&&!/^[a-f0-9-]{36}$/.test(bookingId))return json(res,400,{error:'Check payment history filters'});
      const limit=20;let rows;
      if(store){
        const match={'value.customerId':user.id};if(bookingId)match['value.id']=bookingId;
        rows=await store.db.collection('bookings').aggregate([
          {$match:match},{$project:{bookingId:'$value.id',reference:'$value.reference',spaceName:'$value.spaceName',createdAt:'$value.createdAt',start:'$value.start',allPayments:'$value.payments',charging:'$value.charging',payments:{$concatArrays:[{$ifNull:['$value.payments',[]]},{$cond:[{$ne:[{$ifNull:['$value.charging.payment',null]},null]},['$value.charging.payment'],[]]}]}}},
          {$unwind:'$payments'},{$match:{'payments.orderId':{$type:'string'},...(statuses[filter]?{'payments.status':{$in:statuses[filter]}}:{})}},{$sort:{'payments.createdAt':-1}},
          {$group:{_id:{bookingId:'$bookingId',orderId:'$payments.orderId'},row:{$first:'$$ROOT'}}},{$replaceRoot:{newRoot:'$row'}},{$sort:{'payments.createdAt':-1,'payments.orderId':1}},{$skip:(page-1)*limit},{$limit:limit+1}
        ]).toArray();rows=rows.map(r=>paymentHistory.row({id:r.bookingId,reference:r.reference,spaceName:r.spaceName,createdAt:r.createdAt,start:r.start,payments:r.allPayments,charging:r.charging},r.payments));
      }else rows=(await bookings({customerId:user.id})).filter(b=>!bookingId||b.id===bookingId).flatMap(paymentHistory.entries).filter(p=>!statuses[filter]||statuses[filter].includes(p.status)).sort((a,b)=>Number(b.createdAt)-Number(a.createdAt)||a.orderId.localeCompare(b.orderId)).slice((page-1)*limit,page*limit+1);
      return json(res,200,{page,hasMore:rows.length>limit,items:rows.slice(0,limit)});
    }
    const adminReceipt=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/receipt$/.exec(url.pathname);
    if(adminReceipt&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const b=await readBooking(adminReceipt[1]);if(!b)return json(res,404,{error:'Booking not found'});
      const id=url.searchParams.get('orderId');const paid=[...(b.payments||[]),...(b.charging?.payment?[b.charging.payment]:[])].find(p=>p.orderId===id&&['reconciled','refunded'].includes(p.status));
      if(!paid)return json(res,409,{error:'No verified receipt for this transaction'});
      const receipt=b.receipts?.[id]||taxPolicy.receipt(b,paid.status==='refunded'?{...paid,status:'reconciled'}:paid,await featureSettings('tax',taxPolicy.defaults));
      if(store)await store.db.collection('audit').insertOne({actorId:req.adminId||null,action:'view-payment-receipt',bookingId:b.id,at:new Date()});
      return json(res,200,{...receipt,...transactionReferences(b,paid),receiptLogo:receipt.supplier?.logo||((await featureSettings('tax',taxPolicy.defaults)).receiptLogo)||null,transactionStatus:paid.status,refund:paid.refund?{status:paid.refund.status,amountPaise:paid.refund.amountPaise??null}:null});
    }
    const receiptRoute=/^\/api\/bookings\/([a-f0-9-]{36})\/receipt$/.exec(url.pathname);
    if(receiptRoute&&req.method==='GET'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const initial=await readBooking(receiptRoute[1]);if(!initial||initial.customerId!==user.id)return json(res,404,{error:'Booking not found'});
      return withSpaceLock(initial.spaceId,async()=>{
        const b=await readBooking(initial.id);if(b.customerId!==user.id)return json(res,404,{error:'Booking not found'});
        const requestedOrder=url.searchParams.get('orderId');
        const paid=[...(b.payments||[]),...(b.charging?.payment?[b.charging.payment]:[])].find(p=>['reconciled','refunded'].includes(p.status)&&(!requestedOrder||p.orderId===requestedOrder));if(!paid)return json(res,409,{error:'Receipt is available after payment verification'});
        b.receipts||={};if(!b.receipts[paid.orderId]){b.receipts[paid.orderId]=taxPolicy.receipt(b,paid.status==='refunded'?{...paid,status:'reconciled'}:paid,await featureSettings('tax',taxPolicy.defaults));await saveBooking(b);}
        return json(res,200,{...b.receipts[paid.orderId],...transactionReferences(b,paid),receiptLogo:b.receipts[paid.orderId].supplier?.logo||((await featureSettings('tax',taxPolicy.defaults)).receiptLogo)||null,transactionStatus:paid.status,refund:paid.refund?{status:paid.refund.status,amountPaise:paid.refund.amountPaise??null,at:paid.refund.at??null}:null});
      });
    }
    if(url.pathname==='/api/admin/assistant'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      if(req.method==='GET')return json(res,200,{config:await featureSettings('assistant',smartParking.defaultConfig),stats:store?(await store.db.collection('program_settings').findOne({_id:'assistant-stats'}))?.value||{}:{},engine:'structured-English',providerConfigured:false});
      if(req.method==='POST'){const config={...smartParking.validateConfig(await input(req)),updatedAt:new Date().toISOString()};await saveFeatureSettings('assistant',config,req.adminId||'local-admin');return json(res,200,config);}
    }
    if(url.pathname==='/api/assistant/search'&&req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in to use your parking assistant'});
      const config=await featureSettings('assistant',smartParking.defaultConfig);if(!config.enabled)return json(res,503,{error:'The parking assistant is disabled. Browse Search instead.'});
      const bucket=Math.floor(Date.now()/60000),key='assistant:'+user.id;
      let allowed;
      if(store)allowed=(await store.rateLimit(key,config.requestsPerMinute,60000)).allowed;
      else{for(const [id,row] of assistantLocalLimits)if(row.bucket!==bucket)assistantLocalLimits.delete(id);if(!assistantLocalLimits.has(key)&&assistantLocalLimits.size>=5000)return json(res,503,{error:'Assistant busy. Please retry shortly.'});const row=assistantLocalLimits.get(key)||{bucket,count:0};row.count++;assistantLocalLimits.set(key,row);allowed=row.count<=config.requestsPerMinute;}
      if(!allowed)return json(res,429,{error:'Assistant limit reached. Please try again in a minute.'});
      try {
      const data=await input(req,8192),criteria=smartParking.parse(data.text);
      if(store)await store.db.collection('program_settings').updateOne({_id:'assistant-stats'},{$inc:{'value.requests':1},$set:{'value.lastRequestAt':new Date()}},{upsert:true});
      const reply=(message,extra={})=>json(res,200,{engine:'structured-English',message,criteria,...extra});
      if(criteria.clarification)return reply(criteria.clarification);
      const allowedCriteria=config.criteria||smartParking.defaultConfig.criteria;
      for(const [key,present] of Object.entries({location:!!criteria.location,budget:criteria.maxPrice!=null,distance:criteria.radiusKm!=null,covered:criteria.covered,cctv:criteria.cctv,gated:criteria.gated,rating:criteria.rating>0,charging:criteria.charging}))if(present&&!allowedCriteria.includes(key))return reply('The '+key+' search criterion is disabled. Adjust your request or use Search.');
      if(criteria.compare&&!config.capabilities.includes('compare'))return reply('Comparison is disabled in assistant settings.');
      if(!config.capabilities.includes(criteria.intent==='vehicle'?'history':criteria.intent))return reply('This assistant capability is disabled. Use the existing app screens.');
      if(criteria.intent==='history'||criteria.intent==='vehicle')return reply(criteria.intent==='vehicle'?'Open Find My Vehicle on your active booking. Saved GPS and bay details stay private to your account.':'Open Bookings to view your current and recent parking. Use Book again to check fresh prices and availability.',{destination:'bookings'});
      if(criteria.intent==='help')return reply('Parking and platform charges are shown before payment; metered EV charging is separate. Pay the exact amount and request bank review. Customer cancellation after verified payment is subject to the displayed 50% refund policy and statutory exceptions. Extensions are available only when the booking screen offers them; the assistant cannot perform financial actions.');
      if(criteria.vehicle&&!config.vehicles.includes(criteria.vehicle))return reply('This vehicle category is disabled in assistant search.');
      const lat=data.latitude,lng=data.longitude,hasLocation=Number.isFinite(lat)&&Number.isFinite(lng)&&inIndia(lat,lng);
      const personalPlace=criteria.location&&/\b(my|current|me|here|destination|selected)\b/.test(criteria.location);
      if(criteria.location&&/^(?:(?:my|a|the|our|your)\s+)?(?:college|office|hospital|mall|destination)$/.test(criteria.location))return reply('Choose the exact landmark or its entrance on the map first. I cannot infer the location of your college, office, hospital or mall.');
      if(personalPlace&&hasLocation&&criteria.radiusKm==null)criteria.radiusKm=10;
      if((personalPlace||criteria.radiusKm!=null)&&!hasLocation)return reply('Choose the place in the location selector, or allow location and try again. I cannot infer your office, college or current position.');
      if((criteria.compare||/\b(closest|nearest|nearby)\b/i.test(data.text))&&!hasLocation)return reply('Choose a location before comparing the cheapest and closest options.');
      const now=Date.now(),start=Math.ceil((now+120000)/60000)*60000,end=start+criteria.hours*3600000;
      const candidates=await hosts({status:'published'}),rows=await bookings({activeStart:start,activeEnd:end});
      const bySpace=new Map();for(const row of rows){if(!bySpace.has(row.spaceId))bySpace.set(row.spaceId,[]);bySpace.get(row.spaceId).push(row);}
      const chargingNow=store?await store.records('bookings',{'value.spaceId':{$in:candidates.map(h=>h.id)},'value.charging.status':'active'}):(await bookings()).filter(b=>b.charging?.status==='active');
      const reviews=await bookings({reviewsOnly:true});
      const results=candidates.flatMap(h=>{
        const rate=(h.vehicleRates?.[criteria.vehicle]||h.rates||{})[criteria.unit];
        if(!h.entrance||criteria.vehicle&&!capabilities.vehicleTypes(h).includes(criteria.vehicle)||criteria.covered&&!h.covered||criteria.cctv&&h.cctv!=='yes'||criteria.gated&&h.gated!==true||!Number.isFinite(rate)||criteria.maxPrice!=null&&rate>criteria.maxPrice)return [];
        const p=publicSpace(h,reviews,chargingNow);if(criteria.charging&&!p.chargers?.some(c=>(!criteria.vehicle||c.vehicleType===criteria.vehicle||c.vehicleType==='both')&&c.availablePorts>0))return [];
        if(criteria.rating&&(p.averageRating||0)<criteria.rating)return [];
        if(criteria.location&&!personalPlace&&!`${h.title} ${h.address}`.toLowerCase().includes(criteria.location))return [];
        const distanceKm=hasLocation?smartParking.distance(lat,lng,h.entrance.latitude,h.entrance.longitude):null;
        if(criteria.radiusKm!=null&&distanceKm>criteria.radiusKm)return [];
        const remaining=withinOpeningHours(h.hours,start,end)===false?0:remainingCapacity(bySpace.get(h.id)||[],h.id,start,end,h.capacity);if(remaining<=0)return [];
        return [{...p,distanceKm,selectedRate:rate,availability:{remaining,capacity:h.capacity,checkedAt:new Date(now).toISOString(),start:new Date(start).toISOString(),end:new Date(end).toISOString()},reason:`${criteria.vehicle||'Compatible vehicle'} · ${criteria.unit} rate · capacity checked for ${criteria.hours} hour(s)`}];
      });
      results.sort((a,b)=>criteria.sort==='price'?a.selectedRate-b.selectedRate:(a.distanceKm??Infinity)-(b.distanceKm??Infinity));
      let selected=results.slice(0,config.maxResults);
      if(criteria.compare&&results.length){const cheapest=[...results].sort((a,b)=>a.selectedRate-b.selectedRate)[0],closest=[...results].sort((a,b)=>a.distanceKm-b.distanceKm)[0];selected=[{...cheapest,reason:'Lowest price among matching listings · '+cheapest.reason},...(closest.id===cheapest.id?[]:[{...closest,reason:'Closest straight-line match · '+closest.reason}])];}
      return reply(results.length?'Matching published listings. Availability is a booking estimate; prices and vehicle eligibility are rechecked before a request.':'No exact match. Try a wider distance, another time or fewer amenities.',{results:selected.slice(0,config.maxResults),total:results.length});
      } catch(error) {
        if(store)await store.db.collection('program_settings').updateOne({_id:'assistant-stats'},{$inc:{'value.errors':1},$set:{'value.lastErrorAt':new Date(),'value.lastErrorCode':error.status>=400&&error.status<500?'INVALID_REQUEST':'DEPENDENCY_ERROR'}},{upsert:true}).catch(()=>{});
        throw error;
      }
    }
    const savedVehicleLocation=/^\/api\/bookings\/([a-f0-9-]{36})\/vehicle-location$/.exec(url.pathname);
    if(savedVehicleLocation){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const initial=await readBooking(savedVehicleLocation[1]);if(!initial||initial.customerId!==user.id)return json(res,404,{error:'Booking not found'});
      if(req.method==='GET'){
        if(initial.status!=='confirmed'||!arrivals.paid(initial)||!initial.arrival?.at||Date.parse(initial.end)<=Date.now())return json(res,409,{error:'Find My Vehicle opens after the host confirms QR arrival for an active verified booking'});
        return json(res,200,initial.vehicleLocation||null);
      }
      if(req.method==='POST')return withSpaceLock(initial.spaceId,async()=>{
        const b=await readBooking(initial.id);if(b.customerId!==user.id)return json(res,404,{error:'Booking not found'});
        const d=await input(req,4*1024*1024);
        if(d.clear===true){delete b.vehicleLocation;await saveBooking(b);return json(res,200,null);}
        if(b.status!=='confirmed'||!arrivals.access(b)||!b.arrival?.at||Date.parse(b.end)<=Date.now())return json(res,409,{error:'Save vehicle details only after host-confirmed QR arrival for a current verified booking'});
        const location=smartParking.vehicleLocation(d);
        if(d.photo){const [photo]=await image(d.photo);location.photo=photo.toString('base64');}
        else if(b.vehicleLocation?.photo&&!d.removePhoto)location.photo=b.vehicleLocation.photo;
        b.vehicleLocation=location;await saveBooking(b);return json(res,200,b.vehicleLocation);
      });
    }
    if(url.pathname.startsWith('/api/admin/promotions')||url.pathname==='/api/admin/coupons'||url.pathname==='/api/admin/recipients'||/^\/api\/admin\/coupons\//.test(url.pathname)){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      if(url.pathname==='/api/admin/recipients'&&req.method==='GET')return json(res,200,await promotions.users(url.searchParams.get('q')||''));
      if(url.pathname==='/api/admin/coupons'&&req.method==='GET')return json(res,200,await promotions.rows('coupons'));
      if(url.pathname==='/api/admin/coupons'&&req.method==='POST')return json(res,201,await promotions.createCoupon(await input(req),req.adminId||'local-admin'));
      const disable=/^\/api\/admin\/coupons\/([-A-Z0-9]{3,30})\/disable$/.exec(url.pathname);
      if(disable&&req.method==='POST')return json(res,200,await promotions.disableCoupon(disable[1]));
      if(url.pathname==='/api/admin/promotions'&&req.method==='GET')return json(res,200,await promotions.rows('campaigns'));
      if(url.pathname==='/api/admin/promotions'&&req.method==='POST'){
        const data=await input(req,7*1024*1024);let poster;
        if(data.poster){const [bytes]=await image(data.poster);poster=bytes;}
        return json(res,201,await promotions.createCampaign(data,req.adminId||'local-admin',poster));
      }
      const preview=/^\/api\/admin\/promotions\/([a-f0-9-]{36})\/poster$/.exec(url.pathname);
      if(preview&&req.method==='GET'){
        const row=store?await promotions.campaign(preview[1]):null;
        if(!row?.hasPoster)return json(res,404,{error:'Poster not found'});
        res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private, no-store'});return res.end(await fs.readFile(path.join(root,'campaign-posters',row.id+'.jpg')));
      }
      const send=/^\/api\/admin\/promotions\/([a-f0-9-]{36})\/send$/.exec(url.pathname);
      if(send&&req.method==='POST')return json(res,200,await promotions.send(send[1]));
      return json(res,404,{error:'Not found'});
    }
    const poster=/^\/api\/promotions\/([a-f0-9-]{36})\/poster$/.exec(url.pathname);
    if(poster&&req.method==='GET'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const row=store?await promotions.campaign(poster[1]):null;
      const notice=store?await store.db.collection('notifications').findOne({recipientId:user.id,resourceType:'promotion',resourceId:poster[1]}):null;
      if(!row?.hasPoster||!notice)return json(res,404,{error:'Poster not found'});
      res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private, no-store'});return res.end(await fs.readFile(path.join(root,'campaign-posters',poster[1]+'.jpg')));
    }
    if(url.pathname==='/api/coupons/quote'&&req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const data=await input(req),space=await readHost(data.spaceId),window=validWindow(data.start,data.end);
      if(!space||space.status!=='published'||!window)return json(res,400,{error:'Choose a published space and valid booking times'});
      const quote=pricing.quote(space,window,data.billingUnit,data.vehicleKind);if(!quote)return json(res,400,{error:'Invalid parking plan'});
      return json(res,200,await promotions.discount(data.couponCode,user,quote.total));
    }
    if(url.pathname.startsWith('/api/notifications')){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      if(url.pathname==='/api/notifications'&&req.method==='GET')return json(res,200,await notifications.list(user,{history:url.searchParams.get('history')==='true',page:Number(url.searchParams.get('page')||1)}));
      if(url.pathname==='/api/notifications/device'&&req.method==='POST')return json(res,200,await notifications.register(user,req,await input(req,6000)));
      if(url.pathname==='/api/notifications/unregister'&&req.method==='POST'){await notifications.unregister(user,await input(req));return json(res,200,{removed:true});}
      const seen=/^\/api\/notifications\/([a-f0-9]{64})\/read$/.exec(url.pathname);
      if(seen&&req.method==='POST'){await notifications.markRead(user,seen[1]);return json(res,200,{read:true});}
      return json(res,404,{error:'Not found'});
    }
    if(url.pathname==='/api/host/bookings'&&req.method==='GET'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const places=await hosts({ownerId:user.id});const rows=store?await store.records('bookings',{'value.spaceId':{$in:places.map(h=>h.id)},...(url.searchParams.get('pending')==='true'?{'value.status':'pending','value.start':{$gt:new Date().toISOString()}}:{})}):(await bookings()).filter(b=>places.some(h=>h.id===b.spaceId)&&(url.searchParams.get('pending')!=='true'||b.status==='pending'&&Date.parse(b.start)>Date.now()));
      return json(res,200,await Promise.all(rows.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(hostBookingView)));
    }
    const fastDecision=/^\/api\/host\/bookings\/([a-f0-9-]{36})\/decision$/.exec(url.pathname);
    if(fastDecision&&req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const b=await readBooking(fastDecision[1]);const h=b?await readHost(b.spaceId):null;if(!h||h.ownerId!==user.id)return json(res,404,{error:'Booking not found'});
      return withSpaceLock(h.id,async()=>{
        const record=await readBooking(b.id);const data=await input(req);
        if(!['confirmed','declined'].includes(data.status))return json(res,400,{error:'Invalid decision'});
        if(record.status===data.status)return json(res,200,await hostBookingView(record));
        if(record.status!=='pending'||Date.parse(record.start)<=Date.now())return json(res,409,{error:'This booking can no longer be decided. Refresh your inbox.'});
        record.status=data.status;record.decidedAt=new Date().toISOString();await saveBooking(record);await notifications.enqueue(record,h);
        return json(res,200,await hostBookingView(record));
      });
    }
    if(url.pathname==='/api/admin/system'&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      return json(res,200,await telemetry.status());
    }
    if(url.pathname==='/api/admin/metrics'&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      return json(res,200,{requests:runtimeMetrics.requests,clientErrors:runtimeMetrics.clientErrors,
        serverErrors:runtimeMetrics.serverErrors,uptimeSeconds:Math.floor((Date.now()-runtimeMetrics.startedAt)/1000),
        averageLatencyMs:runtimeMetrics.requests?Math.round(runtimeMetrics.totalLatencyMs/runtimeMetrics.requests):0,
        storage:store?'mongodb':'development-files',admission:admission.stats(),uploads:uploadAdmission.stats()});
    }
    if(['/admin.js','/admin.css'].includes(url.pathname)&&req.method==='GET') {
      res.writeHead(200,{'Content-Type':url.pathname.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8'});
      return res.end(await disk.readFile(path.join(__dirname,url.pathname.slice(1))));
    }
    if(production && url.pathname.startsWith('/api/accounts/claim-'))return json(res,404,{error:'Not found'});
    if (url.pathname === '/admin' && req.method === 'GET') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      return res.end(await disk.readFile(path.join(__dirname,'admin.html')));
    }
    if (url.pathname === '/api/accounts/register' && req.method === 'POST') {
      const data=await input(req);
      if(data.acceptPolicies!==true)return json(res,400,{error:'Accept the Terms and conditions and Privacy policy to create an account'});
      const result=await accounts.register({...data,policyConsent:{version:'2026-10-26',acceptedAt:new Date().toISOString()}});
      return json(res,result.status||201,result);
    }
    if(url.pathname==='/api/payments/youpi/webhook'&&req.method==='POST') {
      return json(res,200,await payments.webhook(await readWebhook(req),req.headers));
    }
    if(url.pathname==='/api/admin/payments'&&req.method==='GET') {
      if(!await isAdmin(req))return json(res,403,{error:'Admin access required'});
      const from=(await featureSettings('admin-reporting-period',{})).startsAt||null;
      return json(res,200,(await bookings()).flatMap(b=>[...(b.payments||[]),...(b.charging?.payment?[b.charging.payment]:[])].map(p=>({...transactionReferences(b,p),kind:p.kind||'parking',id:b.id,reference:bookingReference(b),entry:{issued:!!b.entryPass,eligible:arrivals.valid(b),validFrom:new Date(arrivals.window(b).from).toISOString(),validUntil:Number.isFinite(arrivals.window(b).until)?new Date(arrivals.window(b).until).toISOString():null,customerName:b.customerName||'Parking customer',vehicle:b.vehicle,arrivedAt:b.arrival?.at||null},orderId:p.orderId,receiverUpi:p.receiverUpi||null,payeeName:p.payeeName||null,upiReference:p.upiReference||'',name:b.spaceName,status:p.status,bookingStatus:b.status,amountPaise:p.amountPaise,baseAmountPaise:p.baseAmountPaise??p.amountPaise,platformFeePaise:p.platformFeePaise??0,reportedAt:p.reportedAt||null,utr:p.utr||'',extraReferences:p.extraReferences||[],refundReviewRequired:payments.view(b).refundReviewRequired,createdAt:new Date(p.createdAt).toISOString(),reconciliation:p.reconciliation||null,referenceAudit:p.referenceAudit||null,manualReview:p.manualReview||null,refund:p.refund||null}))).filter(p=>!from||p.createdAt>=from||['pending','creating','review_required','not_verified'].includes(p.status)||p.refund?.status==='requested'||p.refundReviewRequired||p.status==='reconciled'&&(!p.utr||p.reconciliation?.method==='admin_attestation'&&!p.referenceAudit)).sort((a,b)=>(Number(b.reportedAt)||Date.parse(b.reportedAt||b.createdAt))-(Number(a.reportedAt)||Date.parse(a.reportedAt||a.createdAt))||String(b.orderId).localeCompare(String(a.orderId))));
    }
    const refundPayment=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/payment\/refund\/(request|record)$/.exec(url.pathname);
    if(refundPayment&&req.method==='POST'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});return json(res,200,await payments.refund(refundPayment[1],await input(req,2048),req.adminId||'local-development-admin',refundPayment[2]==='record'));}
    const bankReference=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/payment\/reference$/.exec(url.pathname);
    if(bankReference&&req.method==='POST'){if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});return json(res,200,await payments.bankReference(bankReference[1],await input(req,2048),req.adminId||'local-development-admin'));}
    const reconcilePayment=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/payment\/(reconcile|accept)$/.exec(url.pathname);
    if(reconcilePayment&&req.method==='POST') {
      if(!await isAdmin(req))return json(res,403,{error:'Admin access required'});
      const result=await payments.reconcile(reconcilePayment[1],await input(req,2048),req.adminId||'local-development-admin',{oneClick:reconcilePayment[2]==='accept'});
      // Bank verification is durable independently of entry eligibility. A valid
      // confirmed parking booking receives its persistent pass immediately.
      const booking=await readBooking(reconcilePayment[1]);
      if(arrivals.valid(booking)){
        try{await arrivals.pass(booking.id,{id:booking.customerId});}
        catch(error){if(error.status!==409)throw error;} // Concurrent cancellation/expiry cannot undo a saved bank decision.
      }
      return json(res,200,result);
    }
    const cashBooking=/^\/api\/(host\/)?bookings\/([a-f0-9-]{36})\/(cash|time-change)$/.exec(url.pathname);
    if(cashBooking&&req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const host=!!cashBooking[1],id=cashBooking[2],data=await input(req,2048);
      const b=cashBooking[3]==='cash'?(host?await cashChanges.collected(id,user):await cashChanges.select(id,user)):(host?await cashChanges.decideChange(id,user,data):await cashChanges.requestChange(id,user,data));
      return json(res,200,host?await hostBookingView(b):await bookingView(b));
    }
    if(url.pathname==='/api/host/cash'&&['GET','POST'].includes(req.method)){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      if(req.method==='POST')return json(res,200,await cashChanges.report(user.id,await input(req,512)));
      const {_unreported,...summary}=await cashChanges.summary(user.id,Number(url.searchParams.get('page')||1));return json(res,200,summary);
    }
    const cashReview=/^\/api\/admin\/cash\/([a-f0-9-]{36})(?:\/([a-f0-9-]{36}))?$/.exec(url.pathname);
    if(cashReview&&['GET','POST'].includes(req.method)){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      if(req.method==='POST'&&cashReview[2])return json(res,200,await cashChanges.review(cashReview[1],cashReview[2],await input(req,2048),req.adminId));
      if(req.method!=='GET')return json(res,400,{error:'Select a settlement report'});
      const {_unreported,...summary}=await cashChanges.summary(cashReview[1],Number(url.searchParams.get('page')||1));return json(res,200,summary);
    }
    if(url.pathname==='/api/admin/earnings'&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const page=Number(url.searchParams.get('page')||1);if(!Number.isSafeInteger(page)||page<1||page>10000)return json(res,400,{error:'Invalid page'});
      const current=(await hosts()).map(h=>h.ownerId).filter(Boolean),past=store?await store.db.collection('bookings').distinct('value.cash.ownerId',{'value.cash.ownerId':{$exists:true}}):(await bookings()).map(b=>b.cash?.ownerId).filter(Boolean),ids=[...new Set([...current,...past])].sort();
      return json(res,200,{page,total:ids.length,items:await Promise.all(ids.slice((page-1)*25,page*25).map(async id=>({id,host:await operations.customer(id)})))});
    }
    if(url.pathname==='/api/admin/cash'&&req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const page=Number(url.searchParams.get('page')||1);if(!Number.isSafeInteger(page)||page<1||page>10000)return json(res,400,{error:'Invalid page'});
      const ids=store?await store.db.collection('bookings').distinct('value.cash.ownerId',{'value.cash.ownerId':{$exists:true}}):[...new Set((await bookings()).map(b=>b.cash?.ownerId).filter(Boolean))];
      return json(res,200,{page,total:ids.length,items:await Promise.all(ids.sort().slice((page-1)*25,page*25).map(async id=>({id,host:await operations.customer(id)})))});
    }
    const paymentReport=/^\/api\/bookings\/([a-f0-9-]{36})\/payment\/report$/.exec(url.pathname);
    if(paymentReport&&req.method==='POST'){const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});return json(res,200,await payments.reportManual(paymentReport[1],user.id,await input(req,2048)));}
    const bookingPayment=/^\/api\/bookings\/([a-f0-9-]{36})\/payment$/.exec(url.pathname);
    if(bookingPayment&&['GET','POST'].includes(req.method)) {
      const customer=await accounts.authenticate(req);
      if(!customer)return json(res,401,{error:'Sign in required'});
      const result=req.method==='POST'?await payments.create(bookingPayment[1],customer.id):await payments.refresh(bookingPayment[1],customer.id);
      return json(res,200,result);
    }
    if (url.pathname === '/api/accounts/login' && req.method === 'POST') {
      const result=await accounts.login(await input(req));
      return json(res,result.status||200,result);
    }
    if(url.pathname==='/api/accounts/methods' && req.method==='GET') return json(res,200,identity.publicConfig());
    if(req.method==='POST' && ['/api/accounts/challenge','/api/accounts/social','/api/accounts/phone-code','/api/accounts/phone-verify'].includes(url.pathname)) {
      const data=await input(req,14000);
      const action=url.pathname.split('/').pop();
      const result=action==='challenge'?await identity.challenge(data):action==='social'?await identity.social(data):action==='phone-code'?await identity.sendPhone(data):await identity.checkPhone(data);
      return json(res,action==='phone-code'?202:200,result);
    }
    if (['/api/accounts/forgot-password','/api/accounts/reset-password'].includes(url.pathname) && req.method === 'POST') {
      if(!allowRecovery(req))return json(res,429,{error:'Too many recovery attempts. Try again in 15 minutes.'});
      const data=await input(req,2048);
      if(!data || typeof data!=='object' || Array.isArray(data))return json(res,400,{error:'Invalid request'});
      const result=url.pathname.endsWith('/forgot-password')
        ? await accounts.requestReset(data) : await accounts.resetPassword(data);
      return json(res,result.status||200,result);
    }
    if (url.pathname === '/api/accounts/me' && req.method === 'GET') {
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      return json(res,200,accounts.publicAccount(user));
    }
    if(url.pathname==='/api/accounts/profile' && req.method==='GET'){
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      return json(res,200,profileView(user));
    }
    if(url.pathname==='/api/accounts/profile' && req.method==='POST'){
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      const data=await input(req);
      if(Object.keys(data).some(k=>!['name','phone','savedSpaces','hostDraft','notificationsEnabled','marketingEnabled','referralCode'].includes(k)))return json(res,400,{error:'Unknown profile field'});
      if(data.name!==undefined && (!text(data.name,120)||!data.name.trim()) ||
         data.phone!==undefined && (!text(data.phone,30)||data.phone && !/^\+?[\d ()-]{7,30}$/.test(data.phone)) ||
         data.notificationsEnabled!==undefined && typeof data.notificationsEnabled!=='boolean' ||
         data.marketingEnabled!==undefined && typeof data.marketingEnabled!=='boolean' ||
         data.savedSpaces!==undefined && (!Array.isArray(data.savedSpaces)||data.savedSpaces.length>200||data.savedSpaces.some(id=>typeof id!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(id))))return json(res,400,{error:'Check profile details'});
      if(data.hostDraft!==undefined && (!data.hostDraft || Array.isArray(data.hostDraft) || typeof data.hostDraft!=='object' || Object.keys(data.hostDraft).some(k=>!['name','phone','location','hours','capacity','price','authority','rates','title','latitude','longitude','capabilities'].includes(k)) || Object.entries(data.hostDraft).some(([k,v])=>!text(v,k==='capabilities'?8000:300))))return json(res,400,{error:'Check host draft fields'});
      if(data.hostDraft?.capabilities!==undefined){try{const c=JSON.parse(data.hostDraft.capabilities);if(typeof c.ev!=='boolean'||typeof c.covered!=='boolean')throw Error();capabilities.validate({...c,capacity:Number(data.hostDraft.capacity)});}catch{return json(res,400,{error:'Check the vehicle and charger draft details'});}}
      if(data.hostDraft?.rates!==undefined) {
        let rates;try{rates=pricing.validateRates(JSON.parse(data.hostDraft.rates));}catch(_){rates=null;}
        if(!rates)return json(res,400,{error:'Check draft parking plans and prices'});
      }
      return await accounts.locked(user.email,async()=>{
        const current=await accounts.read(user.email);
        if(!current)return json(res,401,{error:'Sign in required'});
        if(data.referralCode!==undefined&&data.referralCode!==''){const referrer=await community.attribute(current,data.referralCode);if(!current.referredBy)current.referredAt=new Date().toISOString();current.referredBy=referrer;}
        current.profile ||= {};
        if(data.name!==undefined)current.profile.name=data.name.trim();
        if(data.phone!==undefined)current.profile.phone=data.phone.trim();
        if(data.savedSpaces!==undefined)current.savedSpaces=[...new Set(data.savedSpaces)];
        if(data.hostDraft!==undefined)current.hostDraft=data.hostDraft;
        if(data.notificationsEnabled!==undefined)current.notificationsEnabled=data.notificationsEnabled;
        if(data.marketingEnabled!==undefined)current.marketingEnabled=data.marketingEnabled;
        await accounts.writeJson(accounts.file(current.email),current);
        return json(res,200,profileView(current));
      });
    }
    // Release metadata is published with the verified build34 Android artifact.
    if(url.pathname==='/api/app/version' && req.method==='GET')return json(res,200,{"version":"1.0.0","build":37,"features":["ev-port-reservations-v1","owner-availability-v1","cash-weekly-settlements-v1","booking-time-change-v1"],"notes":"Cash checkout and weekly host service-cost settlements; Host-approved booking time changes; Clock opening-hours picker; Compact host cards; Fresh admin reporting without deletion","releaseUrl":publicOrigin()+'/app/',"androidUrl":publicOrigin()+'/downloads/ZONR.apk'});
    if(url.pathname==='/api/support/chat' && req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const data=await input(req,12*1024);
      if(!text(data.message,2000)||!data.message.trim()||typeof data.requestId!=='string'||!/^[a-f0-9]{32}$/.test(data.requestId)||data.ticketId!==undefined&& !/^[a-f0-9-]{36}$/.test(data.ticketId))return json(res,400,{error:'Enter a message of up to 2,000 characters and a valid request ID'});
      return await accounts.locked(user.email,async()=>{
        const rows=await supportRows(user.id),prior=rows.find(r=>r.ownerId===user.id&&(r.chat||[]).some(m=>m.requestId===data.requestId));
        if(prior){const m=prior.chat.find(m=>m.requestId===data.requestId);if(m.text!==data.message.trim())return json(res,409,{error:'This request ID was already used for a different message'});return json(res,200,{ticket: {...prior,ticketNumber:supportAssistant.ticketNumber(prior)},answer:prior.chat[prior.chat.indexOf(m)+1].text});}
        let record=data.ticketId?rows.find(r=>r.ownerId===user.id&&r.id===data.ticketId):null;
        if(data.ticketId&&!record)return json(res,404,{error:'Support request not found'});
        if(record?.status==='resolved')return json(res,409,{error:'This ticket is resolved. Start a new chat request.'});
        if((record?.chat?.length||0)>=80)return json(res,409,{error:'This conversation is full. Start a new request.'});
        const recent=rows.filter(r=>r.ownerId===user.id&&Date.parse(r.createdAt)>Date.now()-3600000);
        if(!record&&recent.length>=5)return json(res,429,{error:'You can create five support requests per hour. Continue an existing open conversation.'});
        if(rows.flatMap(r=>r.chat||[]).filter(m=>m.role==='user'&&Date.parse(m.at)>Date.now()-60000).length>=15)return json(res,429,{error:'Please wait a minute before sending more messages.'});
        const now=new Date().toISOString(),category=supportAssistant.categoryFor(data.message,data.topic);
        const owned=supportAssistant.referenceIn(data.message)?(await bookings({customerId:user.id})).filter(b=>b.customerId===user.id).map(b=>({...b,reference:bookingReference(b)})):[];
        const guided=require(path.join(__dirname,'support-topics')).find(t=>t.question===data.message.trim().split('\n')[0]);
        const answer=guided?guided.answer+(supportAssistant.referenceIn(data.message)?' '+supportAssistant.answer(data.message,category,owned):''):supportAssistant.answer(data.message,category,owned);
        const isNew=!record;
        if(!record)record={id:crypto.randomUUID(),ownerId:user.id,email:user.email,category,message:data.message.trim(),status:'open',reply:'',createdAt:now,source:'chat',chat:[]};
        record.handoffRequired=record.handoffRequired||(guided?guided.handoff:category==='other'||category==='account');if(record.source!=='chat'){record.source='chat';record.chat=[{role:'user',text:record.message,at:record.createdAt},...(record.reply?[{role:'staff',text:record.reply,at:record.updatedAt||record.createdAt}]:[])];}record.chat||=[];record.chat.push({role:'user',text:data.message.trim(),at:now,requestId:data.requestId},{role:'assistant',text:answer,at:now});record.updatedAt=now;record.ticketNumber=supportAssistant.ticketNumber(record);
        await fs.writeFile(path.join(root,'support',record.id+'.json'),JSON.stringify(record),{mode:0o600});if(isNew)await notifications.resource('support',record,'submitted',data.requestId);
        return json(res,200,{ticket:record,answer});
      });
    }
    if(url.pathname==='/api/support' && ['GET','POST'].includes(req.method)){
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      if(req.method==='GET')return json(res,200,(await supportRows(user.id)).filter(r=>r.ownerId===user.id).map(r=>({...r,ticketNumber:supportAssistant.ticketNumber(r)})).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)));
      return await accounts.locked(user.email,async()=>{
      const data=await input(req);
      const rows=await supportRows(user.id);
      if(data.requestId!==undefined){if(typeof data.requestId!=='string'||!/^[a-f0-9]{32}$/.test(data.requestId))return json(res,400,{error:'Invalid request ID'});const prior=rows.find(r=>r.ownerId===user.id&&r.requestId===data.requestId);if(prior){if(prior.message!==data.message?.trim()||prior.category!==data.category)return json(res,409,{error:'Request ID already used'});return json(res,201,prior);}}
      if(rows.filter(r=>r.ownerId===user.id&&Date.parse(r.createdAt)>Date.now()-3600000).length>=5)return json(res,429,{error:'You can submit five support requests per hour.'});
      if(!['booking','payment','availability','cancellation','app','account','host','privacy','deletion','other'].includes(data.category)||!text(data.message,2000)||data.message.trim().length<10)return json(res,400,{error:'Choose a category and write 10–2000 characters'});
      const record={id:crypto.randomUUID(),ownerId:user.id,email:user.email,category:data.category,message:data.message.trim(),status:'open',reply:'',createdAt:new Date().toISOString()};
      if(data.requestId)record.requestId=data.requestId;record.ticketNumber=supportAssistant.ticketNumber(record);
      await fs.writeFile(path.join(root,'support',record.id+'.json'),JSON.stringify(record),{mode:0o600,flag:'wx'});
      await notifications.resource('support',record,'submitted');
      return json(res,201,record);
      });
    }
    if(url.pathname==='/api/admin/support' && req.method==='GET'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      return json(res,200,(await supportRows()).map(r=>({...r,ticketNumber:supportAssistant.ticketNumber(r)})).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)));
    }
    const supportReview=/^\/api\/admin\/support\/([a-f0-9-]{36})\/review$/.exec(url.pathname);
    if(supportReview&&req.method==='POST'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const initial=(await supportRows()).find(r=>r.id===supportReview[1]);
      if(!initial)return json(res,404,{error:'Support request not found'});
      const data=await input(req);
      return await accounts.locked(initial.email,async()=>{
      const record=(await supportRows(initial.ownerId)).find(r=>r.id===initial.id);
      if(!record)return json(res,404,{error:'Support request not found'});
      if(!['open','resolved'].includes(data.status)||!text(data.reply,2000))return json(res,400,{error:'Check support response'});
      record.status=data.status;record.reply=data.reply.trim();record.updatedAt=new Date().toISOString();
      if(record.source==='chat'){record.chat||=[];if(record.chat.at(-1)?.role!=='staff'||record.chat.at(-1)?.text!==record.reply)record.chat.push({role:'staff',text:record.reply,at:record.updatedAt});record.handoffRequired=false;}
      await fs.writeFile(path.join(root,'support',record.id+'.json'),JSON.stringify(record),{mode:0o600});
      await notifications.resource('support',record,'reply',record.updatedAt);
      return json(res,200,record);
      });
    }
    const ownerAvailability=/^\/api\/accounts\/host\/([a-f0-9-]{36})\/(availability|photo)$/.exec(url.pathname);
    if(ownerAvailability){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      if(ownerAvailability[2]==='photo' && req.method==='GET'){
        const h=await readHost(ownerAvailability[1]);if(!h||h.ownerId!==user.id)return json(res,404,{error:'Listing not found'});
        const file=(h.publicPhotoFiles||[h.publicPhotoFile]).filter(Boolean)[0]||(h.photoFiles||[h.photoFile]).filter(Boolean)[0];
        if(!file||path.basename(file)!==file)return json(res,404,{error:'Photo not found'});
        const bytes=await fs.readFile(path.join(hostRoot,h.id,file));res.writeHead(200,{'Content-Type':file.endsWith('.png')?'image/png':'image/jpeg','Cache-Control':'no-store'});return res.end(bytes);
      }
      if(ownerAvailability[2]==='availability' && req.method==='POST'){
        const d=await input(req);if(typeof d.active!=='boolean')return json(res,400,{error:'Choose active or inactive'});
        return withSpaceLock(ownerAvailability[1],async()=>{
          const h=await readHost(ownerAvailability[1]);if(!h||h.ownerId!==user.id)return json(res,404,{error:'Listing not found'});
          if(d.active && h.status==='published' || !d.active && h.status==='inactive')return json(res,200,hostSummary(h));
          if(d.active){
            if(h.status!=='inactive'||!h.ownerPausedAt||publicationProblems(h).length)return json(res,409,{error:'Only an owner-paused, approved and eligible listing can resume. Suspensions require team review.'});
            h.status='published';h.ownerResumedAt=new Date().toISOString();
          }else{
            if(h.status!=='published')return json(res,409,{error:'Only a published listing can be paused'});
            h.status='inactive';h.ownerPausedAt=new Date().toISOString();
          }
          const at=new Date().toISOString();h.adminChanges=[...(h.adminChanges||[]),{action:d.active?'owner_resumed':'owner_paused',actorId:user.id,at}];
          await fs.writeFile(path.join(hostRoot,h.id,'record.json'),JSON.stringify(h),{mode:0o600});
          return json(res,200,hostSummary(h));
        });
      }
    }
    if (url.pathname === '/api/accounts/host' && req.method === 'GET') {
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      const records=await hosts({ownerId:user.id});
      return json(res,200,records.filter(r=>r?.ownerId===user.id).map(hostSummary));
    }
    if (url.pathname === '/api/accounts/vehicles' && req.method === 'GET') {
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      const rows=store?await store.records('vehicles',{'value.ownerId':user.id}):await Promise.all((await fs.readdir(root,{withFileTypes:true})).filter(d=>d.isDirectory()).map(d=>read(d.name)));
      return json(res,200,rows.filter(r=>r?.ownerId===user.id)
        .sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(vehicleView));
    }
    if (url.pathname === '/api/accounts/claim-vehicle' && req.method === 'POST') {
      const owner=await accounts.authenticate(req);
      if(!owner)return json(res,401,{error:'Sign in required'});
      const data=await input(req);
      return withSpaceLock('vehicle:'+String(data.id),async()=>{
      const record=await read(data.id);
      if(!record)return json(res,404,{error:'Previous vehicle submission not found'});
      if(record.ownerId && record.ownerId!==owner.id) {
        return json(res,409,{error:'Vehicle belongs to another account'});
      }
      if(!same(record.tokenHash,hashToken(req.headers['x-verification-token']))) {
        return json(res,401,{error:'Previous submission token required'});
      }
      const plate=typeof data.plate==='string'?data.plate.trim().toUpperCase():'';
      if(!['Car','Motorcycle','SUV'].includes(data.vehicleType)||
         !/^[A-Z0-9 -]{4,20}$/.test(plate)) {
        return json(res,400,{error:'Enter vehicle type and number plate'});
      }
      if(!record.ownerId) {
        record.ownerId=owner.id;
        record.vehicleType=data.vehicleType;
        record.plate=plate;
        record.status='pending';
        record.reason='Updated details require admin review';
        delete record.tokenHash;
        await fs.writeFile(path.join(root,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
      await notifications.resource('vehicle',record,record.status,record.revisionNumber||0);
      }
      return json(res,200,vehicleView(record));
      });
    }
    if (url.pathname === '/api/accounts/logout' && req.method === 'POST') {
      if(!await accounts.logout(req))return json(res,401,{error:'Sign in required'});
      return json(res,200,{status:'signed_out'});
    }
    if (url.pathname === '/api/accounts/claim-bookings' && req.method === 'POST') {
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      const token=req.headers['x-verification-token'];
      if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))return json(res,400,{error:'Device token required'});
      let count=0;
      for(const candidate of await bookings()) {
        if(candidate.customerId||!same(candidate.customerHash,hashToken(token)))continue;
        await withSpaceLock(candidate.spaceId||'booking:'+candidate.id,async()=>{
          const booking=await readBooking(candidate.id);
          if(!booking||booking.customerId||!same(booking.customerHash,hashToken(token)))return;
          booking.customerId=user.id;delete booking.customerHash;await saveBooking(booking);count++;
        });
      }
      return json(res,200,{linked:count});
    }
    if (url.pathname === '/api/accounts/claim-host' && req.method === 'POST') {
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      const data=await input(req);
      return withSpaceLock(String(data.id),async()=>{
      const host=await readHost(data.id);
      if(!host)return json(res,404,{error:'Host application not found'});
      if(host.ownerId===user.id)return json(res,200,{id:host.id});
      if(host.ownerId&&host.ownerId!==user.id)return json(res,409,{error:'Already linked to another account'});
      if(!same(host.tokenHash,hashToken(req.headers['x-verification-token'])))
        return json(res,401,{error:'Submission token required'});
      host.ownerId=user.id;
      delete host.tokenHash;
      await fs.writeFile(path.join(hostRoot,host.id,'record.json'),JSON.stringify(host),{mode:0o600});
      return json(res,200,{id:host.id});
      });
    }
    if (url.pathname === '/api/verifications' && req.method === 'POST') {
      const owner=await accounts.authenticate(req);
      if(!owner)return json(res,401,{error:'Sign in required'});
      const data = await input(req,12*1024*1024);
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      const country = typeof data.country === 'string' ? data.country.trim() : '';
      const plate=typeof data.plate==='string' ? data.plate.trim().toUpperCase() : '';
      if (!name || !country || !text(name,120) || !text(country,120) || (data.electric!==undefined && typeof data.electric!=='boolean') ||
        !['Car','Motorcycle','SUV'].includes(data.vehicleType) ||
        !/^[A-Z0-9 -]{4,20}$/.test(plate)) {
        return json(res,400,{error:'Enter your name, country, vehicle type and valid number plate'});
      }
      const [licence, lExt] = await image(data.licencePhoto);
      const [vehicle, vExt] = await image(data.vehiclePhoto);
      const [rc, rcExt] = await image(data.rcPhoto);
      if (licence.length > 4*1024*1024 || vehicle.length > 4*1024*1024 || rc.length > 4*1024*1024) {
        return json(res,400,{error:'Each photo must be below 4 MB'});
      }
      const id = crypto.randomUUID(), token = crypto.randomBytes(32).toString('hex');
      const dir = path.join(root,id);
      await fs.mkdir(dir,{recursive:true,mode:0o700});
      const record = {id,name,country,vehicleType:data.vehicleType,electric:data.electric===true,evDetails:data.electric?capabilities.evDetails(data.evDetails):null,plate,
        ownerId:owner.id,status:'pending',reason:'',createdAt:new Date().toISOString(),
        tokenHash:crypto.createHash('sha256').update(token).digest('hex'),
        rcRequired:true,rcFile:'rc.'+rcExt,licenceFile:'licence.'+lExt, vehicleFile:'vehicle.'+vExt};
      await fs.writeFile(path.join(dir,record.licenceFile),licence,{mode:0o600});
      await fs.writeFile(path.join(dir,record.vehicleFile),vehicle,{mode:0o600});
      await fs.writeFile(path.join(dir,record.rcFile),rc,{mode:0o600});
      await fs.writeFile(path.join(dir,'record.json'),JSON.stringify(record),{mode:0o600});
      await notifications.resource(record.vehicleType?'vehicle':'host',record,'pending');
      return json(res,201,{id,token,status:'pending',rcSubmitted:true});
    }
    const resubmitVehicle = /^\/api\/verifications\/([a-f0-9-]{36})\/resubmit$/.exec(url.pathname);
    if(resubmitVehicle && req.method==='POST') {
      const user=await accounts.authenticate(req);
      if(!user)return json(res,401,{error:'Sign in required'});
      return withSpaceLock('vehicle:'+resubmitVehicle[1],async()=>{
        const record=await read(resubmitVehicle[1]);
        if(!record||record.ownerId!==user.id)return json(res,404,{error:'Vehicle not found in your account'});
        if(record.status!=='rejected')return json(res,409,{error:'Only rejected vehicles can be edited and resubmitted'});
        const data=await input(req,12*1024*1024),name=typeof data.name==='string'?data.name.trim():'',country=typeof data.country==='string'?data.country.trim():'',plate=typeof data.plate==='string'?data.plate.trim().toUpperCase():'';
        if(!name||!country||!text(name,120)||!text(country,120)||!['Car','Motorcycle','SUV'].includes(data.vehicleType)||typeof data.electric!=='boolean'||!/^[A-Z0-9 -]{4,20}$/.test(plate))return json(res,400,{error:'Check your name, country, vehicle type and plate'});
        const [licence,lExt]=await image(data.licencePhoto),[vehicle,vExt]=await image(data.vehiclePhoto),[rc,rcExt]=await image(data.rcPhoto);
        if(licence.length>4*1024*1024||vehicle.length>4*1024*1024||rc.length>4*1024*1024)return json(res,400,{error:'Each photo must be below 4 MB'});
        const revision=(record.revisionNumber||0)+1,dir=path.join(root,record.id);
        Object.assign(record,{name,country,plate,vehicleType:data.vehicleType,electric:data.electric,evDetails:data.electric?capabilities.evDetails(data.evDetails):null,status:'pending',reason:'',revisionNumber:revision,submittedAt:new Date().toISOString(),rcRequired:true,rcFile:'rc-'+revision+'.'+rcExt,licenceFile:'licence-'+revision+'.'+lExt,vehicleFile:'vehicle-'+revision+'.'+vExt});
        delete record.reviewedAt;
        await fs.writeFile(path.join(dir,record.licenceFile),licence,{mode:0o600});
        await fs.writeFile(path.join(dir,record.vehicleFile),vehicle,{mode:0o600});
        await fs.writeFile(path.join(dir,record.rcFile),rc,{mode:0o600});
        await fs.writeFile(path.join(dir,'record.json'),JSON.stringify(record),{mode:0o600});
        await notifications.resource('vehicle',record,'pending',revision);
        return json(res,200,vehicleView(record));
      });
    }
    if (url.pathname === '/api/hosts' && req.method === 'POST') {
      const owner=await accounts.authenticate(req);
      if(!owner)return json(res,401,{error:'Sign in required'});
      const data = await input(req,32*1024*1024);
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      const phone = typeof data.phone === 'string' ? data.phone.trim() : '';
      const address = typeof data.address === 'string' ? data.address.trim() : '';
      const hours = typeof data.hours === 'string' ? data.hours.trim() : '';
      const authority = data.authority;
      const rates = pricing.validateRates(data.rates,data.price);
      const vehicleRates=pricing.validateVehicleRates(data.vehicleRates);
      const capability=capabilities.validate(data);
      if (!name || name.length > 120 || !phone || phone.length > 30 ||
          !address || address.length > 300 || !parseOpeningHours(hours) ||
          !['Owner','Authorized manager'].includes(authority) ||
          !Number.isInteger(data.capacity) || data.capacity < 1 || data.capacity > 10000 ||
          !pricing.compatibleSchedule(rates,hours) || vehicleRates&&Object.values(vehicleRates).some(r=>!pricing.compatibleSchedule(r,hours)) ||
          typeof data.covered !== 'boolean' || typeof data.ev !== 'boolean') {
        return json(res,400,{error:'Check partner and parking details'});
      }
      if ((data.latitude!==undefined || data.longitude!==undefined) && !inIndia(data.latitude,data.longitude))
        return json(res,400,{error:'Select an accurate entrance pin inside India'});
      if(data.title!==undefined && (!text(data.title,120)||!data.title.trim()))return json(res,400,{error:'Enter a parking name'});
      if(payouts.required&&data.payout===undefined)throw new security.HttpError(400,'Add private payout details before submitting your host application');
      const photos=await parkingPhotos(data);
      const [photo,photoExt] = photos[0];
      const [proof,proofExt] = await image(data.proof);
      if (photo.length > 4*1024*1024 || proof.length > 4*1024*1024) {
        return json(res,400,{error:'Each image must be below 4 MB'});
      }
      const id = crypto.randomUUID(), token = crypto.randomBytes(32).toString('hex');
      const dir = path.join(hostRoot,id);
      await fs.mkdir(dir,{recursive:true,mode:0o700});
      const record = {id,name,phone,address,hours,authority,capacity:data.capacity,
        ...capability,price:rates.hourly||null,rates,...(vehicleRates?{vehicleRates}:{}),covered:data.covered,ev:data.ev,status:'pending',reason:'',
        ...(data.title?{title:data.title.trim()}:{}),
        ...(data.latitude!==undefined?{entrance:{latitude:data.latitude,longitude:data.longitude}}:{}),
        ownerId:owner.id,
        createdAt:new Date().toISOString(),
        tokenHash:crypto.createHash('sha256').update(token).digest('hex'),
        photoFile:'space.'+photoExt,proofFile:'proof.'+proofExt};
      if(data.payout!==undefined)record.payout=payouts.seal(data.payout,record);
      await fs.writeFile(path.join(dir,record.photoFile),photo,{mode:0o600});
      record.photoFiles=[];
      for(let i=0;i<photos.length;i++) {
        const filename='space-'+i+'.'+photos[i][1];record.photoFiles.push(filename);
        await fs.writeFile(path.join(dir,filename),photos[i][0],{mode:0o600});
      }
      await fs.writeFile(path.join(dir,record.proofFile),proof,{mode:0o600});
      await fs.writeFile(path.join(dir,'record.json'),JSON.stringify(record),{mode:0o600});
      await notifications.resource(record.vehicleType?'vehicle':'host',record,'pending');
      return json(res,201,{id,token,status:'pending'});
    }
    const payoutRoute=/^\/api\/(hosts|admin\/hosts)\/([a-f0-9-]{36})\/payout$/.exec(url.pathname);
    if(payoutRoute&&['GET','POST'].includes(req.method)){
      const adminRoute=payoutRoute[1]==='admin/hosts';
      if(adminRoute&&!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const user=adminRoute?null:await accounts.authenticate(req);
      if(!adminRoute&&!user)return json(res,401,{error:'Sign in required'});
      const record=await readHost(payoutRoute[2]);
      if(!record||!adminRoute&&record.ownerId!==user.id)return json(res,404,{error:'Host application not found'});
      if(req.method==='GET')return json(res,200,payouts.summary(record));
      if(adminRoute)return json(res,200,{...payouts.summary(record),details:payouts.open(record)});
      const data=await input(req);
      return withSpaceLock(record.id,async()=>{
        const current=await readHost(record.id);
        current.payout=payouts.seal(data,current);
        await fs.writeFile(path.join(hostRoot,current.id,'record.json'),JSON.stringify(current),{mode:0o600});
        await notifications.resource('host',current,'payout',current.payout.updatedAt||crypto.createHash('sha256').update(JSON.stringify(current.payout)).digest('hex'));
        return json(res,200,payouts.summary(current));
      });
    }
    const hostRevision = /^\/api\/hosts\/([a-f0-9-]{36})\/revision$/.exec(url.pathname);
    if (hostRevision && req.method === 'POST') {
      return await withSpaceLock(hostRevision[1],async()=>{
      const record = await readHost(hostRevision[1]);
      if (!record) return json(res,404,{error:'Host application not found'});
      if (!await hostAccess(req,record)) {
        return json(res,401,{error:'Host token required'});
      }
      if (!['pending','more_info','rejected','approved','ready_for_publication','published','inactive'].includes(record.status)) {
        return json(res,409,{error:'Cannot revise this application'});
      }
      if (record.revision) return json(res,409,{error:'A revision is already waiting for review'});
      const data = await input(req,12*1024*1024);
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      const phone = typeof data.phone === 'string' ? data.phone.trim() : '';
      const address = typeof data.address === 'string' ? data.address.trim() : '';
      const hours = typeof data.hours === 'string' ? data.hours.trim() : '';
      const rates = pricing.validateRates(data.rates,data.price);
      const vehicleRates=pricing.validateVehicleRates(data.vehicleRates);
      const capability=capabilities.validate({...record,...data});
      if (!name || name.length > 120 || !phone || phone.length > 30 ||
          !address || address.length > 300 || !parseOpeningHours(hours) ||
          !Number.isInteger(data.capacity) || data.capacity < 1 || data.capacity > 10000 ||
          !pricing.compatibleSchedule(rates,hours) || vehicleRates&&Object.values(vehicleRates).some(r=>!pricing.compatibleSchedule(r,hours)) ||
          typeof data.covered !== 'boolean' || typeof data.ev !== 'boolean') {
        return json(res,400,{error:'Check updated partner and parking details'});
      }
      if(data.title!==undefined && (!text(data.title,120)||!data.title.trim()))return json(res,400,{error:'Enter a parking name'});
      if((data.latitude!==undefined||data.longitude!==undefined) && !inIndia(data.latitude,data.longitude))return json(res,400,{error:'Select an entrance inside India'});
      record.revision = {name,phone,address,hours,capacity:data.capacity,vehicleRates:vehicleRates||record.vehicleRates||{},
        ...(data.title?{title:data.title.trim()}:{}),
        ...(data.latitude!==undefined?{entrance:{latitude:data.latitude,longitude:data.longitude}}:{}),
        ...capability,price:rates.hourly||null,rates,...(vehicleRates?{vehicleRates}:{}),covered:data.covered,ev:data.ev};
      if(data.photos!==undefined){
        const values=await parkingPhotos(data),files=[];
        for(let i=0;i<values.length;i++){const file='revision-'+crypto.randomBytes(8).toString('hex')+'-'+i+'.jpg';await fs.writeFile(path.join(hostRoot,record.id,file),values[i][0]);files.push(file);}
        record.revision.photoFiles=files;record.revision.photoFile=files[0];record.revision.publicPhotoFiles=files;record.revision.publicPhotoFile=files[0];record.revision.photoVersion=crypto.randomBytes(8).toString('hex');
      }
      record.revisionNote = '';
      await fs.writeFile(path.join(hostRoot,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
        await notifications.resource('host',record,record.revision?'revision_pending':record.status,crypto.createHash('sha256').update(JSON.stringify({revision:record.revision,note:record.revisionNote,status:record.status})).digest('hex'));
      return json(res,200,{revisionStatus:'pending'});
      });
    }
    const reviewRevision = /^\/api\/admin\/hosts\/([a-f0-9-]{36})\/revision$/.exec(url.pathname);
    if (reviewRevision && req.method === 'POST') {
      if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
      return await withSpaceLock(reviewRevision[1],async()=>{
        const record = await readHost(reviewRevision[1]);
        if (!record) return json(res,404,{error:'Host application not found'});
        if (!record.revision) return json(res,409,{error:'No revision pending'});
        const data = await input(req);
        if (data.decision !== 'approve' && data.decision !== 'reject') {
          return json(res,400,{error:'Invalid decision'});
        }
        if (data.decision === 'reject' &&
            (typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 500)) {
          return json(res,400,{error:'Give a reason for rejection'});
        }
        if (data.decision === 'approve') {
          const active = (await bookings({spaceId:record.id,activeStart:Date.now()})).filter(b=>b.spaceId===record.id &&
            ['pending','confirmed'].includes(b.status) && Date.parse(b.end)>Date.now());
          if (active.some(b=>withinOpeningHours(record.revision.hours,
            Date.parse(b.start),Date.parse(b.end)) !== true)) {
            return json(res,409,{error:'New hours exclude an existing booking'});
          }
          if(active.some(b=>!capabilities.vehicleTypes(record.revision).includes(b.vehicleKind||capabilities.vehicleKind((b.vehicle||'Car').split(' · ')[0]))))return json(res,409,{error:'These vehicle types are needed by existing bookings'});
          if(active.some(b=>b.charging?.status==='active'&&JSON.stringify(record.chargers)!==JSON.stringify(record.revision.chargers)))return json(res,409,{error:'Finish active charging sessions before changing chargers'});
          const events = active.flatMap(b=>[
            {at:Math.max(Date.parse(b.start),Date.now()),delta:1},
            {at:Date.parse(b.end),delta:-1},
          ]).sort((a,b)=>a.at-b.at || a.delta-b.delta);
          let occupied = 0;
          for (const event of events) {
            occupied += event.delta;
            if (occupied > record.revision.capacity) {
              return json(res,409,{error:'New capacity is below existing booking demand'});
            }
          }
          capabilities.preserveReservations(record.revision,active);
          Object.assign(record,record.revision);
          record.revisionNote = 'Last requested changes were approved';
        } else {
          record.revisionNote = data.reason.trim();
        }
        delete record.revision;
        record.revisionReviewedAt=new Date().toISOString();
        await notifications.resource('host',record,'revision_'+(data.decision==='approve'?'approved':'rejected'),record.revisionReviewedAt);
        await fs.writeFile(path.join(hostRoot,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
        await notifications.resource('host',record,record.revision?'revision_pending':record.status,crypto.createHash('sha256').update(JSON.stringify({revision:record.revision,note:record.revisionNote,status:record.status})).digest('hex'));
        return json(res,200,hostSummary(record));
      });
    }
    if (url.pathname === '/api/admin/hosts' && req.method === 'GET') {
      if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
      const records = await hosts();
      const ids=records.filter(Boolean).map(r=>r.id),now=new Date().toISOString();
      let requestStats;
      if(store){requestStats=await store.db.collection('bookings').aggregate([{$match:{'value.spaceId':{$in:ids},'value.status':'pending'}},{$group:{_id:'$value.spaceId',pendingRequests:{$sum:1},pastStartRequests:{$sum:{$cond:[{$lte:['$value.start',now]},1,0]}}}}]).toArray();}
      else{const grouped=new Map();for(const b of await bookings()){if(b.status!=='pending'||!ids.includes(b.spaceId))continue;const r=grouped.get(b.spaceId)||{_id:b.spaceId,pendingRequests:0,pastStartRequests:0};r.pendingRequests++;if(b.start<=now)r.pastStartRequests++;grouped.set(b.spaceId,r);}requestStats=[...grouped.values()];}
      const counts=new Map(requestStats.map(r=>[r._id,r]));
      return json(res,200,records.filter(Boolean).map(r=>({...hostSummary(r),pendingRequests:counts.get(r.id)?.pendingRequests||0,pastStartRequests:counts.get(r.id)?.pastStartRequests||0}))
        .sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||''))));
    }
    if (url.pathname === '/api/spaces' && req.method === 'GET') {
      const records = await hosts({status:'published'});
      let spaces=records.filter(r=>r && r.status === 'published' && r.entrance && inIndia(r.entrance.latitude,r.entrance.longitude));
      const unit=url.searchParams.get('billingUnit'),maxPrice=url.searchParams.get('maxPrice'),vehicleKind=url.searchParams.get('vehicleKind');
      if(vehicleKind&&!['car','bike'].includes(vehicleKind))throw new security.HttpError(400,'Choose car or bike');
      if(unit && !Object.hasOwn(pricing.periods,unit))return json(res,400,{error:'Invalid parking plan'});
      if(maxPrice!==null && (!/^\d+$/.test(maxPrice)||Number(maxPrice)<1||Number(maxPrice)>1000000))return json(res,400,{error:'Invalid maximum price'});
      if(unit)spaces=spaces.filter(r=>pricing.discoveryRates(r,vehicleKind)[unit] && (maxPrice===null || pricing.discoveryRates(r,vehicleKind)[unit]<=Number(maxPrice)));
      else if(maxPrice!==null)spaces=spaces.filter(r=>pricing.discoveryRates(r,vehicleKind).hourly && pricing.discoveryRates(r,vehicleKind).hourly<=Number(maxPrice));
      const hasWindow=url.searchParams.has('start')||url.searchParams.has('end');
      const now=Date.now();
      const window=hasWindow?validWindow(url.searchParams.get('start'),url.searchParams.get('end'),now):{start:Math.ceil((now+120000)/60000)*60000,end:Math.ceil((now+120000)/60000)*60000+3600000};
      if(!window)return json(res,400,{error:'Choose a future start and valid parking duration'});
      const active=store?await store.records('bookings',{'value.spaceId':{$in:spaces.map(s=>s.id)},'value.status':{$in:['pending','confirmed']},'value.start':{$lt:new Date(window.end).toISOString()},'value.end':{$gt:new Date(window.start).toISOString()}}):await bookings({activeStart:window.start,activeEnd:window.end});
      const chargingNow=store?await store.records('bookings',{'value.spaceId':{$in:spaces.map(s=>s.id)},'value.charging.status':'active'}):(await bookings()).filter(b=>b.charging?.status==='active');
      const bySpace=new Map();for(const b of active){if(!bySpace.has(b.spaceId))bySpace.set(b.spaceId,[]);bySpace.get(b.spaceId).push(b);}
      // Aggregate only reviews for the visible inventory, not all historical
      // bookings on every phone's discovery refresh.
      let rows=[],ratingTotals=new Map();
      if(store){
        const ratings=await store.db.collection('bookings').aggregate([{$match:{'value.spaceId':{$in:spaces.map(s=>s.id)},'value.status':'confirmed','value.end':{$lte:new Date(now).toISOString()},'value.review.rating':{$exists:true,$type:'number'},'value.review.visible':{$ne:false}}},{$group:{_id:'$value.spaceId',count:{$sum:1},average:{$avg:'$value.review.rating'}}}]).toArray();
        ratingTotals=new Map(ratings.map(r=>[r._id,{reviewCount:r.count,averageRating:Number(r.average.toFixed(2))}]));
      }else{rows=await bookings({reviewsOnly:true});}
      const available=spaces.map(r=>({...publicSpace(r,rows,chargingNow),...(ratingTotals.get(r.id)||{}),availability:{remaining:withinOpeningHours(r.hours,window.start,window.end)===false?0:remainingCapacity(bySpace.get(r.id)||[],r.id,window.start,window.end,r.capacity),capacity:r.capacity,start:new Date(window.start).toISOString(),end:new Date(window.end).toISOString(),checkedAt:new Date(now).toISOString(),customWindow:hasWindow}})).map(r=>({...r,availability:{...r.availability,status:r.availability.remaining>0?'available':(bySpace.get(r.id)||[]).some(b=>b.arrival?.at&&Date.parse(b.start)<=now&&Date.parse(b.end)>now)?'occupied':'reserved'}})).filter(r=>url.searchParams.get('includeUnavailable')==='true'||r.availability.remaining>0);
      return json(res,200,available);
    }
    const spaceReviews=/^\/api\/spaces\/([a-f0-9-]{36})\/reviews$/.exec(url.pathname);
    if(spaceReviews && req.method==='GET') {
      const space=await readHost(spaceReviews[1]);
      if(!space || space.status!=='published')return json(res,404,{error:'Published space not found'});
      const rows=await bookings({spaceId:space.id,reviewsOnly:true});
      const reviews=visibleReviews(rows,space.id).sort((a,b)=>b.review.createdAt.localeCompare(a.review.createdAt)).slice(0,100)
        .map(b=>({id:b.id,rating:b.review.rating,comment:b.review.comment,author:b.review.author,createdAt:b.review.createdAt,verified:true}));
      return json(res,200,{...reviewStats(rows,space.id),reviews});
    }
    const availability = /^\/api\/spaces\/([a-f0-9-]{36})\/availability$/.exec(url.pathname);
    if (availability && req.method === 'GET') {
      const space = await readHost(availability[1]);
      if (!space || space.status !== 'published' || !space.entrance || !inIndia(space.entrance.latitude,space.entrance.longitude)) {
        return json(res,404,{error:'Published space not found'});
      }
      const window = validWindow(url.searchParams.get('start'),url.searchParams.get('end'));
      if (!window) return json(res,400,{error:'Choose a future start within 60 days and a stay of 15 minutes to 90 days'});
      const quote=pricing.quote(space,window,url.searchParams.get('billingUnit')||'hourly',url.searchParams.get('vehicleKind'));
      if(!quote)return json(res,400,{error:'The host does not accept this parking plan'});
      const open = withinOpeningHours(space.hours,window.start,window.end);
      const remaining = open === false ? 0 : remainingCapacity(await bookings({spaceId:space.id,activeStart:window.start,activeEnd:window.end}),space.id,
        window.start,window.end,space.capacity);
      return json(res,200,{available:remaining>0,remaining,capacity:space.capacity,
        open:open !== false,scheduleConfigured:open !== null,hours:space.hours,platformFeePaise:space.platformFeePaise||0,...quote});
    }
    if (url.pathname === '/api/bookings' && req.method === 'POST') {
      const customer=await accounts.authenticate(req);
      if(!customer)return json(res,401,{error:'Sign in required'});
      const data = await input(req);
      let space = await readHost(data.spaceId);
      if (!space || space.status !== 'published' || !space.entrance || !inIndia(space.entrance.latitude,space.entrance.longitude)) return json(res,404,{error:'Published space not found'});
      if (data.requestId !== undefined &&
          (typeof data.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(data.requestId))) {
        return json(res,400,{error:'Invalid booking request ID'});
      }
      if(data.chargingRequired!==undefined&&typeof data.chargingRequired!=='boolean')return json(res,400,{error:'Invalid charging reservation choice'});
      const billingUnit=data.billingUnit===undefined?'hourly':data.billingUnit;
      if(typeof billingUnit!=='string'||!Object.hasOwn(pricing.periods,billingUnit))return json(res,400,{error:'Invalid parking plan'});
      const couponCode=data.couponCode===undefined||data.couponCode===''?'':require(path.join(__dirname,'promotions')).codeOf(data.couponCode);
      const create = () => withSpaceLock(space.id,async()=>{
        const retry = data.requestId && (await bookings({customerId:customer.id,requestId:data.requestId}))[0];
        if (retry) {
          if (retry.spaceId!==data.spaceId || retry.vehicleId!==data.vehicleId ||
              Date.parse(retry.start)!==Date.parse(data.start) ||
              Date.parse(retry.end)!==Date.parse(data.end) || (retry.billingUnit||'hourly')!==billingUnit || (retry.couponCode||'')!==couponCode || (retry.chargingRequired===true)!==(data.chargingRequired===true)) {
            return json(res,409,{error:'This request was already used for a different booking'});
          }
          return json(res,201,await bookingView(retry));
        }
        // Reload after taking the same lock used by booking decisions and revisions.
        space = await readHost(data.spaceId);
        if (!space || space.status !== 'published' || !space.entrance || !inIndia(space.entrance.latitude,space.entrance.longitude)) return json(res,404,{error:'Published space not found'});
        const window = validWindow(data.start,data.end);
        if (!window || typeof data.vehicleId !== 'string') {
          return json(res,400,{error:'Choose a future time and approved vehicle'});
        }
        const vehicle=await read(data.vehicleId);
        if(!vehicle || vehicle.ownerId!==customer.id || vehicle.status!=='approved' ||
          !['Car','Motorcycle','SUV'].includes(vehicle.vehicleType)) {
          return json(res,403,{error:'Choose an approved vehicle in your account'});
        }
        if (!capabilities.vehicleTypes(space).includes(capabilities.vehicleKind(vehicle.vehicleType)))return json(res,409,{error:'This listing does not accept the selected vehicle type.'});
        let quote=pricing.quote(space,window,billingUnit,capabilities.vehicleKind(vehicle.vehicleType));
        if(!quote)return json(res,400,{error:'The host does not accept this parking plan'});
        if(couponCode)quote={...quote,...await promotions.discount(couponCode,customer,quote.total)};
        if(data.expectedPlatformFeePaise!==undefined&&(!Number.isSafeInteger(data.expectedPlatformFeePaise)||data.expectedPlatformFeePaise!==(space.platformFeePaise||0)))return json(res,409,{error:'The platform fee has changed. Refresh and review the new fee.'});
        if(data.expectedTotal!==undefined && (!Number.isSafeInteger(data.expectedTotal)||data.expectedTotal!==quote.total))return json(res,409,{error:'The price has changed. Refresh the listing and review the updated price.'});
        if (withinOpeningHours(space.hours,window.start,window.end) === false) {
          return json(res,409,{error:'This parking space is closed at the selected time'});
        }
        const existing=await bookings({spaceId:space.id,activeStart:window.start,activeEnd:window.end});
        let requestedCharger=null;
        if(data.chargingRequired===true){
          if(vehicle.electric!==true||!vehicle.evDetails?.connector)return json(res,409,{error:'Choose an approved electric vehicle with its charging connector recorded'});
          const options=(space.chargers||[]).filter(c=>capabilities.supports(c,capabilities.vehicleKind(vehicle.vehicleType))&&c.connector===vehicle.evDetails.connector).sort((a,b)=>a.pricePaisePerKwh-b.pricePaisePerKwh);
          requestedCharger=options.find(c=>remainingCapacity(existing.filter(b=>b.requestedChargerId===c.id),space.id,window.start,window.end,c.ports)>0);
          if(!requestedCharger)return json(res,409,{error:'No compatible charger port is available for the selected time'});
        }

        if (!remainingCapacity(existing,space.id,window.start,window.end,space.capacity)) {
          return json(res,409,{error:'No spaces available for that time'});
        }
        const record = {id:crypto.randomUUID(),reference:await nextBookingReference({store,fs,root}),spaceId:space.id,
          spaceName:space.title,hostOwnerId:space.ownerId,entrance:space.entrance,chargingRequired:data.chargingRequired===true,requestedChargerId:requestedCharger?.id||null,requestedConnector:requestedCharger?.connector||null,start:new Date(window.start).toISOString(),
          end:new Date(window.end).toISOString(),vehicleId:vehicle.id,
          vehicle:`${vehicle.vehicleType} · ${vehicle.plate}`,electric:vehicle.electric===true,
          ...quote,platformFeePaise:space.platformFeePaise||0,status:'pending',refundPolicy:{version:'2026-10-25',customerCancellationPercent:50},
          vehicleKind:capabilities.vehicleKind(vehicle.vehicleType),customerId:customer.id,createdAt:new Date().toISOString()};
        if (data.requestId) record.requestId = data.requestId;
        record.taxSnapshot=taxPolicy.calculate({parkingPaise:record.total*100,platformPaise:record.platformFeePaise},await featureSettings('tax',taxPolicy.defaults));
        await saveBooking(record);
        await notifications.enqueue(record,space);
        return json(res,201,await bookingView(record));
      });
      const submit=()=>data.requestId ? withSpaceLock('request:'+customer.id+':'+data.requestId,create) : create();
      return await (couponCode?withSpaceLock('coupon:'+couponCode,submit):submit());
    }
    if (url.pathname === '/api/bookings' && req.method === 'GET') {
      const customer=await accounts.authenticate(req);
      if(!customer)return json(res,401,{error:'Sign in required'});
      const rows = await bookings({customerId:customer.id});
      return json(res,200,await Promise.all(rows.filter(b=>b.customerId===customer.id)
        .sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(bookingView)));
    }
    const chargingRoute=/^\/api\/bookings\/([a-f0-9-]{36})\/charging$/.exec(url.pathname);
    if(chargingRoute && ['GET','POST'].includes(req.method)){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      const initial=await readBooking(chargingRoute[1]);if(!initial)return json(res,404,{error:'Booking not found'});
      const data=req.method==='POST'?await input(req,2048):null;
      return withSpaceLock(initial.spaceId,async()=>{
        const b=await readBooking(initial.id),host=await readHost(b.spaceId);
        if(user.id!==host?.ownerId&&user.id!==b.customerId)return json(res,404,{error:'Booking not found'});
        if(req.method==='GET')return json(res,200,{charging:b.charging||null,paymentIntent:payments.chargingIntent(b),chargers:(host.chargers||[]).filter(c=>(!b.requestedChargerId||b.requestedChargerId===c.id)&&capabilities.supports(c,(b.vehicleKind||capabilities.vehicleKind((b.vehicle||'Car').split(' · ')[0]))))});
        if(data.action==='payment_reference'){
          if(user.id!==b.customerId||b.charging?.status!=='accepted'||b.charging?.payment?.status!=='pending'||typeof data.reference!=='string'||!/^\d{12}$/.test(data.reference||''))return json(res,409,{error:'An accepted charging bill and valid 12-digit payment reference are required'});
          b.charging.payment.utr=data.reference;b.charging.payment.status='review_required';b.charging.payment.source='customer_reference';
        }else if(data.action==='accept'||data.action==='dispute'){
          if(user.id!==b.customerId||b.charging?.status!=='awaiting_customer')return json(res,409,{error:'No charging bill awaiting your review'});
          b.charging.status=data.action==='accept'?'accepted':'disputed';b.charging.reviewedAt=new Date().toISOString();
          if(data.action==='accept'&&payments.config.mode==='manual'&&b.charging.amountPaise>0)b.charging.payment={orderId:'ZONR-'+b.id+'-'+crypto.randomUUID(),kind:'charging',...payments.quote(b.charging.amountPaise,0),status:'pending',createdAt:Date.now(),upiReference:'ZNR'+crypto.randomBytes(16).toString('hex'),integrationId:payments.integrationId};
        }else{
          if(user.id!==host?.ownerId)return json(res,403,{error:'Only the host may record meter readings'});
          if(b.status!=='confirmed')return json(res,409,{error:'Charging requires a confirmed booking'});
          if(data.action==='start'){
            if(b.charging)return json(res,409,{error:'A charging session already exists'});
            if(Date.now()<Date.parse(b.start)||Date.now()>=Date.parse(b.end))return json(res,409,{error:'Charging can start only during the booked time'});
            const c=host.chargers?.find(c=>c.id===data.chargerId&&capabilities.supports(c,(b.vehicleKind||capabilities.vehicleKind((b.vehicle||'Car').split(' · ')[0]))));
            if(!c)return json(res,400,{error:'Choose a charger compatible with this vehicle'});
            if(b.requestedChargerId&&b.requestedChargerId!==c.id)return json(res,409,{error:'Use the charger reserved for this booking'});
            const allBookings=await bookings({spaceId:b.spaceId});
            const claims=allBookings.filter(x=>x.id!==b.id&&x.requestedChargerId===c.id&&['pending','confirmed'].includes(x.status));
            if(!b.requestedChargerId && remainingCapacity(claims,b.spaceId,Date.now(),Date.parse(b.end),c.ports)<1)return json(res,409,{error:'This charger capacity is reserved for another booking'});
            const active=allBookings.filter(x=>x.charging?.status==='active'&&x.charging.chargerId===c.id);
            if(active.length>=c.ports)return json(res,409,{error:'All ports on this charger are in use'});
            b.charging={status:'active',chargerId:c.id,connector:c.connector,pricePaisePerKwh:c.pricePaisePerKwh,electricityCostPaisePerKwh:c.electricityCostPaisePerKwh??null,tariffProvider:c.tariffProvider||'',tariffDate:c.tariffDate||null,startPercent:validPercent(data.percent),startWh:capabilities.meter(data.reading),startedAt:new Date().toISOString(),source:'host_meter_reading'};
          }else if(data.action==='finish'||data.action==='correct'){
            if(b.charging?.status!==(data.action==='correct'?'disputed':'active'))return json(res,409,{error:'No active charging session'});
            if(data.action==='correct'){b.charging.corrections ||= [];if(b.charging.corrections.length>=5)return json(res,409,{error:'Contact support to resolve this meter bill'});b.charging.corrections.push({endWh:b.charging.endWh,amountPaise:b.charging.amountPaise,at:new Date().toISOString()});}
            const endPercent=validPercent(data.percent);if(endPercent!==null&&b.charging.startPercent!==null&&b.charging.startPercent!==undefined&&endPercent<b.charging.startPercent)return json(res,400,{error:'End battery percentage cannot be below the start'});
            const endWh=capabilities.meter(data.reading),bill=capabilities.energyBill(b.charging.startWh,endWh,b.charging.pricePaisePerKwh);
            Object.assign(b.charging,bill,{endWh,endPercent,status:'awaiting_customer',finishedAt:new Date().toISOString()});
          }else return json(res,400,{error:'Choose a valid charging action'});
        }
        await saveBooking(b);
        await notifications.resource('charging',{...b,ownerId:b.customerId},b.charging.status,b.charging.finishedAt||b.charging.startedAt);
        await notifications.resource('charging',{...b,ownerId:host.ownerId,noticeRole:'host'},b.charging.status,b.charging.finishedAt||b.charging.startedAt);
        return json(res,200,b.charging);
      });
    }
    const leaveReview=/^\/api\/bookings\/([a-f0-9-]{36})\/review$/.exec(url.pathname);
    if(leaveReview && req.method==='POST') {
      const customer=await accounts.authenticate(req);
      if(!customer)return json(res,401,{error:'Sign in required'});
      const record=await readBooking(leaveReview[1]);
      if(!record || record.customerId!==customer.id)return json(res,404,{error:'Booking not found in your account'});
      return await withSpaceLock(record.spaceId,async()=>{
        const booking=await readBooking(record.id),host=await readHost(record.spaceId);
        if(booking.status!=='confirmed' || Date.parse(booking.end)>Date.now() || customer.id===host?.ownerId)
          return json(res,403,{error:'Only customers with a completed confirmed stay can review'});
        if(booking.review)return json(res,409,{error:'This stay has already been reviewed'});
        const data=await input(req),comment=typeof data.comment==='string'?data.comment.trim():'';
        if(!Number.isInteger(data.rating)||data.rating<1||data.rating>5||!text(comment,2000)||comment.length<10||/[<>]/.test(comment))
          return json(res,400,{error:'Choose 1–5 stars and write 10–2,000 characters of plain text'});
        const author=customer.profile?.name ? customer.profile.name.trim().split(/\s+/)[0].slice(0,40) : 'Verified driver';
        booking.review={rating:data.rating,comment,author,createdAt:new Date().toISOString(),visible:true};
        await saveBooking(booking);
        return json(res,201,{saved:true});
      });
    }
    if(url.pathname==='/api/admin/reviews' && req.method==='GET') {
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      return json(res,200,(await bookings({reviewsOnly:true})).filter(b=>b.review).sort((a,b)=>b.review.createdAt.localeCompare(a.review.createdAt))
        .map(b=>({id:b.id,spaceName:b.spaceName,...b.review})));
    }
    const moderateReview=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/review$/.exec(url.pathname);
    if(moderateReview && req.method==='POST') {
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const record=await readBooking(moderateReview[1]);
      if(!record?.review)return json(res,404,{error:'Review not found'});
      const data=await input(req);
      if(typeof data.visible!=='boolean'||!text(data.reason,500)||!data.reason.trim())return json(res,400,{error:'Visibility and a moderation reason are required'});
      record.review.visible=data.visible;record.review.moderationReason=data.reason.trim();
      await saveBooking(record);return json(res,200,{saved:true});
    }
    const journeyRequest = /^\/api\/bookings\/([a-f0-9-]{36})\/journey$/.exec(url.pathname);
    if (journeyRequest && req.method === 'POST') {
      const record = await readBooking(journeyRequest[1]);
      if (!record || !await customerAccess(req,record)) {
        return json(res,404,{error:'Booking not found in your account'});
      }
      if (record.status !== 'confirmed' || Date.parse(record.end) <= Date.now()) {
        return json(res,409,{error:'Directions require an active confirmed booking'});
      }
      if (!arrivals.access(record)) return json(res,403,{error:'Exact directions unlock after payment is verified by ZONR.'});
      const data = await input(req);
      const buffer = data.bufferMinutes ?? 10;
      if(store){
        const user=await accounts.authenticate(req);
        const quota=await store.rateLimit('journey:'+user.id,12,60000);
        if(!quota.allowed){res.setHeader('Retry-After',String(quota.retryAfter));return json(res,429,{error:'Please wait before recalculating your route.'});}
      }

      if (!journey.coordinate(data.latitude,data.longitude) ||
          !Number.isInteger(buffer) || buffer < 0 || buffer > 60) {
        return json(res,400,{error:'Valid current location and arrival buffer required'});
      }
      const view = await bookingView(record);
      if (!view.entrance) return json(res,409,{error:'The host has not set an entrance pin'});
      try {
        const result = await journey.route(data,view.entrance,record.start,buffer);
        return json(res,200,result);
      } catch (_) {
        return json(res,503,{error:'Could not calculate a driving route. Retry or open Google Maps.'});
      }
    }
    const hostBookings = /^\/api\/hosts\/([a-f0-9-]{36})\/bookings$/.exec(url.pathname);
    if (hostBookings && req.method === 'GET') {
      const host = await readHost(hostBookings[1]);
      if (!host) return json(res,404,{error:'Host not found'});
      if (!await hostAccess(req,host)) {
        return json(res,401,{error:'Host token required'});
      }
      const rows = await bookings({spaceId:host.id});
      return json(res,200,await Promise.all(rows.filter(b=>b.spaceId===host.id)
        .sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(bookingView)));
    }
    const decideBooking = /^\/api\/hosts\/([a-f0-9-]{36})\/bookings\/([a-f0-9-]{36})\/decision$/.exec(url.pathname);
    if (decideBooking && req.method === 'POST') {
      const host = await readHost(decideBooking[1]);
      if (!host) return json(res,404,{error:'Host not found'});
      if (!await hostAccess(req,host)) {
        return json(res,401,{error:'Host token required'});
      }
      return await withSpaceLock(host.id,async()=>{
        const record = await readBooking(decideBooking[2]);
        if (!record || record.spaceId !== host.id) return json(res,404,{error:'Booking not found'});
        const data = await input(req);
        if (!['confirmed','declined'].includes(data.status)) return json(res,400,{error:'Invalid decision'});
        if (record.status !== 'pending') return json(res,409,{error:'Booking already decided'});
        if (Date.parse(record.start) <= Date.now()) return json(res,409,{error:'Booking start has passed'});
        record.status = data.status;record.decidedAt=new Date().toISOString();
        await saveBooking(record);await notifications.enqueue(record,host);
        return json(res,200,await bookingView(record));
      });
    }
    const cancelBooking = /^\/api\/bookings\/([a-f0-9-]{36})\/cancel$/.exec(url.pathname);
    if (cancelBooking && req.method === 'POST') {
      let record = await readBooking(cancelBooking[1]);
      if (!record) return json(res,404,{error:'Booking not found'});
      return await withSpaceLock(record.spaceId,async()=>{
        record = await readBooking(cancelBooking[1]);
        if (!record) return json(res,404,{error:'Booking not found'});
        if (!await customerAccess(req,record)) {
          return json(res,401,{error:'Booking token required'});
        }
        if (!['pending','confirmed'].includes(record.status) || Date.parse(record.start) <= Date.now()) {
          return json(res,409,{error:'Booking cannot be cancelled'});
        }
        if(record.arrival)return json(res,409,{error:'Contact support to cancel after arrival or cash collection.'});
        if(record.cash)record.cash.status='cancelled';
        record.status = 'cancelled';
        record.cancellation={by:'customer',at:new Date().toISOString(),refundPercent:record.refundPolicy?.customerCancellationPercent??null};
        const receipt=(record.payments||[]).find(p=>p.status==='reconciled');
        if(receipt&&!receipt.refund&&record.cancellation.refundPercent===50){
          receipt.refund={status:'requested',requestedAt:record.cancellation.at,requestedBy:record.customerId,
            reason:'Customer cancellation after verified payment: 50% refund under the booking policy.',
            policy:'customer_cancellation_50_percent',amountPaise:Math.ceil(receipt.amountPaise/2),
            hostRecoveryRequired:!!record.hostPayouts?.parking};
        }
        await saveBooking(record);await notifications.enqueue(record,await readHost(record.spaceId));
        return json(res,200,await bookingView(record));
      });
    }
    const publicPhoto = /^\/api\/spaces\/([a-f0-9-]{36})\/photo$/.exec(url.pathname);
    if (publicPhoto && req.method === 'GET') {
      const record = await readHost(publicPhoto[1]);
      if (!record || record.status !== 'published' || !record.entrance) {
        return json(res,404,{error:'Space not published'});
      }
      const indexText=url.searchParams.get('index')||'0';
      if(!/^[0-3]$/.test(indexText))return json(res,400,{error:'Invalid photo index'});
      const filename = (record.publicPhotoFiles?.length?record.publicPhotoFiles:record.publicPhotoFile?[record.publicPhotoFile]:record.photoFiles||[record.photoFile])[Number(indexText)];
      if (!filename) return json(res,404,{error:'Photo not found'});
      res.writeHead(200,{'Content-Type':filename.endsWith('.png')?'image/png':'image/jpeg',
        'Cache-Control':'public, max-age=300','X-Content-Type-Options':'nosniff'});
      return res.end(await fs.readFile(path.join(hostRoot,record.id,filename)));
    }
    const listingUpdate = /^\/api\/hosts\/([a-f0-9-]{36})\/listing$/.exec(url.pathname);
    if (listingUpdate && req.method === 'POST') {
      const record = await readHost(listingUpdate[1]);
      if (!record) return json(res,404,{error:'Host application not found'});
      const hash = crypto.createHash('sha256').update(String(req.headers['x-verification-token']||'')).digest('hex');
      if (!await hostAccess(req,record)) return json(res,401,{error:'Host account required'});
      if (record.status !== 'approved') return json(res,409,{error:'Host approval required first'});
      const data = await input(req,32*1024*1024);
      const title = typeof data.title === 'string' ? data.title.trim() : '';
      if (!title || title.length > 120 || typeof data.latitude !== 'number' ||
          typeof data.longitude !== 'number' || !Number.isFinite(data.latitude) ||
          !Number.isFinite(data.longitude) || Math.abs(data.latitude) > 90 ||
          Math.abs(data.longitude) > 180 || !inIndia(data.latitude,data.longitude)) {
        return json(res,400,{error:'Parking name and entrance pin inside India required'});
      }
      const photos=await parkingPhotos(data),filenames=[];
      for(let i=0;i<photos.length;i++) {
        const filename='listing-'+i+'.'+photos[i][1];filenames.push(filename);
        await fs.writeFile(path.join(hostRoot,record.id,filename),photos[i][0],{mode:0o600});
      }
      record.title = title;
      record.entrance = {latitude:data.latitude,longitude:data.longitude};
      record.publicPhotoFile = filenames[0];record.publicPhotoFiles=filenames;
      record.status = 'ready_for_publication';
      record.reason = '';
      await fs.writeFile(path.join(hostRoot,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
        await notifications.resource('host',record,record.revision?'revision_pending':record.status,crypto.createHash('sha256').update(JSON.stringify({revision:record.revision,note:record.revisionNote,status:record.status})).digest('hex'));
      return json(res,200,{status:record.status});
    }
    const editHost=/^\/api\/admin\/hosts\/([a-f0-9-]{36})\/edit$/.exec(url.pathname);
    if(editHost&&req.method==='POST'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      return await withSpaceLock(editHost[1],async()=>{
        const h=await readHost(editHost[1]);if(!h)return json(res,404,{error:'Listing not found'});const d=await input(req,7*1024*1024),next={...h};
        for(const k of ['title','name','phone','address','hours'])if(d[k]!==undefined){if(!text(d[k],k==='address'?300:120)||!d[k].trim()||/[<>]/.test(d[k]))throw new security.HttpError(400,'Check listing '+k);next[k]=d[k].trim();}
        if(d.description!==undefined){if(!text(d.description,2000)||/[<>]/.test(d.description))throw new security.HttpError(400,'Use a plain-text listing description up to 2,000 characters');next.description=d.description.trim();}
        if(!parseOpeningHours(next.hours))throw new security.HttpError(400,'Check opening hours');
        if(d.capacity!==undefined){if(!Number.isInteger(d.capacity)||d.capacity<1||d.capacity>10000)throw new security.HttpError(400,'Check capacity');next.capacity=d.capacity;}
        if(d.latitude!==undefined||d.longitude!==undefined){if(!inIndia(d.latitude,d.longitude))throw new security.HttpError(400,'Select an entrance inside India');next.entrance={latitude:d.latitude,longitude:d.longitude};}
        if(d.vehicleRates!==undefined)next.vehicleRates=pricing.validateVehicleRates(d.vehicleRates);
        if(d.rates!==undefined){next.rates=pricing.validateRates(d.rates);next.price=next.rates.hourly||null;}
        if(!pricing.compatibleSchedule(next.rates,next.hours)||Object.values(next.vehicleRates||{}).some(r=>!pricing.compatibleSchedule(r,next.hours)))throw new security.HttpError(400,'Prices must fit the selected opening schedule');
        if(d.platformFeePaise!==undefined){if(!Number.isInteger(d.platformFeePaise)||d.platformFeePaise<0||d.platformFeePaise>100000)throw new security.HttpError(400,'Check the platform fee');next.platformFeePaise=d.platformFeePaise;}
        for(const k of ['covered','ev'])if(d[k]!==undefined){if(typeof d[k]!=='boolean')throw new security.HttpError(400,'Check facilities');next[k]=d[k];}
        Object.assign(next,capabilities.validate({...next,...d,capacity:next.capacity}));
        const active=(await bookings({spaceId:h.id,activeStart:Date.now()})).filter(b=>['pending','confirmed'].includes(b.status)&&Date.parse(b.end)>Date.now());
        if(active.some(b=>withinOpeningHours(next.hours,Date.parse(b.start),Date.parse(b.end))!==true||!capabilities.vehicleTypes(next).includes(b.vehicleKind||capabilities.vehicleKind(b.vehicle.split(' · ')[0]))))throw new security.HttpError(409,'These changes conflict with an existing booking');
        capabilities.preserveReservations(next,active);
        if(active.some(b=>b.charging?.status==='active')&&JSON.stringify(next.chargers)!==JSON.stringify(h.chargers))throw new security.HttpError(409,'Finish active charging sessions before changing chargers');
        const events=active.flatMap(b=>[[Date.parse(b.start),1],[Date.parse(b.end),-1]]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);let used=0;for(const [,n]of events){used+=n;if(used>next.capacity)throw new security.HttpError(409,'Capacity is below existing bookings');}
        if(d.photoIndexes!==undefined){const files=h.photoFiles||[h.photoFile];if(!Array.isArray(d.photoIndexes)||!d.photoIndexes.length||d.photoIndexes.length>4||new Set(d.photoIndexes).size!==d.photoIndexes.length||d.photoIndexes.some(i=>!Number.isInteger(i)||!files[i]))throw new security.HttpError(400,'Select 1–4 parking photos');next.publicPhotoFiles=d.photoIndexes.map(i=>files[i]);next.publicPhotoFile=next.publicPhotoFiles[0];next.photoVersion=crypto.randomBytes(8).toString('hex');}
        if(h.status==='approved'&&!publicationProblems(next).length){next.status='published';next.publishedAt=new Date().toISOString();next.publicPhotoFiles=(next.publicPhotoFiles?.length?next.publicPhotoFiles:next.photoFiles||[next.photoFile]).filter(Boolean);next.publicPhotoFile=next.publicPhotoFiles[0];next.reason='';await notifications.resource('host',next,'published',next.publishedAt);}
        next.adminChanges=[...(h.adminChanges||[]),{at:new Date().toISOString(),actorId:req.adminId,action:'edit_listing'}];await fs.writeFile(path.join(hostRoot,h.id,'record.json'),JSON.stringify(next));return json(res,200,hostSummary(next));
      });
    }
    const orderFee=/^\/api\/admin\/bookings\/([a-f0-9-]{36})\/fee$/.exec(url.pathname);
    if(orderFee&&req.method==='POST'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});const initial=await readBooking(orderFee[1]);if(!initial)return json(res,404,{error:'Booking not found'});
      return await withSpaceLock(initial.spaceId,async()=>{const b=await readBooking(initial.id),d=await input(req);if(!Number.isInteger(d.platformFeePaise)||d.platformFeePaise<0||d.platformFeePaise>100000)throw new security.HttpError(400,'Check fee amount');if(b.cash||b.payments?.length||!['pending','confirmed'].includes(b.status)||Date.parse(b.start)<=Date.now())throw new security.HttpError(409,'Only unpaid future orders without payment attempts can change fee');b.platformFeePaise=d.platformFeePaise;b.feeChangedAt=new Date().toISOString();await saveBooking(b);return json(res,200,await bookingView(b));});
    }
    const hostContact=/^\/api\/admin\/hosts\/([a-f0-9-]{36})\/(contact|reactivate)$/.exec(url.pathname);
    if(hostContact && req.method==='POST'){
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const d=await input(req);
      if(typeof d.note!=='string'||d.note.trim().length<10||d.note.length>500||/[<>\x00-\x1f]/.test(d.note))return json(res,400,{error:'Record a plain-text contact outcome or reason (10–500 characters)'});
      return withSpaceLock(hostContact[1],async()=>{
        const h=await readHost(hostContact[1]);if(!h)return json(res,404,{error:'Host not found'});
        const at=new Date().toISOString();
        if(hostContact[2]==='contact'){
          if(!['answered','no_answer','unreachable'].includes(d.outcome))return json(res,400,{error:'Choose a contact outcome'});
          h.contactAttempts=[...(h.contactAttempts||[]),{at,outcome:d.outcome,note:d.note.trim(),actorId:req.adminId}].slice(-50);
        }else{
          if(h.status!=='suspended')return json(res,409,{error:'Only inactive listings can be reactivated'});
          if(publicationProblems(h).length)return json(res,409,{error:'Resolve publication checks before reactivating'});
          h.status='published';h.reason='';h.reactivationRequestedAt=null;
          h.adminChanges=[...(h.adminChanges||[]),{at,action:'reactivate',reason:d.note.trim(),actorId:req.adminId}];
        }
        await fs.writeFile(path.join(hostRoot,h.id,'record.json'),JSON.stringify(h),{mode:0o600});
        if(hostContact[2]==='reactivate')await notifications.resource('host',h,'reactivated',at);
        return json(res,200,hostSummary(h));
      });
    }
    const hostReturn=/^\/api\/accounts\/host\/([a-f0-9-]{36})\/reactivate$/.exec(url.pathname);
    if(hostReturn && req.method==='POST'){
      const user=await accounts.authenticate(req);if(!user)return json(res,401,{error:'Sign in required'});
      return withSpaceLock(hostReturn[1],async()=>{
        const h=await readHost(hostReturn[1]);if(!h||h.ownerId!==user.id)return json(res,404,{error:'Host listing not found'});
        if(h.status!=='suspended')return json(res,409,{error:'This listing is not inactive'});
        if(!h.reactivationRequestedAt){h.reactivationRequestedAt=new Date().toISOString();await fs.writeFile(path.join(hostRoot,h.id,'record.json'),JSON.stringify(h),{mode:0o600});}
        return json(res,200,hostSummary(h));
      });
    }
    const listingAdmin = /^\/api\/admin\/hosts\/([a-f0-9-]{36})\/(pricing|deactivate)$/.exec(url.pathname);
    if(listingAdmin && req.method==='POST') {
      if(!await isAdmin(req))return json(res,403,{error:'Administrator access required'});
      const data=await input(req);
      return await withSpaceLock(listingAdmin[1],async()=>{
        const record=await readHost(listingAdmin[1]);
        if(!record)return json(res,404,{error:'Host application not found'});
        if(typeof data.reason!=='string'||!data.reason.trim()||data.reason.length>500||/[<>\x00-\x1f]/.test(data.reason))return json(res,400,{error:'Enter a plain-text reason (maximum 500 characters)'});
        const previousPlatformFeePaise=record.platformFeePaise??0;
        if(listingAdmin[2]==='pricing') {
          const rates=pricing.validateRates(data.rates);
          if(!rates||!pricing.compatibleSchedule(rates,record.hours))return json(res,400,{error:'Check prices and opening hours'});
          if(record.revision)return json(res,409,{error:'Review the pending listing changes before changing prices'});
          if(data.platformFeePaise!==undefined&&(!Number.isSafeInteger(data.platformFeePaise)||data.platformFeePaise<0||data.platformFeePaise>100000))return json(res,400,{error:'Platform fee must be between ₹0 and ₹1,000'});
          if(data.platformFeePaise!==undefined)record.platformFeePaise=data.platformFeePaise;
          if(data.vehicleRates!==undefined){const perVehicle=pricing.validateVehicleRates(data.vehicleRates);if(Object.values(perVehicle).some(r=>!pricing.compatibleSchedule(r,record.hours)))throw new security.HttpError(400,'Vehicle prices must fit opening hours');record.vehicleRates=perVehicle;}
          record.rates=rates;record.price=rates.hourly||null;
        } else {
          if(record.status!=='published')return json(res,409,{error:'Only published listings can be removed'});
          if(data.availabilityGroup!==undefined&&!/^[a-f0-9-]{36}$/.test(data.availabilityGroup))return json(res,400,{error:'Invalid availability group'});
          record.status='suspended';record.reason=data.reason.trim();record.suspendedAt=new Date().toISOString();record.availabilityGroup=data.availabilityGroup||null;
        }
        record.adminChanges=[...(record.adminChanges||[]),{action:listingAdmin[2],reason:data.reason.trim(),actorId:req.adminId,at:new Date().toISOString(),rates:record.rates,platformFeePaise:record.platformFeePaise??0,previousPlatformFeePaise,vehicleRates:record.vehicleRates||{}}];
        await fs.writeFile(path.join(hostRoot,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
        await notifications.resource('host',record,listingAdmin[2],record.adminChanges.at(-1).at);
        return json(res,200,hostSummary(record));
      });
    }
    const publish = /^\/api\/admin\/hosts\/([a-f0-9-]{36})\/publish$/.exec(url.pathname);
    if (publish && req.method === 'POST') {
      if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
      const record = await readHost(publish[1]);
      if (!record) return json(res,404,{error:'Host application not found'});
      if (record.status !== 'ready_for_publication' || !record.entrance ||
          !record.publicPhotoFile || !record.title || !inIndia(record.entrance.latitude,record.entrance.longitude)) {
        return json(res,409,{error:'Entrance, photo, and host approval are required'});
      }
      record.status = 'published';
      record.publishedAt = new Date().toISOString();
      await fs.writeFile(path.join(hostRoot,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
        await notifications.resource('host',record,record.revision?'revision_pending':record.status,crypto.createHash('sha256').update(JSON.stringify({revision:record.revision,note:record.revisionNote,status:record.status})).digest('hex'));
      return json(res,200,hostSummary(record));
    }
    const hostMatch = /^\/api\/hosts\/([a-f0-9-]{36})(?:\/photos\/(space|proof|listing))?$/.exec(url.pathname);
    if (hostMatch && req.method === 'GET') {
      const record = await readHost(hostMatch[1]);
      if (!record) return json(res,404,{error:'Host application not found'});
      if (hostMatch[2]) {
        if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
        const indexText=url.searchParams.get('index')||'0';
        if(!/^[0-3]$/.test(indexText))return json(res,400,{error:'Invalid photo index'});
        const filename = hostMatch[2] === 'space' ? (record.photoFiles||[record.photoFile])[Number(indexText)] :
          hostMatch[2] === 'proof' ? record.proofFile : (record.publicPhotoFiles||[record.publicPhotoFile])[Number(indexText)];
        if (!filename) return json(res,404,{error:'Photo not found'});
        res.writeHead(200,{'Content-Type':filename.endsWith('.png')?'image/png':'image/jpeg',
          'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        return res.end(await fs.readFile(path.join(hostRoot,record.id,filename)));
      }
      const hash = crypto.createHash('sha256').update(String(req.headers['x-verification-token']||'')).digest('hex');
      if (!await hostAccess(req,record)) return json(res,401,{error:'Host account required'});
      return json(res,200,{id:record.id,status:record.status,reason:record.reason||'',
        revisionStatus:record.revision?'pending':'',revisionNote:record.revisionNote||'',
        current:{...capabilities.publicView(record),name:record.name,phone:record.phone,address:record.address,
          capacity:record.capacity,price:record.price,rates:pricing.ratesFor(record),vehicleRates:record.vehicleRates||{},hours:record.hours,
          entrance:record.entrance||null,covered:record.covered,ev:record.ev,title:record.title||''}});
    }
    const reviewMatch = /^\/api\/admin\/hosts\/([a-f0-9-]{36})\/review$/.exec(url.pathname);
    if (reviewMatch && req.method === 'POST') {
      if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
      return await withSpaceLock(reviewMatch[1],async()=>{
        const record = await readHost(reviewMatch[1]);
        if (!record) return json(res,404,{error:'Host application not found'});
        if (!['pending','more_info'].includes(record.status)) {
          return json(res,409,{error:'This application is not awaiting initial review'});
        }
        const data = await input(req);
        if (!['approved','rejected','more_info'].includes(data.status) ||
            (data.status !== 'approved' &&
              (typeof data.reason !== 'string' || !data.reason.trim() || data.reason.length > 500))) {
          return json(res,400,{error:'Choose a decision and give a reason'});
        }
        if(data.status==='approved'){
          if(publicationProblems(record).length){record.status='approved';}else{
          record.status='published';record.publishedAt=new Date().toISOString();
          record.publicPhotoFiles=(record.publicPhotoFiles?.length?record.publicPhotoFiles:record.photoFiles||[record.photoFile]).filter(Boolean);record.publicPhotoFile=record.publicPhotoFiles[0];}
        }else record.status = data.status;
        record.reason = data.status==='approved'&&record.status==='approved'?'Complete before publication: '+publicationProblems(record).join(', '):typeof data.reason === 'string' ? data.reason.trim() : '';
        record.reviewedAt = new Date().toISOString();
        await fs.writeFile(path.join(hostRoot,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
        await notifications.resource('host',record,record.revision?'revision_pending':record.status,crypto.createHash('sha256').update(JSON.stringify({revision:record.revision,note:record.revisionNote,status:record.status})).digest('hex'));
        return json(res,200,hostSummary(record));
      });
    }
    if (url.pathname === '/api/admin/verifications' && req.method === 'GET') {
      if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
      const items = await fs.readdir(root,{withFileTypes:true});
      const records = await Promise.all(items.filter(e=>e.isDirectory()).map(e=>read(e.name)));
      return json(res,200,(await Promise.all(records.filter(Boolean).map(async r=>({...summary(r),owner:await operations.customer(r.ownerId)})))).sort((a,b)=>b.createdAt.localeCompare(a.createdAt)));
    }
    const reviewVehicle = /^\/api\/verifications\/([a-f0-9-]{36})\/review$/.exec(url.pathname);
    if (reviewVehicle && req.method === 'POST') {
      if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
      const record=await read(reviewVehicle[1]);
      if(!record)return json(res,404,{error:'Submission not found'});
      if(record.status!=='pending')return json(res,409,{error:'Vehicle already reviewed'});

      const data=await input(req);
      if(!['approved','rejected'].includes(data.status) ||
        data.status==='rejected' &&
          (typeof data.reason!=='string'||!data.reason.trim()||data.reason.length>500)) {
        return json(res,400,{error:'Choose approve or provide a rejection reason'});
      }
      if(data.status==='approved'&&record.rcRequired&&!record.rcFile)return json(res,409,{error:'Registration certificate required before approval'});
      record.status=data.status;
      record.reason=data.status==='rejected'?data.reason.trim():'';
      record.reviewedAt=new Date().toISOString();
      await fs.writeFile(path.join(root,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
      await notifications.resource('vehicle',record,record.status,record.revisionNumber||0);
      return json(res,200,summary(record));
    }
    const match = /^\/api\/verifications\/([a-f0-9-]{36})(?:\/(approve|photos\/(licence|vehicle|rc)))?$/.exec(url.pathname);
    if (match) {
      const record = await read(match[1]);
      if (!record) return json(res,404,{error:'Submission not found'});
      if (match[2] === 'approve' && req.method === 'POST') {
        if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
        if(record.status!=='pending')return json(res,409,{error:'Vehicle already reviewed'});
        if(record.rcRequired&&!record.rcFile)return json(res,409,{error:'Registration certificate required before approval'});
        record.status = 'approved';
        await fs.writeFile(path.join(root,record.id,'record.json'),JSON.stringify(record),{mode:0o600});
      await notifications.resource('vehicle',record,record.status,record.revisionNumber||0);
        return json(res,200,summary(record));
      }
      if (match[3] && req.method === 'GET') {
        if (!await isAdmin(req)) return json(res,403,{error:'Administrator access required'});
        const file = match[3] === 'licence' ? record.licenceFile : match[3] === 'rc' ? record.rcFile : record.vehicleFile;
        if(!file)return json(res,404,{error:'This document has not been submitted'});
        res.writeHead(200,{'Content-Type':file.endsWith('.png')?'image/png':'image/jpeg','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        return res.end(await fs.readFile(path.join(root,record.id,file)));
      }
      if (!match[2] && req.method === 'GET') {
        const user=await accounts.authenticate(req);
        if(record.ownerId) {
          if(user?.id!==record.ownerId)return json(res,401,{error:'Account required'});
        } else {
          const hash = crypto.createHash('sha256').update(String(req.headers['x-verification-token']||'')).digest('hex');
          if (!same(hash,record.tokenHash)) return json(res,401,{error:'Submission token required'});
        }
        return json(res,200,{id:record.id,status:record.status});
      }
    }
    return json(res,404,{error:'Not found'});
  } catch (e) {
    if(store?.inTransaction)throw e;
    const safe=security.safeError(e);
    if(safe.status===413)res.setHeader('Connection','close');
    if(safe.status>=500)console.error(JSON.stringify({event:'request_failed',requestId,code:typeof e.code==='string'?e.code:'INTERNAL_ERROR'}));
    return json(res,safe.status,{...safe.body,requestId});
  }
}
async function setup() {
  if(production && (!store || !process.env.PARKSPACE_ADMIN_EMAIL || !process.env.PARKSPACE_ADMIN_PASSWORD))throw Error('Production requires MongoDB and an administrator bootstrap account');
  if(production && process.env.PARKSPACE_RESET_DEV==='1')throw Error('Production debug recovery is prohibited');
  const origins=security.normalizeOrigins(process.env.PARKSPACE_ALLOWED_ORIGINS || process.env.PARKSPACE_WEB_ORIGIN);
  if(production && [...origins].some(origin=>!origin.startsWith('https://')))throw Error('Production allowed origins require HTTPS');
  if(store)await store.init();
  await fs.mkdir(root,{recursive:true,mode:0o700});
  await fs.mkdir(hostRoot,{recursive:true,mode:0o700});
  await fs.mkdir(bookingRoot,{recursive:true,mode:0o700});
  await fs.mkdir(path.join(root,'support'),{recursive:true,mode:0o700});
  await accounts.init();
  await identity.init();
  if(process.env.PARKSPACE_ADMIN_EMAIL && process.env.PARKSPACE_ADMIN_PASSWORD)await accounts.bootstrapAdmin(process.env.PARKSPACE_ADMIN_EMAIL,process.env.PARKSPACE_ADMIN_PASSWORD);
  const keyFile = path.join(root,'admin-key');
  if(!production)
  {
  try { adminKey = (await fs.readFile(keyFile,'utf8')).trim(); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    adminKey = crypto.randomBytes(24).toString('hex');
    await fs.writeFile(keyFile,adminKey+'\n',{mode:0o600,flag:'wx'});
  }
  }
 }
let initialization;
function initialize() {
  return initialization ||= setup().catch(error=>{initialization=null;throw error;});
}
async function start()
{
  await initialize();
  const server=http.createServer(handler);server.requestTimeout=30000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  const running=server.listen(port,process.env.PARKSPACE_BIND || '127.0.0.1',()=>{
    console.log('Admin page: http://127.0.0.1:'+port+'/admin');
    console.log('ZONR storage: '+(store?'MongoDB':'local files (development only)'));
    console.log('Admin access uses a role-protected account. Local fallback key stays in private storage.');
  });
  const recoveryTimer=setInterval(()=>{accounts.trackDelivery(accounts.flushRecovery());promotions.flush().catch(()=>console.error(JSON.stringify({event:'promotion_worker_failed'})));notifications.lifecycle().catch(()=>{});notifications.flush().catch(()=>{});},30000);recoveryTimer.unref();
  server.once('close',()=>clearInterval(recoveryTimer));
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{server.close(async()=>{if(store)await store.close();process.exit(0);});setTimeout(()=>process.exit(1),10000).unref();});
  return running;
}
if (require.main === module) start().catch(()=>{console.error('ZONR startup failed. Check private configuration, database availability and port.');process.exitCode=1;});
module.exports={start,initialize,handler,flushRecovery:()=>accounts.waitForRecovery(),flushBackground:async()=>{await promotions.flush();await notifications.lifecycle();await Promise.all([accounts.waitForRecovery(),notifications.flush(),telemetry.flush()]);}};
