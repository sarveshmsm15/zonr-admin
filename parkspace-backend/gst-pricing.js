'use strict';
// Preparation only: no live route calls this module until supplier registration,
// service classification and place-of-supply collection have been configured.
// All arithmetic uses integer paise, with each invoiced tax component rounded
// half-up once. Never apply a new tax policy to an existing booking snapshot.
const states=new Set(['01','02','03','04','05','06','07','08','09','10','11','12','13','14','15','16','17','18','19','20','21','22','23','24','26','27','29','30','31','32','33','34','35','36','37','38','97']);
function paise(value){if(!Number.isSafeInteger(value)||value<0||value>100000000000)throw new TypeError('Invalid amount in paise');return value;}
function percent(value,rate){return Number((BigInt(paise(value))*BigInt(rate)+50n)/100n);}
function line(base,state,supplierState){
 const interstate=state!==supplierState;
 const cgstPaise=interstate?0:percent(base,9),sgstUtgstPaise=interstate?0:percent(base,9),igstPaise=interstate?percent(base,18):0;
 return {taxablePaise:base,cgstRate:interstate?0:9,sgstUtgstRate:interstate?0:9,igstRate:interstate?18:0,cgstPaise,sgstUtgstPaise,igstPaise,taxPaise:cgstPaise+sgstUtgstPaise+igstPaise,inclusivePaise:base+cgstPaise+sgstUtgstPaise+igstPaise,placeOfSupplyState:state};
}
function quote({parkingPaise,platformFeePaise,supplierGstin,supplierState,parkingState,platformPlaceOfSupplyState}){
 if(!states.has(supplierState)||!states.has(parkingState)||!states.has(platformPlaceOfSupplyState))throw new TypeError('Supplier and each service place of supply are required');
 if(typeof supplierGstin!=='string'||!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(supplierGstin)||!supplierGstin.startsWith(supplierState))throw new TypeError('Supplier GSTIN must match the registered state');
 // Format/state checks do not verify active GST registration. Activation must
 // separately verify the supplied GSTIN and applicable service classification.
 const parking=line(paise(parkingPaise),parkingState,supplierState),platform=line(paise(platformFeePaise),platformPlaceOfSupplyState,supplierState);
 return {version:'gst18-draft-v1',supplierName:'Wildarion Technologies',supplierGstin,supplierState,parking,platform,amountPaise:parking.inclusivePaise+platform.inclusivePaise};
}
module.exports={quote};
