// Accounts and recovery use MongoDB transactions in production; file mode is development-only.
const disk = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {promisify} = require('node:util');
const mail = require('./reset-mail');
const scrypt = promisify(crypto.scrypt);
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const normalize = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = email => email.length <= 200 && /^[^\s@]{1,64}@[^\s@]{1,128}\.[^\s@]{2,}$/.test(email);
const validPassword = value => typeof value === 'string' && value.length >= 12 && value.length <= 128;
const invalidCode = () => ({status:400,error:'Invalid or expired code. Request a new code and try again.'});
const accepted = () => ({status:202,message:'If an account exists for this email, a reset code will be sent. Please wait 60 seconds before requesting another.'});

class Accounts {
  constructor(root, options = {}) {
    this.root=path.join(root,'accounts');
    this.fs=options.store || disk;
    this.store=options.store;
    this.resetRoot=path.join(root,'password-resets');
    this.locks=new Map();
    this.now=options.now || Date.now;
    this.delivery=options.delivery || mail.sendReset;
    this.deliveryMode=options.mode || mail.mode;
    this.pendingDelivery=new Set();
  }
  async init() {
    const fs=this.fs;
    await fs.mkdir(this.root,{recursive:true,mode:0o700});
    await fs.mkdir(this.resetRoot,{recursive:true,mode:0o700});
    const keyFile=path.join(this.resetRoot,'secret');
    try {await fs.writeFile(keyFile,crypto.randomBytes(32),{flag:'wx',mode:0o600});}
    catch(e) {if(e.code!=='EEXIST')throw e;}
    this.resetKey=await fs.readFile(keyFile);
    if(this.resetKey.length!==32)throw Error('Invalid reset secret');
    if (this.store) this.outbox = new (require('./recovery-outbox').RecoveryOutbox)(this.store, this.resetKey, {
      now: this.now, delivery: (...args) => this.delivery(...args),
      validate: async (email, digest) => {
        const state = await this.readJson(this.resetFile(email));
        return state?.digest === digest && state.expires > this.now() && state.attempts < 5;
      },
      invalidate: (email, digest) => this.invalidateReset(email, digest),
    });
  }
  file(email) {return path.join(this.root,hash(email)+'.json');}
  resetFile(email) {return path.join(this.resetRoot,hash(email)+'.json');}
  async readJson(file) {
    const fs=this.fs;
    try {return JSON.parse(await fs.readFile(file,'utf8'));}
    catch(e) {if(e.code==='ENOENT')return null;throw e;}
  }
  read(email) {return this.readJson(this.file(email));}
  async writeJson(file,data) {
    const fs=this.fs;
    const temp=file+'.'+crypto.randomUUID()+'.tmp';
    try {
      await fs.writeFile(temp,JSON.stringify(data),{flag:'wx',mode:0o600});
      await fs.rename(temp,file);
    } finally {await fs.unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
  }
  async locked(email,operation) {
    if(this.store)return this.store.locked('account:'+hash(email),operation);
    const previous=this.locks.get(email)||Promise.resolve();
    let release;
    const current=new Promise(resolve=>{release=resolve;});
    this.locks.set(email,current);
    await previous;
    try {return await operation();}
    finally {release();if(this.locks.get(email)===current)this.locks.delete(email);}
  }
  async register(data) {
    const email=normalize(data.email);
    if(!validEmail(email)||email.endsWith('@identity.parkspace.invalid')||!validPassword(data.password)||!['customer','host'].includes(data.role)) {
      return {error:'Use a valid email and a password of 12–128 characters',status:400};
    }
    return this.locked(email,async()=>{
      if(await this.read(email))return {error:'Email already registered',status:409};
      const salt=crypto.randomBytes(16).toString('hex');
      const derived=await scrypt(data.password,salt,64);
      const account={id:crypto.randomUUID(),email,role:data.role,salt,
        passwordHash:derived.toString('hex'),createdAt:new Date(this.now()).toISOString(),sessions:[],
        ...(data.policyConsent?{policyConsent:data.policyConsent}:{})};
      return this.session(account);
    });
  }
  async login(data) {
    const email=normalize(data.email);
    if(!validEmail(email)||!validPassword(data.password))return {error:'Incorrect email or password',status:401};
    return this.locked(email,async()=>{
      const account=await this.read(email);
      // Unknown accounts pay the same password-hashing cost as known accounts.
      const derived=await scrypt(data.password,account?.salt || 'parkspace-dummy-password-salt',64);
      const stored=Buffer.from(account?.passwordHash || '0'.repeat(128),'hex');
      if(!account)return {error:'You are new to ZONR. Create an account to continue.',code:'ACCOUNT_NOT_FOUND',status:401};
      if(stored.length!==derived.length||!crypto.timingSafeEqual(stored,derived))
        return {error:'Incorrect email or password',status:401};
      return this.session(account);
    });
  }
  // Called only while holding this account's mutation lock.
  async externalSession(identity) {
    if (!['google','apple','phone'].includes(identity.provider) || typeof identity.subject!=='string' || !identity.subject)
      throw Error('Invalid verified identity');
    const email = hash(identity.provider+'\0'+identity.subject)+'@identity.parkspace.invalid';
    return this.locked(email,async()=>{
      let account = await this.read(email);
      if (!account) account = {id:crypto.randomUUID(),email,role:'customer',sessions:[],
        identity:{provider:identity.provider,subject:identity.subject},contactEmail:identity.email || '',
        verifiedPhone:identity.phone || '',profile:{phone:identity.phone || ''},createdAt:new Date(this.now()).toISOString()};
      if (account.role==='admin' || account.identity?.provider!==identity.provider || account.identity?.subject!==identity.subject)
        throw Error('Identity ownership mismatch');
      return this.session(account);
    });
  }
  publicAccount(account) {
    return {id:account.id,email:account.identity ? account.contactEmail || '' : account.email,
      phone:account.verifiedPhone || '',provider:account.identity?.provider || 'email',role:account.role};
  }
  async session(account) {
    const token=crypto.randomBytes(32).toString('hex');
    const expires=this.now()+(account.role==='admin'?8*3600000:30*86400000);
    account.sessions=(account.sessions||[]).filter(s=>s.expires>this.now()&&(account.role!=='admin'||Number.isFinite(s.issuedAt)&&s.issuedAt>this.now()-8*3600000)).slice(-4);
    account.sessions.push({hash:hash(token),expires,issuedAt:this.now()});
    await this.writeJson(this.file(account.email),account);
    return {token,...this.publicAccount(account)};
  }
  async authenticate(req) {
    const header=req.headers.authorization;
    if(typeof header!=='string'||!/^Bearer [a-f0-9]{64}$/.test(header))return null;
    const tokenHash=hash(header.slice(7));
    const valid=account=>account && (account.sessions||[]).some(s=>s.expires>this.now()&&s.hash===tokenHash&&(account.role!=='admin'||Number.isFinite(s.issuedAt)&&s.issuedAt>this.now()-8*3600000));
    if(this.store){const account=await this.store.authenticate(tokenHash,this.now());return valid(account)?account:null;}
    const fs=this.fs;
    for(const file of await fs.readdir(this.root)) {
      if(!/^[a-f0-9]{64}\.json$/.test(file))continue;
      const account=await this.readJson(path.join(this.root,file));
      if(valid(account))return account;
    }
    return null;
  }
  async bootstrapAdmin(email,password) {
    email=normalize(email);
    if(!validEmail(email)||!validPassword(password))throw Error('Invalid admin bootstrap configuration');
    await this.locked(email,async()=>{
      const existing=await this.read(email);
      if(existing){if(existing.role!=='admin')throw Error('Admin bootstrap email already belongs to a non-admin account');return;}
      const salt=crypto.randomBytes(16).toString('hex');
      const derived=await scrypt(password,salt,64);
      await this.writeJson(this.file(email),{id:crypto.randomUUID(),email,role:'admin',salt,
        passwordHash:derived.toString('hex'),createdAt:new Date(this.now()).toISOString(),sessions:[]});
    });
  }
  async logout(req) {
    const user=await this.authenticate(req);if(!user)return false;
    return this.locked(user.email,async()=>{
      const current=await this.read(user.email);if(!current)return false;
      const tokenHash=hash(req.headers.authorization.slice(7));
      current.sessions=(current.sessions||[]).filter(s=>s.hash!==tokenHash);
      await this.writeJson(this.file(current.email),current);
      return true;
    });
  }
  codeHash(email,code) {return crypto.createHmac('sha256',this.resetKey).update(email+'\0'+code).digest('hex');}
  async requestReset(data) {
    const email=normalize(data.email);
    if(!validEmail(email))return {status:400,error:'Enter a valid email address.'};
    const mode=this.deliveryMode();
    if(mode==='disabled')return {status:503,error:'Password recovery is temporarily unavailable. Please try again later.'};
    return this.locked(email,async()=>{
      const now=this.now();
      const old=await this.readJson(this.resetFile(email));
      const requests=(old?.requests||[]).filter(t=>t>now-3600000);
      if(requests.length>=5 || (requests.length && now-requests[requests.length-1]<60000))return accepted();
      const account=await this.read(email);
      const code=String(crypto.randomInt(0,100000000)).padStart(8,'0');
      const digest=this.codeHash(email,code);
      const state={requests:[...requests,now],attempts:0,expires:now+600000,
        digest,passwordVersion:account?.passwordHash||null};
      await this.writeJson(this.resetFile(email),state);
      if (account?.passwordHash) {
        if (this.outbox) {
          await this.outbox.enqueue(email, code, digest, state.expires);
          // Start immediately on long-lived hosts. Netlify also retains the task
          // with waitUntil; the durable queue survives suspension and restarts.
          this.store.afterCommit(() => this.trackDelivery(this.flushRecovery()));
        } else {
          this.trackDelivery(new Promise(resolve => setImmediate(resolve))
            .then(() => this.delivery(email, code))
            .catch(async () => {
              console.error(JSON.stringify({event: 'recovery_mail_failed', retryable: false}));
              await this.invalidateReset(email, digest);
            }));
        }
      }
      return accepted();
    });
  }
  trackDelivery(task) {
    const safe = Promise.resolve(task).catch(() => {
      console.error(JSON.stringify({event: 'recovery_queue_failed'}));
    });
    this.pendingDelivery.add(safe);
    safe.finally(() => this.pendingDelivery.delete(safe));
    return safe;
  }
  async invalidateReset(email, digest) {
    return this.locked(email, async () => {
      const state = await this.readJson(this.resetFile(email));
      if (state?.digest === digest) {
        state.digest = null;
        await this.writeJson(this.resetFile(email), state);
      }
    });
  }
  async flushRecovery() {
    if (!this.outbox || this.deliveryMode() === 'disabled') return 0;
    return this.outbox.drain();
  }
  async waitForRecovery() {
    await this.flushRecovery();
    await Promise.all([...this.pendingDelivery]);
  }
  async resetPassword(data) {
    const email=normalize(data.email);
    if(!validEmail(email)||typeof data.code!=='string'||!/^\d{8}$/.test(data.code))return invalidCode();
    if(!validPassword(data.password))return {status:400,error:'Use a password of 12–128 characters.'};
    return this.locked(email,async()=>{
      const state=await this.readJson(this.resetFile(email));
      if(!state?.digest||state.expires<=this.now()||state.attempts>=5)return invalidCode();
      state.attempts++;
      await this.writeJson(this.resetFile(email),state);
      const expected=Buffer.from(state.digest,'hex');
      const actual=Buffer.from(this.codeHash(email,data.code),'hex');
      if(expected.length!==actual.length||!crypto.timingSafeEqual(expected,actual))return invalidCode();
      const account=await this.read(email);
      if(!account || account.passwordHash!==state.passwordVersion)return invalidCode();
      const salt=crypto.randomBytes(16).toString('hex');
      const derived=await scrypt(data.password,salt,64);
      account.salt=salt;
      account.passwordHash=derived.toString('hex');
      account.sessions=[];
      account.passwordChangedAt=new Date(this.now()).toISOString();
      // The changed password hash also invalidates the code if a crash occurs before cleanup.
      await this.writeJson(this.file(email),account);
      state.digest=null;state.passwordVersion=null;
      await this.writeJson(this.resetFile(email),state);
      return {status:200,message:'Password updated. Sign in with your new password.'};
    });
  }
}
module.exports=Accounts;
