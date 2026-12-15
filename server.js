import express from "express";
import pg from "pg";
import crypto from "crypto";
import fs from "fs";

const { CHAPA_SECRET_KEY, DATABASE_URL, PUBLIC_URL, TRIAL_DAYS = "7", PAYMENT_MODE = "chapa", COLLECTOR_KEY, PAY_NUMBER = "", ADMIN_KEY } = process.env;
// PAYMENT_MODE: "chapa" (checkout) or "manual" (crew pays PAY_NUMBER, then types the transaction number)
// Prices live here. Change and redeploy; the app reads them from /status.
const PLANS = [
  { id: "day", label: "1 day", price: 20, days: 1 },
  { id: "week", label: "1 week", price: 99, days: 7 },
  { id: "month", label: "1 month", price: 349, days: 30 },
];
const MAX_PHONES = 2; // phones allowed per telebirr number
const local = /localhost|127\.0\.0\.1/.test(DATABASE_URL || "");
const db = new pg.Pool({ connectionString: DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false } });
// Everything is keyed by the crew's telebirr number ("phone"). payments.device_id now holds that number.
await db.query(`
  create table if not exists accounts(phone text primary key, expires_at timestamptz not null, trial boolean not null default false, created timestamptz not null default now());
  create table if not exists account_devices(phone text not null, device_id text not null, first_seen timestamptz not null default now(), primary key(phone, device_id));
  create table if not exists trial_used(device_id text primary key, phone text not null, created timestamptz not null default now());
  create table if not exists config(k text primary key, v text);
  create table if not exists blocked_phones(phone text primary key);
  create table if not exists payments(tx_ref text primary key, device_id text not null, plan text not null,
    amount numeric not null, paid boolean not null default false, created timestamptz not null default now());
  create table if not exists received(tx text primary key, amount numeric not null, name text, used boolean not null default false, created timestamptz not null default now());
  create table if not exists ledger(id bigserial primary key, phone text not null, source text not null, tx text, amount numeric not null, plan text, created timestamptz not null default now());
  alter table accounts add column if not exists last_seen timestamptz;`);

const okId = (s) => /^[\w-]{8,64}$/.test(s || "");
// Ethiopian mobile numbers: 09xxxxxxxx, 07xxxxxxxx, 9xxxxxxxx, +2519xxxxxxxx -> 2519xxxxxxxx
const normPhone = (s) => {
  const d = String(s || "").replace(/\D/g, "");
  const p = d.length === 10 && /^0[79]/.test(d) ? "251" + d.slice(1) : d.length === 9 && /^[79]/.test(d) ? "251" + d : d;
  return /^251[79]\d{8}$/.test(p) ? p : null;
};

// Remote control: pause everyone, block old versions, block one number.
async function control(phone, v) {
  const c = Object.fromEntries((await db.query("select k, v from config")).rows.map((r) => [r.k, r.v]));
  const blk = (await db.query("select 1 from blocked_phones where phone=$1", [phone])).rowCount > 0;
  const paused = c.paused === "1", old = v < Number(c.minVersion || 0);
  return { blocked: paused || old || blk, reason: paused ? "paused" : old ? "update" : blk ? "device" : "",
           message: c.message || "", updateUrl: c.updateUrl || "" };
}

async function expiry(phone) { // exp = 0 means no account (trial never started)
  const r = await db.query("select extract(epoch from expires_at) * 1000 as e, trial from accounts where phone=$1", [phone]);
  return r.rowCount ? { exp: Math.floor(Number(r.rows[0].e)), trial: r.rows[0].trial } : { exp: 0, trial: false };
}

// A number may be used on at most MAX_PHONES phones.
async function regDevice(phone, dev) {
  const r = await db.query("select device_id from account_devices where phone=$1", [phone]);
  if (r.rows.some((x) => x.device_id === dev)) return true;
  if (r.rowCount >= MAX_PHONES) return false;
  await db.query("insert into account_devices(phone, device_id) values($1,$2) on conflict do nothing", [phone, dev]);
  return true;
}

async function addDays(phone, days, endTrial) {
  await db.query(
    `insert into accounts(phone, expires_at) values($1, now() + $2::int * interval '1 day')
     on conflict (phone) do update set expires_at = greatest(accounts.expires_at, now()) + $2::int * interval '1 day',
       trial = case when $3::boolean then false else accounts.trial end`,
    [phone, days, endTrial]);
}

