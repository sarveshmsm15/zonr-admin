'use strict';
// Public support numbers never replace authenticated ownership checks.
const dateCode = value => new Date(new Date(value ?? Date.now()).getTime() + 19800000).toISOString().slice(2, 10).replaceAll('-', '');
function bookingReference(b) { const timestamp = Date.parse(b.createdAt || b.start || ''); return b.reference || 'ZNR-' + (Number.isFinite(timestamp) ? dateCode(timestamp) : 'LEGACY') + '-' + b.id.replaceAll('-', '').slice(0, 12).toUpperCase(); }
let localQueue = Promise.resolve();
async function nextBookingReference({ store, fs, root }) {
    const day = dateCode(); let number;
    if (store) { number = await store.operation(async session => (await store.db.collection('booking_sequences').findOneAndUpdate({ _id: day }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after', session })).value); }
    else { const work = localQueue.then(async () => { const file = require('node:path').join(root, 'booking-sequence-' + day + '.json'); let n = 0; try { n = JSON.parse(await fs.readFile(file, 'utf8')).value; } catch (e) { if (e.code !== 'ENOENT') throw e; } await fs.writeFile(file, JSON.stringify({ value: n + 1 }), { mode: 0o600 }); return n + 1; }); localQueue = work.catch(() => { }); number = await work; }
    return 'ZNR-' + day + '-' + String(number).padStart(5, '0');
}
function transactionReferences(b, p) {
    const charging = p.kind === 'charging' || b.charging?.payment?.orderId === p.orderId;
    const list = charging ? [b.charging?.payment] : (b.payments || []);
    const index = Math.max(0, list.findIndex(v => v?.orderId === p.orderId)) + 1;
    const suffix = (charging ? 'EV' : 'P') + String(index).padStart(2, '0');
    const ref = bookingReference(b).replace(/^ZNR-/, '');
    return { paymentReference: 'ZNR-PAY-' + ref + '-' + suffix, receiptReference: 'ZNR-RCPT-' + ref + '-' + suffix };
}
module.exports = { bookingReference, nextBookingReference, transactionReferences };