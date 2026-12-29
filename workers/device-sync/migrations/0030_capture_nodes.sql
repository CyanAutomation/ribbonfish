CREATE TABLE capture_node_enrollment_requests (
  request_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  software_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_at INTEGER,
  actor_id TEXT,
  decision_id TEXT,
  CHECK (expires_at > created_at)
);
CREATE UNIQUE INDEX capture_node_enrollment_pending_node_idx
  ON capture_node_enrollment_requests(node_id) WHERE status = 'pending';
CREATE INDEX capture_node_enrollment_pending_idx
  ON capture_node_enrollment_requests(status, expires_at, created_at);

CREATE TABLE capture_nodes (
  node_id TEXT PRIMARY KEY,
  role TEXT NOT NULL DEFAULT 'capture_node' CHECK (role = 'capture_node'),
  public_key TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved', 'paused', 'revoked')),
  capabilities_json TEXT NOT NULL DEFAULT '["capture_claim","capture_publish"]' CHECK (json_valid(capabilities_json)),
  software_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  approved_at INTEGER NOT NULL,
  approved_by TEXT NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT,
  last_heartbeat_at INTEGER,
  available INTEGER NOT NULL DEFAULT 0 CHECK (available IN (0, 1)),
  active_job_id TEXT,
  CHECK ((status = 'revoked' AND available = 0) OR status != 'revoked'),
  CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
CREATE INDEX capture_nodes_status_heartbeat_idx ON capture_nodes(status, available, last_heartbeat_at);

CREATE TABLE capture_node_request_nonces (
  node_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (node_id, nonce),
  CHECK (expires_at > created_at)
);
CREATE INDEX capture_node_request_nonces_expiry_idx ON capture_node_request_nonces(expires_at);

ALTER TABLE capture_targets
  ADD COLUMN capture_provider TEXT NOT NULL DEFAULT 'cloudflare'
  CHECK (capture_provider IN ('cloudflare', 'capture_node'));
ALTER TABLE capture_targets
  ADD COLUMN capture_node_id TEXT REFERENCES capture_nodes(node_id);
ALTER TABLE capture_history
  ADD COLUMN capture_provider TEXT NOT NULL DEFAULT 'cloudflare'
  CHECK (capture_provider IN ('cloudflare', 'capture_node'));
ALTER TABLE capture_history
  ADD COLUMN capture_node_id TEXT REFERENCES capture_nodes(node_id);
ALTER TABLE capture_history
  ADD COLUMN provider_elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (provider_elapsed_ms >= 0);
ALTER TABLE capture_history
  ADD COLUMN provider_elapsed_source TEXT NOT NULL DEFAULT 'unknown'
  CHECK (provider_elapsed_source IN ('unknown', 'capture_node'));

CREATE TRIGGER capture_targets_provider_insert_guard
BEFORE INSERT ON capture_targets
WHEN (NEW.capture_provider = 'cloudflare' AND NEW.capture_node_id IS NOT NULL)
  OR (NEW.capture_provider = 'capture_node' AND (NEW.capture_type != 'browser-screenshot' OR NEW.capture_node_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM capture_nodes WHERE node_id = NEW.capture_node_id AND status = 'approved')))
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider assignment');
END;

CREATE TRIGGER capture_targets_provider_update_guard
BEFORE UPDATE OF capture_provider, capture_node_id, capture_type ON capture_targets
WHEN (NEW.capture_provider = 'cloudflare' AND NEW.capture_node_id IS NOT NULL)
  OR (NEW.capture_provider = 'capture_node' AND (NEW.capture_type != 'browser-screenshot' OR NEW.capture_node_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM capture_nodes WHERE node_id = NEW.capture_node_id AND status = 'approved')))
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider assignment');
END;

CREATE TRIGGER capture_history_provider_insert_guard
BEFORE INSERT ON capture_history
WHEN (NEW.capture_provider = 'cloudflare' AND (NEW.capture_node_id IS NOT NULL OR NEW.provider_elapsed_ms != 0 OR
      NEW.provider_elapsed_source != 'unknown'))
  OR (NEW.capture_provider = 'capture_node' AND NEW.capture_node_id IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider history');
END;

CREATE TRIGGER capture_history_provider_update_guard
BEFORE UPDATE OF capture_provider, capture_node_id, provider_elapsed_ms, provider_elapsed_source ON capture_history
WHEN (NEW.capture_provider = 'cloudflare' AND (NEW.capture_node_id IS NOT NULL OR NEW.provider_elapsed_ms != 0 OR
      NEW.provider_elapsed_source != 'unknown'))
  OR (NEW.capture_provider = 'capture_node' AND NEW.capture_node_id IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider history');
END;

CREATE TABLE capture_node_job_leases (
  job_id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  status TEXT NOT NULL CHECK (status IN ('leased', 'completed', 'failed', 'expired')),
  assigned_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  finished_at INTEGER,
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN (
    'browser_launch_failed', 'navigation_failed', 'selector_timeout', 'capture_timeout', 'egress_denied', 'payload_invalid', 'internal_error'
  )),
  FOREIGN KEY (job_id) REFERENCES capture_jobs(job_id),
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id),
  FOREIGN KEY (node_id) REFERENCES capture_nodes(node_id),
  CHECK ((status IN ('leased', 'expired') AND finished_at IS NULL) OR (status IN ('completed', 'failed') AND finished_at IS NOT NULL))
);
CREATE INDEX capture_node_job_leases_node_status_idx ON capture_node_job_leases(node_id, status, lease_until);
CREATE INDEX capture_node_job_leases_capture_idx ON capture_node_job_leases(capture_id, assigned_at DESC);

CREATE TABLE capture_execution_slot (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  owner_type TEXT CHECK (owner_type IS NULL OR owner_type IN ('cloudflare', 'capture_node')),
  owner_id TEXT,
  lease_until INTEGER,
  CHECK ((owner_type IS NULL AND owner_id IS NULL AND lease_until IS NULL) OR
         (owner_type IS NOT NULL AND owner_id IS NOT NULL AND lease_until IS NOT NULL))
);
INSERT INTO capture_execution_slot (singleton, generation, owner_type, owner_id, lease_until) VALUES (1, 0, NULL, NULL, NULL);
