const {publicOrigin}=require('./public-origin');
"use strict";
const crypto = require("node:crypto"),
  path = require("node:path"),
  { HttpError } = require("./security");
const code = (id) =>
  "Z" +
  crypto
    .createHash("sha256")
    .update(id)
    .digest("hex")
    .slice(0, 9)
    .toUpperCase();
const escape = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Referrals require one matched, positive parking receipt. A duplicate debit,
// open refund, or failed amount match must not mint a new promotion reward.
const qualifyingBooking = () => ({
  "value.status": "confirmed",
  "value.end": {$lte: new Date().toISOString()},
  "value.total": {$gt: 0},
  "value.refund": {$exists: false},
  "value.refundReviewRequired": {$ne: true},
  "value.refunds.0": {$exists: false},
  "value.payments.refund": {$exists: false},
  "value.payments.refunds.0": {$exists: false},
  "value.payments.extraReferences.0": {$exists: false},
  "value.payments": {$not: {$elemMatch: {status: {$in:
    ["review_required", "refund_pending", "refunded", "partially_refunded"]}}}},
  $expr: {$and: [{$eq: [{$size: {$filter: {input: {$ifNull: ["$value.payments", []]},
    as: "p", cond: {$and: [{$eq: ["$$p.status", "reconciled"]},
      {$eq: ["$$p.amountPaise", {$add: [{$multiply: ["$value.total", 100]},
        {$ifNull: ["$value.platformFeePaise", {$ifNull: ["$$p.platformFeePaise", 0]}]}]}]}]}}}}, 1]},
    {$eq: [{$size: {$filter: {input: {$ifNull: ["$value.payments", []]},
      as: "p", cond: {$eq: ["$$p.status", "reconciled"]}}}}, 1]}]},
});
const safeAccount = (a) => ({
  id: a.id,
  name: a.profile?.name || "",
  email: (a.contactEmail || a.email || "").endsWith(
    "@identity.parkspace.invalid",
  )
    ? ""
    : a.contactEmail || a.email || "",
  phone: a.verifiedPhone || a.profile?.phone || "",
  joinedAt: a.createdAt,
  role: a.role,
  photoUrl: a.profile?.photoVersion
    ? "/api/people/" + a.id + "/photo?v=" + a.profile.photoVersion
    : null,
});
class Community {
  constructor({
    store,
    fs,
    root,
    accounts,
    promotions,
    locked,
    bookings,
    hosts,
  }) {
    Object.assign(this, {
      store,
      fs,
      root,
      accounts,
      promotions,
      locked,
      bookings,
      hosts,
    });
  }
  requireDb() {
    if (!this.store)
      throw new HttpError(503, "This service requires the database");
  }
  async account(id) {
    this.requireDb();
    return (
      await this.store.operation((session) =>
        this.store.db
          .collection("accounts")
          .findOne({ "value.id": id }, { session }),
      )
    )?.value;
  }
  async rating(id) {
    this.requireDb();
    const hostIds = (
      await this.store.operation((session) =>
        this.store.db
          .collection("hosts")
          .find({ "value.ownerId": id }, { session, projection: { _id: 1 } })
          .toArray(),
      )
    ).map((r) => r._id);
    const aggregate = async (match, field) => {
      const rows = await this.store.operation((session) =>
        this.store.db
          .collection("bookings")
          .aggregate(
            [
              {
                $match: {
                  ...match,
                  "value.status": "confirmed",
                  "value.end": { $lte: new Date().toISOString() },
                  [field]: { $gte: 1, $lte: 5 },
                },
              },
              { $group: { _id: "$" + field, count: { $sum: 1 } } },
            ],
            { session },
          )
          .toArray(),
      );
      const counts = [1, 2, 3, 4, 5].map(
          (n) => rows.find((r) => r._id === n)?.count || 0,
        ),
        count = counts.reduce((a, b) => a + b, 0);
      return {
        average: count
          ? Number(
              (counts.reduce((a, b, i) => a + b * (i + 1), 0) / count).toFixed(
                2,
              ),
            )
          : 5,
        count,
        provisional: count === 0,
        histogram: counts,
      };
    };
    return {
      host: await aggregate(
        {
          "value.spaceId": { $in: hostIds },
          "value.review.visible": { $ne: false },
        },
        "value.review.rating",
      ),
      customer: await aggregate(
        { "value.customerId": id },
        "value.customerRating.rating",
      ),
    };
  }
  async users(url) {
    this.requireDb();
    const q = (url.searchParams.get("q") || "").trim(),
      page = Number(url.searchParams.get("page") || 1),
      limit = Number(url.searchParams.get("limit") || 50);
    if (
      q.length > 100 ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 100000 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new HttpError(400, "Check user search/page");
    const filter = {
      "value.role": { $ne: "admin" },
      ...(q
        ? {
            $or: [
              { "value.profile.name": { $regex: escape(q), $options: "i" } },
              { "value.email": { $regex: escape(q), $options: "i" } },
              { "value.profile.phone": { $regex: escape(q), $options: "i" } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.store.operation((session) =>
        this.store.db
          .collection("accounts")
          .find(filter, {
            session,
            projection: {
              "value.id": 1,
              "value.profile": 1,
              "value.email": 1,
              "value.contactEmail": 1,
              "value.verifiedPhone": 1,
              "value.createdAt": 1,
              "value.role": 1,
            },
          })
          .sort({ "value.createdAt": -1, _id: 1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .map((r) => safeAccount(r.value))
          .toArray(),
      ),
      this.store.operation((session) =>
        this.store.db
          .collection("accounts")
          .countDocuments(filter, { session }),
      ),
    ]);
    const [registeredUsers, traffic, accountTraffic] = await Promise.all([
      this.store.db.collection('accounts').countDocuments({'value.role':{$ne:'admin'}}),
      this.store.db.collection('download_stats').findOne({_id:'all'}),
      this.store.db.collection('download_stats').find({_id:{$in:rows.map(r=>r.id)}}).toArray(),
    ]);
    const counts=new Map(accountTraffic.map(r=>[r._id,r.requests||0]));
    return { items: rows.map(r=>({...r,downloadRequests:counts.get(r.id)||0})), total, registeredUsers, downloadRequests:traffic?.requests||0, page, limit };
  }
  async details(id, url) {
    const a = await this.account(id);
    if (!a) throw new HttpError(404, "User not found");
    const page = Number(url.searchParams.get("page") || 1);
    if (!Number.isInteger(page) || page < 1 || page > 100000)
      throw new HttpError(400, "Invalid order page");
    const recordCache = new Map();
    const records = (c, f, limit = 50) => {
      const key = JSON.stringify([c, f, limit]);
      if (!recordCache.has(key)) recordCache.set(key, this.store.operation((session) =>
        this.store.db
          .collection(c)
          .find(f, { session, projection: { value: 1 } })
          .sort({ "value.createdAt": -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .map((r) => r.value)
          .toArray(),
      ));
      return recordCache.get(key);
    };
    const orders = await this.store.operation((session) =>
      this.store.db
        .collection("bookings")
        .find({ "value.customerId": id }, { session })
        .sort({ "value.createdAt": -1 })
        .skip((page - 1) * 50)
        .limit(50)
        .map((r) => {
          const b = r.value;
          return {
            id: b.id,
            reference: b.reference,
            spaceName: b.spaceName,
            start: b.start,
            end: b.end,
            status: b.status,
            total: b.total,
            couponCode: b.couponCode,
            discount: b.discount || 0,
            platformFeePaise: b.platformFeePaise || 0,
            charging: b.charging
              ? {
                  status: b.charging.status,
                  energyWh: b.charging.energyWh,
                  amountPaise: b.charging.amountPaise,
                  startPercent: b.charging.startPercent,
                  endPercent: b.charging.endPercent,
                }
              : null,
            payments: (b.payments || []).map((p) => ({
              status: p.status,
              amountPaise: p.amountPaise,
              createdAt: p.createdAt,
              refund: p.refund ? {status:p.refund.status,amountPaise:p.refund.amountPaise,
                requestedAt:p.refund.requestedAt,at:p.refund.at||null} : null,
            })),
          };
        })
        .toArray(),
    );
    const auditIds = [id, ...orders.map(b => b.id),
      ...(await records("hosts", {"value.ownerId": id})).map(h => h.id),
      ...(await records("vehicles", {"value.ownerId": id})).map(v => v.id),
      ...(await records("support", {"value.ownerId": id})).map(s => s.id)];
    const audit = await this.store.db.collection("audit").find({$or: [
      {actorId: id}, {path: {$regex: "(?:/)(?:" + auditIds.map(escape).join("|") + ")(?:/|$)"}},
    ]}, {projection: {_id: 0, actorId: 1, path: 1, status: 1, at: 1}})
      .sort({at: -1}).skip((page-1)*50).limit(50).toArray();
    return {
      ...safeAccount(a),
      audit,
      auditScope: "Administrative actions for the account and records on this page",
      recordCounts: {
        vehicles: await this.store.db
          .collection("vehicles")
          .countDocuments({ "value.ownerId": id }),
        listings: await this.store.db
          .collection("hosts")
          .countDocuments({ "value.ownerId": id }),
        support: await this.store.db
          .collection("support")
          .countDocuments({ "value.ownerId": id }),
      },
      ratings: await this.rating(id),
      orders,
      orderPage: page,
      orderCount: await this.store.db
        .collection("bookings")
        .countDocuments({ "value.customerId": id }),
      vehicles: (await records("vehicles", { "value.ownerId": id })).map(
        (v) => ({
          id: v.id,
          plate: v.plate,
          vehicleType: v.vehicleType,
          electric: v.electric,
          evDetails: v.evDetails,
          status: v.status,
          createdAt: v.createdAt,
        }),
      ),
      listings: (await records("hosts", { "value.ownerId": id })).map((h) => ({
        id: h.id,
        title: h.title,
        address: h.address,
        status: h.status,
        createdAt: h.createdAt,
      })),
      support: (await records("support", { "value.ownerId": id })).map((s) => ({
        id: s.id,
        category: s.category,
        status: s.status,
        createdAt: s.createdAt,
      })),
      referralCode: a.referralCode || code(a.id),
      referredBy: a.referredBy || null,
      referredAt: a.referredAt || null,
      referralRewards: await this.store.db.collection("coupons").find({
        "value.recipients": id,
        "value.createdBy": {$in: ["referral-program", "referral-welcome"]},
      }, {projection: {"value.code": 1, "value.type": 1, "value.value": 1,
        "value.expiresAt": 1, "value.active": 1, "value.createdAt": 1}})
        .sort({"value.createdAt": -1}).limit(50).map(r => r.value).toArray(),
      notificationPreferences: {
        booking: a.notificationsEnabled !== false,
        offers: a.marketingEnabled === true,
      },
    };
  }
  async couponHistory(value, url) {
    const coupon = await this.promotions.findCoupon(value);
    if (!coupon) throw new HttpError(404, "Coupon not found");
    this.requireDb();
    const page = Number(url.searchParams.get("page") || 1);
    if (!Number.isInteger(page) || page < 1 || page > 100000)
      throw new HttpError(400, "Invalid history page");
    const f = { "value.couponCode": coupon.code },
      total = await this.store.db.collection("bookings").countDocuments(f);
    const rows = await this.store.db
      .collection("bookings")
      .aggregate([
        { $match: f },
        { $sort: { "value.createdAt": -1 } },
        { $skip: (page - 1) * 50 },
        { $limit: 50 },
        {
          $lookup: {
            from: "accounts",
            localField: "value.customerId",
            foreignField: "value.id",
            as: "customer",
          },
        },
        {
          $project: {
            _id: 0,
            bookingId: "$value.id",
            reference: "$value.reference",
            customerId: "$value.customerId",
            customerName: { $arrayElemAt: ["$customer.value.profile.name", 0] },
            customerEmail: { $arrayElemAt: ["$customer.value.email", 0] },
            spaceName: "$value.spaceName",
            status: "$value.status",
            originalTotal: "$value.originalTotal",
            discount: "$value.discount",
            total: "$value.total",
            createdAt: "$value.createdAt",
            paymentAttempts: "$value.payments",
            platformFeePaise: "$value.platformFeePaise",
            refund: "$value.refund",
            refunds: "$value.refunds",
          },
        },
      ])
      .toArray();
    const eligible =
      coupon.audience === "selected"
        ? await this.store.db
            .collection("accounts")
            .find(
              { "value.id": { $in: coupon.recipients } },
              {
                projection: {
                  "value.id": 1,
                  "value.email": 1,
                  "value.profile.name": 1,
                },
              },
            )
            .map((r) => safeAccount(r.value))
            .toArray()
        : [];
    const used =
      coupon.audience === "selected"
        ? await this.store.db
            .collection("bookings")
            .distinct("value.customerId", f)
        : [];
    return {
      recipients: eligible.map((u) => ({ ...u, used: used.includes(u.id) })),
      coupon,
      total,
      remaining: Math.max(0, coupon.maxUses - total),
      expired: Date.parse(coupon.expiresAt) <= Date.now(),
      state: !coupon.active ? "disabled" :
        Date.parse(coupon.expiresAt) <= Date.now() ? "expired" :
        total >= coupon.maxUses ? "exhausted" : "active",
      items: rows.map(({paymentAttempts = [], platformFeePaise = 0, refund, refunds, ...row}) => {
        const attempt = paymentAttempts.find((p) => p.status === "reconciled") ||
          paymentAttempts.find((p) => p.status === "review_required") || paymentAttempts.at(-1);
        return {...row, paymentStatus: refund || refunds?.length ? "refund_recorded" :
          attempt?.status || (row.total === 0 && platformFeePaise === 0 ? "not_required" : "not_started")};
      }),
      page,
    };
  }
  async posters() {
    this.requireDb();
    return this.store.db
      .collection("posters")
      .aggregate([
        {$sort: {"value.createdAt": -1}}, {$limit: 100},
        {$lookup: {from: "poster_views", let: {poster: "$_id"}, pipeline: [
          {$match: {$expr: {$eq: ["$posterId", "$$poster"]}}},
          {$group: {_id: null, impressions: {$sum: 1},
            dismissals: {$sum: {$cond: [{$ifNull: ["$dismissedAt", false]}, 1, 0]}}}},
        ], as: "metrics"}},
        {$project: {_id: 0, value: 1, metrics: {$arrayElemAt: ["$metrics", 0]}}},
      ])
      .map((r) => ({...r.value, impressions: r.metrics?.impressions || 0,
        dismissals: r.metrics?.dismissals || 0}))
      .toArray();
  }
  async createPoster(data, image, actor) {
    this.requireDb();
    if (
      typeof data.title !== "string" ||
      !data.title.trim() ||
      data.title.length > 100 ||
      !image ||
      !Number.isFinite(Date.parse(data.expiresAt)) ||
      Date.parse(data.expiresAt) <= Date.now()
    )
      throw new HttpError(400, "Add a title, poster image and future expiry");
    const startsAt = data.startsAt ? Date.parse(data.startsAt) : Date.now();
    if (!Number.isFinite(startsAt) || startsAt >= Date.parse(data.expiresAt))
      throw new HttpError(400, "Poster start must be before its expiry");
    const id = crypto.randomUUID(),
      row = {
        id,
        title: data.title.trim(),
        startsAt: new Date(startsAt).toISOString(),
        expiresAt: new Date(data.expiresAt).toISOString(),
        active: true,
        createdAt: new Date().toISOString(),
        createdBy: actor,
      };
    await this.fs.mkdir(path.join(this.root, "home-posters"), {
      recursive: true,
    });
    await this.fs.writeFile(
      path.join(this.root, "home-posters", id + ".jpg"),
      image,
    );
    await this.fs.writeFile(
      path.join(this.root, "posters", id + ".json"),
      JSON.stringify(row),
    );
    return row;
  }
  async activePosters(user) {
    this.requireDb();
    const rows = await this.store.db
      .collection("posters")
      .find({
        "value.active": true,
        "value.expiresAt": { $gt: new Date().toISOString() },
        $or: [{"value.startsAt": {$exists: false}},
          {"value.startsAt": {$lte: new Date().toISOString()}}],
      })
      .sort({ "value.createdAt": -1 })
      .limit(20)
      .map((r) => r.value)
      .toArray();
    const seen = await this.store.db
      .collection("poster_views")
      .find({ ownerId: user.id, posterId: { $in: rows.map((r) => r.id) } })
      .map((r) => r.posterId)
      .toArray();
    return rows
      .filter((r) => !seen.includes(r.id))
      .map((r) => ({ ...r, imageUrl: "/api/posters/" + r.id + "/image" }));
  }
  async seenPoster(user, id) {
    this.requireDb();
    const result = await this.store.operation((session) =>
      this.store.db
        .collection("poster_views")
        .updateOne(
          { _id: user.id + ":" + id },
          {
            $setOnInsert: {
              ownerId: user.id,
              posterId: id,
              seenAt: new Date(),
            },
          },
          { upsert: true, session },
        ),
    );
    return { seen: true, claimed: result.upsertedCount === 1 };
  }
  async dismissPoster(user, id) {
    this.requireDb();
    const result = await this.store.db.collection("poster_views").updateOne(
      {_id: user.id + ":" + id, dismissedAt: {$exists: false}},
      {$set: {dismissedAt: new Date()}},
    );
    return {dismissed: result.modifiedCount === 1};
  }
  async referral(user) {
    this.requireDb();
    return this.accounts.locked(user.email, async () => {
      const a = await this.accounts.read(user.email);
      if (!a.referralCode) {
        a.referralCode = code(a.id);
        await this.accounts.writeJson(this.accounts.file(a.email), a);
      }
      const signups = await this.store.db
        .collection("accounts")
        .find({ "value.referredBy": a.id }, { projection: { "value.id": 1 } })
        .map((r) => r.value.id)
        .toArray();
      const qualified = await this.store.db
        .collection("bookings")
        .distinct("value.customerId", {
          "value.customerId": { $in: signups },
          ...qualifyingBooking(),
        });
      const traffic = await this.store.db
        .collection("referral_stats")
        .findOne({ _id: a.referralCode });
      const settings = await this.referralSettings();
      const earned = Math.floor(qualified.length / settings.threshold),
        rewards = [];
      for (let i = 0; i < Math.min(earned, 100); i++) {
        const rewardCode = "REF-" + a.referralCode + "-" + (i + 1);
        let reward = await this.promotions.findCoupon(rewardCode);
        if (!reward && settings.enabled)
          reward = await this.promotions.createCoupon(
            {
              code: rewardCode,
              type: settings.type === "free" ? "percent" : "fixed",
              value: settings.type === "free" ? 100 : settings.value,
              maxDiscount: settings.maxDiscount,
              minSpend: 0,
              maxUses: 1,
              expiresAt: new Date(Date.now() + 90 * 86400000).toISOString(),
              audience: "selected",
              recipients: [a.id],
              allowFree: settings.type === "free",
            },
            "referral-program",
          );
        if (reward)
          rewards.push({
            code: reward.code,
            active: reward.active,
            expiresAt: reward.expiresAt,
          });
      }
      const welcome = await this.promotions.findCoupon("WELCOME-" + code(a.id));
      return {
        welcomeReward: welcome
          ? {
              code: welcome.code,
              expiresAt: welcome.expiresAt,
              active: welcome.active,
            }
          : null,
        code: a.referralCode,
        url: publicOrigin() + "/r/" + a.referralCode,
        signups: signups.length,
        qualifiedBookings: qualified.length,
        linkVisits: traffic?.visits || 0,
        downloadRequests: traffic?.downloads || 0,
        rewards,
        settings,
      };
    });
  }
  async referralSettings() {
    this.requireDb();
    return (
      (
        await this.store.db
          .collection("program_settings")
          .findOne({ _id: "referrals" })
      )?.value || {
        enabled: true,
        threshold: 20,
        type: "fixed",
        value: 50,
        maxDiscount: 500,
      }
    );
  }
  async setReferralSettings(data) {
    if (
      typeof data.enabled !== "boolean" ||
      !Number.isInteger(data.threshold) ||
      data.threshold < 1 ||
      data.threshold > 1000 ||
      !["fixed", "free"].includes(data.type) ||
      !Number.isInteger(data.value) ||
      data.value < 1 ||
      data.value > 100000 ||
      !Number.isInteger(data.maxDiscount) ||
      data.maxDiscount < 1 ||
      data.maxDiscount > 100000
    )
      throw new HttpError(400, "Check referral reward settings");
    await this.store.db
      .collection("program_settings")
      .replaceOne(
        { _id: "referrals" },
        {
          _id: "referrals",
          value: {
            enabled: data.enabled,
            threshold: data.threshold,
            type: data.type,
            value: data.value,
            maxDiscount: data.maxDiscount,
          },
        },
        { upsert: true },
      );
    return this.referralSettings();
  }
  async attribute(user, value) {
    return this.locked("referral-attribution", () => this.attributeLocked(user, value));
  }
  async attributeLocked(user, value) {
    if (
      typeof value !== "string" ||
      !/^Z[A-F0-9]{9}$/.test(value.trim().toUpperCase())
    )
      throw new HttpError(400, "Enter a valid referral code");
    const ref = await this.store.operation((session) =>
      this.store.db
        .collection("accounts")
        .findOne(
          { "value.referralCode": value.trim().toUpperCase() },
          { session },
        ),
    );
    if (!ref || ref.value.id === user.id)
      throw new HttpError(400, "Referral code is unavailable");
    if (user.referredBy && user.referredBy !== ref.value.id)
      throw new HttpError(409, "A referral is already linked to this account");
    // Follow persisted ancestry under one transaction guard. Concurrent opposite
    // attributions cannot create a reward loop, even across API instances.
    const visited = new Set([user.id]);
    let ancestor = ref.value;
    for (let depth = 0; ancestor; depth++) {
      if (depth >= 100 || visited.has(ancestor.id))
        throw new HttpError(409, "This referral would create an invalid referral chain");
      visited.add(ancestor.id);
      ancestor = ancestor.referredBy ? await this.account(ancestor.referredBy) : null;
    }
    if (!user.referredBy && (!Number.isFinite(Date.parse(user.createdAt)) ||
        Date.parse(user.createdAt) < Date.now() - 30 * 86400000))
      throw new HttpError(409, "Referral codes can be added during your first 30 days");
    const settings = await this.referralSettings();
    if (settings.enabled) {
      const welcomeCode = "WELCOME-" + code(user.id);
      if (!(await this.promotions.findCoupon(welcomeCode)))
        await this.promotions.createCoupon(
          {
            code: welcomeCode,
            type: "fixed",
            value: settings.value,
            maxDiscount: settings.maxDiscount,
            minSpend: 0,
            maxUses: 1,
            expiresAt: new Date(Date.now() + 90 * 86400000).toISOString(),
            audience: "selected",
            recipients: [user.id],
          },
          "referral-welcome",
        );
    }
    return ref.value.id;
  }
  async downloadRequest(user) {
    this.requireDb();
    const now=new Date().toISOString();
    await this.store.db.collection('download_stats').updateOne({_id:'all'},{$inc:{requests:1},$set:{lastRequestAt:now}},{upsert:true});
    // Anonymous requests are counted without identifying or fingerprinting visitors.
    if(user) await this.store.db.collection('download_stats').updateOne({_id:user.id},{$inc:{requests:1},$set:{lastRequestAt:now}},{upsert:true});
  }
  async traffic(value, kind) {
    this.requireDb();
    const owner = await this.store.db
      .collection("accounts")
      .findOne({ "value.referralCode": value });
    if (!owner) throw new HttpError(404, "Referral link not found");
    await this.store.db
      .collection("referral_stats")
      .updateOne({ _id: value }, { $inc: { [kind]: 1 } }, { upsert: true });
  }
  async referralReport(url) {
    this.requireDb();
    const page = Number(url?.searchParams.get("page") || 1);
    if (!Number.isInteger(page) || page < 1 || page > 100000)
      throw new HttpError(400, "Invalid referral page");
    const filter = { "value.referralCode": { $exists: true } },
      total = await this.store.db.collection("accounts").countDocuments(filter);
    const items = await this.store.db
      .collection("accounts")
      .aggregate([
        { $match: filter },
        { $sort: { "value.createdAt": -1, _id: 1 } },
        { $skip: (page - 1) * 50 },
        { $limit: 50 },
        {
          $lookup: {
            from: "referral_stats",
            localField: "value.referralCode",
            foreignField: "_id",
            as: "traffic",
          },
        },
        {
          $lookup: {
            from: "accounts",
            localField: "value.id",
            foreignField: "value.referredBy",
            as: "joined",
          },
        },
        {
          $lookup: {
            from: "bookings",
            let: { ids: "$joined.value.id" },
            pipeline: [
              {
                $match: {
                  $and: [qualifyingBooking(),
                    {$expr: { $in: ["$value.customerId", "$$ids"] }}],
                },
              },
              { $group: { _id: "$value.customerId" } },
            ],
            as: "qualified",
          },
        },
        {
          $lookup: {
            from: "coupons",
            localField: "value.id",
            foreignField: "value.recipients",
            as: "coupons",
          },
        },
        {
          $project: {
            _id: 0,
            id: "$value.id",
            name: "$value.profile.name",
            email: "$value.email",
            code: "$value.referralCode",
            signups: { $size: "$joined" },
            qualifiedBookings: { $size: "$qualified" },
            rewards: {
              $size: {
                $filter: {
                  input: "$coupons",
                  as: "c",
                  cond: { $eq: ["$$c.value.createdBy", "referral-program"] },
                },
              },
            },
            visits: { $ifNull: [{ $arrayElemAt: ["$traffic.visits", 0] }, 0] },
            downloads: {
              $ifNull: [{ $arrayElemAt: ["$traffic.downloads", 0] }, 0],
            },
          },
        },
      ])
      .toArray();
    return { items, total, page, limit: 50 };
  }
}
module.exports = { Community, safeAccount, code };
