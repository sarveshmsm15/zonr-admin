'use strict';
function coordinate(latitude, longitude) {
  return typeof latitude === 'number' && typeof longitude === 'number' &&
    Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
}
function departure(start, seconds, bufferMinutes = 10) {
  const stamp = Date.parse(start);
  if (!Number.isFinite(stamp) || !Number.isFinite(seconds) || seconds < 0 ||
      !Number.isInteger(bufferMinutes) || bufferMinutes < 0 || bufferMinutes > 60) {
    throw Error('Invalid departure inputs');
  }
  return new Date(stamp - Math.ceil(seconds) * 1000 - bufferMinutes * 60000).toISOString();
}
async function route(origin, destination, start, bufferMinutes, fetcher = fetch) {
  if (!coordinate(origin.latitude, origin.longitude) ||
      !coordinate(destination.latitude, destination.longitude)) throw Error('Invalid coordinates');
  const base = (process.env.PARKSPACE_ROUTING_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
  const provider=new URL(base);if(provider.username||provider.password||!['https:',...(process.env.NODE_ENV==='production'?[]:['http:'])].includes(provider.protocol))throw Error('Invalid routing provider');
  const url = `${base}/route/v1/driving/${origin.longitude},${origin.latitude};${destination.longitude},${destination.latitude}?overview=full&geometries=geojson&steps=true`;
  const response = await fetcher(url, {signal: AbortSignal.timeout(10000),redirect:'error'});
  if (!response.ok) throw Error('Routing service unavailable');
  const data = await response.json();
  const r = data.routes?.[0];
  if (data.code !== 'Ok' || !r || !Number.isFinite(r.distance) || r.distance < 0 ||
      !Number.isFinite(r.duration) || r.duration < 0 ||
      !Array.isArray(r.geometry?.coordinates) || r.geometry.coordinates.length < 2 || r.geometry.coordinates.length > 50000 ||
      !r.geometry.coordinates.every(p => Array.isArray(p) && coordinate(p[1], p[0]))) {
    throw Error('No driving route found');
  }
  const rawSteps=(r.legs||[]).flatMap(l=>l.steps||[]);if(rawSteps.length>2000)throw Error('Route contains too many instructions');
  const steps=rawSteps.map(step=>{
    const maneuver=step.maneuver||{};
    if(!coordinate(maneuver.location?.[1],maneuver.location?.[0])||!Number.isFinite(step.distance)||step.distance<0||!Number.isFinite(step.duration)||step.duration<0)throw Error('Invalid driving instruction');
    const road=typeof step.name==='string'?step.name.replace(/[\x00-\x1f\x7f]/g,'').slice(0,160):'';
    const modifier=['left','right','slight left','slight right','sharp left','sharp right','straight','uturn'].includes(maneuver.modifier)?maneuver.modifier:'straight';
    const type=String(maneuver.type||'continue').slice(0,40);
    const text=type==='arrive'?'Arrive at the parking entrance':type==='depart'?'Head '+modifier:type.includes('roundabout')?'At the roundabout, '+(Number.isInteger(maneuver.exit)?'take exit '+maneuver.exit:'follow the route'):type==='merge'?'Merge '+modifier:type==='fork'?'Keep '+modifier:type==='turn'?'Turn '+modifier:type==='on ramp'?'Take the ramp '+modifier:type==='off ramp'?'Take the exit '+modifier:type==='end of road'?'At the end of the road, turn '+modifier:type==='use lane'?'Follow the marked lanes '+modifier:'Continue '+modifier;
    return {latitude:maneuver.location[1],longitude:maneuver.location[0],distanceMeters:step.distance,durationSeconds:step.duration,type,modifier,instruction:text+(road&&type!=='arrive'?' onto '+road:''),road};
  });
  return {steps,distanceMeters:r.distance,durationSeconds:r.duration,
    coordinates:r.geometry.coordinates,leaveAt:departure(start,r.duration,bufferMinutes),
    bufferMinutes,trafficAware:false,calculatedAt:new Date().toISOString()};
}
module.exports = {coordinate, departure, route};
