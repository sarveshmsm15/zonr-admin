'use strict';
const sender = 'qyntex.team@gmail.com';
const appPassword = env => (env.ZONR_GMAIL_APP_PASSWORD || '').replace(/\s/g, '');
function mode(env = process.env) {
  if (/^[a-zA-Z0-9]{16}$/.test(appPassword(env))) return 'email';
  if (env.PARKSPACE_RESET_DEV === '1' && env.NODE_ENV !== 'production') return 'local';
  return 'disabled';
}
async function sendReset(email, code, {idempotencyKey, expiresAt,
  transportFactory = options => require('nodemailer').createTransport(options), env = process.env} = {}) {
  if (!/^\d{8}$/.test(code) || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(Error('Invalid recovery request'), {retryable: false});
  }
  if (mode(env) === 'local') {
    console.log(`[LOCAL TEST ONLY] Password reset for ${email}: ${code} (expires in 10 minutes)`);
    return;
  }
  if (mode(env) !== 'email') throw Object.assign(Error('Recovery mail unavailable'), {retryable: false});
  const minutes = Math.max(1, Math.min(10, Math.ceil(((expiresAt ? new Date(expiresAt).getTime() : Date.now() + 600000) - Date.now()) / 60000)));
  const text = `Your ZONR password reset code is ${code}. It expires in ${minutes} minutes and can be used once. Use the most recent code in the ZONR app. Never share this code. If you did not request a password reset, you can ignore this email. Your password has not changed.`;
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#F7F7F2;color:#193A35;font-family:Arial,sans-serif"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 16px"><table role="presentation" width="100%" style="max-width:520px;background:white;border:1px solid #DFE5DF;border-radius:18px" cellpadding="28"><tr><td><div style="color:#075E50;font-size:26px;font-weight:700;letter-spacing:2px">ZONR</div><h1 style="font-size:22px;line-height:1.4;margin-top:28px">Reset your password</h1><p>Enter this code in the ZONR app:</p><p style="font-family:monospace;font-size:30px;font-weight:700;letter-spacing:5px;color:#075E50">${code}</p><p>This code expires in ${minutes} minutes and works only once. If you requested another code, use the most recent one.</p><p style="font-size:14px;color:#61726D">Never share your code. If you did not request this email, you can ignore it. Your password has not changed.</p></td></tr></table></td></tr></table></body></html>`;
  const transport = transportFactory({
    host: 'smtp.gmail.com', port: 465, secure: true,
    auth: {user: sender, pass: appPassword(env)},
    tls: {minVersion: 'TLSv1.2', servername: 'smtp.gmail.com', rejectUnauthorized: true},
    connectionTimeout: 6000, greetingTimeout: 4000, socketTimeout: 6000, dnsTimeout: 4000,
    disableFileAccess: true, disableUrlAccess: true, logger: false, debug: false,
  });
  try {
    const messageId = typeof idempotencyKey === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(idempotencyKey)
      ? `<${idempotencyKey}@gmail.com>` : undefined;
    const result = await transport.sendMail({
      from: {name: 'ZONR', address: sender}, replyTo: sender,
      envelope: {from: sender, to: [email]}, to: [email],
      subject: 'Your ZONR password reset code', messageId, text, html,
    });
    if (result.rejected?.length || !result.accepted?.length) {
      throw Object.assign(Error('Recipient rejected'), {responseCode: 550});
    }
  } catch (error) {
    throw Object.assign(Error('Recovery email delivery failed'), {
      retryable: error.code !== 'EAUTH' && !(error.responseCode >= 500),
    });
  } finally { transport.close?.(); }
}
module.exports = {mode, sendReset, sender};
