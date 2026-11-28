'use strict';
const {HttpError}=require('./security');
const connectors={ccs2:'CCS2',type2:'Type 2 AC',chademo:'CHAdeMO',bharat_dc001:'Bharat DC-001',socket_16a:'16A socket (bring compatible charger)',iec60309:'IEC 60309',manufacturer:'Manufacturer-specific'};
const vehicleTypes=r=>Array.isArray(r.vehicleTypes)?r.vehicleTypes:['car'];
const vehicleKind=v=>v==='Motorcycle'?'bike':'car';
function validate(data){
 const types=data.vehicleTypes??['car'];
 if(!Array.isArray(types)||!types.length||types.length>2||new Set(types).size!==types.length||types.some(t=>!['car','bike'].includes(t)))throw new HttpError(400,'Select car, bike, or both vehicle types.');
 const rows=data.ev?(data.chargers??[]):[];
 if(!Array.isArray(rows)||rows.length>12||data.ev&&data.vehicleTypes!==undefined&&!rows.length)throw new HttpError(400,'Add the supported chargers and energy price before enabling EV charging.');
 const chargers=rows.map((c,i)=>{
  if(!c||!(types.includes(c.vehicleType)||c.vehicleType==='both'&&types.includes('car')&&types.includes('bike'))||!Object.hasOwn(connectors,c.connector)||!Number.isFinite(c.powerKw)||c.powerKw<=0||c.powerKw>500||!Number.isInteger(c.ports)||c.ports<1||c.ports>data.capacity||!Number.isInteger(c.pricePaisePerKwh)||c.pricePaisePerKwh<1||c.pricePaisePerKwh>100000||typeof c.notes!=='string'||c.notes.length>300||/[<>\x00-\x1f]/.test(c.notes)||c.connector==='manufacturer'&&c.notes.trim().length<5)throw new HttpError(400,'Check charger vehicle type, connector, power, ports and price per kWh.');
  if(c.electricityCostPaisePerKwh!==undefined&&c.electricityCostPaisePerKwh!==null&&(!Number.isInteger(c.electricityCostPaisePerKwh)||c.electricityCostPaisePerKwh<0||c.electricityCostPaisePerKwh>100000))throw new HttpError(400,'Check the electricity tariff per kWh');
  if(c.tariffProvider!==undefined&&(typeof c.tariffProvider!=='string'||c.tariffProvider.length>120||/[<>\x00-\x1f]/.test(c.tariffProvider)))throw new HttpError(400,'Check electricity provider details');
  if(c.tariffDate!==undefined&&(typeof c.tariffDate!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(c.tariffDate)||!Number.isFinite(Date.parse(c.tariffDate))||Date.parse(c.tariffDate)>Date.now()))throw new HttpError(400,'Check tariff effective date');
  return {...(c.tariffDate?{tariffDate:c.tariffDate}:{}),...(c.electricityCostPaisePerKwh!==undefined?{electricityCostPaisePerKwh:c.electricityCostPaisePerKwh}:{}),...(c.tariffProvider?{tariffProvider:c.tariffProvider.trim()}:{}),id:'charger-'+i,vehicleType:c.vehicleType,connector:c.connector,powerKw:c.powerKw,ports:c.ports,pricePaisePerKwh:c.pricePaisePerKwh,notes:c.notes.trim()};
 });
 if(chargers.reduce((s,c)=>s+c.ports,0)>data.capacity)throw new HttpError(400,'Charging ports cannot exceed the total parking capacity.');
 const cctv=data.cctv??'unspecified',setting=data.setting??'unspecified',gated=data.gated??null;
 if(!['yes','no','unspecified'].includes(cctv)||!['indoor','outdoor','unspecified'].includes(setting)||gated!==null&&typeof gated!=='boolean')throw new HttpError(400,'Check CCTV, gated access and indoor/outdoor details.');
 const sideCover=data.sideCover??null;if(sideCover!==null&&typeof sideCover!=='boolean')throw new HttpError(400,'Check side covering');
 return {vehicleTypes:[...types],chargers,cctv,setting,gated,sideCover};
}
function publicView(r,active=[]){return {sideCover:r.sideCover??null,cctv:r.cctv??'unspecified',setting:r.setting??'unspecified',gated:r.gated??null,vehicleTypes:vehicleTypes(r),chargers:(r.chargers||[]).map(c=>({...c,availablePorts:Math.max(0,c.ports-active.filter(b=>b.spaceId===r.id&&b.charging?.status==='active'&&b.charging.chargerId===c.id).length)})),ev:!!r.chargers?.length};}
function meter(value){if(typeof value!=='string'||!/^\d{1,9}(\.\d{1,3})?$/.test(value))throw new HttpError(400,'Enter a meter reading in kWh with up to three decimals.');const [a,b='']=value.split('.');return Number(a)*1000+Number(b.padEnd(3,'0'));}
function energyBill(start,end,rate){const used=end-start;if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||used<0||used>1000000)throw new HttpError(400,'Check meter readings; usage must be between 0 and 1,000 kWh.');return {energyWh:used,amountPaise:Math.round(used*rate/1000)};}
const supports=(c,type)=>c.vehicleType===type||c.vehicleType==='both';
function evDetails(data){
 if(!data||typeof data!=='object'||Array.isArray(data)||!Object.hasOwn(connectors,data.connector)||!['kwh','mah'].includes(data.capacityUnit)||!Number.isFinite(data.capacity)||data.capacity<=0||data.capacity>(data.capacityUnit==='kwh'?1000:100000000)||data.health!==null&&data.health!==undefined&&(!Number.isFinite(data.health)||data.health<0||data.health>100))throw new HttpError(400,'Check battery capacity, health and connector');
 let capacityKwh=data.capacity;if(data.capacityUnit==='mah'){if(!Number.isFinite(data.voltage)||data.voltage<1||data.voltage>1500)throw new HttpError(400,'mAh capacity also requires nominal voltage');capacityKwh=data.capacity*data.voltage/1000000;}
 if(capacityKwh>1000)throw new HttpError(400,'Battery energy exceeds the supported range');
 return {connector:data.connector,capacity:data.capacity,capacityUnit:data.capacityUnit,capacityKwh,voltage:data.capacityUnit==='mah'?data.voltage:null,health:data.health??null};
}
function preserveReservations(next,bookings){
 const claimed=bookings.filter(b=>b.requestedChargerId&&['pending','confirmed'].includes(b.status));
 for(const b of claimed){const c=(next.chargers||[]).find(c=>c.id===b.requestedChargerId);if(!c||!supports(c,b.vehicleKind||vehicleKind((b.vehicle||'Car').split(' · ')[0]))||b.requestedConnector&&b.requestedConnector!==c.connector)throw new HttpError(409,'Keep the connector and vehicle compatibility required by existing EV reservations');}
 for(const c of next.chargers||[]){const events=claimed.filter(b=>b.requestedChargerId===c.id).flatMap(b=>[[Date.parse(b.start),1],[Date.parse(b.end),-1]]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);let used=0;for(const [,delta]of events){used+=delta;if(used>c.ports)throw new HttpError(409,'Charger port capacity is below existing reservation demand');}}
}
module.exports={preserveReservations,evDetails,supports,connectors,vehicleTypes,vehicleKind,validate,publicView,meter,energyBill};
