const express = require("express");
const helmet = require("helmet");
const cookieSession = require("cookie-session");
const { Pool } = require("pg");
const crypto = require("crypto");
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
function requireAdmin(req,res,next) { if(req.session?.role==="admin") return next(); return res.status(403).json({error:"Administrator access is required."}); }
function requireRole(...roles) { return (req,res,next) => roles.includes(req.session?.role) ? next() : res.status(403).json({error:"You do not have permission to perform this action."}); }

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

app.get("/api/setup/status", async (_req,res,next) => {
  try {
    const result=await pool.query("SELECT EXISTS(SELECT 1 FROM team_users) AS has_admin");
    res.json({needsSetup:!result.rows[0].has_admin});
  } catch(e) { next(e); }
});

app.post("/api/setup", async (req,res,next) => {
  try {
    const token=String(req.body?.setup_token||"");
    const configured=process.env.WORKSPACE_SETUP_TOKEN||"";
    if(!configured) return res.status(503).json({error:"Workspace setup has not been enabled by the deployment administrator."});
    const supplied=Buffer.from(token), expected=Buffer.from(configured);
    if(!token || supplied.length!==expected.length || !crypto.timingSafeEqual(supplied,expected))
      return res.status(403).json({error:"Invalid one-time setup code."});
    const existing=await pool.query("SELECT EXISTS(SELECT 1 FROM team_users) AS has_admin");
    if(existing.rows[0].has_admin) return res.status(409).json({error:"Workspace has already been claimed. Ask an existing administrator to invite you."});
    const name=clean(req.body?.full_name,120), email=clean(req.body?.email,160).toLowerCase(), password=String(req.body?.password||"");
    if(!name || !/^\S+@\S+\.\S+$/.test(email) || password.length<12)
      return res.status(400).json({error:"Enter your name, a valid business email and a password of at least 12 characters."});
    const salt=crypto.randomBytes(16).toString("hex");
    const hash=crypto.scryptSync(password,salt,64).toString("hex");
    const result=await pool.query("INSERT INTO team_users(full_name,email,password_hash,role) VALUES($1,$2,$3,'admin') RETURNING id,full_name,email,role",[name,email,salt+":"+hash]);
    req.session={authenticated:true,role:"admin",userId:result.rows[0].id,userName:name};
    res.status(201).json({ok:true,role:"admin",name});
  } catch(e) { if(e.code==="23505") return res.status(409).json({error:"That business email is already registered."}); next(e); }
});

app.post("/api/login", async (req, res, next) => {
  try {
    const email=clean(req.body?.email,160).toLowerCase();
    const password=String(req.body?.password||"");
    if(email && password) {
      const result=await pool.query("SELECT id,full_name,email,password_hash,role FROM team_users WHERE email=$1 AND active=TRUE",[email]);
      const user=result.rows[0];
      if(user) {
        const [salt,stored]=String(user.password_hash).split(":");
        const derived=crypto.scryptSync(password,salt,64);
        const saved=Buffer.from(stored||"","hex");
        if(saved.length===derived.length && crypto.timingSafeEqual(saved,derived)) {
          req.session={authenticated:true,role:user.role,userId:user.id,userName:user.full_name};
          return res.json({ok:true,role:user.role,name:user.full_name});
        }
      }
    }
    return res.status(401).json({error:"Incorrect business email or password."});
  } catch(e) { next(e); }
});

