const express = require("express");
const helmet = require("helmet");
const cookieSession = require("cookie-session");
const { Pool } = require("pg");
const crypto = require("crypto");
const { registerZohoRoutes } = require("./zoho");
const fs = require("fs");
const path = require("path");

const app = express();
const port = process.env.PORT || 10000;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false }
    : false,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "100kb" }));
app.use(cookieSession({
  name: "figuredos_session",
  keys: [process.env.SESSION_SECRET || crypto.randomBytes(48).toString("hex")],
  maxAge: 8 * 60 * 60 * 1000,
  httpOnly: true,
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production"
}));

const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
let dbReady = false;

async function initDb() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  await pool.query(schema);
  dbReady = true;
  console.log("FiguredOS database ready");
}

function requireAuth(req, res, next) {
  if (req.session && req.session.authenticated) return next();
  return res.status(401).json({ error: "Please sign in to continue." });
}

function clean(value, max = 500) {
  return String(value ?? "").trim().slice(0, max);
}

function scoreLead(lead) {
  let score = 0;
  const status = (lead.status || "new").toLowerCase();
  const source = (lead.source || "").toLowerCase();
  if (lead.phone) score += 10;
  if (lead.email) score += 10;
  if (lead.program) score += 15;
  if (lead.budget) score += 15;
  if (lead.notes && lead.notes.length > 20) score += 10;
  if (["qualified", "counselling", "follow-up"].includes(status)) score += 20;
  if (source) score += 5;
  if (lead.next_follow_up) score += 15;
  return Math.min(score, 100);
}

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", database: "connected", app: "FiguredOS" });
  } catch {
    res.status(503).json({ status: "degraded", database: "unavailable" });
  }
});

app.post("/api/login", (req, res) => {
  const configured = process.env.APP_PASSWORD;
  if (!configured) return res.status(503).json({ error: "APP_PASSWORD has not been configured." });
  const supplied = Buffer.from(String(req.body.password || ""));
  const expected = Buffer.from(configured);
  const valid = supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  if (!valid) return res.status(401).json({ error: "Incorrect password." });
  req.session = { authenticated: true };
  res.json({ ok: true });
});

app.post("/api/logout", (_req, res) => {
  res.clearCookie("figuredos_session");
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => res.json({ authenticated: !!req.session?.authenticated }));


function normalizePhone(value) { return String(value || "").replace(/[^\\d+]/g, "").slice(0, 40); }
function mapInboundLead(body, source) {
  const data = body?.lead || body?.data || body || {};
  return {
    full_name: clean(data.full_name || data.name || [data.first_name, data.last_name].filter(Boolean).join(" "), 120),
    email: clean(data.email || data.email_address, 160).toLowerCase(),
    phone: normalizePhone(data.phone || data.phone_number || data.mobile),
    source,
    program: clean(data.program || data.service || data.interest, 120),
    notes: clean(data.notes || data.message || data.comments, 2000)
  };
}
async function captureInboundLead(lead, externalId) {
  if (!lead.full_name && !lead.email && !lead.phone) {
    const err = new Error("A name, email or phone number is required.");
    err.status = 400; throw err;
  }
  if (externalId) {
    const prior = await pool.query("SELECT lead_id FROM integration_events WHERE external_id=$1 AND source=$2", [externalId, lead.source]);
    if (prior.rowCount) return { lead_id: prior.rows[0].lead_id, duplicate: true };
  }
  const existing = lead.email || lead.phone
    ? await pool.query("SELECT id FROM leads WHERE ($1 <> '' AND lower(email)=lower($1)) OR ($2 <> '' AND regexp_replace(phone, '[^0-9]', '', 'g')=regexp_replace($2, '[^0-9]', '', 'g')) ORDER BY updated_at DESC LIMIT 1", [lead.email, lead.phone])
    : { rowCount: 0, rows: [] };
  let result;
  if (existing.rowCount) {
    result = await pool.query("UPDATE leads SET full_name=CASE WHEN $1='' THEN full_name ELSE $1 END, email=CASE WHEN $2='' THEN email ELSE $2 END, phone=CASE WHEN $3='' THEN phone ELSE $3 END, source=CASE WHEN source='' THEN $4 ELSE source END, program=CASE WHEN $5='' THEN program ELSE $5 END, notes=CASE WHEN $6='' THEN notes ELSE concat_ws(E'\\n', notes, $6) END, updated_at=NOW() WHERE id=$7 RETURNING *",
      [lead.full_name,lead.email,lead.phone,lead.source,lead.program,lead.notes,existing.rows[0].id]);
  } else {
    result = await pool.query("INSERT INTO leads (full_name,email,phone,source,program,notes,status) VALUES ($1,$2,$3,$4,$5,$6,'new') RETURNING *",
      [lead.full_name || lead.email || lead.phone,lead.email,lead.phone,lead.source,lead.program,lead.notes]);
  }
  const saved = result.rows[0];
  await pool.query("INSERT INTO activities (lead_id,action,details) VALUES ($1,$2,$3)",
    [saved.id, existing.rowCount ? "Enquiry updated from integration" : "Enquiry captured automatically", "Source: " + lead.source]);
  if (externalId) await pool.query("INSERT INTO integration_events (source,external_id,lead_id) VALUES ($1,$2,$3) ON CONFLICT (source,external_id) DO NOTHING", [lead.source,externalId,saved.id]);
  return { lead_id: saved.id, duplicate: !!existing.rowCount };
}

// Public website form endpoint. Add this URL to the client's website form action.
app.post("/api/public/enquiries", async (req,res,next) => {
  try {
    if (clean(req.body?.website, 200)) return res.status(200).json({ ok: true });
    const lead = mapInboundLead(req.body, "Website");
    const saved = await captureInboundLead(lead, clean(req.body?.submission_id, 160));
    res.status(201).json({ ok: true, ...saved });
  } catch(e) { e.status ? res.status(e.status).json({error:e.message}) : next(e); }
});

// Authenticated provider webhook receiver for WhatsApp, social lead forms, email parsers and telephony.
// Store a different random FIGUREDOS_WEBHOOK_TOKEN per deployment and send it as X-FiguredOS-Webhook-Token.
app.post("/api/integrations/:source", async (req,res,next) => {
  try {
    const expected = process.env.FIGUREDOS_WEBHOOK_TOKEN || "";
    const supplied = req.get("X-FiguredOS-Webhook-Token") || "";
    if (!expected || supplied.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected)))
      return res.status(401).json({error:"Invalid integration token."});
    const allowed = ["whatsapp","instagram","facebook","phone","email","website"];
    const source = clean(req.params.source, 30).toLowerCase();
    if (!allowed.includes(source)) return res.status(400).json({error:"Unsupported source."});
    const lead = mapInboundLead(req.body, source[0].toUpperCase()+source.slice(1));
    const externalId = clean(req.body?.event_id || req.body?.id || req.body?.lead_id,160);
    const saved = await captureInboundLead(lead, externalId);
    res.status(201).json({ok:true,...saved});
  } catch(e) { e.status ? res.status(e.status).json({error:e.message}) : next(e); }
});

