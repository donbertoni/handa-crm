CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  role TEXT NOT NULL
    ,
  email TEXT,
  password_hash TEXT,
  active INTEGER NOT NULL DEFAULT 0,
  must_change INTEGER NOT NULL DEFAULT 1,
  locale TEXT CHECK(locale IN ('pt-BR', 'es', 'en')),
  market TEXT);

CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK(id = 1),
  rate INTEGER NOT NULL
    ,
  handa_fee_pct INTEGER NOT NULL DEFAULT 2000,
  handa_supplied_pct INTEGER NOT NULL DEFAULT 800,
  enabled_markets TEXT,
  sdr_followup_days INTEGER NOT NULL DEFAULT 4,
  latam_rates TEXT);

CREATE TABLE leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  artist TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  country TEXT NOT NULL,
  genre TEXT NOT NULL,
  distributor TEXT NOT NULL,
  publisher TEXT NOT NULL,
  links TEXT NOT NULL,
  tracks INTEGER,
  estimate INTEGER,
  source TEXT NOT NULL,
  rep INTEGER NOT NULL REFERENCES users(id),
  notes TEXT NOT NULL,
  stage TEXT NOT NULL,
  created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ,
  artist_agent TEXT,
  ipi TEXT NOT NULL DEFAULT '',
  society TEXT NOT NULL DEFAULT '',
  workflow_stage TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  next_contact TEXT,
  contact_note TEXT NOT NULL DEFAULT '',
  commission_rep INTEGER REFERENCES users(id),
  commission_role TEXT,
  tier TEXT CHECK (tier IN ('A', 'B')),
  spreadsheet_rank TEXT,
  signing_status TEXT,
  signing_requested_at TEXT,
  signed_at TEXT,
  approved_by INTEGER REFERENCES users(id),
  signing_reason TEXT,
  origin TEXT NOT NULL DEFAULT 'handa' CHECK(origin IN ('handa', 'partner')),
  segment TEXT NOT NULL DEFAULT 'b2c' CHECK (segment IN ('b2c', 'b2b')),
  business_type TEXT CHECK (business_type IN ('label', 'distributor', 'catalog_owner', 'music_fund')),
  roster_size INTEGER,
  distribution_markets INTEGER,
  catalog_release_count INTEGER,
  publisher_work_count INTEGER,
  publisher_profile TEXT CHECK (publisher_profile IN ('publisher', 'independent_publisher')),
  global_subpublishing TEXT CHECK (global_subpublishing IN ('none', 'active')),
  deal_fee_pct INTEGER,
  deal_partner_pct INTEGER,
  split_approved_by BIGINT REFERENCES users(id),
  split_approved_at TEXT,
  handa_route TEXT CHECK(handa_route IN ('direct', 'handoff')),
  instagram_url TEXT,
  tiktok_url TEXT,
  youtube_url TEXT,
  spotify_url TEXT,
  x_url TEXT,
  facebook_url TEXT,
  linkedin_url TEXT,
  website_url TEXT,
  youtube_views INTEGER,
  spotify_monthly_listeners INTEGER,
  us_listeners INTEGER,
  us_share_bps INTEGER,
  us_audience TEXT,
  us_potential TEXT,
  enrichment_sources TEXT,
  catalog_start_year INTEGER,
  publishing_ownership TEXT,
  audience_growth TEXT,
  icp_score INTEGER,
  icp_reasons TEXT,
  icp_model TEXT,
  icp_version INTEGER,
  icp_scored_at TEXT,
  icp_pending_revision TEXT,
  icp_evidence TEXT,
  icp_formula_version INTEGER,
  icp_snapshot TEXT,
  verification_owners TEXT);

CREATE TABLE activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  author INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ,
  event TEXT,
  from_stage TEXT,
  to_stage TEXT,
  partner_id INTEGER,
  requested_at TEXT);

CREATE TABLE recoveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead INTEGER NOT NULL REFERENCES leads(id) ON DELETE RESTRICT,
  rep INTEGER NOT NULL REFERENCES users(id),
  amount INTEGER NOT NULL,
  recovered TEXT,
  due TEXT,
  status TEXT NOT NULL,
  rate INTEGER NOT NULL
    ,
  paid_on TEXT,
  payment_reference TEXT,
  created TEXT,
  fee_pct INTEGER,
  latam_split TEXT);

CREATE TABLE icp_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
  base_version INTEGER NOT NULL,
  weights TEXT NOT NULL,
  rationale TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by INTEGER NOT NULL REFERENCES users(id),
  requested_at TEXT NOT NULL,
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT
    );

CREATE TABLE document_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('partner_agreement','playbook','artist_contract_template')),
  label TEXT NOT NULL,
  pdf TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  activated_at TEXT,
  created_by BIGINT REFERENCES users(id), UNIQUE(kind, sha256)
  );