// Verify with Chapa, then give value exactly once.
async function settle(tx) {
  if (!tx) return;
  const p = (await db.query("select * from payments where tx_ref=$1", [tx])).rows[0];
  if (!p || p.paid) return;
  const r = await fetch(`https://api.chapa.co/v1/transaction/verify/${encodeURIComponent(tx)}`, {
    headers: { Authorization: `Bearer ${CHAPA_SECRET_KEY}` },
  });
  if (!r.ok) return; // pending payments return 404: stay pending
  const d = (await r.json()).data;
  if (!d || d.status !== "success" || d.currency !== "ETB" || d.tx_ref !== tx || Number(d.amount) < Number(p.amount) - 0.01) return;
  const u = await db.query("update payments set paid=true where tx_ref=$1 and paid=false", [tx]);
  if (!u.rowCount) return;
  await addDays(p.device_id, PLANS.find((x) => x.id === p.plan).days, true);
  await db.query("insert into ledger(phone, source, tx, amount, plan) values($1,'chapa',$2,$3,$4)", [p.device_id, tx, p.amount, p.plan]);
}

const app = express();
app.use(express.json());

app.get("/status", async (req, res) => {
  try {
    const phone = normPhone(req.query.p), dev = String(req.query.d || "");
    if (!phone || !okId(dev)) return res.sendStatus(400);
    const pend = await db.query("select tx_ref from payments where device_id=$1 and not paid order by created desc limit 3", [phone]);
    for (const r of pend.rows) await settle(r.tx_ref);
    const ex = await expiry(phone);
    if (ex.exp > 0) await db.query("update accounts set last_seen=now() where phone=$1", [phone]);
    let ctl = await control(phone, Number(req.query.v) || 0);
    if (ex.exp > 0 && !(await regDevice(phone, dev)))
      ctl = { ...ctl, blocked: true, reason: "devices", message: "This number is already used on 2 phones. Please call us." };
    res.json({ now: Date.now(), expiresAt: ex.exp, trial: ex.trial, plans: PLANS, mode: PAYMENT_MODE, payNumber: PAY_NUMBER, ...ctl });
  } catch (e) { console.error(e); res.sendStatus(500); }
});

