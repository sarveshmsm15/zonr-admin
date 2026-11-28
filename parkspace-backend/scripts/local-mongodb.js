'use strict';
// Dedicated persistent, authenticated local replica set. No RideDrag resources.
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {MongoMemoryReplSet,MongoMemoryServer}=require('mongodb-memory-server');
const {MongoClient}=require('mongodb');
const base=path.resolve(__dirname,'..');
async function startDatabase({dir,root,port=27028}){
  const auth={enable:true,customRootName:'parkspace_local_root',customRootPwd:root};
  // ReplSet.create initializes without credentials. Existing authenticated data
  // must instead reopen its saved replica configuration without reinitializing.
  try{await fs.access(path.join(dir,'WiredTiger'));}
  catch(e){if(e.code!=='ENOENT')throw e;
    return MongoMemoryReplSet.create({binary:{version:'8.0.16'},instanceOpts:[{port,dbPath:dir}],
      replSet:{count:1,name:'parkspace-local',ip:'127.0.0.1',storageEngine:'wiredTiger',auth}});}
  const keyfile=path.join(path.dirname(dir),'mongodb-local-keyfile');
  try{await fs.writeFile(keyfile,crypto.randomBytes(48).toString('base64'),{mode:0o600,flag:'wx'});}
  catch(e){if(e.code!=='EEXIST')throw e;}
  const server=new MongoMemoryServer({binary:{version:'8.0.16'},auth,
    instance:{port,dbPath:dir,replSet:'parkspace-local',ip:'127.0.0.1',storageEngine:'wiredTiger',keyfileLocation:keyfile}});
  await server.start(true);
  return server;
}
async function main(){
  const dir=path.join(base,'data','mongodb');await fs.mkdir(dir,{recursive:true,mode:0o700});
  const secretFile=path.join(base,'data','mongodb-local-credentials.json');
  let secrets;
  try{secrets=JSON.parse(await fs.readFile(secretFile,'utf8'));}
  catch(e){if(e.code!=='ENOENT')throw e;secrets={root:crypto.randomBytes(32).toString('hex'),app:crypto.randomBytes(32).toString('hex'),admin:crypto.randomBytes(24).toString('hex')};
    await fs.writeFile(secretFile,JSON.stringify(secrets),{mode:0o600,flag:'wx'});}
  const repl=await startDatabase({dir,root:secrets.root});
  const client=new MongoClient(repl.getUri(),{auth:{username:'parkspace_local_root',password:secrets.root},authSource:'admin'});
  await client.connect();
  const db=client.db('parkspace');
  if(!(await db.command({usersInfo:'parkspace_app'})).users.length)
    await db.command({createUser:'parkspace_app',pwd:secrets.app,roles:[{role:'readWrite',db:'parkspace'}]});
  await client.close();
  const envFile=path.join(base,'.env');
  try{await fs.access(envFile);}catch(e){if(e.code!=='ENOENT')throw e;
    const uri=`mongodb://parkspace_app:${secrets.app}@127.0.0.1:27028/parkspace?authSource=parkspace&replicaSet=parkspace-local`;
    await fs.writeFile(envFile,`NODE_ENV=development\nPARKSPACE_MONGODB_URI=${uri}\nPARKSPACE_MONGODB_DATABASE=parkspace\nPARKSPACE_ADMIN_EMAIL=admin@parkspace.local\nPARKSPACE_ADMIN_PASSWORD=${secrets.admin}\nPARKSPACE_PORT=8787\n`,{mode:0o600,flag:'wx'});}
  console.log('Dedicated ZONR MongoDB replica set ready on 127.0.0.1:27028. Credentials are in private local files.');
  for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await repl.stop({doCleanup:false});process.exit(0);});
}
module.exports={startDatabase};
if(require.main===module)main().catch(()=>{console.error('ZONR local MongoDB could not start. Check binary support, port availability and private configuration.');process.exitCode=1;});
