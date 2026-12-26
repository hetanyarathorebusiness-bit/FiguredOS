CREATE TABLE IF NOT EXISTS leads (
  id BIGSERIAL PRIMARY KEY,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(160) DEFAULT '',
  phone VARCHAR(40) DEFAULT '',
  source VARCHAR(80) DEFAULT '',
  program VARCHAR(120) DEFAULT '',
  budget VARCHAR(80) DEFAULT '',
  status VARCHAR(40) NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','contacted','qualified','follow-up','counselling','enrolled','lost')),
  notes TEXT DEFAULT '',
  assigned_to BIGINT,
  email_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  whatsapp_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  next_follow_up TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Upgrade existing deployments safely as well as creating fresh workspaces.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_to BIGINT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS email_opt_in BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS leads_status_idx ON leads(status);
CREATE INDEX IF NOT EXISTS leads_followup_idx ON leads(next_follow_up);
CREATE INDEX IF NOT EXISTS leads_updated_idx ON leads(updated_at DESC);
CREATE INDEX IF NOT EXISTS leads_assigned_idx ON leads(assigned_to);

CREATE TABLE IF NOT EXISTS activities (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  action VARCHAR(100) NOT NULL,
  details TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS activities_lead_idx ON activities(lead_id, created_at DESC);

-- Workspace team identities. Passwords are stored as salted scrypt hashes by the application.
CREATE TABLE IF NOT EXISTS team_users (
  id BIGSERIAL PRIMARY KEY,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(160) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'counsellor' CHECK (role IN ('admin','manager','counsellor')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $$ BEGIN
  ALTER TABLE leads ADD CONSTRAINT leads_assigned_to_fk
    FOREIGN KEY (assigned_to) REFERENCES team_users(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Counselling appointments can be created internally before Calendar OAuth is connected.
CREATE TABLE IF NOT EXISTS counselling_sessions (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  counsellor_id BIGINT REFERENCES team_users(id) ON DELETE SET NULL,
  title VARCHAR(180) NOT NULL DEFAULT 'Counselling session',
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  meeting_url TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled','completed','cancelled','no_show')),
  calendar_event_id TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS counselling_starts_idx ON counselling_sessions(starts_at);
CREATE INDEX IF NOT EXISTS counselling_lead_idx ON counselling_sessions(lead_id);

-- Durable follow-up queue. External delivery requires configured provider credentials.
CREATE TABLE IF NOT EXISTS followup_jobs (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  channel VARCHAR(20) NOT NULL CHECK (channel IN ('email','whatsapp','internal')),
  scheduled_at TIMESTAMPTZ NOT NULL,
  message TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sent','failed','cancelled')),
  provider_message_id TEXT DEFAULT '',
  error TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS followup_jobs_due_idx ON followup_jobs(status, scheduled_at);

CREATE TABLE IF NOT EXISTS integration_connections (
  id BIGSERIAL PRIMARY KEY,
  provider VARCHAR(30) NOT NULL UNIQUE
    CHECK (provider IN ('google_calendar','email','whatsapp','zoho')),
  status VARCHAR(20) NOT NULL DEFAULT 'not_connected'
    CHECK (status IN ('not_connected','connected','needs_reauth','error')),
  account_label TEXT DEFAULT '',
  external_account_id TEXT DEFAULT '',
  connected_at TIMESTAMPTZ,
  last_sync_at TIMESTAMPTZ,
  last_error TEXT DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- OAuth tokens are encrypted by the application before storage.
INSERT INTO integration_connections(provider,status)
VALUES ('email','not_connected'),('whatsapp','not_connected'),('google_calendar','not_connected'),('zoho','not_connected')
ON CONFLICT(provider) DO NOTHING;

CREATE TABLE IF NOT EXISTS integration_credentials (
  provider VARCHAR(30) PRIMARY KEY CHECK (provider IN ('google_calendar')),
  encrypted_payload TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_settings (
  id BIGSERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notification_log (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT REFERENCES leads(id) ON DELETE SET NULL,
  channel VARCHAR(20) NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT DEFAULT '',
  body TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'queued',
  provider_message_id TEXT DEFAULT '',
  error TEXT DEFAULT '',
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS notification_log_created_idx ON notification_log(created_at DESC);

INSERT INTO automation_settings(name, enabled, config)
VALUES
  ('email_followups', FALSE, '{"provider":"smtp","mode":"scheduled"}'::jsonb),
  ('whatsapp_followups', FALSE, '{"provider":"whatsapp_cloud_api","mode":"scheduled"}'::jsonb),
  ('calendar_sync', FALSE, '{"provider":"google_calendar"}'::jsonb)
ON CONFLICT (name) DO NOTHING;
