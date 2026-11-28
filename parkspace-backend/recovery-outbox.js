'use strict';
const crypto = require('node:crypto');

// Committed with the reset digest. Retries survive serverless suspension/restarts.
// Mailbox and OTP are encrypted at rest, then removed after delivery or rejection.
class RecoveryOutbox {
  constructor(store, secret, {delivery, validate, invalidate, now = Date.now}) {
    this.store = store;
    this.key = crypto.createHash('sha256').update('zonr/recovery-mail/v1\0').update(secret).digest();
    this.delivery = delivery;
    this.validate = validate;
    this.invalidate = invalidate;
    this.now = now;
  }
  encrypt(value, id) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(id));
    const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return {iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64')};
  }
  decrypt(job) {
    const cipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(job.payload.iv, 'base64'));
    cipher.setAAD(Buffer.from(job._id));
    cipher.setAuthTag(Buffer.from(job.payload.tag, 'base64'));
    return JSON.parse(Buffer.concat([cipher.update(Buffer.from(job.payload.data, 'base64')), cipher.final()]).toString());
  }
  async enqueue(email, code, digest, expires) {
    const now = new Date(this.now());
    await this.store.operation(session => this.store.db.collection('email_outbox').insertOne({
      _id: digest, payload: this.encrypt({email, code}, digest), status: 'queued', attempts: 0,
      nextAttempt: now, leaseUntil: new Date(0), createdAt: now, expiresAt: new Date(expires),
    }, {session}));
  }
  async drain({limit = 2} = {}) {
    if (this.running) return this.running;
    this.running = this._drain(Math.min(Math.max(limit, 1), 2)).finally(() => { this.running = null; });
    return this.running;
  }
  async _drain(limit) {
    let delivered = 0;
    const collection = this.store.db.collection('email_outbox');
    for (let i = 0; i < limit; i++) {
      const now = new Date(this.now()), lease = crypto.randomUUID();
      const job = await collection.findOneAndUpdate({status: 'queued', nextAttempt: {$lte: now},
        leaseUntil: {$lte: now}, expiresAt: {$gt: now}, attempts: {$lt: 4}}, {
        $set: {lease, leaseUntil: new Date(this.now() + 30000)}, $inc: {attempts: 1},
      }, {sort: {createdAt: 1}, returnDocument: 'after'});
      if (!job) break;
      let payload;
      try {
        payload = this.decrypt(job);
        if (!await this.validate(payload.email, job._id)) {
          await collection.updateOne({_id: job._id, lease}, {$set: {status: 'superseded'}, $unset: {payload: '', lease: ''}});
          continue;
        }
        const budget = await this.store.rateLimit('recovery-gmail', 250, 86400000);
        if (!budget.allowed) throw Object.assign(Error('Recovery mail daily budget reached'), {retryable: false});
        await this.delivery(payload.email, payload.code, {
          idempotencyKey: 'zonr-reset-' + job._id, expiresAt: job.expiresAt,
        });
        await collection.updateOne({_id: job._id, lease}, {
          $set: {status: 'sent', sentAt: new Date(this.now())}, $unset: {payload: '', lease: ''},
        });
        delivered++;
      } catch (error) {
        const retry = error.retryable !== false && job.attempts < 4 && job.expiresAt.getTime() > this.now() + 15000;
        if (retry) {
          await collection.updateOne({_id: job._id, lease}, {$set: {
            nextAttempt: new Date(this.now() + Math.min(120000, 15000 * 2 ** (job.attempts - 1))), leaseUntil: new Date(0),
          }, $unset: {lease: ''}});
        } else {
          if (payload) await this.invalidate(payload.email, job._id);
          await collection.updateOne({_id: job._id, lease}, {$set: {status: 'failed'}, $unset: {payload: '', lease: ''}});
        }
        console.error(JSON.stringify({event: 'recovery_mail_failed', retryable: retry}));
      }
    }
    return delivered;
  }
}
module.exports = {RecoveryOutbox};