app.post("/api/logout", (_req, res) => {
  res.clearCookie("figuredos_session");
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => res.json({ authenticated: !!req.session?.authenticated, role:req.session?.role||null, name:req.session?.userName||null }));

app.use("/api", (req, res, next) => {
  if (["/health", "/login", "/me", "/logout", "/setup", "/setup/status"].includes(req.path)) return next();
  return requireAuth(req, res, next);
});

app.get("/api/dashboard", async (_req, res, next) => {
  try {
    const [totals, statuses, upcoming, recent] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE created_at >= date_trunc('month', NOW()))::int AS new_this_month,
        COUNT(*) FILTER (WHERE status NOT IN ('enrolled','lost'))::int AS active,
        COUNT(*) FILTER (WHERE next_follow_up IS NOT NULL AND next_follow_up <= NOW() AND status NOT IN ('enrolled','lost'))::int AS overdue
        FROM leads`),
      pool.query("SELECT status, COUNT(*)::int AS count FROM leads GROUP BY status ORDER BY count DESC"),
      pool.query(`SELECT id, full_name, program, status, next_follow_up FROM leads
        WHERE next_follow_up IS NOT NULL AND status NOT IN ('enrolled','lost')
        ORDER BY next_follow_up ASC LIMIT 8`),
      pool.query(`SELECT id, full_name, status, created_at FROM leads ORDER BY updated_at DESC LIMIT 6`)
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
      (full_name,email,phone,source,program,budget,status,notes,next_follow_up,assigned_to,email_opt_in,whatsapp_opt_in)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [name, clean(b.email,160), clean(b.phone,40), clean(b.source,80), clean(b.program,120),
       clean(b.budget,80), clean(b.status,40) || "new", clean(b.notes,2000),
       b.next_follow_up || null, b.assigned_to ? Number(b.assigned_to) : null,
       b.email_opt_in === true, b.whatsapp_opt_in === true]);
    const lead = result.rows[0];
    await pool.query("INSERT INTO activities (lead_id, action, details) VALUES ($1,$2,$3)",
      [lead.id, "Lead created", "Added to FiguredOS"]);
    res.status(201).json({ ...lead, score: scoreLead(lead) });
  } catch (e) { next(e); }
});

app.patch("/api/leads/:id", async (req, res, next) => {
  try {
    const allowed = ["full_name","email","phone","source","program","budget","status","notes","next_follow_up","assigned_to","email_opt_in","whatsapp_opt_in"];
    const fields = allowed.filter(k => Object.prototype.hasOwnProperty.call(req.body || {}, k));
    if (!fields.length) return res.status(400).json({ error: "No editable fields supplied." });
    const values = fields.map(k => k === "next_follow_up" ? (req.body[k] || null) : k === "assigned_to" ? (req.body[k] ? Number(req.body[k]) : null) : ["email_opt_in","whatsapp_opt_in"].includes(k) ? req.body[k] === true : clean(req.body[k], k === "notes" ? 2000 : 500));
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


app.get("/api/reports", requireRole("admin","manager"), async (_req, res, next) => {
  try {
    const [funnel, monthly, source, conversion] = await Promise.all([
      pool.query("SELECT status, COUNT(*)::int AS count FROM leads GROUP BY status ORDER BY count DESC"),
      pool.query("SELECT date_trunc('month', created_at)::date AS month, COUNT(*)::int AS enquiries FROM leads WHERE created_at >= NOW() - INTERVAL '6 months' GROUP BY 1 ORDER BY 1"),
      pool.query("SELECT COALESCE(NULLIF(source,''),'Unspecified') AS source, COUNT(*)::int AS count FROM leads GROUP BY 1 ORDER BY count DESC"),
      pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status='enrolled')::int AS enrolled, CASE WHEN COUNT(*)=0 THEN 0 ELSE ROUND(100.0*COUNT(*) FILTER (WHERE status='enrolled')/COUNT(*),1) END AS conversion_rate FROM leads")
    ]);
    res.json({ funnel:funnel.rows, monthly:monthly.rows, sources:source.rows, conversion:conversion.rows[0] });
  } catch(e) { next(e); }
});

app.get("/api/counselling", async (_req, res, next) => {
  try {
    const result = await pool.query(`SELECT c.*, l.full_name, l.email, l.phone, u.full_name AS counsellor_name
      FROM counselling_sessions c JOIN leads l ON l.id=c.lead_id
      LEFT JOIN team_users u ON u.id=c.counsellor_id
      WHERE c.starts_at >= NOW() - INTERVAL '30 days'
      ORDER BY c.starts_at ASC LIMIT 200`);
    res.json(result.rows);
  } catch(e) { next(e); }
});

app.post("/api/counselling", requireRole("admin","manager","counsellor"), async (req, res, next) => {
  try {
    const b=req.body||{};
    const leadId=Number(b.lead_id);
    const starts=new Date(b.starts_at), ends=new Date(b.ends_at);
    if(!Number.isInteger(leadId)||!Number.isFinite(starts.getTime())||!Number.isFinite(ends.getTime())||ends<=starts)
      return res.status(400).json({error:"Choose a lead and valid start/end times."});
    const result=await pool.query(`INSERT INTO counselling_sessions
      (lead_id,counsellor_id,title,starts_at,ends_at,meeting_url,notes)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [leadId,b.counsellor_id?Number(b.counsellor_id):null,clean(b.title,180)||"Counselling session",starts.toISOString(),ends.toISOString(),clean(b.meeting_url,500),clean(b.notes,2000)]);
    await pool.query("UPDATE leads SET status='counselling', updated_at=NOW() WHERE id=$1",[leadId]);
    await pool.query("INSERT INTO activities(lead_id,action,details) VALUES($1,$2,$3)",[leadId,"Counselling scheduled",starts.toISOString()]);
    res.status(201).json(result.rows[0]);
  } catch(e) { next(e); }
});

app.patch("/api/counselling/:id", requireRole("admin","manager","counsellor"), async (req,res,next) => {
  try {
    const status=clean(req.body?.status,20);
    if(!["scheduled","completed","cancelled","no_show"].includes(status)) return res.status(400).json({error:"Invalid appointment status."});
    const result=await pool.query("UPDATE counselling_sessions SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING *",[status,req.params.id]);
    if(!result.rowCount) return res.status(404).json({error:"Appointment not found."});
    res.json(result.rows[0]);
  } catch(e) { next(e); }
});

