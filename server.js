import express from "express";
import pg from "pg";
import crypto from "crypto";

const { CHAPA_SECRET_KEY, DATABASE_URL, PUBLIC_URL, TRIAL_DAYS = "7", PAYMENT_MODE = "chapa", COLLECTOR_KEY, PAY_NUMBER = "", ADMIN_KEY } = process.env;
// PAYMENT_MODE: "chapa" (card/telebirr checkout) or "manual" (crew pays PAY_NUMBER, then types the transaction number)
// Prices live here. Change and redeploy; the app reads them from /status.
const PLANS = [
  { id: "day", label: "1 day", price: 20, days: 1 },
  { id: "week", label: "1 week", price: 99, days: 7 },
  { id: "month", label: "1 month", price: 349, days: 30 },
];
const db = new pg.Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.query(`
  create table if not exists devices(id text primary key, expires_at timestamptz not null);
  alter table devices add column if not exists trial boolean not null default false;
  create table if not exists config(k text primary key, v text);
  create table if not exists blocked_devices(id text primary key);
  create table if not exists payments(tx_ref text primary key, device_id text not null, plan text not null,
    amount numeric not null, paid boolean not null default false, created timestamptz not null default now());
  create table if not exists received(tx text primary key, amount numeric not null, name text, used boolean not null default false, created timestamptz not null default now());`);

const okId = (s) => /^[\w-]{8,64}$/.test(s || "");

// Remote control: pause everyone, block old versions, block one device.
async function control(id, v) {
  const c = Object.fromEntries((await db.query("select k, v from config")).rows.map((r) => [r.k, r.v]));
  const dev = (await db.query("select 1 from blocked_devices where id=$1", [id])).rowCount > 0;
  const paused = c.paused === "1", old = v < Number(c.minVersion || 0);
  return { blocked: paused || old || dev, reason: paused ? "paused" : old ? "update" : dev ? "device" : "",
           message: c.message || "", updateUrl: c.updateUrl || "" };
}

async function expiry(id) { // exp = 0 means the trial was never started
  const r = await db.query("select extract(epoch from expires_at) * 1000 as e, trial from devices where id=$1", [id]);
  return r.rowCount ? { exp: Math.floor(Number(r.rows[0].e)), trial: r.rows[0].trial } : { exp: 0, trial: false };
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
  const plan = PLANS.find((x) => x.id === p.plan);
  await db.query(
    `insert into devices(id, expires_at) values($1, now() + $2::int * interval '1 day')
     on conflict (id) do update set expires_at = greatest(devices.expires_at, now()) + $2::int * interval '1 day', trial = false`,
    [p.device_id, plan.days]);
}

const app = express();
app.use(express.json());

app.get("/status/:id", async (req, res) => {
  try {
    const id = req.params.id;
    if (!okId(id)) return res.sendStatus(400);
    const pend = await db.query("select tx_ref from payments where device_id=$1 and not paid order by created desc limit 3", [id]);
    for (const r of pend.rows) await settle(r.tx_ref);
    const ex = await expiry(id);
    res.json({ now: Date.now(), expiresAt: ex.exp, trial: ex.trial, plans: PLANS, mode: PAYMENT_MODE, payNumber: PAY_NUMBER, ...(await control(id, Number(req.query.v) || 0)) });
  } catch (e) { console.error(e); res.sendStatus(500); }
});

