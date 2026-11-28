'use strict';
const {HttpError}=require('./security');
const defaultConfig=Object.freeze({enabled:true,vehicles:['car','bike'],maxResults:10,requestsPerMinute:12,capabilities:['search','compare','help','history'],criteria:['location','budget','distance','covered','cctv','gated','rating','charging']});
function validateConfig(d){
  if(!d||typeof d.enabled!=='boolean'||!Array.isArray(d.vehicles)||!d.vehicles.length||d.vehicles.some(v=>!['car','bike'].includes(v))||
    !Number.isInteger(d.maxResults)||d.maxResults<1||d.maxResults>25||!Number.isInteger(d.requestsPerMinute)||d.requestsPerMinute<1||d.requestsPerMinute>30||
    !Array.isArray(d.capabilities)||d.capabilities.some(v=>!defaultConfig.capabilities.includes(v)))throw new HttpError(400,'Check assistant capabilities and limits');
  const criteria=d.criteria??defaultConfig.criteria;
  if(!Array.isArray(criteria)||criteria.some(v=>!defaultConfig.criteria.includes(v)))throw new HttpError(400,'Choose supported search criteria');
  return {enabled:d.enabled,vehicles:[...new Set(d.vehicles)],maxResults:d.maxResults,requestsPerMinute:d.requestsPerMinute,capabilities:[...new Set(d.capabilities)],criteria:[...new Set(criteria)]};
}
function normalizeNumbers(text){
  const values={zero:0,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19,twenty:20,thirty:30,forty:40,fifty:50,sixty:60,seventy:70,eighty:80,ninety:90};
  const word='(?:'+Object.keys(values).join('|')+'|hundred|thousand|lakh)';
  return text.replace(new RegExp('\\b(under|below|up to|budget|for|next|within)\\s+(?:the\\s+)?((?:a\\s+)?'+word+'(?:[ -]+(?:and[ -]+)?'+word+')*)\\b','gi'),(_,prefix,words)=>{
    let total=0,group=0;for(const token of words.toLowerCase().split(/[ -]+/)){if(token==='a'||token==='and')continue;if(token==='hundred')group=(group||1)*100;else if(token==='thousand'||token==='lakh'){total+=(group||1)*(token==='lakh'?100000:1000);group=0;}else group+=values[token]||0;}return prefix+' '+(total+group);
  });
}
function parse(text){
  if(typeof text!=='string'||text.trim().length<3||text.length>500||/[\x00-\x1f<>]/.test(text))throw new HttpError(400,'Enter an English request of 3–500 characters');
  if(/[^\p{Script=Latin}\p{N}\p{P}\p{S}\s]/u.test(text))return {clarification:'Please type or speak your request in English.'};
  const q=normalizeNumbers(text.toLowerCase());
  if(/\b(cancel|refund|pay|book now|reserve now|change.*upi)\b/.test(q)&&!/\b(how|explain|rules|policy)\b/.test(q))return {clarification:'I can search and explain. Open the booking screen to review and confirm any booking, payment or cancellation.'};
  const unit=/\bmonthly|per month\b/.test(q)?'monthly':/\bweekly|per week\b/.test(q)?'weekly':/\bdaily|per day\b/.test(q)?'daily':'hourly';
  const budget=/(?:under|below|up to|budget|₹|rs\.?\s*)\s*(\d{1,6}(?:\.\d{1,2})?)/.exec(q);
  const range=/\b(\d+(?:\.\d+)?)\s*(km|kilometres?|metres?|meters?|m)\b/.exec(q);
  const hours=/\b(?:next|for)\s+(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:hours?|hrs?)\b/.exec(q);
  const words={one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12};
  const duration=hours?(words[hours[1]]??Number(hours[1])):({daily:24,weekly:168,monthly:720}[unit]??1);
  if(duration<1||duration>2160)return {clarification:'Choose a parking duration from one hour to 90 days.'};
  const location=/\b(?:in|near|close to|around)\s+([a-z][a-z .'-]{1,70}?)(?=\s+(?:for|under|with|within|per|and|that)\b|[?.!,]|$)/.exec(q)?.[1]?.trim();
  return {vehicle:/\bbike|motorcycle|scooter\b/.test(q)?'bike':/\bcar|suv\b/.test(q)?'car':null,
    charging:/\bev|charging|charger\b/.test(q),covered:/\bcovered\b/.test(q),cctv:/\bcctv\b/.test(q),gated:/\bgated\b/.test(q),
    rating:/\bhigh.*rating|highly rated|best rated\b/.test(q)?4:0,unit,maxPrice:budget?Number(budget[1]):null,
    radiusKm:range?Math.min(200,Number(range[1])*(range[2]==='km'||range[2].startsWith('kilomet')?1:.001)):null,
    hours:duration,location,compare:/\bcompare\b/.test(q),
    sort:/cheapest|lowest|compare/.test(q)?'price':'distance',
    intent:/\b(upcoming|recent|last booked|history)\b/.test(q)?'history':/find.*(?:parked|my vehicle)/.test(q)?'vehicle':/\b(explain|cancellation|extend|check-in|fees)\b/.test(q)?'help':'search'};
}
function vehicleLocation(d){
  if(!d||typeof d!=='object'||Array.isArray(d))throw new HttpError(400,'Enter your parking details');
  const out={};for(const [key,max] of Object.entries({floor:60,section:60,bay:40,notes:200})){
    const value=d[key]??'';if(typeof value!=='string'||value.length>max||/[<>\x00-\x1f]/.test(value))throw new HttpError(400,'Check parking notes');out[key]=value.trim();
  }
  if(d.latitude!=null||d.longitude!=null){if(!Number.isFinite(d.latitude)||!Number.isFinite(d.longitude)||Math.abs(d.latitude)>90||Math.abs(d.longitude)>180||d.source!=='gps')throw new HttpError(400,'Use a valid GPS location');Object.assign(out,{latitude:d.latitude,longitude:d.longitude,source:'gps'});}
  else out.source='manual';
  return {...out,updatedAt:new Date().toISOString()};
}
const distance=(a,b,c,d)=>{const r=Math.PI/180,x=Math.sin((c-a)*r/2)**2+Math.cos(a*r)*Math.cos(c*r)*Math.sin((d-b)*r/2)**2;return 6371*2*Math.asin(Math.sqrt(Math.min(1,x)));};
module.exports={defaultConfig,validateConfig,parse,vehicleLocation,distance};
