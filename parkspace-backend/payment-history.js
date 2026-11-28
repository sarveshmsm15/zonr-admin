'use strict';
const {transactionReferences}=require('./references');
function row(b,p,kind='parking') {
  const refund=p.refund?{status:p.refund.status,amountPaise:p.refund.amountPaise??null,at:p.refund.at??null}:null;
  return {...transactionReferences(b,p),bookingId:b.id,reference:b.reference||b.id,spaceName:b.spaceName,orderId:p.orderId,kind:p.kind||kind,status:p.status,amountPaise:p.amountPaise,createdAt:p.createdAt,refund,receiptAvailable:['reconciled','refunded'].includes(p.status)};
}
function entries(b){const map=new Map();for(const [p,kind] of [...(b.payments||[]).map(p=>[p,'parking']),...(b.charging?.payment?[[b.charging.payment,'charging']]:[])])if(p.orderId)map.set(p.orderId,row(b,p,kind));return [...map.values()];}
module.exports={row,entries};
