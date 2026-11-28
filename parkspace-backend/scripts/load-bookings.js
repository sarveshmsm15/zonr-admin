'use strict';
// Safe local-only benchmark: creates its own authenticated replica set and two
// actual API OS processes. No .env, configurable target, or real inventory used.
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const crypto=require('node:crypto'),http=require('node:http'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {performance}=require('node:perf_hooks');
const {MongoClient}=require('mongodb');
const {MongoMemoryReplSet}=require('mongodb-memory-server');
const {MongoPersistence}=require('../persistence');
const args=Object.fromEntries(process.argv.slice(2).map(arg=>arg.replace(/^--/,'').split('=')));
if(Object.keys(args).some(key=>!['users','concurrency','output'].includes(key)))throw Error('Only isolated local runs are supported');
const users=Number(args.users||10000),concurrency=Number(args.concurrency||128);
if(!Number.isInteger(users)||users<1||users>10000||!Number.isInteger(concurrency)||concurrency<1||concurrency>512)throw Error('Use 1–10000 users and 1–512 concurrent requests');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const children=[],childStats=[];let replica,store,root;
async function port(){const server=http.createServer();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const value=server.address().port;await new Promise(resolve=>server.close(resolve));return value;}
async function worker(uri,records){
  const listen=await port();
  const child=spawn(process.execPath,[path.resolve(__dirname,'../server.js')],{env:{PATH:process.env.PATH,NODE_ENV:'test',PARKSPACE_PORT:String(listen),PARKSPACE_MONGODB_URI:uri,PARKSPACE_MONGODB_DATABASE:'parkspace_load',PARKSPACE_DATA_DIR:records,PARKSPACE_TRUSTED_PROXIES:'127.0.0.1'},stdio:['ignore','ignore','pipe']});
  children.push(child);const stats={unexpectedErrors:0};childStats.push(stats);
  child.stderr.on('data',()=>stats.unexpectedErrors++);
  const base='http://127.0.0.1:'+listen;
  for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error('Test API exited during startup');try{if((await fetch(base+'/api/ready')).status===200)return base;}catch{}await new Promise(resolve=>setTimeout(resolve,100));}
  throw Error('Test API did not become ready');
}
async function cleanup(){
  await Promise.all(children.map(child=>new Promise(resolve=>{if(child.exitCode!==null)return resolve();child.once('exit',resolve);child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),11000);timer.unref();child.once('exit',()=>clearTimeout(timer));})));
  if(store)await store.close();if(replica)await replica.stop();if(root)await fs.rm(root,{recursive:true,force:true});
}
(async()=>{
  try {
    root=await fs.mkdtemp(path.join(os.tmpdir(),'parkspace-load-'));
    const rootPassword=crypto.randomBytes(32).toString('hex'),appPassword=crypto.randomBytes(32).toString('hex');
    replica=await MongoMemoryReplSet.create({binary:{version:'8.0.16'},replSet:{count:1,ip:'127.0.0.1',storageEngine:'wiredTiger',auth:{enable:true,customRootName:'load_root',customRootPwd:rootPassword}}});
    const bootstrap=new MongoClient(replica.getUri(),{auth:{username:'load_root',password:rootPassword},authSource:'admin'});
    await bootstrap.connect();await bootstrap.db('parkspace_load').command({createUser:'load_app',pwd:appPassword,roles:[{role:'readWrite',db:'parkspace_load'}]});await bootstrap.close();
    const uri=replica.getUri('parkspace_load').replace('mongodb://',`mongodb://load_app:${appPassword}@`)+'&authSource=parkspace_load';
    const records=path.join(root,'records');store=new MongoPersistence(records,uri,'parkspace_load');await store.init();
    const start=Date.now()+86400000,until=new Date(start+3600000).toISOString(),from=new Date(start).toISOString();
    const spaceCount=Math.min(200,users),spaces=Array.from({length:spaceCount},()=>crypto.randomUUID());
    const people=Array.from({length:users},(_,i)=>({id:crypto.randomUUID(),token:crypto.randomBytes(32).toString('hex'),vehicleId:crypto.randomUUID(),requestId:crypto.randomBytes(16).toString('hex'),spaceId:spaces[i%spaceCount]}));
    const hostDocs=spaces.map((id,i)=>({_id:id,value:{id,ownerId:crypto.randomUUID(),status:'published',title:'Isolated load space '+i,hours:'24/7',price:40,capacity:Math.ceil(users/spaceCount),entrance:{latitude:13.061,longitude:80.236},createdAt:new Date().toISOString()}}));
    await store.db.collection('hosts').insertMany(hostDocs);
    await store.db.collection('accounts').insertMany(people.map((person,i)=>({_id:hash(`load-${i}@example.test`),value:{id:person.id,email:`load-${i}@example.test`,role:'customer',sessions:[{hash:hash(person.token),expires:Date.now()+3600000}],createdAt:new Date().toISOString()}})));
    await store.db.collection('vehicles').insertMany(people.map(person=>({_id:person.vehicleId,value:{id:person.vehicleId,ownerId:person.id,status:'approved',vehicleType:'Car',plate:'TN01AA1234'}})));
    const historicalSpace=crypto.randomUUID();
    await store.db.collection('bookings').insertMany(Array.from({length:10000},()=>{const id=crypto.randomUUID();return {_id:id,value:{id,spaceId:historicalSpace,customerId:crypto.randomUUID(),status:'cancelled',start:new Date(start-86400000*3).toISOString(),end:new Date(start-86400000*2).toISOString(),createdAt:new Date().toISOString()}};}));
    const bases=[await worker(uri,records),await worker(uri,records)];
    console.log(`Isolated load ready: ${users} preauthenticated users; ${concurrency} concurrent HTTP requests; two API processes; 10000 historical bookings.`);
    const statuses={},attemptStatuses={},times=[];let cursor=0,completed=0,retries=0;
    const begin=performance.now();
    async function submit(index,body){
      const person=people[index],address=`10.${Math.floor(index/65536)}.${Math.floor(index/256)%256}.${index%256}`;
      const t=performance.now();
      let response;
      const payload=JSON.stringify(body);
      for(let attempt=0;attempt<3;attempt++){
        response=await fetch(bases[index%2]+'/api/bookings',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+person.token,'X-Forwarded-For':address},body:payload,signal:AbortSignal.timeout(30000)});
        attemptStatuses[response.status]=(attemptStatuses[response.status]||0)+1;
        if(response.status!==503||attempt===2)break;
        const seconds=Number(response.headers.get('retry-after')||2);
        if(!Number.isInteger(seconds)||seconds<1||seconds>10)break;
        await response.arrayBuffer();retries++;
        await new Promise(resolve=>setTimeout(resolve,seconds*1000+Math.floor(Math.random()*750)));
      }
      const data=await response.json();return {status:response.status,data,ms:performance.now()-t};
    }
    await Promise.all(Array.from({length:Math.min(users,concurrency)},async()=>{
      while(cursor<users){const index=cursor++,person=people[index];
        const outcome=await submit(index,{spaceId:person.spaceId,vehicleId:person.vehicleId,requestId:person.requestId,start:from,end:until,expectedTotal:40});
        statuses[outcome.status]=(statuses[outcome.status]||0)+1;times.push(outcome.ms);person.bookingId=outcome.data.id;
        if(outcome.status!==201)throw Error('Booking workload returned unexpected HTTP '+outcome.status);
        if(++completed%1000===0)console.log('Bookings completed:',completed);
      }
    }));
    const elapsedMs=performance.now()-begin;
    assert.equal(await store.db.collection('bookings').countDocuments({'value.status':'pending'}),users);
    const counts=await store.db.collection('bookings').aggregate([{$match:{'value.status':'pending'}},{$group:{_id:'$value.spaceId',count:{$sum:1}}}]).toArray();
    assert.ok(counts.every(row=>row.count<=Math.ceil(users/spaceCount)));
    const retry=await submit(0,{spaceId:people[0].spaceId,vehicleId:people[0].vehicleId,requestId:people[0].requestId,start:from,end:until,expectedTotal:40});
    assert.equal(retry.status,201);assert.equal(retry.data.id,people[0].bookingId);
    const hotspot=crypto.randomUUID();await store.writeFile(path.join(records,'hosts',hotspot,'record.json'),JSON.stringify({...hostDocs[0].value,id:hotspot,capacity:1}));
    const contention=await Promise.all(people.slice(0,Math.min(100,users)).map((person,index)=>submit(index,{spaceId:hotspot,vehicleId:person.vehicleId,requestId:crypto.randomBytes(16).toString('hex'),start:from,end:until,expectedTotal:40})));
    assert.equal(contention.filter(result=>result.status===201).length,1);
    assert.ok(contention.every(result=>[201,409].includes(result.status)));
    assert.equal(await store.db.collection('bookings').countDocuments({'value.spaceId':hotspot}),1);
    const explain=await store.db.collection('bookings').find({'value.spaceId':spaces[0],'value.status':{$in:['pending','confirmed']},'value.end':{$gt:from},'value.start':{$lt:until}}).explain('executionStats');
    assert.ok(explain.executionStats.totalDocsExamined<=Math.ceil(users/spaceCount));
    times.sort((a,b)=>a-b);const percentile=p=>Math.round(times[Math.min(times.length-1,Math.floor(times.length*p))]);
    const report={at:new Date().toISOString(),environment:'Local authenticated MongoDB 8.0.16 replica set; two actual Node API processes on one Mac',users,concurrentHttpRequests:concurrency,parkingSpaces:spaceCount,historicalBookings:10000,statuses,attemptStatuses,retries,elapsedSeconds:Number((elapsedMs/1000).toFixed(2)),bookingsPerSecond:Number((users*1000/elapsedMs).toFixed(2)),latencyMs:{p50:percentile(.5),p95:percentile(.95),p99:percentile(.99),max:Math.round(times.at(-1))},persistedBookings:users,duplicateRetry:'same booking ID',capacityContention:{requests:contention.length,accepted:1,conflicts:contention.length-1},capacityQuery:{documentsExamined:explain.executionStats.totalDocsExamined,returned:explain.executionStats.nReturned},apiErrorEvents:childStats.reduce((sum,item)=>sum+item.unexpectedErrors,0),limitations:['Preauthenticated test sessions: not a login/SMS/OAuth benchmark','Concurrency is bounded HTTP requests, not 10000 simultaneous connections','Local two-process test is not a production infrastructure capacity guarantee']};
    assert.equal(report.apiErrorEvents,0);
    if(args.output)await fs.writeFile(path.resolve(args.output),JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify(report,null,2));
  } catch(error){console.error('Isolated load failed:',error.message);process.exitCode=1;}
  finally{await cleanup();}
})();
