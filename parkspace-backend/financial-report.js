'use strict';
// Read-only reporting in integer paise. Never changes payment or payout authority.
const positive=v=>Number.isSafeInteger(v)&&v>=0;
const mock=p=>p?.mock===true||p?.test===true||['fixture','synthetic_fixture'].includes(p?.source)||/^(?:ZONR[-_])?mock(?:-|_)/i.test(p?.orderId||'');
function verified(p){return p&&!mock(p)&&positive(p.amountPaise)&&(p.status==='reconciled'||p.receipt?.amountPaise===p.amountPaise&&['refunded','partially_refunded','refund_pending'].includes(p.status));}
function accumulator({accountId,hostSpaceIds=[],arrivals,now=Date.now(),fromDate=null}){
 const spaces=new Set(hostSpaceIds),result={currency:'INR',period:fromDate?'Bookings created from '+fromDate:'All recorded history through report time',asOf:new Date(now).toISOString(),completedCustomerSpendingPaise:0,customerRefundsPaidPaise:0,hostGrossEligiblePaise:0,hostNetEntitlementPaise:0,hostPaidOutPaise:0,hostPendingPayoutPaise:0,verifiedPlatformRevenuePaise:0,unattributedTransferCount:0,excludedMockPayments:0,bookingCount:0};
 function add(b){
  if(fromDate&&!(b.createdAt>=fromDate))return;
  if(mock(b)){result.excludedMockPayments+=(b.payments||[]).length+(b.charging?.payment?1:0);return;}
  const ownCustomer=b.customerId===accountId,ownHost=(b.hostOwnerId?b.hostOwnerId===accountId:spaces.has(b.spaceId));
  const complete=b.status==='confirmed'&&Number.isFinite(Date.parse(b.end))&&Date.parse(b.end)<=now;
  if(ownHost)result.bookingCount++;
  const attempts=[...(b.payments||[]),...(b.charging?.payment?[b.charging.payment]:[])],seen=new Set(),refunds=new Set();
  for(const p of attempts){
   if(mock(p)){result.excludedMockPayments++;continue;}
   if(!verified(p)||!p.orderId||seen.has(p.orderId))continue;seen.add(p.orderId);
   let paidRefund=0;
   for(const r of [p.refund,...(p.refunds||[])]){if(r?.status!=='paid'||!positive(r.amountPaise))continue;const key=r.utr||p.orderId+':'+r.at+':'+r.amountPaise;if(refunds.has(key))continue;refunds.add(key);paidRefund+=r.amountPaise;}
   if(ownCustomer){result.customerRefundsPaidPaise+=paidRefund;if(complete)result.completedCustomerSpendingPaise+=Math.max(0,p.amountPaise-paidRefund);}
  }
  if(ownHost&&complete){
   for(const kind of ['parking','charging']){
    const p=kind==='parking'?(b.payments||[]).find(p=>p.status==='reconciled'):b.charging?.payment;
    const entitlement=verified(p)?arrivals.amount(b,kind):0;
    if(positive(entitlement)){
     result.hostGrossEligiblePaise+=entitlement;result.hostNetEntitlementPaise+=entitlement;
     if(entitlement>0&&b.hostPayouts?.[kind]?.status!=='paid')result.hostPendingPayoutPaise+=entitlement;
    }
   }
   if(arrivals.paid(b)){
    const p=(b.payments||[]).find(p=>verified(p));
    if(p&&positive(p.platformFeePaise??b.platformFeePaise))result.verifiedPlatformRevenuePaise+=p.platformFeePaise??b.platformFeePaise;
   }
  }
  for(const p of Object.values(b.hostPayouts||{}))if(attempts.some(verified)&&!mock(p)&&p?.status==='paid'&&positive(p.amountPaise)){
   if(p.hostOwnerId===accountId)result.hostPaidOutPaise+=p.amountPaise;
   else if(ownHost&&!p.hostOwnerId)result.unattributedTransferCount++;
  }
 }
 return {add,result};
}
module.exports={accumulator,verified};
