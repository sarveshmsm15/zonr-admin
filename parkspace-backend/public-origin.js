'use strict';
function publicOrigin(env=process.env) {
  const value=env.ZONR_PUBLIC_URL || 'https://zonr-admin.netlify.app';
  let url;
  try {url=new URL(value);} catch {throw Error('Configure an exact public HTTPS origin');}
  if(url.protocol!=='https:' || url.origin!==value || url.username || url.password)throw Error('Configure an exact public HTTPS origin');
  return url.origin;
}
module.exports={publicOrigin};