app.post("/pay", async (req, res) => {
  try {
    if (PAYMENT_MODE !== "chapa") return res.sendStatus(404);
    const phone = normPhone(req.body?.phone), plan = PLANS.find((p) => p.id === req.body?.plan);
    if (!plan || !phone) return res.sendStatus(400);
    if ((await control(phone, 1e9)).blocked) return res.sendStatus(403);
    const tx = "geba-" + crypto.randomBytes(8).toString("hex");
    await db.query("insert into payments(tx_ref, device_id, plan, amount) values($1,$2,$3,$4)", [tx, phone, plan.id, plan.price]);
    const r = await fetch("https://api.chapa.co/v1/transaction/initialize", {
      method: "POST",
      headers: { Authorization: `Bearer ${CHAPA_SECRET_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: String(plan.price), currency: "ETB", tx_ref: tx,
        callback_url: `${PUBLIC_URL}/chapa/callback`, return_url: `${PUBLIC_URL}/done`,
        first_name: "Geba", last_name: "Crew",
        customization: { title: "Geba", description: "Geba " + plan.label },
      }),
    });
    const j = await r.json();
    if (!j?.data?.checkout_url) { console.error("chapa init", j); return res.status(502).json({ error: j?.message }); }
    res.json({ url: j.data.checkout_url });
  } catch (e) { console.error(e); res.sendStatus(500); }
});

// Chapa hits these; neither is trusted. settle() always re-verifies with Chapa.
app.get("/chapa/callback", async (req, res) => { await settle(req.query.trx_ref || req.query.tx_ref).catch(console.error); res.sendStatus(200); });
app.post("/chapa/webhook", async (req, res) => { await settle(req.body?.tx_ref).catch(console.error); res.sendStatus(200); });

// Welcome screen: telebirr number + phone ID. One trial per number AND per phone; a known number just gets its time back.
app.post("/trial", async (req, res) => {
  try {
    const phone = normPhone(req.body?.phone), dev = req.body?.deviceId;
    if (!phone || !okId(dev)) return res.sendStatus(400);
    if ((await control(phone, 1e9)).blocked) return res.sendStatus(403);
    if ((await expiry(phone)).exp > 0) { // number already known: restore, never a new trial
      if (!(await regDevice(phone, dev))) return res.status(403).json({ error: "devices" });
      return res.json({ ok: true, restored: true });
    }
    if ((await db.query("select 1 from trial_used where device_id=$1", [dev])).rowCount) return res.status(409).json({ error: "trial_used" });
    const ins = await db.query("insert into accounts(phone, expires_at, trial) values($1, now() + $2::int * interval '1 day', true) on conflict do nothing returning phone", [phone, TRIAL_DAYS]);
    if (ins.rowCount) await db.query("insert into trial_used(device_id, phone) values($1,$2) on conflict do nothing", [dev, phone]);
    await regDevice(phone, dev);
    res.json({ ok: true, restored: !ins.rowCount });
  } catch (e) { console.error(e); res.sendStatus(500); }
});

// ---- manual mode ----
const TX = /^[A-Z0-9]{6,24}$/;
// Your collector phone (Geba in collector mode) posts each "money received" message here.
app.post("/collector/payment", async (req, res) => {
  try {
    if (!COLLECTOR_KEY || req.get("x-key") !== COLLECTOR_KEY) return res.sendStatus(401);
    const tx = String(req.body?.tx || "").toUpperCase(), amount = Number(req.body?.amount);
    if (!TX.test(tx) || !(amount > 0)) return res.sendStatus(400);
    await db.query("insert into received(tx, amount, name) values($1,$2,$3) on conflict do nothing", [tx, amount, String(req.body?.name || "").slice(0, 60)]);
    res.sendStatus(200);
  } catch (e) { console.error(e); res.sendStatus(500); }
});

const tries = new Map();
app.post("/redeem", async (req, res) => {
  try {
    if (PAYMENT_MODE !== "manual") return res.sendStatus(404);
    const phone = normPhone(req.body?.phone);
    const tx = String(req.body?.tx || "").trim().toUpperCase();
    if (!phone || !TX.test(tx)) return res.sendStatus(400);
    if ((await control(phone, 1e9)).blocked) return res.sendStatus(403);
    if (tries.size > 5000) tries.clear();
    const k = phone + Math.floor(Date.now() / 3600000);              // max 10 tries per hour per number
    tries.set(k, (tries.get(k) || 0) + 1);
    if (tries.get(k) > 10) return res.sendStatus(429);
    const r = await db.query("update received set used=true where tx=$1 and not used returning amount", [tx]);
    if (!r.rowCount) return res.sendStatus(404);                    // not received yet, or already used
    const amt = Number(r.rows[0].amount);
    const plan = [...PLANS].reverse().find((p) => p.price <= amt);  // biggest plan the amount covers
    if (!plan) { await db.query("update received set used=false where tx=$1", [tx]); return res.sendStatus(402); }
    await addDays(phone, plan.days, true);
    await db.query("insert into ledger(phone, source, tx, amount, plan) values($1,'manual',$2,$3,$4)", [phone, tx, amt, plan.id]);
    res.json({ ok: true, plan: plan.id });
  } catch (e) { console.error(e); res.sendStatus(500); }
});

// ---- admin (only you, with ADMIN_KEY) ----
const admin = (req, res, next) => (ADMIN_KEY && req.get("x-admin-key") === ADMIN_KEY ? next() : res.sendStatus(401));
async function setCfg(k, v) { await db.query("insert into config(k,v) values($1,$2) on conflict (k) do update set v=$2", [k, String(v)]); }
// Accepts a full number (09..., +251...) or the last 6+ digits of a known one.
async function findPhone(p) {
  const d = String(p || "").replace(/\D/g, "");
  if (d.length < 6) return null;
  const full = normPhone(d);
  if (full) return full;
  const r = await db.query("select phone from accounts where phone like '%' || $1::text limit 2", [d]);
  return r.rowCount === 1 ? r.rows[0].phone : null;
}
app.get("/admin/api/summary", admin, async (_q, res) => {
  const q = async (s) => (await db.query(s)).rows[0];
  res.json({
    accounts: await q("select count(*)::int as total, count(*) filter (where expires_at > now())::int as active, count(*) filter (where trial and expires_at > now())::int as onTrial from accounts"),
    paid: await q("select count(*)::int as payments, coalesce(sum(amount),0)::float as birr from payments where paid"),
    manualReceived: await q("select count(*)::int as total, count(*) filter (where not used)::int as unused, count(*) filter (where used)::int as redeemed from received"),
    config: Object.fromEntries((await db.query("select k, v from config")).rows.map((r) => [r.k, r.v])),
    money: await q(`select
      coalesce(sum(amount) filter (where created >= date_trunc('day', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa'),0)::float as today,
      coalesce(sum(amount) filter (where created >= date_trunc('month', now() at time zone 'Africa/Addis_Ababa') at time zone 'Africa/Addis_Ababa'),0)::float as month,
      coalesce(sum(amount),0)::float as total from ledger`),
    blockedNumbers: (await db.query("select phone from blocked_phones")).rows.map((r) => r.phone),
  });
});
app.post("/admin/api/config", admin, async (req, res) => {
  for (const k of ["paused", "minVersion", "message", "updateUrl"]) if (k in (req.body || {})) await setCfg(k, req.body[k]);
  res.sendStatus(200);
});
app.post("/admin/api/device", admin, async (req, res) => {
  const phone = await findPhone(req.body?.phone);
  if (!phone) return res.status(404).json({ error: "number not found or ambiguous (type the full number)" });
  if (req.body.blocked === true) await db.query("insert into blocked_phones(phone) values($1) on conflict do nothing", [phone]);
  if (req.body.blocked === false) await db.query("delete from blocked_phones where phone=$1", [phone]);
  if (Number(req.body.grantDays) > 0) await addDays(phone, Math.floor(Number(req.body.grantDays)), false); // also creates the account if new
  res.json({ ok: true });
});
app.get("/admin/api/accounts", admin, async (req, res) => {
  const q = String(req.query.q || "").replace(/\D/g, "");
  const r = await db.query(
    `select a.phone, floor(extract(epoch from a.expires_at) * 1000)::float8 as exp, a.trial,
       floor(extract(epoch from a.created) * 1000)::float8 as created, floor(extract(epoch from a.last_seen) * 1000)::float8 as last_seen,
       (select count(*) from account_devices d where d.phone = a.phone)::int as phones,
       exists(select 1 from blocked_phones b where b.phone = a.phone) as blocked,
       (select coalesce(sum(amount), 0) from ledger l where l.phone = a.phone)::float8 as paid
     from accounts a where ($1 = '' or a.phone like '%' || $1) order by a.created desc limit 300`, [q]);
  res.json({ now: Date.now(), rows: r.rows });
});
app.get("/admin/api/payments", admin, async (_q, res) => {
  const paid = await db.query("select phone, source, tx, amount::float8 as amount, plan, floor(extract(epoch from created) * 1000)::float8 as at from ledger order by id desc limit 200");
  const unclaimed = await db.query("select tx, amount::float8 as amount, name, floor(extract(epoch from created) * 1000)::float8 as at from received where not used order by created desc limit 100");
  res.json({ now: Date.now(), paid: paid.rows, unclaimed: unclaimed.rows });
});
// Money your collector phone received that nobody claimed yet: give it to a crew by hand.
app.post("/admin/api/assign", admin, async (req, res) => {
  const phone = await findPhone(req.body?.phone), tx = String(req.body?.tx || "").toUpperCase();
  if (!phone) return res.status(404).json({ error: "number not found (type the full number)" });
  const r = await db.query("update received set used=true where tx=$1 and not used returning amount", [tx]);
  if (!r.rowCount) return res.status(404).json({ error: "payment not found or already used" });
  const amt = Number(r.rows[0].amount), plan = [...PLANS].reverse().find((p) => p.price <= amt);
  if (!plan) { await db.query("update received set used=false where tx=$1", [tx]); return res.status(402).json({ error: "amount is below the cheapest plan" }); }
  await addDays(phone, plan.days, true);
  await db.query("insert into ledger(phone, source, tx, amount, plan) values($1,'admin',$2,$3,$4)", [phone, tx, amt, plan.id]);
  res.json({ ok: true, plan: plan.id });
});
const ADMIN_HTML = fs.readFileSync(new URL("./admin.html", import.meta.url), "utf8");
app.get("/admin", (_q, res) => res.send(ADMIN_HTML));

app.get("/done", (_q, res) => res.send("<meta name=viewport content='width=device-width'><body style='font-family:sans-serif;text-align:center;padding:40px'><h1>ተከፍሏል ✓</h1><p>Go back to the Geba app.</p>"));
app.get("/", (_q, res) => res.send("geba ok"));
app.listen(process.env.PORT || 3000);
