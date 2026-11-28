'use strict';
const crypto=require('node:crypto');
const {transactionReferences}=require('./references');
const {HttpError}=require('./security');
const defaults=Object.freeze({version:'tax-unregistered-v1',enabled:false,businessName:'Wildarion Technologies',gstin:'',supplierState:'33',address:'No. 18, Varriyar Street, Indra Nagar, Poonthotham, Velapadi, Vellore, Tamil Nadu 632001, India',effectiveFrom:null,professionalConfirmed:false,rates:{parking:0,platform:0,charging:0}});
const validState=v=>/^(0[1-9]|[12][0-9]|3[0-8]|97)$/.test(v)&&!['25','28'].includes(v);
function validate(d,{registrationVerified=false}={}){
  if(!d||typeof d.enabled!=='boolean'||typeof d.professionalConfirmed!=='boolean'||typeof d.businessName!=='string'||!d.businessName.trim()||d.businessName.length>150||typeof d.address!=='string'||!d.address.trim()||d.address.length>500||/[<>\x00-\x1f]/.test(d.businessName+d.address)||!validState(d.supplierState))throw new HttpError(400,'Check supplier identity and state');
  if(typeof d.gstin!=='string'||d.gstin.length>15||d.gstin&&!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(d.gstin))throw new HttpError(400,'Enter a valid GSTIN or leave it empty while unregistered');
  if(d.gstin&&!d.gstin.startsWith(d.supplierState))throw new HttpError(400,'GSTIN and supplier state must match');
  if(d.effectiveFrom!=null&&(typeof d.effectiveFrom!=='string'||!Number.isFinite(Date.parse(d.effectiveFrom))))throw new HttpError(400,'Enter a valid effective date or leave it empty');
  for(const k of ['parking','platform','charging'])if(!Number.isInteger(d.rates?.[k])||d.rates[k]<0||d.rates[k]>2800||d.rates[k]%2)throw new HttpError(400,'Tax rates use even integer basis points (18% = 1800), from 0 to 2800');
  if(d.rates.parking!==0 || d.rates.charging!==0)throw new HttpError(400,'GST is configured on the service cost only; parking and charging rates must be zero');
  if(d.enabled&&(!registrationVerified||!d.gstin||!d.professionalConfirmed||!d.effectiveFrom||!Number.isFinite(Date.parse(d.effectiveFrom))))throw new HttpError(409,'GST collection requires externally verified registration, professional confirmation and an effective date. Collection remains disabled.');
  return {version:'tax-'+crypto.randomUUID(),enabled:d.enabled,businessName:d.businessName.trim(),address:d.address.trim(),gstin:d.gstin,supplierState:d.supplierState,professionalConfirmed:d.professionalConfirmed,effectiveFrom:d.effectiveFrom||null,rates:Object.fromEntries(['parking','platform','charging'].map(k=>[k,d.rates[k]]))};
}
function money(v){if(!Number.isSafeInteger(v)||v<0||v>100000000000)throw new HttpError(400,'Invalid monetary amount');return v;}
function round(base,bps){return Number((BigInt(money(base))*BigInt(bps)+5000n)/10000n);}
function calculate(amounts,policy=defaults,{now=Date.now(),registrationVerified=false}={}){
  const active=policy.enabled&&registrationVerified&&policy.professionalConfirmed&&policy.gstin&&Date.parse(policy.effectiveFrom)<=now;
  if(policy.enabled&&!active)throw new HttpError(409,'Tax configuration is not ready for collection');
  const lines=[];
  for(const kind of ['parking','platform','charging']){
    const base=money(amounts[kind+'Paise']??0),state=amounts[kind+'State'];
    if(active&&!validState(state))throw new HttpError(400,'Verified place of supply is required for each charge');
    const rate=active&&kind==='platform'?policy.rates.platform:0,intra=state===policy.supplierState;
    const cgstPaise=intra?round(base,rate/2):0,sgstUtgstPaise=intra?round(base,rate/2):0,igstPaise=intra?0:round(base,rate);
    lines.push({kind,taxablePaise:base,cgstBasisPoints:intra?rate/2:0,sgstUtgstBasisPoints:intra?rate/2:0,igstBasisPoints:intra?0:rate,cgstPaise,sgstUtgstPaise,igstPaise,taxPaise:cgstPaise+sgstUtgstPaise+igstPaise,inclusivePaise:base+cgstPaise+sgstUtgstPaise+igstPaise,placeOfSupplyState:state||null});
  }
  return {version:policy.version,enabled:!!active,supplier:{businessName:policy.businessName,address:policy.address,gstin:active?policy.gstin:null,state:policy.supplierState,logo:policy.receiptLogo||null},lines,taxPaise:lines.reduce((n,l)=>n+l.taxPaise,0),amountPaise:lines.reduce((n,l)=>n+l.inclusivePaise,0),calculatedAt:new Date(now).toISOString()};
}
function receipt(booking,payment,policy=defaults){
  if(payment.status!=='reconciled'||!Number.isSafeInteger(payment.amountPaise))throw new HttpError(409,'A receipt is available after bank verification');
  const snapshot=payment.taxSnapshot||calculate(payment.kind==='charging'?{chargingPaise:payment.baseAmountPaise??payment.amountPaise}:{parkingPaise:payment.baseAmountPaise??booking.total*100,platformPaise:payment.platformFeePaise??booking.platformFeePaise??0},policy.enabled?defaults:policy);
  if(snapshot.amountPaise!==payment.amountPaise)throw new HttpError(409,'Payment and receipt amounts need reconciliation');
  return {number:transactionReferences(booking,payment).receiptReference,type:snapshot.enabled?'tax-invoice':'payment-receipt',kind:payment.kind||'parking',issuedAt:new Date().toISOString(),bookingId:booking.id,bookingReference:booking.reference||booking.id,description:booking.spaceName,orderId:payment.orderId,bankReference:payment.utr||null,paymentStatus:'bank-verified',...snapshot};
}
module.exports={defaults,validate,calculate,receipt};
