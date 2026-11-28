'use strict';
const crypto=require('node:crypto');
const path=require('node:path');
const {HttpError}=require('./security');
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
const codeOf=value=>{if(typeof value!=='string'||!/^[-A-Z0-9]{3,30}$/.test(value.trim().toUpperCase()))throw new HttpError(400,'Use a coupon code of 3–30 letters, numbers or hyphens');return value.trim().toUpperCase();};
class Promotions {
  constructor({store,fs,root,locked,notify}){Object.assign(this,{store,fs,root,locked,notify});}
  async rows(kind){if(this.store)return this.store.records(kind);const dir=path.join(this.root,kind);return Promise.all((await this.fs.readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;})).filter(n=>/^[a-f0-9-]{36}\.json$/.test(n)).map(async n=>JSON.parse(await this.fs.readFile(path.join(dir,n),'utf8'))));}
  async save(kind,row){const dir=path.join(this.root,kind);await this.fs.mkdir(dir,{recursive:true});const file=path.join(dir,row.id+'.json');await this.fs.writeFile(file+'.tmp',JSON.stringify(row));await this.fs.rename(file+'.tmp',file);}
  async findCoupon(code){if(this.store)return (await this.store.operation(session=>this.store.db.collection('coupons').findOne({'value.code':code},{session})))?.value;return (await this.rows('coupons')).find(c=>c.code===code);}
  async recipients(data){
    if(!['all','selected'].includes(data.audience))throw new HttpError(400,'Choose all users or selected users');
    if(data.audience==='all')return [];
    if(!Array.isArray(data.recipients)||!data.recipients.length||data.recipients.length>200||data.recipients.some(id=>typeof id!=='string'||!/^[-a-f0-9]{36}$/.test(id)))throw new HttpError(400,'Select 1–200 existing users');
    const ids=[...new Set(data.recipients)];
    if(!this.store)throw new HttpError(503,'Recipient selection requires the database');
    const count=await this.store.operation(session=>this.store.db.collection('accounts').countDocuments({'value.id':{$in:ids},'value.role':{$ne:'admin'}},{session}));
    if(count!==ids.length)throw new HttpError(400,'Some selected users are unavailable');return ids;
  }
  async users(q=''){
    if(!this.store)throw new HttpError(503,'User directory requires the database');
    if(q.length>100)throw new HttpError(400,'Search is too long');
    const escaped=q.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const filter={'value.role':{$ne:'admin'},...(q?{$or:[{'value.email':{$regex:escaped,$options:'i'}},{'value.profile.name':{$regex:escaped,$options:'i'}}]}:{})};
    return this.store.db.collection('accounts').find(filter,{projection:{'value.id':1,'value.email':1,'value.profile.name':1,'value.marketingEnabled':1}}).sort({_id:1}).limit(100).map(d=>({id:d.value.id,email:d.value.email.endsWith('@identity.parkspace.invalid')?'':d.value.email,name:d.value.profile?.name||'',offers:d.value.marketingEnabled===true})).toArray();
  }
  async createCoupon(data,actor){
    const code=codeOf(data.code);const recipients=await this.recipients(data);
    if(!['fixed','percent'].includes(data.type)||!Number.isSafeInteger(data.value)||data.value<1||data.value>(data.type==='percent'?100:1000000)||!Number.isSafeInteger(data.maxUses)||data.maxUses<1||data.maxUses>1000000||!Number.isSafeInteger(data.minSpend)||data.minSpend<0||data.minSpend>1000000||!Number.isSafeInteger(data.maxDiscount)||data.maxDiscount<1||data.maxDiscount>1000000||!Number.isFinite(Date.parse(data.expiresAt))||Date.parse(data.expiresAt)<=Date.now()||Date.parse(data.expiresAt)>Date.now()+366*86400000)throw new HttpError(400,'Check discount, limits and expiry (within one year)');
    return this.locked('coupon:'+code,async()=>{if(await this.findCoupon(code))throw new HttpError(409,'This coupon code already exists');const row={id:crypto.randomUUID(),code,type:data.type,value:data.value,maxUses:data.maxUses,minSpend:data.minSpend,maxDiscount:data.maxDiscount,expiresAt:new Date(data.expiresAt).toISOString(),audience:data.audience,recipients,allowFree:data.allowFree===true,active:true,createdAt:new Date().toISOString(),createdBy:actor};await this.save('coupons',row);return row;});
  }
  async disableCoupon(value){const code=codeOf(value);return this.locked('coupon:'+code,async()=>{const c=await this.findCoupon(code);if(!c)throw new HttpError(404,'Coupon not found');c.active=false;await this.save('coupons',c);return c;});}
  async discount(code,user,total){
    const c=await this.findCoupon(codeOf(code));
    if(!c||!c.active||Date.parse(c.expiresAt)<=Date.now()||c.audience==='selected'&&!c.recipients.includes(user.id))throw new HttpError(400,'Coupon is unavailable for your account');
    if(total<c.minSpend)throw new HttpError(400,`Minimum parking charge for this coupon is ₹${c.minSpend}`);
    let used,own;
    if(this.store){const f={'value.couponCode':c.code};[used,own]=await Promise.all([this.store.operation(session=>this.store.db.collection('bookings').countDocuments(f,{session})),this.store.operation(session=>this.store.db.collection('bookings').countDocuments({...f,'value.customerId':user.id},{session}))]);}
    else {const b=await this.rows('bookings');used=b.filter(b=>b.couponCode===c.code).length;own=b.some(b=>b.couponCode===c.code&&b.customerId===user.id);}
    if(own||used>=c.maxUses)throw new HttpError(409,own?'This account has already used this coupon':'This coupon has reached its use limit');
    const discount=Math.min(total-(c.allowFree?0:1),c.maxDiscount,c.type==='fixed'?c.value:Math.floor(total*c.value/100));
    if(discount<1)throw new HttpError(400,'Coupon cannot reduce this parking charge');
    return {couponCode:c.code,originalTotal:total,discount,total:total-discount};
  }
  async createCampaign(data,actor,poster){
    if(!this.store)throw new HttpError(503,'Promotions require the database');
    const recipients=await this.recipients(data);
    if(typeof data.title!=='string'||!data.title.trim()||data.title.length>100||typeof data.body!=='string'||!data.body.trim()||data.body.length>1000)throw new HttpError(400,'Enter a title (100 characters) and message (1,000 characters)');
    const row={id:crypto.randomUUID(),title:data.title.trim(),body:data.body.trim(),audience:data.audience,recipients,status:'draft',processed:0,delivered:0,createdAt:new Date().toISOString(),createdBy:actor};
    if(poster){await this.fs.mkdir(path.join(this.root,'campaign-posters'),{recursive:true});await this.fs.writeFile(path.join(this.root,'campaign-posters',row.id+'.jpg'),poster);row.hasPoster=true;}
    await this.save('campaigns',row);return row;
  }
  async campaign(id){return (await this.store.operation(session=>this.store.db.collection('campaigns').findOne({_id:id},{session})))?.value;}
  async send(id){return this.locked('campaign:'+id,async()=>{const row=await this.campaign(id);if(!row)throw new HttpError(404,'Promotion not found');if(row.status!=='draft')return row;row.status='sending';row.sentAt=new Date().toISOString();await this.save('campaigns',row);return row;});}
  async flush(){
    if(!this.store||this.running)return;this.running=true;
    try{const jobs=await this.store.db.collection('campaigns').find({'value.status':'sending'}).limit(2).toArray();
      for(const job of jobs)await this.locked('campaign:'+job._id,async()=>{
        const c=await this.campaign(job._id);if(c?.status!=='sending')return;
        const f={'value.role':{$ne:'admin'},'value.createdAt':{$lte:c.sentAt},...(c.cursor?{_id:{$gt:c.cursor}}:{}),...(c.audience==='selected'?{'value.id':{$in:c.recipients}}:{})};
        const users=await this.store.operation(session=>this.store.db.collection('accounts').find(f,{session}).sort({_id:1}).limit(25).toArray());
        for(const row of users){if(row.value.marketingEnabled===true){await this.notify(c,row.value.id);c.delivered++;}c.processed++;c.cursor=row._id;}
        if(users.length<25)c.status='sent';await this.save('campaigns',c);
      });
    }finally{this.running=false;}
  }
}
module.exports={Promotions,codeOf};
