"use strict";
const crypto = require("node:crypto"),
  path = require("node:path"),
  { HttpError } = require("./security");
const digest = (s) => crypto.createHash("sha256").update(s).digest("hex");
class Arrivals {
  constructor({
    store,
    fs,
    root,
    readBooking,
    readHost,
    readCustomer = async () => null,
    saveBooking,
    locked,
    now = Date.now,
  }) {
    Object.assign(this, {
      store,
      fs,
      root,
      readBooking,
      readHost,
      readCustomer,
      saveBooking,
      locked,
      now,
    });
  }
  paid(b) {
    if (!b || !Number.isSafeInteger(b.total) || b.total < 0) return false;
    const attempts = b.payments || [];
    const reports = attempts.filter((p) =>
      ["review_required", "reconciled"].includes(p.status));
    // Older bookings stored the immutable fee on their payment attempt only.
    // Honor that server snapshot when the booking has no fee field of its own.
    const fee = b.platformFeePaise ?? (reports.length === 1 ? reports[0].platformFeePaise ?? 0 : 0);
    if (!Number.isSafeInteger(fee) || fee < 0) return false;
    const expected = b.total * 100 + fee;
    if (!Number.isSafeInteger(expected)) return false;
    // A recorded refund or unresolved duplicate debit cannot authorize entry or
    // release money to a host. Cancellation remains an independent status gate.
    if (b.refund || b.refunds?.length || b.refundReviewRequired === true)
      return false;
    if (attempts.some((p) => p.refund || p.refunds?.length ||
      ["refund_pending", "partially_refunded", "refunded"].includes(p.status) ||
      p.extraReferences?.length)) return false;
    if (expected === 0) return reports.length === 0;
    return reports.length === 1 && reports[0].status === "reconciled" &&
      reports[0].amountPaise === expected;
  }
  access(b) { return this.paid(b)||require('./cash-and-changes').cashAccess(b); }
  window(b) {
    if(b?.entryWindow){const from=Date.parse(b.entryWindow.from),until=Date.parse(b.entryWindow.until);if(Number.isFinite(from)&&Number.isFinite(until)&&until>from)return {from,until};}
    if(b?.cash)return {from:Date.parse(b.cash.selectedAt),until:Date.parse(b.end)+2*3600000};
    const start=Date.parse(b?.start),end=Date.parse(b?.end);
    const receipt=(b?.payments||[]).find(p=>p.status==='reconciled');
    const approved=new Date(receipt?.reconciliation?.at||b?.entryPass?.issuedAt||receipt?.createdAt||b?.createdAt||this.now()).getTime();
    const from=Number.isFinite(approved)?approved:0;
    // Owner policy: a one-hour booking has three hours of QR validity from approval.
    return {from,until:from+(end-start)+2*3600000};
  }
  valid(b) {
    const start=Date.parse(b?.start),end=Date.parse(b?.end),window=this.window(b);
    return b?.status==='confirmed'&&this.access(b)&&Number.isFinite(start)&&Number.isFinite(end)&&start<end&&Number.isFinite(window.until)&&window.until>this.now();
  }
  async pass(id, user) {
    const b = await this.readBooking(id);
    if (!b || b.customerId !== user.id)
      throw new HttpError(404, "Booking not found");
    return this.locked(b.spaceId, async () => {
      const current = await this.readBooking(id);
      if (!this.valid(current))
        throw new HttpError(
          409,
          "Entry QR requires a confirmed, bank-verified or cash-selected booking that has not expired",
        );
      const customer=await this.readCustomer(current.customerId);
      if (!current.entryPass) {
        current.entryPass = {
          nonce: crypto.randomBytes(32).toString("hex"),
          issuedAt: new Date(this.now()).toISOString(),
        };
        current.customerName ||= customer?.name || "Parking customer";
        await this.saveBooking(current);
      } else if (!current.customerName && customer?.name) {
        current.customerName=customer.name;await this.saveBooking(current);
      }
      return {
        bookingId: id,
        reference: current.reference || id,
        qr: "zonr:entry:1:" + id + ":" + current.entryPass.nonce,
        validFrom: new Date(this.window(current).from).toISOString(),
        validUntil: new Date(this.window(current).until).toISOString(),
        bookedFrom: current.start,
        bookedUntil: current.end,
        spaceName: current.spaceName,
        customerName: customer?.name || current.customerName || 'Parking customer',
        vehicle: current.vehicle,
        serverTime: new Date(this.now()).toISOString(),
        arrivalStatus: current.arrival ? 'arrived' : 'awaiting_arrival',
        arrivedAt: current.arrival?.at || null,
      };
    });
  }
  async scan(qr, user) {
    if (typeof qr !== "string")
      throw new HttpError(400, "Scan a ZONR booking entry QR");
    const match = /^zonr:entry:1:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):([a-f0-9]{64})$/.exec(qr);
    if (!match) throw new HttpError(400, "This is not a ZONR booking entry QR");
    const b = await this.readBooking(match[1]),
      h = b ? await this.readHost(b.spaceId) : null;
    if (!h || h.ownerId !== user.id)
      throw new HttpError(404, "This entry pass is not for your parking space");
    return this.locked(b.spaceId, async () => {
      const current = await this.readBooking(b.id);
      if (
        !current.entryPass ||
        !crypto.timingSafeEqual(
          Buffer.from(digest(match[2]), "hex"),
          Buffer.from(digest(current.entryPass.nonce), "hex"),
        )
      )
        throw new HttpError(400, "Entry QR could not be verified");
      if (!this.valid(current) || this.window(current).from > this.now())
        throw new HttpError(
          409,
          "This entry QR has expired or the booking is no longer eligible. Refresh the customer entry pass.",
        );
      const alreadyScanned = !!current.arrival;
      if (!current.arrival) {
        current.arrival = {
          at: new Date(this.now()).toISOString(),
          hostId: user.id,
          method: "host_qr_scan",
        };
        await this.saveBooking(current);
      }
      const customer=await this.readCustomer(current.customerId);
      return {
        bookingId: current.id,
        reference: current.reference || current.id,
        spaceName: current.spaceName,
        vehicle: current.vehicle,
        customerName: customer?.name || current.customerName || "Parking customer",
        customerPhone: customer?.phone || null,
        arrivalStatus: "arrived",
        arrivedAt: current.arrival.at,
        alreadyScanned,
      };
    });
  }
  amount(b, kind) {
    if (!["parking", "charging"].includes(kind)) return 0;
    if (!b.arrival || b.status !== "confirmed" || !(kind === "charging" ? this.access(b) : this.paid(b))) return 0;
    if (
      (b.payments || []).filter((p) =>
        ["review_required", "reconciled"].includes(p.status),
      ).length > 1
    )
      return 0;
    if (kind === "charging")
      return b.charging?.payment?.status === "reconciled" &&
        Number.isSafeInteger(b.charging.amountPaise) && b.charging.amountPaise > 0 &&
        b.charging.payment.amountPaise === b.charging.amountPaise &&
        !b.charging.refund && !b.charging.refunds?.length &&
        !b.charging.payment.refund && !b.charging.payment.refunds?.length &&
        !b.charging.payment.extraReferences?.length
        ? b.charging.amountPaise
        : 0;
    return b.total * 100;
  }
  async list(url) {
    if (!this.store)
      throw new HttpError(503, "Payout history requires the database");
    const page = Number(url.searchParams.get("page") || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000)
      throw new HttpError(400, "Invalid payout page");
    const filter = { "value.arrival.at": { $exists: true } };
    const total = await this.store.db
        .collection("bookings")
        .countDocuments(filter),
      rows = await this.store.db
        .collection("bookings")
        .find(filter)
        .sort({ "value.arrival.at": -1 })
        .skip((page - 1) * 50)
        .limit(50)
        .map((r) => r.value)
        .toArray(),
      items = [];
    for (const b of rows) {
      const h = await this.readHost(b.spaceId);
      for (const kind of ["parking", "charging"]) {
        const amountPaise = this.amount(b, kind),
          transfer = b.hostPayouts?.[kind] || null;
        if (kind === "charging" && !b.charging?.amountPaise && !transfer) continue;
        items.push({
          bookingId: b.id,
          reference: b.reference || b.id,
          spaceName: b.spaceName,
          hostId: b.spaceId,
          hostName: h?.name || "",
          hostOwnerId: h?.ownerId || null,
          parkingAmountPaise: b.total * 100,
          platformFeePaise: b.platformFeePaise ?? b.payments?.find(p => p.status === "reconciled")?.platformFeePaise ?? 0,
          chargingAmountPaise: b.charging?.amountPaise ?? 0,
          customerPaymentStatus: this.paid(b) ? "verified" : "ineligible_for_payout",
          refundReview: !!b.refund || !!b.refunds?.length ||
            (b.payments || []).some(p => !!p.refund || p.status === "refunded"),
          arrivedAt: b.arrival.at,
          kind,
          amountPaise,
          eligible: amountPaise > 0 && !transfer && !!h?.payout,
          payoutDetailsSubmitted: !!h?.payout,
          recipientVersion: h?.payout ? digest(JSON.stringify(h.payout)) : null,
          transfer: transfer
            ? {
                status: transfer.status,
                amountPaise: transfer.amountPaise,
                utr: transfer.utr,
                note: transfer.note,
                at: transfer.at,
                kind: transfer.kind,
              }
            : null,
        });
      }
    }
    return { items, total, page, limit: 50 };
  }
  async transfer(id, data, actor) {
    const b = await this.readBooking(id);
    if (!b) throw new HttpError(404, "Booking not found");
    if (
      !["parking", "charging"].includes(data.kind) ||
      !/^[A-Z0-9]{8,35}$/.test(data.utr || "") ||
      typeof data.note !== "string" ||
      data.note.trim().length < 10 ||
      data.note.length > 500 ||
      /[<>\x00-\x1f]/.test(data.note)
    )
      throw new HttpError(
        400,
        "Record the completed transfer reference (8–35 uppercase letters/digits) and evidence note (10–500 characters)",
      );
    return this.locked(b.spaceId, async () => {
      const current = await this.readBooking(id),
        kind = data.kind,
        existing = current.hostPayouts?.[kind];
      if (existing) {
        if (
          existing.utr === data.utr &&
          existing.amountPaise === data.amountPaise
        )
          return existing;
        throw new HttpError(
          409,
          "A host transfer has already been recorded for this charge",
        );
      }
      const amount = this.amount(current, kind),
        host = await this.readHost(current.spaceId);
      if(host?.payout&&data.recipientVersion!==digest(JSON.stringify(host.payout)))throw new HttpError(409,'Host payout details changed. Refresh and verify the recipient before recording the transfer');
      if (
        !amount ||
        amount !== data.amountPaise ||
        !host?.payout ||
        data.recipientVersion !== digest(JSON.stringify(host.payout))
      )
        throw new HttpError(
          409,
          "A host QR scan, verified customer payment and saved payout details are required; check the exact payable amount",
        );
      return this.locked(
        "outgoing-host-transfer:" + digest(data.utr),
        async () => {
          const filename = path.join(
            this.root,
            "host-transfer-" + digest(data.utr),
          );
          let claim;
          try {
            claim = JSON.parse(await this.fs.readFile(filename, "utf8"));
          } catch (e) {
            if (e.code !== "ENOENT") throw e;
          }
          if (claim && (claim.bookingId !== id || claim.kind !== kind))
            throw new HttpError(
              409,
              "This outgoing transfer reference is already recorded",
            );
          await this.fs.writeFile(
            filename,
            JSON.stringify({ bookingId: id, kind }),
          );
          const row = {
            status: "paid",
            kind,
            amountPaise: amount,
            utr: data.utr,
            note: data.note.trim(),
            recipientVersion: data.recipientVersion,
            recipientSnapshot: host.payout,
            hostOwnerId: host.ownerId,
            recordedBy: actor,
            at: new Date(this.now()).toISOString(),
            method: "manual_bank_transfer",
          };
          current.hostPayouts ||= {};
          current.hostPayouts[kind] = row;
          await this.saveBooking(current);
          return row;
        },
      );
    });
  }
  async reject(id, data, actor) {
    const b = await this.readBooking(id);
    if (!b) throw new HttpError(404, "Booking not found");
    if (
      typeof data.note !== "string" ||
      data.note.trim().length < 10 ||
      data.note.length > 500 ||
      /[<>\x00-\x1f]/.test(data.note)
    )
      throw new HttpError(
        400,
        "Explain the bank-check result (10–500 characters)",
      );
    return this.locked(b.spaceId, async () => {
      const current = await this.readBooking(id),
        attempt =
          data.kind === "charging"
            ? current.charging?.payment
            : current.payments?.find((p) => p.orderId === data.orderId);
      if (
        !attempt ||
        attempt.orderId !== data.orderId ||
        attempt.status !== "review_required"
      )
        throw new HttpError(409, "Payment is not awaiting review");
      attempt.status = "not_verified";
      if (attempt.manualReview) {
        attempt.manualReviewHistory = [
          ...(attempt.manualReviewHistory || []),
          attempt.manualReview,
        ].slice(-10);
      }
      attempt.manualReview = {
        actorId: actor,
        note: data.note.trim(),
        retryAllowed: data.retryAllowed === true,
        at: new Date(this.now()).toISOString(),
      };
      await this.saveBooking(current);
      return { status: "not_verified" };
    });
  }
}
module.exports = { Arrivals };
