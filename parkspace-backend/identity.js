'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const {HttpError} = require('./security');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const validPhone = value => typeof value === 'string' && /^\+91[6-9]\d{9}$/.test(value);
const failCode = () => new HttpError(400,'That code is invalid or expired. Request a new code and retry.');

class Identity {
  constructor(accounts, options = {}) {
    this.accounts = accounts;
    this.config = options.config || process.env;
    this.fetch = options.fetch || fetch;
    this.now = options.now || Date.now;
    this.verify = options.verify || ((provider, token, nonce) => this.verifyToken(provider, token, nonce));
    this.root = options.root || path.join(path.dirname(accounts.root),'auth-challenges');
    this.keys = new Map();
  }
  async init() { await this.accounts.fs.mkdir(this.root,{recursive:true,mode:0o700}); }
  configured(provider) {
    const c = this.config;
    if (provider === 'phone') return !!(c.PARKSPACE_TWILIO_ACCOUNT_SID && c.PARKSPACE_TWILIO_AUTH_TOKEN && c.PARKSPACE_TWILIO_VERIFY_SERVICE_SID);
    if (provider === 'google') return !!c.PARKSPACE_GOOGLE_SERVER_CLIENT_ID;
    if (provider === 'apple') return !!c.PARKSPACE_APPLE_CLIENT_ID;
    return false;
  }
  publicConfig() {
    const c = this.config;
    return {email:true,phone:this.configured('phone'),google:this.configured('google'),apple:this.configured('apple'),
      googleServerClientId:c.PARKSPACE_GOOGLE_SERVER_CLIENT_ID || '',googleIosClientId:c.PARKSPACE_GOOGLE_IOS_CLIENT_ID || ''};
  }
  requireProvider(provider) {
    if (!['phone','google','apple'].includes(provider)) throw new HttpError(400,'Choose a supported sign-in method.');
    if (!this.configured(provider)) throw new HttpError(503,'This sign-in method has not been activated for ZONR yet. Use email and password.');
  }
  file(key) { return path.join(this.root,digest(key)+'.json'); }
  read(key) { return this.accounts.readJson(this.file(key)); }
  write(key, data) { return this.accounts.writeJson(this.file(key),data); }
  lock(key, fn) { return this.accounts.locked('identity:'+key, fn); }
  async challenge(data) {
    const provider = data.provider;
    if (!['google','apple'].includes(provider)) throw new HttpError(400,'Choose Google or Apple.');
    this.requireProvider(provider);
    const nonce = provider === 'google' ? data.nonce : crypto.randomBytes(32).toString('hex');
    if (typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce)) throw new HttpError(400,'Invalid sign-in request.');
    const id = crypto.randomBytes(32).toString('hex');
    await this.write('challenge:'+id,{provider,nonce,expires:this.now()+300000,attempts:0});
    return {challenge:id,nonce,expiresIn:300};
  }
  async verifyToken(provider, token, nonce, keyOverride) {
    const {createRemoteJWKSet,jwtVerify} = await import('jose');
    if (!this.keys.has(provider)) this.keys.set(provider,createRemoteJWKSet(new URL(provider === 'google'
      ? 'https://www.googleapis.com/oauth2/v3/certs' : 'https://appleid.apple.com/auth/keys'),{timeoutDuration:8000}));
    const {payload} = await jwtVerify(token,keyOverride || this.keys.get(provider),{
      algorithms:['RS256'],issuer:provider === 'google' ? ['https://accounts.google.com','accounts.google.com'] : 'https://appleid.apple.com',
      audience:provider === 'google' ? this.config.PARKSPACE_GOOGLE_SERVER_CLIENT_ID : this.config.PARKSPACE_APPLE_CLIENT_ID,
      requiredClaims:['sub','iat','exp','nonce'],maxTokenAge:'10m',clockTolerance:5,currentDate:new Date(this.now()),
    });
    if (payload.nonce !== nonce || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length>255)
      throw new HttpError(401,'Sign-in verification failed. Please retry.');
    // Never take identity, email, phone, role or account IDs from the client.
    const verified = payload.email_verified === true || payload.email_verified === 'true';
    const email = verified && typeof payload.email === 'string' && payload.email.length<=200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)
      ? payload.email.toLowerCase() : '';
    return {provider,subject:payload.sub,email};
  }
  async social(data) {
    const {provider,challenge,idToken} = data;
    this.requireProvider(provider);
    if (!['google','apple'].includes(provider) || typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge) ||
      typeof idToken !== 'string' || idToken.length<100 || idToken.length>12000) throw new HttpError(400,'Invalid sign-in request.');
    const state = await this.lock('challenge:'+challenge,async()=>{
      const item = await this.read('challenge:'+challenge);
      if (!item || item.provider!==provider || item.expires<=this.now() || item.used || item.attempts>=3) throw new HttpError(401,'Sign-in expired. Please retry.');
      item.attempts++; await this.write('challenge:'+challenge,item); return item;
    });
    let identity;
    try { identity = await this.verify(provider,idToken,state.nonce); }
    catch { throw new HttpError(401,'Sign-in verification failed. Please retry.'); }
    return this.lock('external-sessions',async()=>{
      const latest = await this.read('challenge:'+challenge);
      const replay = await this.read('token:'+digest(idToken));
      if (!latest || latest.used || latest.expires<=this.now() || replay && replay.expires>this.now()) throw new HttpError(401,'Sign-in expired or already used. Please retry.');
      latest.used = true;
      await this.write('challenge:'+challenge,latest);
      await this.write('token:'+digest(idToken),{expires:this.now()+3600000});
      return this.accounts.externalSession(identity);
    });
  }
  async twilio(resource, fields) {
    const c = this.config;
    const url = `https://verify.twilio.com/v2/Services/${encodeURIComponent(c.PARKSPACE_TWILIO_VERIFY_SERVICE_SID)}/${resource}`;
    let response;
    try { response = await this.fetch(url,{method:'POST',signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Basic '+Buffer.from(c.PARKSPACE_TWILIO_ACCOUNT_SID+':'+c.PARKSPACE_TWILIO_AUTH_TOKEN).toString('base64'),
        'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)}); }
    catch { throw new HttpError(503,'SMS verification is unavailable. Retry shortly or sign in with email.'); }
    if (!response.ok) {
      if (resource==='VerificationCheck' && [400,404].includes(response.status)) throw failCode();
      if (response.status===429) throw new HttpError(429,'Too many SMS attempts. Wait before trying again.');
      throw new HttpError(503,'SMS verification is unavailable. Retry shortly or sign in with email.');
    }
    return response.json();
  }
  async sendPhone(data) {
    this.requireProvider('phone');
    if (!validPhone(data.phone)) throw new HttpError(400,'Enter a valid Indian mobile number.');
    const id = crypto.randomBytes(32).toString('hex');
    await this.lock('sms-budget',async()=>{
      const key = 'sms-limit:'+data.phone;
      const old = await this.read(key);
      const times = (old?.times || []).filter(time=>time>this.now()-86400000);
      if (times.length>=10 || times.filter(time=>time>this.now()-3600000).length>=5 || times.length && this.now()-times.at(-1)<60000)
        throw new HttpError(429,'Wait before requesting another code. Only five SMS requests per hour are allowed.');
      const day=Math.floor(this.now()/86400000);
      const budget=await this.read('sms-budget');
      const requested=Number(this.config.PARKSPACE_SMS_DAILY_LIMIT || 100);
      const maximum=Number.isSafeInteger(requested)&&requested>=1&&requested<=100000?requested:100;
      const count=budget?.day===day?budget.count:0;
      if(count>=maximum)throw new HttpError(429,'SMS sign-in is temporarily unavailable. Use email and password.');
      await this.write('sms-budget',{day,count:count+1,expires:(day+1)*86400000});
      await this.write(key,{times:[...times,this.now()],expires:this.now()+86400000});
    });
    const sent = await this.twilio('Verifications',{To:data.phone,Channel:'sms'});
    if (sent.status!=='pending' || sent.to!==data.phone || !/^VE[a-fA-F0-9]{32}$/.test(sent.sid || ''))
      throw new HttpError(503,'SMS could not be sent. Retry shortly.');
    await this.write('challenge:'+id,{provider:'phone',phone:data.phone,sid:sent.sid,attempts:0,expires:this.now()+300000});
    return {challenge:id,expiresIn:300,retryAfter:60};
  }
  async checkPhone(data) {
    this.requireProvider('phone');
    if (typeof data.challenge!=='string' || !/^[a-f0-9]{64}$/.test(data.challenge) || typeof data.code!=='string' || !/^\d{6}$/.test(data.code)) throw failCode();
    const key = 'challenge:'+data.challenge;
    const attempt = crypto.randomUUID();
    const state = await this.lock(key,async()=>{
      const item = await this.read(key);
      if (!item || item.provider!=='phone' || item.expires<=this.now() || item.used || item.attempts>=5) throw failCode();
      if (item.busyUntil>this.now()) throw new HttpError(409,'A verification is already in progress.');
      item.attempts++; item.attempt=attempt; item.busyUntil=this.now()+15000;
      await this.write(key,item); return item;
    });
    let result;
    try {
      result = await this.twilio('VerificationCheck',{VerificationSid:state.sid,Code:data.code});
      if (result.status!=='approved' || result.sid!==state.sid || result.to!==state.phone) throw failCode();
    } catch (error) {
      await this.lock(key,async()=>{ const item=await this.read(key); if(item?.attempt===attempt){item.busyUntil=0;await this.write(key,item);} });
      throw error;
    }
    return this.lock('external-sessions',async()=>{
      const latest = await this.read(key);
      if (!latest || latest.used || latest.attempt!==attempt || latest.expires<=this.now()) throw failCode();
      latest.used=true; latest.busyUntil=0; await this.write(key,latest);
      return this.accounts.externalSession({provider:'phone',subject:state.phone,phone:state.phone,email:''});
    });
  }
}
module.exports = {Identity,validPhone};
