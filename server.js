import express from "express";
import pg from "pg";
import crypto from "crypto";

const { CHAPA_SECRET_KEY, DATABASE_URL, PUBLIC_URL, TRIAL_DAYS = "7" } = process.env;
// Prices live here. Change and redeploy; the app reads them from /status.
const PLANS = [
  { id: "day", label: "1 day", price: 20, days: 1 },
  { id: "week", label: "1 week", price: 99, days: 7 },
  { id: "month", label: "1 month", price: 349, days: 30 },
];
const db = new pg.Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
await db.query(`
  create table if not exists devices(id text primary key, expires_at timestamptz not null);
  create table if not exists payments(tx_ref text primary key, device_id text not null, plan text not null,
    amount numeric not null, paid boolean not null default false, created timestamptz not null default now());`);

const okId = (s) => /^[\w-]{8,64}$/.test(s || "");

async function expiry(id) {
  await db.query("insert into devices(id, expires_at) values($1, now() + $2::int * interval '1 day') on conflict do nothing", [id, TRIAL_DAYS]);
  const r = await db.query("select extract(epoch from expires_at) * 1000 as e from devices where id=$1", [id]);
  return Math.floor(Number(r.rows[0].e));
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
     on conflict (id) do update set expires_at = greatest(devices.expires_at, now()) + $2::int * interval '1 day'`,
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
    res.json({ now: Date.now(), expiresAt: await expiry(id), plans: PLANS });
  } catch (e) { console.error(e); res.sendStatus(500); }
});

app.post("/pay", async (req, res) => {
  try {
    const { deviceId, plan: pid } = req.body || {};
    const plan = PLANS.find((p) => p.id === pid);
    if (!plan || !okId(deviceId)) return res.sendStatus(400);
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
app.get("/done", (_q, res) => res.send("<meta name=viewport content='width=device-width'><body style='font-family:sans-serif;text-align:center;padding:40px'><h1>ተከፍሏል ✓</h1><p>Go back to the Geba app.</p>"));
app.get("/", (_q, res) => res.send("geba ok"));
app.listen(process.env.PORT || 3000);
