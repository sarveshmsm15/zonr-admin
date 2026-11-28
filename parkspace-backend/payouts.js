'use strict';
const crypto=require('node:crypto');
const {HttpError}=require('./security');
function validate(data){
 if(!data||Array.isArray(data)||typeof data!=='object'||Object.keys(data).some(k=>!['accountName','bankName','accountNumber','ifsc','upi','phone','consent'].includes(k)))throw new HttpError(400,'Check the private payout details');
 const value={};
 for(const key of ['accountName','bankName','accountNumber','ifsc','upi','phone']){if(typeof data[key]!=='string')throw new HttpError(400,'Complete all payout fields');value[key]=data[key].trim();}
 value.ifsc=value.ifsc.toUpperCase();value.upi=value.upi.toLowerCase();
 if(!/^[\p{L}\p{M} .'-]{2,120}$/u.test(value.accountName)||!/^[\p{L}\p{M}\d .&'-]{2,120}$/u.test(value.bankName)||!/^\d{9,18}$/.test(value.accountNumber)||!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(value.ifsc)||!/^[a-z0-9._-]{2,128}@[a-z0-9.-]{2,64}$/.test(value.upi)||!/^\+?[1-9]\d{9,14}$/.test(value.phone)||data.consent!==true)throw new HttpError(400,'Check account holder, bank account, IFSC, UPI ID, payout phone and consent');
 return value;
}
class Payouts {
 constructor(env=process.env){const key=env.ZONR_PAYOUT_ENCRYPTION_KEY;this.key=/^[a-f0-9]{64}$/i.test(key||'')?Buffer.from(key,'hex'):null;if(key&&!this.key)throw Error('Invalid private payout encryption key');this.required=env.ZONR_HOST_PAYOUT_REQUIRED==='true'||env.NODE_ENV==='production';}
 seal(data,record){if(!this.key)throw new HttpError(503,'Private payout onboarding is temporarily unavailable. Please retry later.');const value=validate(data),iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',this.key,iv);cipher.setAAD(Buffer.from(record.id+'\0'+record.ownerId));const ciphertext=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);return {version:1,iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),ciphertext:ciphertext.toString('hex'),status:'pending_review',submittedAt:new Date().toISOString(),consentedAt:new Date().toISOString()};}
 open(record){if(!this.key)throw new HttpError(503,'Private payout access is temporarily unavailable');const p=record.payout;if(!p)throw new HttpError(404,'No payout details submitted');try{const decipher=crypto.createDecipheriv('aes-256-gcm',this.key,Buffer.from(p.iv,'hex'));decipher.setAAD(Buffer.from(record.id+'\0'+record.ownerId));decipher.setAuthTag(Buffer.from(p.tag,'hex'));return JSON.parse(Buffer.concat([decipher.update(Buffer.from(p.ciphertext,'hex')),decipher.final()]).toString('utf8'));}catch{throw new HttpError(503,'Private payout access is temporarily unavailable');}}
 summary(record){return {submitted:!!record.payout,status:record.payout?.status||'not_submitted',submittedAt:record.payout?.submittedAt||null};}
}
module.exports={Payouts,validate};
