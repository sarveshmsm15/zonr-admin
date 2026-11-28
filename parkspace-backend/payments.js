'use strict';
const crypto=require('node:crypto');
const taxPolicy=require('./tax-policy');
const path=require('node:path');
const {HttpError}=require('./security');
const uuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const orderPattern=new RegExp(`^ZONR-(${uuid})-(${uuid})$`);
const uuidPattern=new RegExp(`^${uuid}$`);
const states=new Set(['INITIATED','QUEUED','ACTIVE','PROCESSING','SUCCESS','FAILED','EXPIRED','CANCELLED','SUSPICIOUS']);
const terminal=new Set(['failed','expired','cancelled']);
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
function configuration(env=process.env) {
  const mode=env.ZONR_YOUPI_MODE || 'disabled';
  if(mode==='disabled')return {enabled:false,mode};
  if(mode==='manual'){const upi=(env.ZONR_YOUPI_RECEIVER_UPI||'').trim().toLowerCase(),payee=(env.ZONR_YOUPI_PAYEE_NAME||'').trim();if(!/^[a-z0-9._-]{2,128}@[a-z0-9.-]{2,64}$/.test(upi)||!payee||payee.length>120||/[<>\x00-\x1f]/.test(payee))throw Error('Configure the direct UPI receiver');return {enabled:true,mode,upi,payee};}
  if(!['sandbox','review'].includes(mode)||mode==='sandbox'&&env.NODE_ENV==='production')throw Error('Invalid YouPI mode');
  function endpoint(value) {
    const u=new URL(value);
    const local=mode==='sandbox'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname);
    if(u.protocol!=='https:'&&!(local&&u.protocol==='http:')||u.username||u.password||u.search||u.hash||u.pathname!=='/')throw Error('Use exact HTTPS YouPI origins');
    return u.origin;
  }
  const api=endpoint(env.ZONR_YOUPI_API_URL),checkout=endpoint(env.ZONR_YOUPI_CHECKOUT_URL);
  if(!uuidPattern.test(env.ZONR_YOUPI_MERCHANT_ID||'')||!/^\S{32,256}$/.test(env.ZONR_YOUPI_WEBHOOK_SECRET||''))throw Error('Missing private YouPI merchant configuration');
  const upi=(env.ZONR_YOUPI_RECEIVER_UPI||'').trim().toLowerCase(),payee=(env.ZONR_YOUPI_PAYEE_NAME||'').trim();
  if(!/^[a-z0-9._-]{2,128}@[a-z0-9.-]{2,64}$/.test(upi)||!payee||payee.length>120)throw Error('Missing expected YouPI receiver');
  return {enabled:true,mode,api,checkout,merchant:env.ZONR_YOUPI_MERCHANT_ID,secret:env.ZONR_YOUPI_WEBHOOK_SECRET,upi,payee};
}
// This adapter never equates an observer report with bank settlement. Booking
// approval, reconciliation, refunds and host payouts remain separate decisions.
class YoupiPayments {
  constructor({env=process.env,readBooking,saveBooking,locked,fs,root,fetcher=globalThis.fetch,now=Date.now}) {
    this.config=configuration(env);
    this.platformFeePaise=Number(env.ZONR_PLATFORM_FEE_PAISE ?? 0);
    if(!Number.isSafeInteger(this.platformFeePaise)||this.platformFeePaise<0||this.platformFeePaise>10000)throw Error('Invalid platform fee');
    Object.assign(this,{readBooking,saveBooking,locked,fs,root,fetcher,now});
    this.webhookSecret=/^\S{32,256}$/.test(env.ZONR_YOUPI_WEBHOOK_SECRET||'')?env.ZONR_YOUPI_WEBHOOK_SECRET:null;
    this.integrationId=digest([this.config.api,this.config.checkout,this.config.merchant,this.config.upi,this.config.payee].join('\0'));
  }
  requireEnabled(){if(!this.config.enabled)throw new HttpError(503,'UPI payments are not configured yet. No payment has been requested.');}
  quote(baseAmountPaise, fee=this.platformFeePaise) {
    if(!Number.isSafeInteger(fee)||fee<0||fee>100000||!Number.isSafeInteger(baseAmountPaise)||baseAmountPaise<0||baseAmountPaise+fee<=0||!Number.isSafeInteger(baseAmountPaise+fee))throw new HttpError(409,'Invalid payment amount');
    return {baseAmountPaise,platformFeePaise:fee,amountPaise:baseAmountPaise+fee};
  }
  breakdown(attempt,baseAmountPaise,fee=this.platformFeePaise) {
    if(!attempt)return this.quote(baseAmountPaise,fee);
    // Historical orders retain their exact original payable amount.
    return {baseAmountPaise:attempt.baseAmountPaise??attempt.amountPaise,platformFeePaise:attempt.platformFeePaise??0,amountPaise:attempt.amountPaise,...(attempt.taxSnapshot?{taxSnapshot:attempt.taxSnapshot}:{})};
  }
  view(booking) {
    if(booking.total===0&&!(booking.platformFeePaise>0))return {enabled:false,mode:this.config.mode,status:'not_required',amountPaise:0,baseAmountPaise:0,platformFeePaise:0,currency:'INR',checkoutUrl:null,upiIntent:null,refundReviewRequired:false};
    const attempt=booking.payments?.find(p=>['review_required','reconciled'].includes(p.status))||booking.payments?.at(-1);
    const reports=(booking.payments||[]).filter(p=>['review_required','reconciled'].includes(p.status)).reduce((sum,p)=>sum+1+(p.extraReferences?.length||0),0);
    const manual=this.config.mode==='manual',currentReceiver=!attempt||attempt.integrationId===this.integrationId;
    const upiIntent=manual&&attempt?.integrationId===this.integrationId&&attempt.status==='pending'&&booking.status==='confirmed'&&Date.parse(booking.start)>this.now()?this.intent(attempt.amountPaise,attempt.upiReference,attempt.upiNote||'ZONR parking '+require('./references').bookingReference(booking)):null;
    return {retryAllowed:attempt?.status==='not_verified'&&attempt.manualReview?.retryAllowed===true,reviewNote:attempt?.manualReview?.note||null,reviewRequestedAt:attempt?.reportedAt?new Date(attempt.reportedAt).toISOString():null,upiIntent,payeeVpa:manual?(attempt?.receiverUpi||(currentReceiver?this.config.upi:null)):null,enabled:this.config.enabled,mode:this.config.mode,status:attempt?.refund?.status==='requested'?'refund_pending':attempt?.status||'not_started',orderId:attempt?.orderId||null,
      ...this.breakdown(attempt&&!terminal.has(attempt.status)?attempt:null,booking.total*100,booking.platformFeePaise??0),currency:'INR',checkoutUrl:this.config.enabled&&attempt?.integrationId===this.integrationId&&attempt?.status==='pending'&&booking.status==='confirmed'&&Date.parse(booking.start)>this.now()?attempt.checkoutUrl||null:null,
      payeeName:attempt?.payeeName||(currentReceiver?this.config.payee:null)||null,reference:attempt?.utr||null,refundReviewRequired:attempt?.refund?.status==='requested'||reports>1||reports>0&&booking.status==='cancelled'};
  }
  chargingIntent(b){const p=b.charging?.payment;return this.config.mode==='manual'&&p?.status==='pending'&&p.integrationId===this.integrationId?{url:this.intent(p.amountPaise,p.upiReference,'ZONR EV charging '+require('./references').bookingReference(b)),payee:this.config.payee,upi:this.config.upi,...this.breakdown(p,b.charging.amountPaise)}:null;}
  intent(amountPaise,reference,note='ZONR booking'){return 'upi://pay?'+new URLSearchParams({pa:this.config.upi,pn:this.config.payee,am:(amountPaise/100).toFixed(2),cu:'INR',tr:reference,tn:note.slice(0,80)}).toString().replace(/\+/g,'%20').replace(/%40/gi,'@');}
  async reportManual(id,owner,data){
    this.requireEnabled();const hasReference=typeof data?.utr==='string'&&/^\d{12}$/.test(data.utr),declared=data?.paid===true&&data?.utr==='';
    if(this.config.mode!=='manual'||!hasReference&&!declared)throw new HttpError(400,'Enter the 12-digit UPI bank reference or explicitly confirm you have paid');
    const b=await this.owned(id,owner);return this.locked(b.spaceId,async()=>{
      const current=await this.owned(id,owner),a=current.payments?.at(-1);
      if(a?.status==='reconciled')return this.view(current);
      if(a?.status==='review_required'){
        if((a.utr||'')===data.utr)return this.view(current);
        if(!a.utr&&hasReference){a.utr=data.utr;a.source='customer_reference';await this.saveBooking(current);return this.view(current);}
      }
      if(!a||!['pending','not_verified'].includes(a.status)||a.integrationId!==this.integrationId)throw new HttpError(409,'No UPI payment is awaiting a reference');
      if((a.reportAttempts||0)>=5)throw new HttpError(429,'Contact support to review further bank reference corrections');
      a.reportAttempts=(a.reportAttempts||0)+1;a.utr=data.utr||null;a.status='review_required';a.reportedAt=this.now();a.source=hasReference?'customer_reference':'customer_paid_declaration';await this.saveBooking(current);return this.view(current);
    });
  }
  async owned(id,owner) {
    const b=await this.readBooking(id);
    if(!b||b.customerId!==owner)throw new HttpError(404,'Booking not found');
    return b;
  }
  async gateway(route,body,key) {
    let response;
    try {
      response=await this.fetcher(this.config.api+route,{method:body?'POST':'GET',
        headers:{'Content-Type':'application/json','X-Merchant-Id':this.config.merchant,'X-Merchant-Key':this.config.secret,...(key?{'Idempotency-Key':key}:{})},
        ...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(8000)});
      if(!response.ok)throw Error('Gateway unavailable');
      let size=0;const chunks=[];
      for await(const chunk of response.body){size+=chunk.length;if(size>32768)throw Error('Gateway response limit');chunks.push(Buffer.from(chunk));}
      return JSON.parse(Buffer.concat(chunks).toString());
    } catch {throw new HttpError(502,'Unable to reach the payment service. Check status before trying again.');}
  }
  validate(data,attempt) {
    if(!uuidPattern.test(data.paymentId||'')||attempt.paymentId&&data.paymentId!==attempt.paymentId||data.orderId!==attempt.orderId||
      data.currency!=='INR'||data.method!==undefined&&data.method!=='UPI'||!/^\d+$/.test(String(data.amountPaise))||Number(data.amountPaise)!==attempt.amountPaise||!states.has(data.status))throw new HttpError(502,'The payment response could not be verified. Please contact support.');
  }
  async create(id,owner) {
    this.requireEnabled();const booking=await this.owned(id,owner);
    const prepared=await this.locked(booking.spaceId,async()=>{
      const b=await this.owned(id,owner);
      if(b.cash)throw new HttpError(409,'This booking uses cash collected by the host. Online payment is disabled.');
      if(b.status!=='confirmed'||Date.parse(b.start)<=this.now())throw new HttpError(409,'Payment is available only for an upcoming host-confirmed booking.');
      if(!Number.isSafeInteger(b.total)||b.total<0||b.total===0&&!(b.platformFeePaise>0)||!Number.isSafeInteger(b.total*100))throw new HttpError(409,'The booking price cannot be paid online.');
      if(b.payments?.some(p=>p.refund||['review_required','reconciled','refunded'].includes(p.status)))return {view:this.view(b)};
      let a=b.payments?.at(-1);
      if(a&&!terminal.has(a.status)&&a.integrationId!==this.integrationId&&!(a.status==='not_verified'&&a.manualReview?.retryAllowed===true))throw new HttpError(409,'Payment configuration changed. Contact support before paying again.');
      if(a?.status==='not_verified'&&a.manualReview?.retryAllowed!==true)throw new HttpError(409,'Bank verification needs correction. Check your reference or contact support before paying again.');
      if(a?.status==='pending')return {view:this.view(b)};
      if(a?.status==='creating'&&a.creatingUntil>this.now())return {view:this.view(b)};
      if(!a||terminal.has(a.status)||a.status==='not_verified'&&a.manualReview?.retryAllowed===true) {
        b.payments ||= [];
        if(b.payments.length>=5)throw new HttpError(409,'Too many payment attempts. Contact support before paying again.');
        a={orderId:`ZONR-${b.id}-${crypto.randomUUID()}`,integrationId:this.integrationId,receiverUpi:this.config.upi,payeeName:this.config.payee,...this.quote(b.total*100,b.platformFeePaise??0),status:'creating',createdAt:this.now()};
        const supplier=b.taxSnapshot?.supplier;
        a.taxSnapshot=taxPolicy.calculate({parkingPaise:a.baseAmountPaise,platformPaise:a.platformFeePaise},{...taxPolicy.defaults,...(supplier?{businessName:supplier.businessName,address:supplier.address,supplierState:supplier.state,version:b.taxSnapshot.version}:{})},{now:this.now()});
        b.payments.push(a);
      }
      if(this.config.mode==='manual'){a.upiNote='ZONR parking '+require('./references').bookingReference(b);a.upiReference='ZNR'+crypto.randomBytes(16).toString('hex');a.status='pending';await this.saveBooking(b);return {view:this.view(b)};}
      a.creatingUntil=this.now()+15000;
      await this.saveBooking(b);return {attempt:{...a},spaceId:b.spaceId};
    });
    if(prepared.view)return prepared.view;
    const a=prepared.attempt;
    // Network calls are deliberately outside the database transaction. A crash
    // retains the same order/key for recovery rather than charging a new order.
    const result=await this.gateway('/api/v1/payments',{orderId:a.orderId,amount:(a.amountPaise/100).toFixed(2),currency:'INR',method:'UPI'},a.orderId);
    this.validate(result,a);
    const destination=await this.gateway(`/api/v1/checkout/${result.paymentId}/state`);
    this.validate(destination,{...a,paymentId:result.paymentId});
    if(destination.payeeVpa?.toLowerCase()!==this.config.upi||destination.payeeName?.trim().replace(/\s+/g,' ').toUpperCase()!==this.config.payee.replace(/\s+/g,' ').toUpperCase())throw new HttpError(502,'The receiving account does not match ZONR configuration. Do not pay. Contact support.');
    const checkout=new URL(result.checkoutUrl);
    if(checkout.origin!==this.config.checkout||checkout.pathname!==`/checkout/${result.paymentId}`||checkout.username||checkout.password||checkout.search||checkout.hash)throw new HttpError(502,'The checkout address could not be verified.');
    await this.locked(prepared.spaceId,async()=>{
      const b=await this.owned(id,owner),target=b.payments.find(p=>p.orderId===a.orderId);
      target.paymentId=result.paymentId;target.checkoutUrl=checkout.href;
      if(target.status==='creating')target.status='pending';
      await this.saveBooking(b);
    });
    // Reconcile a returned existing session too; never trust browser callbacks.
    return this.refresh(id,owner);
  }
  async refresh(id,owner) {
    const b=await this.owned(id,owner),a=b.payments?.at(-1);
    if(!this.config.enabled||!a?.paymentId||a.refund||a.status==='refunded'||b.payments.some(p=>['review_required','reconciled'].includes(p.status)))return this.view(b);
    if(a.integrationId!==this.integrationId)throw new HttpError(409,'Payment configuration changed. Contact support before paying again.');
    const result=await this.gateway(`/api/v1/payments/${a.paymentId}`);
    this.validate(result,a);
    return this.locked(b.spaceId,async()=>{
      const current=await this.owned(id,owner),attempt=current.payments.find(p=>p.orderId===a.orderId);
      this.report(attempt,result.status);
      await this.saveBooking(current);return this.view(current);
    });
  }
  report(attempt,status) {
    // Success is sticky and deliberately unfulfilled. Old failures cannot undo
    // a report that needs reconciliation, even following booking cancellation.
    if(attempt.refund||['review_required','reconciled','refunded'].includes(attempt.status))return;
    attempt.gatewayStatus=status;
    if(['SUCCESS','SUSPICIOUS'].includes(status))attempt.status='review_required';
    else if(['FAILED','EXPIRED','CANCELLED'].includes(status))attempt.status=status.toLowerCase();
    else if(!terminal.has(attempt.status))attempt.status='pending';
    attempt.updatedAt=this.now();
  }
  async webhook(raw,headers) {
    // Stop new checkouts without losing delayed reports for existing attempts.
    if(!this.webhookSecret)throw new HttpError(503,'Payment reporting is not configured.');
    const supplied=headers['x-gateway-signature'];
    const expected='sha256='+crypto.createHmac('sha256',this.webhookSecret).update(raw).digest('hex');
    if(typeof supplied!=='string'||!/^sha256=[a-f0-9]{64}$/.test(supplied)||!crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected)))throw new HttpError(401,'Invalid payment signature');
    const timestamp=Number(headers['x-gateway-timestamp']);
    if(!Number.isSafeInteger(timestamp)||Math.abs(this.now()-timestamp)>300000||!uuidPattern.test(headers['x-gateway-delivery-id']||''))throw new HttpError(400,'Invalid payment delivery');
    let event;try{event=JSON.parse(raw.toString('utf8'));}catch{throw new HttpError(400,'Invalid payment event');}
    if(!event||typeof event!=='object'||Array.isArray(event))throw new HttpError(400,'Invalid payment event');
    const match=orderPattern.exec(event.orderId||'');
    if(!match||!states.has(event.event)||headers['x-gateway-event']!==event.event)throw new HttpError(400,'Invalid payment event');
    const b=await this.readBooking(match[1]);if(!b)throw new HttpError(404,'Payment order not found');
    return this.locked(b.spaceId,async()=>{
      const current=await this.readBooking(b.id),attempt=current.payments?.find(p=>p.orderId===event.orderId);
      if(!attempt?.paymentId)throw new HttpError(409,'Payment session is not ready. Retry delivery.');
      this.validate({...event,status:event.event},attempt);
      // Timestamp headers are not signed upstream. The signed completion time
      // must belong to this attempt; stored body hashes prevent duplicate effects.
      const completed=Date.parse(event.completedAt);
      if(!Number.isFinite(completed)||completed<attempt.createdAt-60000||completed>this.now()+60000)throw new HttpError(400,'Invalid payment completion time');
      const eventHash=digest(raw);attempt.events ||= [];
      if(attempt.events.includes(eventHash))return {received:true};
      if(attempt.events.length>=12)throw new HttpError(409,'Payment requires manual review');
      if(event.event==='SUCCESS') {
        if(typeof event.utr!=='string'||!/^\d{12}$/.test(event.utr))throw new HttpError(400,'Invalid payment reference');
        await this.locked('youpi-reference:'+digest(event.utr),async()=>{
          const file=path.join(this.root,'youpi-reference-'+digest(event.utr));
          let claim;try{claim=JSON.parse(await this.fs.readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
          if(claim&&claim.orderId!==attempt.orderId)throw new HttpError(409,'Payment reference already belongs to another order');
          await this.fs.writeFile(file,JSON.stringify({orderId:attempt.orderId}));
        });
        if(attempt.utr&&attempt.utr!==event.utr) {
          attempt.extraReferences ||= [];
          if(!attempt.extraReferences.includes(event.utr))attempt.extraReferences.push(event.utr);
        } else attempt.utr=event.utr;
      }
      attempt.events.push(eventHash);this.report(attempt,event.event);
      await this.saveBooking(current);return {received:true};
    });
  }
  async reconcile(id,data,adminId,{oneClick=false}={}) {
    const b=await this.readBooking(id);if(!b)throw new HttpError(404,'Booking not found');
    if(!oneClick&&(typeof data?.note!=='string'||data.note.trim().length<10||data.note.length>500||!/^\d{12}$/.test(data.utr||'')||!Number.isSafeInteger(data.amountPaise)||data.amountPaise<=0))throw new HttpError(400,'Confirm the exact amount, bank reference and official bank-record evidence (10–500 characters).');
    return this.locked(b.spaceId,async()=>{
      const current=await this.readBooking(id),a=data.kind==='charging'?current.charging?.payment:current.payments?.find(p=>p.orderId===data.orderId);
      if(a?.orderId!==data.orderId)throw new HttpError(409,'Payment order does not match');
      if(!a)throw new HttpError(409,'Payment order does not match');
      if(!Number.isSafeInteger(a.amountPaise)||a.amountPaise<=0)throw new HttpError(409,'Invalid stored payment amount');
      if(!oneClick&&data.amountPaise!==a.amountPaise||oneClick&&data.amountPaise!==undefined&&data.amountPaise!==a.amountPaise)throw new HttpError(400,'The bank amount must match this payment order exactly');
      if(oneClick&&a.status==='reconciled')return this.view(current);
      if(a.status!=='review_required')throw new HttpError(409,'This payment is not awaiting reconciliation');
      const utr=oneClick?a.utr||null:data.utr;
      if(!oneClick&&a.utr&&a.utr!==utr)throw new HttpError(409,'Bank reference does not match the payment report');
      // Preserve reference uniqueness when a customer supplied one. An admin
      // attestation without a reference must never invent a bank transaction ID.
      if(utr)await this.locked('youpi-reference:'+digest(utr),async()=>{
        const file=path.join(this.root,'youpi-reference-'+digest(utr));
        let claim;try{claim=JSON.parse(await this.fs.readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
        if(claim&&claim.orderId!==a.orderId)throw new HttpError(409,'Payment reference already belongs to another order');
        await this.fs.writeFile(file,JSON.stringify({orderId:a.orderId}));
      });
      a.status='reconciled';a.utr=utr;a.reconciliation={adminId,at:new Date(this.now()).toISOString(),amountPaise:a.amountPaise,
        method:oneClick?'admin_attestation':'bank_reference',
        note:oneClick?'Payment marked paid by administrator using Accepted / Paid.':data.note.trim()};
      if(current.cancellation?.by==='customer'&&current.refundPolicy?.customerCancellationPercent===50&&data.kind!=='charging'&&!a.refund){
        a.refund={status:'requested',requestedAt:new Date(this.now()).toISOString(),requestedBy:adminId,
          reason:'Customer cancellation: 50% of verified parking payment.',policy:'customer_cancellation_50_percent',
          amountPaise:Math.ceil(a.amountPaise/2),hostRecoveryRequired:!!current.hostPayouts?.parking};
      }
      await this.saveBooking(current);return this.view(current);
    });
  }
  async bankReference(id,data,adminId){
    if(!/^\d{12}$/.test(data?.utr||''))throw new HttpError(400,'Enter the 12-digit bank reference');
    const b=await this.readBooking(id);if(!b)throw new HttpError(404,'Booking not found');
    return this.locked(b.spaceId,async()=>{
      const current=await this.readBooking(id),a=data.kind==='charging'?current.charging?.payment:current.payments?.find(p=>p.orderId===data.orderId);
      if(!a||a.orderId!==data.orderId||!['reconciled','refunded'].includes(a.status))throw new HttpError(409,'Only accepted payments can receive a day-end bank reference');
      if(a.utr&&a.utr!==data.utr)throw new HttpError(409,'A different bank reference is already recorded for this payment');
      if(a.utr===data.utr&&a.referenceAudit)return {saved:true};
      await this.locked('youpi-reference:'+digest(data.utr),async()=>{
        const file=path.join(this.root,'youpi-reference-'+digest(data.utr));let claim;
        try{claim=JSON.parse(await this.fs.readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
        if(claim&&claim.orderId!==a.orderId)throw new HttpError(409,'Bank reference already belongs to another payment');
        await this.fs.writeFile(file,JSON.stringify({orderId:a.orderId}));
      });
      a.utr=data.utr;a.referenceAudit={adminId,at:new Date(this.now()).toISOString()};
      await this.saveBooking(current);return {saved:true};
    });
  }
  async refund(id,data,adminId,complete=false) {
    const b=await this.readBooking(id);if(!b)throw new HttpError(404,'Booking not found');
    if(!['parking','charging'].includes(data.kind)||typeof data.note!=='string'||data.note.trim().length<10||data.note.length>500||/[<>\x00-\x1f]/.test(data.note))throw new HttpError(400,'Select a charge and record the refund reason or bank evidence (10–500 characters)');
    return this.locked(b.spaceId,async()=>{
      const current=await this.readBooking(id),a=data.kind==='charging'?current.charging?.payment:current.payments?.find(p=>p.orderId===data.orderId);
      if(!a||a.orderId!==data.orderId||!['reconciled','refunded'].includes(a.status))throw new HttpError(409,'Refunds require an independently reconciled payment');
      if(!complete){
        if(data.fullRefundReason!==undefined){
          if(!['service_failure','duplicate_payment','statutory_remedy','platform_cancellation'].includes(data.fullRefundReason))throw new HttpError(400,'Select a valid full-refund exception');
          if(a.refund?.status==='paid')throw new HttpError(409,'A completed refund cannot be changed');
          a.refund={...(a.refund||{}),status:'requested',requestedAt:a.refund?.requestedAt||new Date(this.now()).toISOString(),requestedBy:adminId,
            reason:data.note.trim(),amountPaise:a.amountPaise,exception:data.fullRefundReason,exceptionAt:new Date(this.now()).toISOString(),exceptionBy:adminId,
            hostRecoveryRequired:!!current.hostPayouts?.[data.kind]};
          await this.saveBooking(current);return a.refund;
        }
        if(a.refund)return a.refund;
        a.refund={status:'requested',requestedAt:new Date(this.now()).toISOString(),requestedBy:adminId,reason:data.note.trim(),amountPaise:current.cancellation?.by==='customer'&&current.refundPolicy?.customerCancellationPercent===50&&data.kind==='parking'?Math.ceil(a.amountPaise/2):a.amountPaise,hostRecoveryRequired:!!current.hostPayouts?.[data.kind]};
        await this.saveBooking(current);return a.refund;
      }
      if(!/^[A-Z0-9]{8,35}$/.test(data.utr||'')||!Number.isSafeInteger(data.amountPaise)||data.amountPaise!==(a.refund?.amountPaise??a.amountPaise))throw new HttpError(400,'Record the exact approved refund amount and unique outgoing bank reference');
      if(a.refund?.status==='paid'){
        if(a.refund.utr===data.utr&&a.refund.amountPaise===data.amountPaise)return a.refund;
        throw new HttpError(409,'This refund already has a completed outgoing transfer');
      }
      if(a.refund?.status!=='requested')throw new HttpError(409,'Open and review the refund before recording its transfer');
      // Shared outgoing receipt registry with host payouts: one receipt cannot
      // discharge two independent obligations. This records, never sends money.
      return this.locked('outgoing-host-transfer:'+digest(data.utr),async()=>{
        const file=path.join(this.root,'host-transfer-'+digest(data.utr)),kind='refund:'+data.kind;
        let claim;try{claim=JSON.parse(await this.fs.readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
        if(claim&&(claim.bookingId!==id||claim.kind!==kind||claim.orderId!==a.orderId))throw new HttpError(409,'Outgoing transfer reference is already recorded');
        await this.fs.writeFile(file,JSON.stringify({bookingId:id,kind,orderId:a.orderId}));
        Object.assign(a.refund,{status:'paid',utr:data.utr,at:new Date(this.now()).toISOString(),recordedBy:adminId,note:data.note.trim(),method:'manual_bank_transfer'});a.status='refunded';
        await this.saveBooking(current);return a.refund;
      });
    });
  }
}
async function readWebhook(req) {
  if(String(req.headers['content-type']||'').split(';')[0]!=='application/json'||req.headers['content-encoding']&&req.headers['content-encoding']!=='identity')throw new HttpError(415,'Use uncompressed application/json');
  const chunks=[];let size=0;
  const stream=typeof req.iterator==='function'?req.iterator({destroyOnReturn:false}):req;
  for await(const chunk of stream){size+=chunk.length;if(size>8192){req.resume?.();throw new HttpError(413,'Payment event is too large');}chunks.push(Buffer.from(chunk));}
  return Buffer.concat(chunks);
}
module.exports={YoupiPayments,configuration,readWebhook};