CREATE TABLE onboarding_invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by BIGINT NOT NULL REFERENCES users(id),
  revoked_at TEXT,
  used_at TEXT,
  gov_hash TEXT,
  gov_agreement BIGINT REFERENCES document_versions(id),
  gov_details_hash TEXT,
  gov_pdf TEXT
  );

CREATE TABLE onboarding_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
  invite BIGINT NOT NULL UNIQUE REFERENCES onboarding_invites(id),
  agreement BIGINT NOT NULL REFERENCES document_versions(id),
  playbook BIGINT NOT NULL REFERENCES document_versions(id),
  name TEXT NOT NULL,
  cpf TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL,
  method TEXT NOT NULL,
  pdf TEXT NOT NULL,
  pdf_hash TEXT NOT NULL,
  receipt TEXT NOT NULL,
  signature TEXT,
  submitted_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  reviewed_at TEXT,
  reviewed_by BIGINT REFERENCES users(id),
  account BIGINT REFERENCES users(id)
  );

CREATE TABLE prospect_evaluations (
  id TEXT PRIMARY KEY,
  owner BIGINT NOT NULL REFERENCES users(id),
  snapshot TEXT NOT NULL
);

CREATE TABLE bdr_candidates (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  country TEXT NOT NULL,
  payload TEXT NOT NULL,
  evaluation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  decision_reason TEXT,
  decided_by BIGINT REFERENCES users(id),
  lead BIGINT,
  model TEXT,
  created TEXT NOT NULL
);

CREATE TABLE gemini_quota (
  bucket TEXT PRIMARY KEY,
  state TEXT NOT NULL
);

CREATE TABLE gemini_deferred_scores (
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  next_attempt BIGINT NOT NULL,
  PRIMARY KEY (kind, target)
);

CREATE TABLE agent_sources (
  source TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  budget INTEGER NOT NULL,
  day TEXT,
  used INTEGER NOT NULL DEFAULT 0
,
  chat_used INTEGER NOT NULL DEFAULT 0,
  discovery_used INTEGER NOT NULL DEFAULT 0);

CREATE TABLE verification_jobs (
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL,
  next_at TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  last_run TEXT,
  claim TEXT,
  PRIMARY KEY (kind, target, source)
);

CREATE INDEX verification_due ON verification_jobs (source, next_at);

CREATE TABLE verification_evidence (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  url TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  method TEXT NOT NULL
);

CREATE TABLE artist_research_runs (
  lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  query_key TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  items TEXT,
  applied INTEGER NOT NULL DEFAULT 0,
  next_attempt BIGINT,
  PRIMARY KEY (lead, query_key, source)
);

CREATE INDEX verification_target ON verification_evidence (kind, target, verified_at);

CREATE INDEX verification_musicbrainz_rights ON verification_evidence (kind, target)
  WHERE source = 'musicbrainz' AND field = 'musicbrainz_rights';

CREATE TABLE bdr_chats (
  owner BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  transcript TEXT NOT NULL
,
  quota_day TEXT,
  quota_used INTEGER NOT NULL DEFAULT 0);

CREATE TABLE bdr_discovery_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  daily_cap INTEGER NOT NULL
);

CREATE TABLE agent_daily_goals (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bdr_target INTEGER NOT NULL,
  sdr_target INTEGER NOT NULL
);

CREATE TABLE bdr_discovery_runs (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  country TEXT NOT NULL,
  started TEXT NOT NULL,
  finished TEXT,
  status TEXT NOT NULL,
  found INTEGER NOT NULL DEFAULT 0,
  duplicate INTEGER NOT NULL DEFAULT 0,
  below_threshold INTEGER NOT NULL DEFAULT 0,
  queued INTEGER NOT NULL DEFAULT 0,
  issues INTEGER NOT NULL DEFAULT 0,
  explanation_pending INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (day, country)
);

CREATE TABLE bdr_discovery_pending (
  country TEXT NOT NULL,
  identity TEXT NOT NULL,
  payload TEXT NOT NULL,
  evidence TEXT NOT NULL,
  created TEXT NOT NULL,
  next_attempt BIGINT,
  PRIMARY KEY (country, identity)
);

CREATE TABLE sdr_drafts (
  id TEXT PRIMARY KEY,
  lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  parent TEXT REFERENCES sdr_drafts(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  language TEXT NOT NULL,
  classification TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  model TEXT,
  instruction_version INTEGER NOT NULL,
  channel TEXT,
  destination TEXT,
  created_at TEXT NOT NULL,
  created_by BIGINT REFERENCES users(id),
  sent_at TEXT,
  sent_by BIGINT REFERENCES users(id),
  artist_agent_recipient TEXT, UNIQUE (parent, kind)
);

CREATE INDEX sdr_drafts_lead ON sdr_drafts(lead, created_at);

CREATE TABLE sdr_events (
  id TEXT PRIMARY KEY,
  draft TEXT NOT NULL REFERENCES sdr_drafts(id) ON DELETE CASCADE,
  actor BIGINT REFERENCES users(id),
  event TEXT NOT NULL,
  at TEXT NOT NULL,
  details TEXT
);

CREATE TABLE sdr_contacts (
  id TEXT PRIMARY KEY,
  lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  source_url TEXT NOT NULL,
  listed_at TEXT NOT NULL,
  confirmed_by BIGINT REFERENCES users(id),
  confirmed_at TEXT, UNIQUE (lead, kind, value)
);

CREATE TABLE sdr_contact_checks (
  lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  day TEXT NOT NULL, PRIMARY KEY (lead, day)
);

CREATE TABLE agent_instructions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  version INTEGER NOT NULL,
  instruction TEXT NOT NULL,
  created TEXT NOT NULL,
  author BIGINT NOT NULL REFERENCES users(id), UNIQUE(agent, version)
);

