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