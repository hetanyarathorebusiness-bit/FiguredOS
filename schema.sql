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
  next_follow_up TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS leads_status_idx ON leads(status);
CREATE INDEX IF NOT EXISTS leads_followup_idx ON leads(next_follow_up);
CREATE INDEX IF NOT EXISTS leads_updated_idx ON leads(updated_at DESC);

CREATE TABLE IF NOT EXISTS activities (
  id BIGSERIAL PRIMARY KEY,
  lead_id BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  action VARCHAR(100) NOT NULL,
  details TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS activities_lead_idx ON activities(lead_id, created_at DESC);

-- Additive workflow extensions for counselling coordination and team assignment.
ALTER TABLE leads ADD COLUMN IF NOT EXISTS assigned_to VARCHAR(120) DEFAULT '';
ALTER TABLE leads ADD COLUMN IF NOT EXISTS counselling_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS counselling_mode VARCHAR(40) DEFAULT '';
ALTER TABLE leads ADD COLUMN IF NOT EXISTS counselling_notes TEXT DEFAULT '';
CREATE INDEX IF NOT EXISTS leads_counselling_idx ON leads(counselling_at);
CREATE INDEX IF NOT EXISTS leads_assigned_idx ON leads(assigned_to);


-- Idempotency ledger for inbound channel integrations.
CREATE TABLE IF NOT EXISTS integration_events (
  id BIGSERIAL PRIMARY KEY,
  source VARCHAR(40) NOT NULL,
  external_id VARCHAR(160) NOT NULL,
  lead_id BIGINT REFERENCES leads(id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(source, external_id)
);
CREATE INDEX IF NOT EXISTS integration_events_received_idx ON integration_events(received_at DESC);


-- Zoho CRM OAuth connection and per-lead sync mapping. Tokens are encrypted by the app.
CREATE TABLE IF NOT EXISTS zoho_connections (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  access_token_enc TEXT,
  refresh_token_enc TEXT NOT NULL,
  api_domain TEXT NOT NULL DEFAULT 'https://www.zohoapis.in',
  expires_at TIMESTAMPTZ,
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_sync_at TIMESTAMPTZ,
  org_name VARCHAR(200),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS zoho_lead_sync (
  lead_id BIGINT PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
  zoho_record_id VARCHAR(80) NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