registerZohoRoutes(app, pool);

app.use("/api", (req, res, next) => {
  if (["/health", "/login", "/me", "/logout", "/public/enquiries", "/integrations/zoho/callback"].includes(req.path)) return next();
  return requireAuth(req, res, next);
});

app.get("/api/dashboard", async (_req, res, next) => {
  try {
    const [totals, statuses, upcoming, recent] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE created_at >= date_trunc('month', NOW()))::int AS new_this_month,
        COUNT(*) FILTER (WHERE status NOT IN ('enrolled','lost'))::int AS active,
        COUNT(*) FILTER (WHERE status = 'enrolled')::int AS enrolled,
        COUNT(*) FILTER (WHERE counselling_at IS NOT NULL AND counselling_at >= NOW() AND status NOT IN ('enrolled','lost'))::int AS upcoming_counselling,
        COUNT(*) FILTER (WHERE next_follow_up IS NOT NULL AND next_follow_up <= NOW() AND status NOT IN ('enrolled','lost'))::int AS overdue
        FROM leads`),
      pool.query("SELECT status, COUNT(*)::int AS count FROM leads GROUP BY status ORDER BY count DESC"),
      pool.query(`SELECT id, full_name, program, status, next_follow_up FROM leads
        WHERE next_follow_up IS NOT NULL AND status NOT IN ('enrolled','lost')
        ORDER BY next_follow_up ASC LIMIT 8`),
      pool.query(`SELECT id, full_name, status, created_at, updated_at FROM leads ORDER BY updated_at DESC LIMIT 6`)
    ]);
    res.json({ totals: totals.rows[0], statuses: statuses.rows, upcoming: upcoming.rows, recent: recent.rows });
  } catch (e) { next(e); }
});

app.get("/api/leads", async (req, res, next) => {
  try {
    const q = clean(req.query.q, 100);
    const status = clean(req.query.status, 40);
    const values = [];
    let where = "";
    if (q) {
      values.push(`%${q}%`);
      where = "WHERE (full_name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1 OR program ILIKE $1)";
    }
    if (status && status !== "all") {
      values.push(status);
      where += where ? " AND status = $" + values.length : "WHERE status = $" + values.length;
    }
    const result = await pool.query(`SELECT * FROM leads ${where} ORDER BY
      CASE WHEN next_follow_up IS NOT NULL AND next_follow_up <= NOW() THEN 0 ELSE 1 END,
      updated_at DESC LIMIT 250`, values);
    res.json(result.rows.map(row => ({ ...row, score: scoreLead(row) })));
  } catch (e) { next(e); }
});

app.post("/api/leads", async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = clean(b.full_name, 120);
    if (!name) return res.status(400).json({ error: "Lead name is required." });
    const result = await pool.query(`INSERT INTO leads
      (full_name,email,phone,source,program,budget,status,notes,next_follow_up,assigned_to,counselling_at,counselling_mode,counselling_notes)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [name, clean(b.email,160), clean(b.phone,40), clean(b.source,80), clean(b.program,120),
       clean(b.budget,80), clean(b.status,40) || "new", clean(b.notes,2000),
       b.next_follow_up || null, clean(b.assigned_to,120), b.counselling_at || null,
       clean(b.counselling_mode,40), clean(b.counselling_notes,2000)]);
    const lead = result.rows[0];
    await pool.query("INSERT INTO activities (lead_id, action, details) VALUES ($1,$2,$3)",
      [lead.id, "Lead created", "Added to FiguredOS"]);
    res.status(201).json({ ...lead, score: scoreLead(lead) });
  } catch (e) { next(e); }
});

