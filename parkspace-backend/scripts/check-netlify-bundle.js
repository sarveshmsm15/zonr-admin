'use strict';
const {execFileSync}=require('node:child_process');
const path=require('node:path');
const archive=process.argv[2] || path.resolve(__dirname,'../.netlify/functions/api.zip');
const names=execFileSync('unzip',['-Z1',archive],{encoding:'utf8'}).trim().split('\n');
const privateFiles=names.filter(name=>/(^|\/)(data|backups|test)\/|(^|\/)\.env(?:[./]|$)|mongodb-local-credentials|credentials\.env$|\.env$|\.(jks|keystore|p8|p12)$/.test(name));
if(privateFiles.length){console.error('Rejected function bundle: private/test files detected');process.exit(1);}
for(const name of ['server.js','cash-and-changes.js','financial-report.js','payment-history.js','smart-parking.js','tax-policy.js','support-assistant.js','support-topics.js','promotions.js','community.js','arrivals.js','accounts.js','identity.js','security.js','admission.js','persistence.js','payments.js','operations.js','observability.js','notifications.js','fcm.js','reset-mail.js','recovery-outbox.js','admin.html','admin.js','admin.css']) {
  if(!names.includes(name)&&!names.includes('parkspace-backend/'+name)){console.error('Missing required runtime file:',name);process.exit(1);}
}
for(const name of ['mongodb','nodemailer','sharp','jose','qrcode']) {
  if(!names.includes(`node_modules/${name}/package.json`)) {
    console.error('Missing runtime dependency:',name);process.exit(1);
  }
}
if(!names.some(name=>name.includes('node_modules/@img/sharp-linux-x64/')&&name.endsWith('.node')) ||
   !names.some(name=>name.includes('node_modules/@img/sharp-libvips-linux-x64/')&&name.includes('.so.'))) {
  console.error('Missing Linux image runtime');process.exit(1);
}
console.log('Netlify bundle passed: runtime files and Linux image binaries present; private data/settings excluded.');