app.get("/api/team", requireAdmin, async (_req,res,next) => {
  try {
    const result=await pool.query("SELECT id,full_name,email,role,active,created_at FROM team_users ORDER BY full_name");
    res.json(result.rows);
  } catch(e) { next(e); }
});

app.post("/api/team", requireAdmin, async (req,res,next) => {
  try {
    const b=req.body||{}, name=clean(b.full_name,120), email=clean(b.email,160).toLowerCase(), password=String(b.password||"");
    const role=["admin","manager","counsellor"].includes(b.role)?b.role:"counsellor";
    if(!name||!/^\S+@\S+\.\S+$/.test(email)||password.length<12) return res.status(400).json({error:"Name, valid email and a password of at least 12 characters are required."});
    const salt=crypto.randomBytes(16).toString("hex");
    const hash=crypto.scryptSync(password,salt,64).toString("hex");
    const result=await pool.query("INSERT INTO team_users(full_name,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,full_name,email,role,active,created_at",[name,email,salt+":"+hash,role]);
    res.status(201).json(result.rows[0]);
  } catch(e) { if(e.code==="23505") return res.status(409).json({error:"That team email already exists."}); next(e); }
});

app.post("/api/followups", async (req,res,next) => {
  try {
    const b=req.body||{}, leadId=Number(b.lead_id), channel=clean(b.channel,20), scheduled=new Date(b.scheduled_at), message=clean(b.message,4000);
    if(!Number.isInteger(leadId)||!["email","whatsapp","internal"].includes(channel)||!Number.isFinite(scheduled.getTime())||!message)
      return res.status(400).json({error:"Lead, channel, schedule and message are required."});
    const lead=await pool.query("SELECT id,email,phone,email_opt_in,whatsapp_opt_in FROM leads WHERE id=$1",[leadId]);
    if(!lead.rowCount) return res.status(404).json({error:"Enquiry not found."});
    if(channel==="email" && (!lead.rows[0].email || !lead.rows[0].email_opt_in)) return res.status(409).json({error:"Email follow-up requires an email address and recorded email consent."});
    if(channel==="whatsapp" && (!lead.rows[0].phone || !lead.rows[0].whatsapp_opt_in)) return res.status(409).json({error:"WhatsApp follow-up requires a phone number and recorded WhatsApp consent."});
    const result=await pool.query("INSERT INTO followup_jobs(lead_id,channel,scheduled_at,message) VALUES($1,$2,$3,$4) RETURNING *",[leadId,channel,scheduled.toISOString(),message]);
    res.status(201).json(result.rows[0]);
  } catch(e) { next(e); }
});

app.get("/api/followup-jobs", requireRole("admin","manager"), async (_req,res,next) => {
  try {
    const result=await pool.query(`SELECT j.*,l.full_name,l.email,l.phone FROM followup_jobs j JOIN leads l ON l.id=j.lead_id ORDER BY j.scheduled_at DESC LIMIT 250`);
    res.json(result.rows);
  } catch(e) { next(e); }
});
app.patch("/api/followup-jobs/:id", requireRole("admin","manager"), async (req,res,next) => {
  try {
    const status=clean(req.body?.status,20);
    if(!["pending","cancelled"].includes(status)) return res.status(400).json({error:"Only pending jobs can be cancelled or kept pending."});
    const result=await pool.query("UPDATE followup_jobs SET status=$1,updated_at=NOW() WHERE id=$2 AND status='pending' RETURNING *",[status,req.params.id]);
    if(!result.rowCount) return res.status(404).json({error:"Pending follow-up not found."});
    res.json(result.rows[0]);
  } catch(e) { next(e); }
});
app.get("/api/activities", requireRole("admin","manager"), async (_req,res,next) => {
  try { const result=await pool.query(`SELECT a.*,l.full_name FROM activities a JOIN leads l ON l.id=a.lead_id ORDER BY a.created_at DESC LIMIT 100`); res.json(result.rows); }
  catch(e) { next(e); }
});
app.get("/api/integrations", async (_req,res,next) => {
  try {
    const result=await pool.query("SELECT provider,status,account_label,connected_at,last_sync_at,last_error FROM integration_connections ORDER BY provider");
    res.json({connections:result.rows,configured:{
      email:!!(process.env.SMTP_HOST&&process.env.SMTP_USER&&process.env.SMTP_PASS),
      whatsapp:!!(process.env.WHATSAPP_TOKEN&&process.env.WHATSAPP_PHONE_NUMBER_ID),
      google_calendar:!!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET&&process.env.GOOGLE_REDIRECT_URI)
    }});
  } catch(e) { next(e); }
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