CREATE TABLE fireflies_config (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  ciphertext TEXT,
  delete_after INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE meetings (
  id TEXT PRIMARY KEY,
  lead BIGINT NOT NULL REFERENCES leads(id) ON DELETE RESTRICT,
  author BIGINT NOT NULL REFERENCES users(id),
  transcript TEXT NOT NULL,
  analysis TEXT NOT NULL,
  playbook BIGINT NOT NULL REFERENCES document_versions(id),
  instruction_version INTEGER NOT NULL,
  created TEXT NOT NULL,
  source TEXT NOT NULL,
  external_id TEXT UNIQUE,
  delete_state TEXT,
  next_attempt TEXT
);

CREATE TABLE meeting_delete_attempts (
  id TEXT PRIMARY KEY,
  meeting TEXT NOT NULL REFERENCES meetings(id),
  at TEXT NOT NULL,
  state TEXT NOT NULL
);

CREATE TABLE strategy_ideas (
    id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  country TEXT NOT NULL,
  body TEXT NOT NULL,
  submitted_by BIGINT NOT NULL REFERENCES users(id),
  submitted_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted', 'approved', 'rejected')),
  decided_by BIGINT REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT
  ,
  submitted_role TEXT,
  latam_by BIGINT REFERENCES users(id),
  latam_at TEXT,
  latam_note TEXT,
  decided_role TEXT);

CREATE TABLE content_translations (
    content_hash TEXT NOT NULL,
  locale TEXT NOT NULL,
  translated TEXT,
    PRIMARY KEY (content_hash, locale)
  );

CREATE UNIQUE INDEX users_email_unique ON users(email);

CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
    );

CREATE INDEX sessions_user ON sessions(user_id);

CREATE TRIGGER leads_legacy_stage_changed
    AFTER UPDATE OF stage ON leads
    WHEN NEW.stage IS NOT OLD.stage AND NEW.workflow_stage IS OLD.workflow_stage
    BEGIN
      UPDATE leads SET workflow_stage = NULL WHERE id = NEW.id;
    END;

CREATE TABLE imports (name TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS document_chunks (
  ref_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (ref_id, chunk_index)
);

CREATE TABLE document_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  subject_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  actor INTEGER REFERENCES users(id),
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TRIGGER document_audit_version_insert AFTER INSERT ON document_versions BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor, at)
  VALUES ('version', NEW.id, 'uploaded', NEW.created_by, NEW.created_at);
END;

CREATE TRIGGER document_audit_invite_insert AFTER INSERT ON onboarding_invites BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor, at)
  VALUES ('invite', NEW.id, 'created', NEW.created_by, NEW.created_at);
END;

CREATE TRIGGER document_audit_submission_insert AFTER INSERT ON onboarding_submissions BEGIN
  INSERT INTO document_audit (subject, subject_id, event, at)
  VALUES ('submission', NEW.id, 'submitted', NEW.submitted_at);
END;

CREATE TRIGGER document_audit_invite_used AFTER UPDATE OF used_at ON onboarding_invites
WHEN NEW.used_at IS NOT NULL AND OLD.used_at IS NULL BEGIN
  INSERT INTO document_audit (subject, subject_id, event, at) VALUES ('invite', NEW.id, 'used', NEW.used_at);
END;

CREATE TRIGGER document_audit_invite_prepared AFTER UPDATE OF gov_pdf ON onboarding_invites
WHEN NEW.gov_pdf IS NOT NULL BEGIN
  INSERT INTO document_audit (subject, subject_id, event) VALUES ('invite', NEW.id, 'prepared');
END;

CREATE TRIGGER document_audit_submission_review AFTER UPDATE OF status ON onboarding_submissions
WHEN NEW.status IS NOT OLD.status BEGIN
  INSERT INTO document_audit (subject, subject_id, event, actor, at)
  VALUES ('submission', NEW.id, NEW.status, NEW.reviewed_by, NEW.reviewed_at);
END;

INSERT OR IGNORE INTO settings (id, rate) VALUES (1, 1000);
INSERT OR IGNORE INTO users (id, name, role) VALUES (1, 'João Bertoni', 'admin');
