// MongoDB persistence for the existing domain store. Paths are internal identifiers,
// never supplied by clients. File mode is retained only for isolated legacy tests.
const path = require('node:path');
const {AsyncLocalStorage} = require('node:async_hooks');
const {MongoClient, Binary} = require('mongodb');
const context = new AsyncLocalStorage();

class MongoPersistence {
  constructor(root, uri, database = 'parkspace') {
    if (!/^parkspace(?:_[a-z0-9_]+)?$/.test(database)) throw Error('Use a dedicated ZONR database');
    this.root = root;
    this.client = new MongoClient(uri, {serverSelectionTimeoutMS:10000, maxPoolSize:20,
      ...(process.env.NODE_ENV==='production'?{tls:true}:{})});
    this.database = database;
    this.kind = 'mongodb';
  }
  async init() {
    await this.client.connect();
    this.db = this.client.db(this.database);
    const hello = await this.db.admin().command({hello:1});
    if (!hello.setName && hello.msg !== 'isdbgrid') throw Error('MongoDB requires a replica set for booking transactions');
    for (const name of ['accounts','password_resets','email_outbox','auth_challenges','vehicles','hosts','bookings','assets','settings','guards','audit','rate_limits','support','notifications','push_devices','push_jobs','system_events','booking_sequences','coupons','campaigns','posters','poster_views','referral_stats','program_settings']) {
      if (!(await this.db.listCollections({name}).toArray()).length) await this.db.createCollection(name).catch(error=>{if(error.code!==48)throw error;});
    }
    await this.db.collection('accounts').createIndex({'value.email':1},{unique:true});
    await this.db.collection('accounts').createIndex({'value.id':1},{unique:true,sparse:true});
    await this.db.collection('bookings').createIndex({'value.reference':1},{unique:true,sparse:true});
    await this.db.collection('bookings').createIndex({'value.status':1,'value.start':1,'value.end':1});
    for(const name of ['push_devices','push_jobs'])await this.db.collection(name).createIndex({expiresAt:1},{expireAfterSeconds:0});
    await this.db.collection('system_events').createIndex({expiresAt:1},{expireAfterSeconds:0});
    await this.db.collection('system_events').createIndex({at:-1,status:1});
    await this.db.collection('coupons').createIndex({'value.code':1},{unique:true});
    await this.db.collection('campaigns').createIndex({'value.status':1});
    await this.db.collection('bookings').createIndex({'value.couponCode':1,'value.customerId':1});
    await this.db.collection('notifications').dropIndex('expiresAt_1').catch(e=>{if(![27,26].includes(e.code))throw e;});
    await this.db.collection('accounts').createIndex({'value.referralCode':1},{unique:true,sparse:true});
    await this.db.collection('accounts').createIndex({'value.referredBy':1});
    await this.db.collection('poster_views').createIndex({ownerId:1,posterId:1},{unique:true});
    await this.db.collection('poster_views').createIndex({posterId:1});
    await this.db.collection('bookings').createIndex({'value.arrival.at':-1},{sparse:true});
    await this.db.collection('accounts').createIndex({'value.createdAt':-1,_id:1});
    await this.db.collection('audit').createIndex({actorId:1,at:-1});
    await this.db.collection('coupons').createIndex({'value.recipients':1,'value.createdBy':1});
    await this.db.collection('notifications').createIndex({recipientId:1,createdAt:-1});
    await this.db.collection('push_devices').createIndex({recipientId:1,installationId:1});
    await this.db.collection('push_jobs').createIndex({status:1,nextAttempt:1,leaseUntil:1});
    await this.db.collection('accounts').createIndex({'value.sessions.hash':1});
    await this.db.collection('vehicles').createIndex({'value.ownerId':1});
    await this.db.collection('hosts').createIndex({'value.ownerId':1});
    await this.db.collection('hosts').createIndex({'value.status':1});
    await this.db.collection('bookings').createIndex({'value.spaceId':1,'value.status':1,'value.end':1,'value.start':1});
    await this.db.collection('bookings').createIndex({'value.customerId':1,'value.createdAt':-1});
    await this.db.collection('bookings').createIndex({'value.spaceId':1,'value.charging.chargerId':1},{name:'active_charging_ports',partialFilterExpression:{'value.charging.status':'active'}});
    await this.db.collection('bookings').createIndex({'value.spaceId':1,'value.end':1},{name:'published_review_stats',partialFilterExpression:{'value.review.rating':{$exists:true},'value.status':'confirmed'}});
    await this.db.collection('support').createIndex({'value.ownerId':1,'value.createdAt':-1});
    await this.db.collection('bookings').createIndex({'value.spaceId':1,'value.review.visible':1,'value.status':1,'value.end':1});
    await this.db.collection('bookings').createIndex({'value.customerId':1,'value.requestId':1},
      {unique:true,partialFilterExpression:{'value.requestId':{$type:'string'}}});
    await this.db.collection('rate_limits').createIndex({expiresAt:1},{expireAfterSeconds:0});
    await this.db.collection('password_resets').createIndex({expiresAt:1},{expireAfterSeconds:0});
    await this.db.collection('email_outbox').createIndex({expiresAt:1},{expireAfterSeconds:0});
    await this.db.collection('email_outbox').createIndex({status:1,nextAttempt:1,leaseUntil:1});
    await this.db.collection('auth_challenges').createIndex({expiresAt:1},{expireAfterSeconds:0});
  }
  identify(file) {
    const rel = path.relative(this.root, path.resolve(file)).split(path.sep);
    if (rel[0] === '..' || path.isAbsolute(rel[0])) throw Error('Private storage path rejected');
    const uuid = /^[a-f0-9-]{36}$/;
    let collection, id;
    if (rel[0] === 'accounts' && /^[a-f0-9]{64}\.json$/.test(rel[1]||'')) {
      collection='accounts';id=rel[1].slice(0,-5);
    } else if (rel[0] === 'auth-challenges' && /^[a-f0-9]{64}\.json$/.test(rel[1]||'')) {
      collection='auth_challenges';id=rel[1].slice(0,-5);
    } else if (rel[0] === 'password-resets' && /^[a-f0-9]{64}\.json$/.test(rel[1]||'')) {
      collection='password_resets';id=rel[1].slice(0,-5);
    } else if (['bookings','support','coupons','campaigns','posters'].includes(rel[0]) && /^[a-f0-9-]{36}\.json$/.test(rel[1]||'')) {
      collection=rel[0];id=rel[1].slice(0,-5);
    } else if (rel[0] === 'hosts' && uuid.test(rel[1]) && rel[2] === 'record.json') {
      collection='hosts';id=rel[1];
    } else if (uuid.test(rel[0]) && rel[1] === 'record.json') {
      collection='vehicles';id=rel[0];
    } else if (rel.length===1 || rel[0]==='password-resets' && rel[1]==='secret') {
      collection='settings';id=rel.join('/');
    } else {collection='assets';id=rel.join('/');}
    return {collection,id,json:['accounts','password_resets','auth_challenges','bookings','hosts','vehicles','support','coupons','campaigns','posters'].includes(collection)};
  }
  async operation(fn) {
    const state=context.getStore();
    if (!state) return fn(undefined);
    // The Node driver forbids parallel operations inside a transaction.
    const result=state.queue.then(()=>fn(state.session));
    state.queue=result.catch(()=>{});
    return result;
  }
  async readFile(file, encoding) {
    const item=this.identify(file);
    const doc=await this.operation(session=>this.db.collection(item.collection).findOne({_id:item.id},{session}));
    if (!doc) {const e=Error('Storage record not found');e.code='ENOENT';throw e;}
    const data=item.json?Buffer.from(JSON.stringify(doc.value)):Buffer.from(doc.value instanceof Binary?doc.value.buffer:doc.value);
    return encoding?data.toString(encoding):data;
  }
  async writeFile(file, value, options={}) {
    // Temporary atomic-write files stay transaction-local, never visible to readers.
    if (String(file).endsWith('.tmp')) {
      const state=context.getStore();
      if (state) {state.temps.set(String(file),value);return;}
      this.temps ||= new Map();this.temps.set(String(file),value);return;
    }
    const item=this.identify(file);
    const doc={_id:item.id,value:item.json?JSON.parse(String(value)):new Binary(Buffer.from(value))};
    if(item.collection==='auth_challenges')doc.expiresAt=new Date(doc.value.expires);
    if(item.collection==='password_resets')doc.expiresAt=new Date(doc.value.expires+3600000);
    await this.operation(session=>options.flag==='wx'
      ? this.db.collection(item.collection).insertOne(doc,{session}).catch(e=>{if(e.code===11000)e.code='EEXIST';throw e;})
      : this.db.collection(item.collection).replaceOne({_id:item.id},doc,{upsert:true,session}));
  }
  async rename(from,to) {
    const temps=context.getStore()?.temps||this.temps;
    if (!temps?.has(String(from))) throw Error('Atomic write was not prepared');
    await this.writeFile(to,temps.get(String(from)));temps.delete(String(from));
  }
  async unlink(file) {(context.getStore()?.temps||this.temps)?.delete(String(file));}
  async mkdir() {} // MongoDB collections replace directories.
  async readdir(dir,options={}) {
    const rel=path.relative(this.root,path.resolve(dir));
    const collection=['hosts','bookings','accounts','support','coupons','campaigns','posters'].includes(rel)?rel:'vehicles';
    const rows=await this.operation(session=>this.db.collection(collection).find({},{session,projection:{_id:1}}).toArray());
    return rows.map(r=> {
      const name=['bookings','accounts','support','coupons','campaigns','posters'].includes(collection)?r._id+'.json':r._id;
      return options.withFileTypes?{name,isDirectory:()=>true}:name;
    });
  }
  async authenticate(tokenHash,now) {
    const doc=await this.operation(session=>this.db.collection('accounts').findOne({
      'value.sessions':{$elemMatch:{hash:tokenHash,expires:{$gt:now}}}},{session}));
    return doc?.value||null;
  }
  // Filters are constructed by trusted server code, never accepted from clients.
  async records(collection, filter = {}) {
    if (!['hosts','vehicles','bookings','support','coupons','campaigns','posters'].includes(collection)) throw Error('Unsupported record collection');
    const rows=await this.operation(session=>this.db.collection(collection)
      .find(filter,{session,projection:{value:1,_id:0}}).toArray());
    return rows.map(row=>row.value);
  }
  async guard(key) {
    const state=context.getStore();
    if (state.keys.has(key)) return;

    try {
      await this.operation(session=>this.db.collection('guards').updateOne({_id:key},{$inc:{version:1}},{upsert:true,session}));
    } catch(error) {
      if(error.code===11000) error.addErrorLabel('TransientTransactionError');
      throw error;
    }
    state.keys.add(key);
  }
  async locked(key,fn) {
    if (context.getStore()) {await this.guard(key);return fn();}
    const session=this.client.startSession();
    let replies=[];
    try {
      const result=await session.withTransaction(async()=>context.run({session,queue:Promise.resolve(),temps:new Map(),replies:[],keys:new Set()},async()=>{
        replies=context.getStore().replies;
        await this.guard(key);
        return fn();
      }),{readConcern:{level:'snapshot'},writeConcern:{w:'majority'},maxCommitTimeMS:10000});
      for(const reply of replies) reply();
      return result;
    } finally {await session.endSession();}
  }
  deferReply(reply) {
    const state=context.getStore();if(!state)return false;
    state.replies.push(reply);return true;
  }
  afterCommit(operation){
    if(!this.deferReply(()=>context.exit(operation)))context.exit(operation);
  }
  get inTransaction(){return !!context.getStore();}
  async rateLimit(key,limit,windowMs) {
    const bucket=Math.floor(Date.now()/windowMs),id=key+':'+bucket;
    const doc=await this.db.collection('rate_limits').findOneAndUpdate({_id:id},
      {$inc:{count:1},$setOnInsert:{expiresAt:new Date((bucket+2)*windowMs)}},{upsert:true,returnDocument:'after'});
    return {allowed:doc.count<=limit,retryAfter:Math.max(1,Math.ceil(((bucket+1)*windowMs-Date.now())/1000))};
  }
  async ping() {await this.db.command({ping:1});}
  async close() {await this.client.close();}
}
module.exports={MongoPersistence};
