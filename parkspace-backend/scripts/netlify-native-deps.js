'use strict';
// Netlify's runtime is Linux x64 even when its CLI bundles on this Mac.
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
(async()=>{
  const root=path.resolve(__dirname,'..');
  const sharp=JSON.parse(await fs.readFile(path.join(root,'node_modules/sharp/package.json'),'utf8'));
  const scratch=await fs.mkdtemp(path.join(os.tmpdir(),'parkspace-netlify-native-'));
  try {
    for(const name of ['@img/sharp-linux-x64','@img/sharp-libvips-linux-x64']) {
      const version=sharp.optionalDependencies[name],target=path.join(root,'node_modules',name);
      try {const installed=JSON.parse(await fs.readFile(path.join(target,'package.json')));if(installed.version===version)continue;}catch{}
      const result=JSON.parse(execFileSync('npm',['pack',`${name}@${version}`,'--pack-destination',scratch,'--json'],{cwd:root,encoding:'utf8'}));
      await fs.mkdir(target,{recursive:true});
      execFileSync('tar',['-xzf',path.join(scratch,result[0].filename),'-C',target,'--strip-components=1']);
      console.log('Prepared Netlify native dependency:',name,version);
    }
  } finally {await fs.rm(scratch,{recursive:true,force:true});}
})().catch(()=>{console.error('Could not prepare Linux image dependencies');process.exitCode=1;});