app.post("/pay", async (req, res) => {
  try {
    if (PAYMENT_MODE !== "chapa") return res.sendStatus(404);
    const { deviceId, plan: pid } = req.body || {};
    const plan = PLANS.find((p) => p.id === pid);
    if (!plan || !okId(deviceId)) return res.sendStatus(400);
    if ((await control(deviceId, 1e9)).blocked) return res.sendStatus(403);
    const tx = "geba-" + crypto.randomBytes(8).toString("hex");
    await db.query("insert into payments(tx_ref, device_id, plan, amount) values($1,$2,$3,$4)", [tx, deviceId, pid, plan.price]);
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
// The crew taps "Start my 7-day trial" in the app.
app.post("/trial", async (req, res) => {
  try {
    const id = req.body?.deviceId;
    if (!okId(id)) return res.sendStatus(400);
    if ((await control(id, 1e9)).blocked) return res.sendStatus(403);
    await db.query("insert into devices(id, expires_at, trial) values($1, now() + $2::int * interval '1 day', true) on conflict do nothing", [id, TRIAL_DAYS]);
    res.json({ ok: true });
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
    const { deviceId } = req.body || {};
    const tx = String(req.body?.tx || "").trim().toUpperCase();
    if (!okId(deviceId) || !TX.test(tx)) return res.sendStatus(400);
    if ((await control(deviceId, 1e9)).blocked) return res.sendStatus(403);
    const k = deviceId + Math.floor(Date.now() / 3600000);          // max 10 tries per hour per device
    tries.set(k, (tries.get(k) || 0) + 1);
    if (tries.get(k) > 10) return res.sendStatus(429);
    const r = await db.query("update received set used=true where tx=$1 and not used returning amount", [tx]);
    if (!r.rowCount) return res.sendStatus(404);                    // not received yet, or already used
    const amt = Number(r.rows[0].amount);
    const plan = [...PLANS].reverse().find((p) => p.price <= amt);  // biggest plan the amount covers
    if (!plan) { await db.query("update received set used=false where tx=$1", [tx]); return res.sendStatus(402); }
    await db.query(
      `insert into devices(id, expires_at) values($1, now() + $2::int * interval '1 day')
       on conflict (id) do update set expires_at = greatest(devices.expires_at, now()) + $2::int * interval '1 day', trial = false`,
      [deviceId, plan.days]);
    res.json({ ok: true, plan: plan.id });
  } catch (e) { console.error(e); res.sendStatus(500); }
});

// ---- admin (only you, with ADMIN_KEY) ----
const admin = (req, res, next) => (ADMIN_KEY && req.get("x-admin-key") === ADMIN_KEY ? next() : res.sendStatus(401));
async function setCfg(k, v) { await db.query("insert into config(k,v) values($1,$2) on conflict (k) do update set v=$2", [k, String(v)]); }
async function findDevice(p) {               // accepts the 8-character ID shown in the app
  p = String(p || "").trim();
  if (p.length < 8) return null;
  const r = await db.query("select id from devices where id like $1::text || '%' limit 2", [p]);
  return r.rowCount === 1 ? r.rows[0].id : null;
}
app.get("/admin/api/summary", admin, async (_q, res) => {
  const q = async (s) => (await db.query(s)).rows[0];
  res.json({
    devices: await q("select count(*)::int as total, count(*) filter (where expires_at > now())::int as active from devices"),
    paid: await q("select count(*)::int as payments, coalesce(sum(amount),0)::float as birr from payments where paid"),
    manualReceived: await q("select count(*)::int as total, count(*) filter (where not used)::int as unused from received"),
    config: Object.fromEntries((await db.query("select k, v from config")).rows.map((r) => [r.k, r.v])),
    blockedDevices: (await db.query("select id from blocked_devices")).rows.map((r) => r.id.slice(0, 8)),
  });
});
app.post("/admin/api/config", admin, async (req, res) => {
  for (const k of ["paused", "minVersion", "message", "updateUrl"]) if (k in (req.body || {})) await setCfg(k, req.body[k]);
  res.sendStatus(200);
});
app.post("/admin/api/device", admin, async (req, res) => {
  const id = await findDevice(req.body?.deviceId);
  if (!id) return res.status(404).json({ error: "device not found or ambiguous" });
  if (req.body.blocked === true) await db.query("insert into blocked_devices(id) values($1) on conflict do nothing", [id]);
  if (req.body.blocked === false) await db.query("delete from blocked_devices where id=$1", [id]);
  if (Number(req.body.grantDays) > 0)
    await db.query("update devices set expires_at = greatest(expires_at, now()) + $2::int * interval '1 day' where id=$1", [id, Number(req.body.grantDays)]);
  res.json({ ok: true });
});
const ADMIN_HTML = `<meta name=viewport content="width=device-width"><body style="font-family:sans-serif;max-width:480px;margin:20px auto;padding:0 12px">
<h2>Geba admin</h2><input id=k type=password placeholder="admin key" style="width:100%"><pre id=s></pre>
<p><button onclick="go('/config',{paused:'1'})" style="background:#c00;color:#fff">PAUSE EVERYONE</button> <button onclick="go('/config',{paused:'0'})">Resume</button></p>
<p>Message to crews<br><input id=m style="width:100%"><br>Update link (APK)<br><input id=u style="width:100%"><br>Block versions below <input id=v type=number style="width:70px"> <button onclick="cfg()">Save</button></p>
<p>Device ID (8 characters from the app)<br><input id=d style="width:100%"><br><button onclick="dev({blocked:true})">Block</button> <button onclick="dev({blocked:false})">Unblock</button>
 Give <input id=g type=number value=1 style="width:50px"> days <button onclick="dev({grantDays:+g.value})">Give time</button></p>
<script>
k.value=sessionStorage.k||"";
async function api(p,b){sessionStorage.k=k.value;const r=await fetch("/admin/api"+p,{method:b?"POST":"GET",headers:{"x-admin-key":k.value,"Content-Type":"application/json"},body:b?JSON.stringify(b):undefined});if(!r.ok){alert("Error "+r.status);return null}return r.headers.get("content-type").includes("json")?r.json():null}
async function sum(){const j=await api("/summary");if(j)s.textContent=JSON.stringify(j,null,1)}
async function go(p,b){await api(p,b);sum()}
function cfg(){go("/config",{message:m.value,updateUrl:u.value,minVersion:v.value||0})}
function dev(x){go("/device",Object.assign({deviceId:d.value},x))}
if(k.value)sum();
</script>`;
app.get("/admin", (_q, res) => res.send(ADMIN_HTML));

app.get("/done", (_q, res) => res.send("<meta name=viewport content='width=device-width'><body style='font-family:sans-serif;text-align:center;padding:40px'><h1>ተከፍሏል ✓</h1><p>Go back to the Geba app.</p>"));
app.get("/", (_q, res) => res.send("geba ok"));
app.listen(process.env.PORT || 3000);