app.patch("/api/leads/:id", async (req, res, next) => {
  try {
    const allowed = ["full_name","email","phone","source","program","budget","status","notes","next_follow_up","assigned_to","counselling_at","counselling_mode","counselling_notes"];
    const fields = allowed.filter(k => Object.prototype.hasOwnProperty.call(req.body || {}, k));
    if (!fields.length) return res.status(400).json({ error: "No editable fields supplied." });
    const values = fields.map(k => ["next_follow_up","counselling_at"].includes(k) ? (req.body[k] || null) : clean(req.body[k], ["notes","counselling_notes"].includes(k) ? 2000 : 500));
    const sets = fields.map((k,i) => `${k} = $${i+1}`);
    values.push(req.params.id);
    const result = await pool.query(`UPDATE leads SET ${sets.join(", ")}, updated_at = NOW()
      WHERE id = $${values.length} RETURNING *`, values);
    if (!result.rowCount) return res.status(404).json({ error: "Lead not found." });
    const lead = result.rows[0];
    await pool.query("INSERT INTO activities (lead_id, action, details) VALUES ($1,$2,$3)",
      [lead.id, "Lead updated", "Updated: " + fields.join(", ")]);
    res.json({ ...lead, score: scoreLead(lead) });
  } catch (e) { next(e); }
});

app.get("/api/counselling", async (_req, res, next) => {
  try {
    const result = await pool.query(`SELECT id, full_name, email, phone, program, status, assigned_to,
      counselling_at, counselling_mode, counselling_notes
      FROM leads WHERE counselling_at IS NOT NULL
      ORDER BY counselling_at ASC LIMIT 250`);
    res.json(result.rows);
  } catch (e) { next(e); }
});

app.get("/api/reports", async (_req, res, next) => {
  try {
    const [stages, sources, monthly] = await Promise.all([
      pool.query("SELECT status, COUNT(*)::int AS count FROM leads GROUP BY status ORDER BY count DESC"),
      pool.query("SELECT COALESCE(NULLIF(source,''),'Unspecified') AS source, COUNT(*)::int AS count FROM leads GROUP BY 1 ORDER BY count DESC LIMIT 8"),
      pool.query(`SELECT TO_CHAR(date_trunc('month', created_at), 'Mon YYYY') AS month,
        COUNT(*)::int AS enquiries,
        COUNT(*) FILTER (WHERE status = 'enrolled')::int AS enrolled
        FROM leads WHERE created_at >= NOW() - INTERVAL '6 months'
        GROUP BY date_trunc('month', created_at) ORDER BY date_trunc('month', created_at)`)
    ]);
    res.json({ stages: stages.rows, sources: sources.rows, monthly: monthly.rows });
  } catch (e) { next(e); }
});

app.get("/api/leads/:id/activities", async (req, res, next) => {
  try {
    const result = await pool.query("SELECT * FROM activities WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 50", [req.params.id]);
    res.json(result.rows);
  } catch (e) { next(e); }
});

app.post("/api/leads/:id/activities", async (req, res, next) => {
  try {
    const action = clean(req.body.action, 100);
    if (!action) return res.status(400).json({ error: "Activity title is required." });
    const result = await pool.query("INSERT INTO activities (lead_id, action, details) VALUES ($1,$2,$3) RETURNING *",
      [req.params.id, action, clean(req.body.details, 1000)]);
    await pool.query("UPDATE leads SET updated_at = NOW() WHERE id = $1", [req.params.id]);
    res.status(201).json(result.rows[0]);
  } catch (e) { next(e); }
});

app.use(express.static(path.join(__dirname, "public")));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

if (!process.env.DATABASE_URL) {
  console.warn("DATABASE_URL is not configured; add it in the hosting environment to enable the workspace.");
  app.listen(port, () => console.log(`FiguredOS listening on ${port} (database pending)`));
} else {
  initDb().then(() => {
    app.listen(port, () => console.log(`FiguredOS listening on ${port}`));
  }).catch(err => {
    console.error("Startup failed:", err.message);
    process.exit(1);
  });
}

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});