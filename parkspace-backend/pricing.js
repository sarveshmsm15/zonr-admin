'use strict';

const periods = Object.freeze({hourly:60, daily:1440, weekly:10080, monthly:43200});
const maxStayMinutes = 90 * 1440;

function validateRates(value, legacyPrice) {
  const rates = value === undefined ? {hourly:legacyPrice} : value;
  if (!rates || Array.isArray(rates) || typeof rates !== 'object' ||
      !Object.keys(rates).length || Object.keys(rates).some(unit=>
        !Object.hasOwn(periods,unit) || !Number.isSafeInteger(rates[unit]) ||
        rates[unit] < 1 || rates[unit] > 1000000)) return null;
  return Object.fromEntries(Object.keys(periods).filter(unit=>Object.hasOwn(rates,unit)).map(unit=>[unit,rates[unit]]));
}

function validateVehicleRates(value) {
  if(value===undefined)return undefined;
  if(!value||Array.isArray(value)||typeof value!=='object'||!Object.keys(value).length||Object.keys(value).some(k=>!['car','bike'].includes(k)||!validateRates(value[k])))throw new (require('./security').HttpError)(400,'Check separate car and bike parking prices');
  return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,validateRates(v)]));
}
function ratesFor(space,kind) {return validateRates(kind&&space.vehicleRates?.[kind]) || validateRates(space.rates,space.price) || {}; }
function discoveryRates(space,kind){
  if(kind)return ratesFor(space,kind);
  const result={};for(const type of space.vehicleTypes||['car'])for(const [unit,price] of Object.entries(ratesFor(space,type)))result[unit]=Math.min(result[unit]??Infinity,price);
  return Object.keys(result).length?result:ratesFor(space);
}
function validWindow(startValue,endValue,now=Date.now()) {
  if (typeof startValue !== 'string' || typeof endValue !== 'string') return null;
  const start=Date.parse(startValue),end=Date.parse(endValue),minutes=(end-start)/60000;
  if (!Number.isFinite(start) || !Number.isFinite(end) ||
      start < now+60000 || start > now+60*86400000 ||
      !Number.isInteger(minutes) || minutes < 15 || minutes > maxStayMinutes) return null;
  return {start,end,minutes,hours:minutes/60};
}
function quote(space,window,unit='hourly',kind) {
  if (!window || !Number.isInteger(window.minutes) || window.minutes<15 || window.minutes>maxStayMinutes || typeof unit!=='string' || !Object.hasOwn(periods,unit)) return null;
  const unitPrice=ratesFor(space,kind)[unit];
  if (!unitPrice) return null;
  const units=Math.ceil(window.minutes/periods[unit]);
  const total=unitPrice*units;
  if (!Number.isSafeInteger(total)) return null;
  return {billingUnit:unit,units,unitPrice,total};
}
function compatibleSchedule(rates,hours) {
  return !!rates && (hours==='24/7' || Object.keys(rates).every(unit=>unit==='hourly'));
}
module.exports={discoveryRates,periods,validateVehicleRates,validateRates,ratesFor,validWindow,quote,compatibleSchedule};
