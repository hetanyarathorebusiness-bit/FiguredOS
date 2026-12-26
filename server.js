const express = require("express");
const helmet = require("helmet");
const cookieSession = require("cookie-session");
const { Pool } = require("pg");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");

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

const authAttempts=new Map();
function limitAuth(req,res,next) {
  const key=(req.ip||"unknown")+":"+req.path, now=Date.now();
  const entry=authAttempts.get(key);
  if(entry && entry.until>now && entry.count>=10) return res.status(429).json({error:"Too many attempts. Try again in 15 minutes."});
  if(!entry || entry.until<=now) authAttempts.set(key,{count:1,until:now+15*60*1000});
  else entry.count++;
  next();
}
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


function integrationKey() {
  const raw=process.env.INTEGRATION_ENCRYPTION_KEY||"";
  if(!/^[a-f0-9]{64}$/i.test(raw)) throw new Error("INTEGRATION_ENCRYPTION_KEY must be a 32-byte hex key.");
  return Buffer.from(raw,"hex");
}
function encryptIntegration(value) {
  const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv("aes-256-gcm",integrationKey(),iv);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),"utf8"),cipher.final()]);
  return [iv.toString("hex"),cipher.getAuthTag().toString("hex"),encrypted.toString("hex")].join(":");
}
function decryptIntegration(value) {
  const [iv,tag,data]=String(value).split(":");
  const decipher=crypto.createDecipheriv("aes-256-gcm",integrationKey(),Buffer.from(iv,"hex"));
  decipher.setAuthTag(Buffer.from(tag,"hex"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data,"hex")),decipher.final()]).toString("utf8"));
}
async function saveGoogleTokens(tokens) {
  await pool.query(`INSERT INTO integration_credentials(provider,encrypted_payload) VALUES('google_calendar',$1)
    ON CONFLICT(provider) DO UPDATE SET encrypted_payload=EXCLUDED.encrypted_payload,updated_at=NOW()`,[encryptIntegration(tokens)]);
  await pool.query(`INSERT INTO integration_connections(provider,status,account_label,connected_at,last_sync_at,last_error)
    VALUES('google_calendar','connected','Google Calendar',NOW(),NOW(),'')
    ON CONFLICT(provider) DO UPDATE SET status='connected',connected_at=COALESCE(integration_connections.connected_at,NOW()),last_error='',updated_at=NOW()`);
}
async function googleAccessToken() {
  const row=await pool.query("SELECT encrypted_payload FROM integration_credentials WHERE provider='google_calendar'");
  if(!row.rowCount) throw new Error("Google Calendar is not connected.");
  const tokens=decryptIntegration(row.rows[0].encrypted_payload);
  if(tokens.expires_at>Date.now()+60000) return tokens.access_token;
  if(!tokens.refresh_token) throw new Error("Google Calendar needs to be reconnected.");
  const body=new URLSearchParams({client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,refresh_token:tokens.refresh_token,grant_type:"refresh_token"});
  const response=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body});
  const refreshed=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(refreshed.error_description||"Google token refresh failed.");
  const updated={...tokens,access_token:refreshed.access_token,expires_at:Date.now()+Number(refreshed.expires_in||3600)*1000};
  await saveGoogleTokens(updated);
  return updated.access_token;
}
async function createGoogleCalendarEvent(session,lead) {
  const accessToken=await googleAccessToken();
  const response=await fetch("https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1",{
    method:"POST",headers:{Authorization:"Bearer "+accessToken,"Content-Type":"application/json"},
    body:JSON.stringify({
      summary:session.title,
      description:"FiguredOS counselling session for "+lead.full_name+(session.notes?"\n\n"+session.notes:""),
      start:{dateTime:new Date(session.starts_at).toISOString()},
      end:{dateTime:new Date(session.ends_at).toISOString()},
      conferenceData:{createRequest:{requestId:crypto.randomUUID(),conferenceSolutionKey:{type:"hangoutsMeet"}}}
    })
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error(data.error?.message||"Google Calendar event creation failed.");
  const meet=data.hangoutLink||data.conferenceData?.entryPoints?.find(x=>x.entryPointType==="video")?.uri||"";
  await pool.query("UPDATE counselling_sessions SET calendar_event_id=$1,meeting_url=CASE WHEN $2='' THEN meeting_url ELSE $2 END,updated_at=NOW() WHERE id=$3",[data.id||"",meet,session.id]);
  await pool.query("UPDATE integration_connections SET last_sync_at=NOW(),last_error='',updated_at=NOW() WHERE provider='google_calendar'");
  return {eventId:data.id||"",meetingUrl:meet};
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

app.get("/api/setup/status", async (_req,res,next) => {
  try {
    const result=await pool.query("SELECT EXISTS(SELECT 1 FROM team_users) AS has_admin");
    res.json({needsSetup:!result.rows[0].has_admin});
  } catch(e) { next(e); }
});

app.post("/api/setup", limitAuth, async (req,res,next) => {
  const client=await pool.connect();
  try {
    const token=String(req.body?.setup_token||"");
    const configured=process.env.WORKSPACE_SETUP_TOKEN||"";
    if(!configured) return res.status(503).json({error:"Workspace setup has not been enabled by the deployment administrator."});
    const supplied=Buffer.from(token), expected=Buffer.from(configured);
    if(!token || supplied.length!==expected.length || !crypto.timingSafeEqual(supplied,expected))
      return res.status(403).json({error:"Invalid one-time setup code."});
    const name=clean(req.body?.full_name,120), email=clean(req.body?.email,160).toLowerCase(), password=String(req.body?.password||"");
    if(!name || !/^\S+@\S+\.\S+$/.test(email) || password.length<12)
      return res.status(400).json({error:"Enter your name, a valid business email and a password of at least 12 characters."});
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(68420126)");
    const existing=await client.query("SELECT EXISTS(SELECT 1 FROM team_users) AS has_admin");
    if(existing.rows[0].has_admin) { await client.query("ROLLBACK"); return res.status(409).json({error:"Workspace has already been claimed. Ask an existing administrator to invite you."}); }
    const salt=crypto.randomBytes(16).toString("hex");
    const hash=crypto.scryptSync(password,salt,64).toString("hex");
    const result=await client.query("INSERT INTO team_users(full_name,email,password_hash,role) VALUES($1,$2,$3,'admin') RETURNING id,full_name,email,role",[name,email,salt+":"+hash]);
    await client.query("COMMIT");
    req.session={authenticated:true,role:"admin",userId:result.rows[0].id,userName:name};
    res.status(201).json({ok:true,role:"admin",name});
  } catch(e) {
    await client.query("ROLLBACK").catch(()=>{});
    if(e.code==="23505") return res.status(409).json({error:"That business email is already registered."});
    next(e);
  } finally { client.release(); }
});

app.post("/api/login", limitAuth, async (req, res, next) => {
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
  if (["/health", "/login", "/me", "/logout", "/setup", "/setup/status", "/integrations/google/callback"].includes(req.path)) return next();
  return requireAuth(req, res, next);
});

app.use("/api/leads/:id", async (req,res,next) => {
  if(req.session?.role!=="counsellor") return next();
  try {
    const allowed=await pool.query("SELECT 1 FROM leads WHERE id=$1 AND assigned_to=$2",[req.params.id,req.session.userId]);
    if(!allowed.rowCount) return res.status(404).json({error:"Enquiry not found."});
    next();
  } catch(e) { next(e); }
});

app.get("/api/dashboard", async (req, res, next) => {
  try {
    const scoped = req.session?.role === "counsellor";
    const scope = scoped ? " WHERE assigned_to = $1" : "";
    const params = scoped ? [req.session.userId] : [];
    const [totals, statuses, upcoming, recent] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE created_at >= date_trunc('month', NOW()))::int AS new_this_month,
        COUNT(*) FILTER (WHERE status NOT IN ('enrolled','lost'))::int AS active,
        COUNT(*) FILTER (WHERE next_follow_up IS NOT NULL AND next_follow_up <= NOW() AND status NOT IN ('enrolled','lost'))::int AS overdue
        FROM leads ${scope}`, params),
      pool.query(`SELECT status, COUNT(*)::int AS count FROM leads ${scope} GROUP BY status ORDER BY count DESC`, params),
      pool.query(`SELECT id, full_name, program, status, next_follow_up FROM leads
        ${scoped ? 'WHERE assigned_to = $1 AND' : 'WHERE'} next_follow_up IS NOT NULL AND status NOT IN ('enrolled','lost')
        ORDER BY next_follow_up ASC LIMIT 8`, params),
      pool.query(`SELECT id, full_name, status, created_at FROM leads ${scope} ORDER BY updated_at DESC LIMIT 6`, params)
    ]);
    res.json({ totals: totals.rows[0], statuses: statuses.rows, upcoming: upcoming.rows, recent: recent.rows });
  } catch (e) { next(e); }
});

app.get("/api/leads", async (req, res, next) => {
  try {
    const q = clean(req.query.q, 100);
    const status = clean(req.query.status, 40);
    const values = [], clauses = [];
    if (req.session?.role === "counsellor") { values.push(req.session.userId); clauses.push("assigned_to = $"+values.length); }
    if (q) { values.push(`%${q}%`); clauses.push("(full_name ILIKE $"+values.length+" OR email ILIKE $"+values.length+" OR phone ILIKE $"+values.length+" OR program ILIKE $"+values.length+")"); }
    if (status && status !== "all") { values.push(status); clauses.push("status = $"+values.length); }
    const where = clauses.length ? "WHERE "+clauses.join(" AND ") : "";
    const result = await pool.query(`SELECT * FROM leads ${where} ORDER BY
      CASE WHEN next_follow_up IS NOT NULL AND next_follow_up <= NOW() THEN 0 ELSE 1 END,
      updated_at DESC LIMIT 250`, values);
    res.json(result.rows.map(row => ({ ...row, score: scoreLead(row) })));
  } catch (e) { next(e); }
});

app.post("/api/leads", requireRole("admin","manager","counsellor"), async (req, res, next) => {
  try {
    const b = req.body || {};
    const name = clean(b.full_name, 120);
    if (!name) return res.status(400).json({ error: "Lead name is required." });
    const status=clean(b.status,40)||"new";
    if(!["new","contacted","qualified","follow-up","counselling","enrolled","lost"].includes(status)) return res.status(400).json({error:"Invalid enquiry stage."});
    if(b.assigned_to && (!Number.isInteger(Number(b.assigned_to)) || Number(b.assigned_to)<=0)) return res.status(400).json({error:"Invalid team assignment."});
    if(b.email && !/^\S+@\S+\.\S+$/.test(clean(b.email,160))) return res.status(400).json({error:"Enter a valid email address."});
    if(b.next_follow_up && !Number.isFinite(new Date(b.next_follow_up).getTime())) return res.status(400).json({error:"Invalid follow-up date."});
    const result = await pool.query(`INSERT INTO leads
      (full_name,email,phone,source,program,budget,status,notes,next_follow_up,assigned_to,email_opt_in,whatsapp_opt_in)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [name, clean(b.email,160), clean(b.phone,40), clean(b.source,80), clean(b.program,120),
       clean(b.budget,80), status, clean(b.notes,2000),
       b.next_follow_up || null, req.session.role==="counsellor" ? req.session.userId : (b.assigned_to ? Number(b.assigned_to) : null),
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
    if(req.session.role==="counsellor" && fields.includes("assigned_to")) return res.status(403).json({error:"Only managers can reassign enquiries."});
    if(fields.includes("status") && !["new","contacted","qualified","follow-up","counselling","enrolled","lost"].includes(req.body.status)) return res.status(400).json({error:"Invalid enquiry stage."});
    if(fields.includes("assigned_to") && req.body.assigned_to && (!Number.isInteger(Number(req.body.assigned_to)) || Number(req.body.assigned_to)<=0)) return res.status(400).json({error:"Invalid team assignment."});
    if(fields.includes("next_follow_up") && req.body.next_follow_up && !Number.isFinite(new Date(req.body.next_follow_up).getTime())) return res.status(400).json({error:"Invalid follow-up date."});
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

app.get("/api/counselling", async (req, res, next) => {
  try {
    const result = await pool.query(`SELECT c.*, l.full_name, l.email, l.phone, u.full_name AS counsellor_name
      FROM counselling_sessions c JOIN leads l ON l.id=c.lead_id
      LEFT JOIN team_users u ON u.id=c.counsellor_id
      WHERE c.starts_at >= NOW() - INTERVAL '30 days' AND (
        $1::boolean = FALSE OR c.counsellor_id=$2 OR l.assigned_to=$2
      ) ORDER BY c.starts_at ASC LIMIT 200`,[req.session.role==='counsellor',req.session.userId||null]);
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
    if(req.session.role==="counsellor") { const own=await pool.query("SELECT 1 FROM leads WHERE id=$1 AND assigned_to=$2",[leadId,req.session.userId]); if(!own.rowCount) return res.status(403).json({error:"You can only schedule counselling for enquiries assigned to you."}); }
    const result=await pool.query(`INSERT INTO counselling_sessions
      (lead_id,counsellor_id,title,starts_at,ends_at,meeting_url,notes)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [leadId,req.session.role==="counsellor"?req.session.userId:(b.counsellor_id?Number(b.counsellor_id):null),clean(b.title,180)||"Counselling session",starts.toISOString(),ends.toISOString(),clean(b.meeting_url,500),clean(b.notes,2000)]);
    await pool.query("UPDATE leads SET status='counselling', updated_at=NOW() WHERE id=$1",[leadId]);
    await pool.query("INSERT INTO activities(lead_id,action,details) VALUES($1,$2,$3)",[leadId,"Counselling scheduled",starts.toISOString()]);
    let session=result.rows[0], calendarWarning="";
    const connected=await pool.query("SELECT status FROM integration_connections WHERE provider='google_calendar'");
    if(connected.rows[0]?.status==="connected") {
      try {
        const lead=await pool.query("SELECT full_name FROM leads WHERE id=$1",[leadId]);
        const synced=await createGoogleCalendarEvent(session,lead.rows[0]);
        session={...session,calendar_event_id:synced.eventId,meeting_url:synced.meetingUrl||session.meeting_url};
      } catch(e) {
        calendarWarning=e.message;
        await pool.query("UPDATE integration_connections SET status='error',last_error=$1,updated_at=NOW() WHERE provider='google_calendar'",[String(e.message).slice(0,500)]);
      }
    }
    res.status(201).json({...session,calendar_warning:calendarWarning});
  } catch(e) { next(e); }
});

app.patch("/api/counselling/:id", requireRole("admin","manager","counsellor"), async (req,res,next) => {
  try {
    const status=clean(req.body?.status,20);
    if(!["scheduled","completed","cancelled","no_show"].includes(status)) return res.status(400).json({error:"Invalid appointment status."});
    if(req.session.role==="counsellor") { const own=await pool.query("SELECT 1 FROM counselling_sessions c JOIN leads l ON l.id=c.lead_id WHERE c.id=$1 AND (c.counsellor_id=$2 OR l.assigned_to=$2)",[req.params.id,req.session.userId]); if(!own.rowCount) return res.status(404).json({error:"Appointment not found."}); }
    const result=await pool.query("UPDATE counselling_sessions SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING *",[status,req.params.id]);
    if(!result.rowCount) return res.status(404).json({error:"Appointment not found."});
    res.json(result.rows[0]);
  } catch(e) { next(e); }
});

app.get("/api/team/options", requireRole("admin","manager"), async (_req,res,next) => {
  try { const result=await pool.query("SELECT id,full_name,role FROM team_users WHERE active=TRUE ORDER BY full_name"); res.json(result.rows); }
  catch(e) { next(e); }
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
    const lead=await pool.query("SELECT id,email,phone,email_opt_in,whatsapp_opt_in,assigned_to FROM leads WHERE id=$1",[leadId]);
    if(!lead.rowCount) return res.status(404).json({error:"Enquiry not found."});
    if(req.session.role==="counsellor" && String(lead.rows[0].assigned_to)!==String(req.session.userId)) return res.status(403).json({error:"You can only schedule follow-ups for enquiries assigned to you."});
    if(channel==="email" && (!lead.rows[0].email || !lead.rows[0].email_opt_in)) return res.status(409).json({error:"Email follow-up requires an email address and recorded email consent."});
    if(channel==="whatsapp" && (!lead.rows[0].phone || !lead.rows[0].whatsapp_opt_in)) return res.status(409).json({error:"WhatsApp follow-up requires a phone number and recorded WhatsApp consent."});
    const result=await pool.query("INSERT INTO followup_jobs(lead_id,channel,scheduled_at,message) VALUES($1,$2,$3,$4) RETURNING *",[leadId,channel,scheduled.toISOString(),message]);
    res.status(201).json(result.rows[0]);
  } catch(e) { next(e); }
});

app.get("/api/followup-jobs", requireRole("admin","manager","counsellor"), async (req,res,next) => {
  try {
    const result=await pool.query(`SELECT j.*,l.full_name,l.email,l.phone FROM followup_jobs j JOIN leads l ON l.id=j.lead_id ${req.session.role==="counsellor"?"WHERE l.assigned_to=$1":""} ORDER BY j.scheduled_at DESC LIMIT 250`,req.session.role==="counsellor"?[req.session.userId]:[]);
    res.json(result.rows);
  } catch(e) { next(e); }
});
app.patch("/api/followup-jobs/:id", requireRole("admin","manager","counsellor"), async (req,res,next) => {
  try {
    const status=clean(req.body?.status,20);
    if(!["pending","cancelled"].includes(status)) return res.status(400).json({error:"Only pending jobs can be cancelled or kept pending."});
    if(req.session.role==="counsellor") { const own=await pool.query("SELECT 1 FROM followup_jobs j JOIN leads l ON l.id=j.lead_id WHERE j.id=$1 AND l.assigned_to=$2",[req.params.id,req.session.userId]); if(!own.rowCount) return res.status(404).json({error:"Pending follow-up not found."}); }
    const result=await pool.query("UPDATE followup_jobs SET status=$1,updated_at=NOW() WHERE id=$2 AND status='pending' RETURNING *",[status,req.params.id]);
    if(!result.rowCount) return res.status(404).json({error:"Pending follow-up not found."});
    res.json(result.rows[0]);
  } catch(e) { next(e); }
});
app.get("/api/activities", requireRole("admin","manager"), async (_req,res,next) => {
  try { const result=await pool.query(`SELECT a.*,l.full_name FROM activities a JOIN leads l ON l.id=a.lead_id ORDER BY a.created_at DESC LIMIT 100`); res.json(result.rows); }
  catch(e) { next(e); }
});

app.get("/api/integrations/google/start", requireAdmin, async (req,res) => {
  if(!process.env.GOOGLE_CLIENT_ID||!process.env.GOOGLE_CLIENT_SECRET||!process.env.GOOGLE_REDIRECT_URI||!process.env.INTEGRATION_ENCRYPTION_KEY)
    return res.status(503).json({error:"Google OAuth settings are not configured by the deployment administrator."});
  const state=crypto.randomBytes(24).toString("hex");
  req.session.googleOAuthState=state;
  const params=new URLSearchParams({
    client_id:process.env.GOOGLE_CLIENT_ID,
    redirect_uri:process.env.GOOGLE_REDIRECT_URI,
    response_type:"code",
    scope:"https://www.googleapis.com/auth/calendar.events",
    access_type:"offline",
    prompt:"consent",
    state
  });
  res.redirect("https://accounts.google.com/o/oauth2/v2/auth?"+params.toString());
});
app.get("/api/integrations/google/callback", async (req,res,next) => {
  try {
    const expected=req.session?.googleOAuthState||"";
    const state=String(req.query.state||"");
    delete req.session.googleOAuthState;
    if(!expected||!state||expected!==state) return res.status(403).send("Google connection could not be verified. Return to FiguredOS and try again.");
    if(req.query.error) return res.redirect("/?calendar=denied");
    if(!req.query.code) return res.redirect("/?calendar=missing_code");
    const body=new URLSearchParams({code:String(req.query.code),client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,redirect_uri:process.env.GOOGLE_REDIRECT_URI,grant_type:"authorization_code"});
    const response=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body});
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error_description||"Google authorisation failed.");
    let previous={};
    const old=await pool.query("SELECT encrypted_payload FROM integration_credentials WHERE provider='google_calendar'");
    if(old.rowCount) previous=decryptIntegration(old.rows[0].encrypted_payload);
    if(!data.refresh_token&&!previous.refresh_token) throw new Error("Google did not return offline access. Reconnect and approve access again.");
    await saveGoogleTokens({access_token:data.access_token,refresh_token:data.refresh_token||previous.refresh_token,expires_at:Date.now()+Number(data.expires_in||3600)*1000,scope:data.scope||previous.scope||""});
    res.redirect("/?calendar=connected");
  } catch(e) {
    await pool.query("UPDATE integration_connections SET status='error',last_error=$1,updated_at=NOW() WHERE provider='google_calendar'",[String(e.message||"Connection failed").slice(0,500)]).catch(()=>{});
    res.redirect("/?calendar=error");
  }
});

app.get("/api/integrations", async (_req,res,next) => {
  try {
    const result=await pool.query("SELECT provider,status,account_label,connected_at,last_sync_at,last_error FROM integration_connections ORDER BY provider");
    res.json({connections:result.rows,configured:{
      email:!!(process.env.SMTP_HOST&&process.env.SMTP_USER&&process.env.SMTP_PASS),
      whatsapp:!!(process.env.WHATSAPP_TOKEN&&process.env.WHATSAPP_PHONE_NUMBER_ID),
      google_calendar:!!(process.env.GOOGLE_CLIENT_ID&&process.env.GOOGLE_CLIENT_SECRET&&process.env.GOOGLE_REDIRECT_URI&&process.env.INTEGRATION_ENCRYPTION_KEY)
    },automationEnabled:process.env.FOLLOWUP_AUTOMATION_ENABLED==="true"});
  } catch(e) { next(e); }
});


async function processDueFollowups() {
  if (process.env.FOLLOWUP_AUTOMATION_ENABLED !== "true") return;
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const picked=await client.query(`SELECT j.*,l.email,l.phone,l.email_opt_in,l.whatsapp_opt_in
      FROM followup_jobs j JOIN leads l ON l.id=j.lead_id
      WHERE j.status='pending' AND j.scheduled_at<=NOW()
      ORDER BY j.scheduled_at ASC LIMIT 10 FOR UPDATE OF j SKIP LOCKED`);
    for(const job of picked.rows) {
      let status="sent", error="", providerId="", recipient="";
      try {
        if(job.channel==="internal") {
          recipient="Workspace";
        } else if(job.channel==="email") {
          if(!job.email || !job.email_opt_in) throw new Error("Missing email or recorded consent.");
          if(!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) throw new Error("Email provider is not configured.");
          const transporter=nodemailer.createTransport({
            host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT||587),
            secure:process.env.SMTP_SECURE==="true",
            auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}
          });
          const info=await transporter.sendMail({from:process.env.SMTP_FROM||process.env.SMTP_USER,to:job.email,subject:process.env.FOLLOWUP_EMAIL_SUBJECT||"Following up on your enquiry",text:job.message});
          recipient=job.email;providerId=info.messageId||"";
        } else if(job.channel==="whatsapp") {
          if(!job.phone || !job.whatsapp_opt_in) throw new Error("Missing phone or recorded consent.");
          if(!process.env.WHATSAPP_TOKEN || !process.env.WHATSAPP_PHONE_NUMBER_ID) throw new Error("WhatsApp provider is not configured.");
          const version=process.env.WHATSAPP_API_VERSION||"v22.0";
          const response=await fetch(`https://graph.facebook.com/${version}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,{
            method:"POST",headers:{Authorization:"Bearer "+process.env.WHATSAPP_TOKEN,"Content-Type":"application/json"},
            body:JSON.stringify(process.env.WHATSAPP_TEMPLATE_NAME ? {messaging_product:"whatsapp",recipient_type:"individual",to:job.phone.replace(/[^0-9]/g,""),type:"template",template:{name:process.env.WHATSAPP_TEMPLATE_NAME,language:{code:process.env.WHATSAPP_TEMPLATE_LANGUAGE||"en"},components:[{type:"body",parameters:[{type:"text",text:job.message}]}]}} : {messaging_product:"whatsapp",recipient_type:"individual",to:job.phone.replace(/[^0-9]/g,""),type:"text",text:{preview_url:false,body:job.message}})
          });
          const data=await response.json().catch(()=>({}));
          if(!response.ok) throw new Error(data.error?.message||"WhatsApp delivery failed.");
          recipient=job.phone;providerId=data.messages?.[0]?.id||"";
        }
      } catch(e) { status="failed";error=String(e.message||"Delivery failed").slice(0,1000); }
      await client.query("UPDATE followup_jobs SET status=$1,provider_message_id=$2,error=$3,updated_at=NOW() WHERE id=$4",[status,providerId,error,job.id]);
      await client.query("INSERT INTO notification_log(lead_id,channel,recipient,subject,body,status,provider_message_id,error,sent_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $6='sent' THEN NOW() ELSE NULL END)",
        [job.lead_id,job.channel,recipient||job.email||job.phone||"Unavailable",job.channel==="email"?(process.env.FOLLOWUP_EMAIL_SUBJECT||"Following up on your enquiry"):"",job.message,status,providerId,error]);
    }
    await client.query("COMMIT");
  } catch(e) {
    await client.query("ROLLBACK").catch(()=>{});
    console.error("Follow-up worker error:",e.message);
  } finally { client.release(); }
}
setInterval(()=>processDueFollowups().catch(e=>console.error("Follow-up worker:",e.message)),30000);
app.use(express.static(path.join(__dirname, "public")));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

if (process.env.NODE_ENV === "production" && !process.env.SESSION_SECRET) {
  console.error("SESSION_SECRET must be configured in production.");
  process.exit(1);
}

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