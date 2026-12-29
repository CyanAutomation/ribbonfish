CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  token_hash TEXT,
  public_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  CHECK ((token_hash IS NOT NULL AND public_key IS NULL) OR (token_hash IS NULL AND public_key IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS device_health_latest (
  device_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  reported_state TEXT NOT NULL CHECK (reported_state IN ('starting', 'ready', 'degraded', 'startup_failed', 'stopping')),
  health_status TEXT NOT NULL CHECK (health_status IN ('unknown', 'starting', 'healthy', 'degraded', 'stale', 'offline', 'stopping')),
  health_key TEXT NOT NULL,
  agent_version TEXT NOT NULL,
  sync_status TEXT NOT NULL CHECK (sync_status IN ('unknown', 'ok', 'failed')),
  applied_playlist_id TEXT,
  applied_revision TEXT,
  report_json TEXT NOT NULL,
  FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS device_health_samples (
  device_id TEXT NOT NULL,
  bucket_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  PRIMARY KEY (device_id, bucket_at),
  FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS device_health_samples_time_idx ON device_health_samples(device_id, received_at DESC);
CREATE TABLE IF NOT EXISTS device_health_events (
  event_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('device.first_report', 'device.agent_restarted', 'device.health_changed')),
  reported_state TEXT NOT NULL CHECK (reported_state IN ('starting', 'ready', 'degraded', 'startup_failed', 'stopping')),
  error_code TEXT,
  metadata_json TEXT NOT NULL,
  FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS device_health_events_time_idx ON device_health_events(device_id, received_at DESC);

CREATE TABLE IF NOT EXISTS enrollments (
  code_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  claim_id TEXT
);

CREATE INDEX IF NOT EXISTS devices_enabled_idx ON devices(enabled);
CREATE UNIQUE INDEX IF NOT EXISTS devices_public_key_idx ON devices(public_key) WHERE public_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS enrollment_requests (
  request_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_at INTEGER,
  actor_id TEXT,
  decision_id TEXT
);

CREATE INDEX IF NOT EXISTS enrollment_requests_pending_idx ON enrollment_requests(status, expires_at, created_at);

CREATE TABLE IF NOT EXISTS playlists (
  playlist_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  rotation_interval TEXT NOT NULL CHECK (rotation_interval IN ('30s', '60s', '90s', '120s', '5m')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, revision)
);

CREATE TABLE IF NOT EXISTS playlist_readiness_assessments (
  assessment_id TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  assessed_at INTEGER NOT NULL,
  deterministic_status TEXT NOT NULL CHECK (deterministic_status IN ('ready', 'review', 'blocked')),
  decision_json TEXT NOT NULL,
  model TEXT,
  FOREIGN KEY (playlist_id, revision) REFERENCES playlists(playlist_id, revision) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS playlist_readiness_assessments_latest_idx
  ON playlist_readiness_assessments(playlist_id, revision, assessed_at DESC);

CREATE TABLE IF NOT EXISTS jev_assessment_attempts (
  attempt_id TEXT PRIMARY KEY,
  assessment_type TEXT NOT NULL CHECK (assessment_type IN ('capture_on_demand', 'playlist_readiness')),
  attempted_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  model TEXT,
  error_status INTEGER CHECK (error_status IS NULL OR error_status BETWEEN 400 AND 599),
  CHECK ((outcome = 'succeeded' AND error_status IS NULL) OR outcome = 'failed')
);
CREATE INDEX IF NOT EXISTS jev_assessment_attempts_type_time_idx
  ON jev_assessment_attempts(assessment_type, attempted_at DESC);

CREATE TABLE IF NOT EXISTS playlist_assets (
  playlist_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  position INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, revision, position)
);

CREATE INDEX IF NOT EXISTS playlist_assets_digest_idx ON playlist_assets(sha256);

CREATE TABLE IF NOT EXISTS active_playlist (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  playlist_id TEXT NOT NULL,
  revision TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  event_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL DEFAULT 'anonymous',
  event_type TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  metadata_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS audit_events_occurred_at_idx ON audit_events(occurred_at DESC);

CREATE TABLE IF NOT EXISTS capture_targets (
  capture_id TEXT PRIMARY KEY,
  variant_key TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  capture_interval_seconds INTEGER NOT NULL CHECK (capture_interval_seconds IN (60, 300, 900, 1800, 3600, 10800, 21600, 43200, 86400)),
  viewport_width INTEGER NOT NULL CHECK (viewport_width >= 320 AND viewport_width <= 3840),
  viewport_height INTEGER NOT NULL CHECK (viewport_height >= 240 AND viewport_height <= 2160),
  placeholder_sha256 TEXT NOT NULL,
  placeholder_size INTEGER NOT NULL CHECK (placeholder_size > 0),
  current_sha256 TEXT,
  current_size INTEGER,
  created_at INTEGER NOT NULL,
  next_due_at INTEGER NOT NULL,
  last_attempt_at INTEGER,
  last_success_at INTEGER,
  validator_etag TEXT,
  validator_last_modified TEXT,
  wait_for_selector TEXT,
  name TEXT,
  last_error TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0,
  schedule_reviewed_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  capture_type TEXT NOT NULL DEFAULT 'browser-screenshot' CHECK (capture_type IN ('browser-screenshot', 'api-dashboard')),
  capture_provider TEXT NOT NULL DEFAULT 'cloudflare' CHECK (capture_provider IN ('cloudflare', 'capture_node')),
  capture_node_id TEXT REFERENCES capture_nodes(node_id),
  capture_provider_scope TEXT NOT NULL DEFAULT 'cloudflare-browser-run/v1' CHECK (length(capture_provider_scope) BETWEEN 1 AND 128),
  api_sources_json TEXT,
  api_status_json TEXT,
  api_content_hash TEXT,
  api_last_fetch_at INTEGER,
  api_last_image_at INTEGER,
  CHECK ((current_sha256 IS NULL AND current_size IS NULL) OR (current_sha256 IS NOT NULL AND current_size > 0))
);
CREATE INDEX IF NOT EXISTS capture_targets_due_idx ON capture_targets(enabled, next_due_at);
CREATE TABLE IF NOT EXISTS playlist_capture_items (
  playlist_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  position INTEGER NOT NULL,
  capture_id TEXT NOT NULL,
  PRIMARY KEY (playlist_id, revision, position),
  FOREIGN KEY (playlist_id, revision) REFERENCES playlists(playlist_id, revision),
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id)
);
CREATE INDEX IF NOT EXISTS playlist_capture_items_target_idx ON playlist_capture_items(capture_id);
CREATE TABLE IF NOT EXISTS capture_jobs (
  job_id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'deferred')),
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_cycle_attempts INTEGER NOT NULL DEFAULT 0 CHECK (retry_cycle_attempts >= 0),
  recovery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (recovery_attempts >= 0),
  retry_after_at INTEGER,
  queue_dispatch_attempts INTEGER NOT NULL DEFAULT 0 CHECK (queue_dispatch_attempts >= 0),
  queue_dispatch_after_at INTEGER,
  queue_dispatch_lease_until INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  lease_until INTEGER,
  execution_generation INTEGER NOT NULL DEFAULT 0 CHECK (execution_generation >= 0),
  error TEXT,
  api_fetch_ms INTEGER NOT NULL DEFAULT 0 CHECK (api_fetch_ms >= 0),
  api_render_ms INTEGER NOT NULL DEFAULT 0 CHECK (api_render_ms >= 0),
  api_asset_reused INTEGER NOT NULL DEFAULT 0 CHECK (api_asset_reused IN (0, 1)),
  api_total_ms INTEGER NOT NULL DEFAULT 0 CHECK (api_total_ms >= 0),
  api_request_count INTEGER NOT NULL DEFAULT 0 CHECK (api_request_count >= 0),
  api_not_modified_count INTEGER NOT NULL DEFAULT 0 CHECK (api_not_modified_count >= 0),
  api_cache_hit_count INTEGER NOT NULL DEFAULT 0 CHECK (api_cache_hit_count >= 0),
  api_host_request_stats_json TEXT NOT NULL DEFAULT '[]',
  api_failed_request_count INTEGER NOT NULL DEFAULT 0 CHECK (api_failed_request_count >= 0),
  api_response_bytes INTEGER NOT NULL DEFAULT 0 CHECK (api_response_bytes >= 0),
  api_source_count INTEGER NOT NULL DEFAULT 0 CHECK (api_source_count >= 0),
  api_unavailable_source_count INTEGER NOT NULL DEFAULT 0 CHECK (api_unavailable_source_count >= 0),
  api_stale_source_count INTEGER NOT NULL DEFAULT 0 CHECK (api_stale_source_count >= 0),
  api_content_hash_match INTEGER NOT NULL DEFAULT 0 CHECK (api_content_hash_match IN (0, 1)),
  api_render_failed INTEGER NOT NULL DEFAULT 0 CHECK (api_render_failed IN (0, 1)),
  api_outcome TEXT CHECK (api_outcome IS NULL OR api_outcome IN ('complete', 'partial', 'all_failed')),
  validator_outcome TEXT NOT NULL DEFAULT 'unknown'
    CHECK (validator_outcome IN ('unknown', 'disabled', 'unchanged', 'changed', 'no_stored_validator', 'unavailable', 'cached_asset_missing')),
  result_kind TEXT NOT NULL DEFAULT 'screenshot'
    CHECK (result_kind IN ('unknown', 'screenshot', 'validator_unchanged')),
  scheduled_due_at INTEGER,
  browser_ms_total INTEGER NOT NULL DEFAULT 0 CHECK (browser_ms_total >= 0),
  browser_ms_response_header INTEGER NOT NULL DEFAULT 0 CHECK (browser_ms_response_header >= 0),
  browser_ms_reserve INTEGER NOT NULL DEFAULT 0 CHECK (browser_ms_reserve >= 0),
  browser_ms_legacy_unknown INTEGER NOT NULL DEFAULT 0 CHECK (browser_ms_legacy_unknown IN (0, 1)),
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS capture_jobs_open_target_idx ON capture_jobs(capture_id) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS capture_jobs_status_idx ON capture_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS capture_jobs_retry_due_idx ON capture_jobs(status, retry_after_at, created_at);
CREATE INDEX IF NOT EXISTS capture_jobs_queue_dispatch_idx ON capture_jobs(status, queue_dispatch_after_at, queue_dispatch_lease_until, created_at);
CREATE INDEX IF NOT EXISTS capture_jobs_created_idx ON capture_jobs(created_at);
CREATE TABLE IF NOT EXISTS capture_admission_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (typeof(paused) = 'integer' AND paused IN (0, 1)),
  changed_at INTEGER NOT NULL DEFAULT 0 CHECK (typeof(changed_at) = 'integer' AND changed_at >= 0),
  changed_by TEXT NOT NULL DEFAULT 'migration' CHECK (typeof(changed_by) = 'text' AND length(changed_by) BETWEEN 1 AND 254)
);
INSERT OR IGNORE INTO capture_admission_control (singleton, paused, changed_at, changed_by)
VALUES (1, 0, 0, 'migration');
CREATE TRIGGER IF NOT EXISTS capture_jobs_admission_control_missing
BEFORE INSERT ON capture_jobs
WHEN NOT EXISTS (SELECT 1 FROM capture_admission_control WHERE singleton = 1)
BEGIN
  SELECT RAISE(ABORT, 'capture_admission_control_missing');
END;
CREATE TRIGGER IF NOT EXISTS capture_jobs_admission_control_invalid
BEFORE INSERT ON capture_jobs
WHEN EXISTS (
  SELECT 1 FROM capture_admission_control WHERE singleton = 1 AND (
    typeof(paused) != 'integer' OR paused NOT IN (0, 1) OR
    typeof(changed_at) != 'integer' OR changed_at < 0 OR
    typeof(changed_by) != 'text' OR length(changed_by) NOT BETWEEN 1 AND 254
  )
)
BEGIN
  SELECT RAISE(ABORT, 'capture_admission_control_invalid');
END;
CREATE TRIGGER IF NOT EXISTS capture_jobs_admission_guard
BEFORE INSERT ON capture_jobs
WHEN EXISTS (
  SELECT 1 FROM capture_admission_control WHERE singleton = 1 AND typeof(paused) = 'integer' AND paused = 1 AND
    typeof(changed_at) = 'integer' AND changed_at >= 0 AND typeof(changed_by) = 'text' AND length(changed_by) BETWEEN 1 AND 254
)
BEGIN
  SELECT RAISE(ABORT, 'capture_admission_paused');
END;
CREATE TABLE IF NOT EXISTS capture_history (
  capture_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  captured_at INTEGER NOT NULL,
  browser_ms INTEGER NOT NULL DEFAULT 0 CHECK (browser_ms >= 0),
  browser_ms_source TEXT NOT NULL DEFAULT 'unknown'
    CHECK (browser_ms_source IN ('unknown', 'response_header', 'reserve')),
  capture_provider TEXT NOT NULL DEFAULT 'cloudflare' CHECK (capture_provider IN ('cloudflare', 'capture_node')),
  capture_node_id TEXT REFERENCES capture_nodes(node_id),
  capture_provider_scope TEXT NOT NULL DEFAULT 'cloudflare-browser-run/v1' CHECK (length(capture_provider_scope) BETWEEN 1 AND 128),
  provider_elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (provider_elapsed_ms >= 0),
  provider_elapsed_source TEXT NOT NULL DEFAULT 'unknown' CHECK (provider_elapsed_source IN ('unknown', 'capture_node')),
  PRIMARY KEY (capture_id, job_id),
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id),
  FOREIGN KEY (job_id) REFERENCES capture_jobs(job_id)
);
CREATE INDEX IF NOT EXISTS capture_history_retention_idx ON capture_history(capture_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS capture_history_captured_idx ON capture_history(captured_at);
CREATE INDEX IF NOT EXISTS capture_history_digest_idx ON capture_history(sha256);

CREATE TABLE IF NOT EXISTS capture_node_enrollment_requests (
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
CREATE UNIQUE INDEX IF NOT EXISTS capture_node_enrollment_pending_node_idx
  ON capture_node_enrollment_requests(node_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS capture_node_enrollment_pending_idx
  ON capture_node_enrollment_requests(status, expires_at, created_at);

CREATE TABLE IF NOT EXISTS capture_nodes (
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
  approval_request_id TEXT REFERENCES capture_node_enrollment_requests(request_id),
  CHECK ((status = 'revoked' AND available = 0) OR status != 'revoked'),
  CHECK ((revoked_at IS NULL AND revoked_by IS NULL) OR (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS capture_nodes_status_heartbeat_idx ON capture_nodes(status, available, last_heartbeat_at);
CREATE UNIQUE INDEX IF NOT EXISTS capture_nodes_approval_request_idx
  ON capture_nodes(approval_request_id) WHERE approval_request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS capture_node_request_nonces (
  node_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (node_id, nonce),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS capture_node_request_nonces_expiry_idx ON capture_node_request_nonces(expires_at);

CREATE TRIGGER IF NOT EXISTS capture_targets_provider_insert_guard
BEFORE INSERT ON capture_targets
WHEN (NEW.capture_provider = 'cloudflare' AND NEW.capture_node_id IS NOT NULL)
  OR (NEW.capture_provider = 'cloudflare' AND NEW.capture_provider_scope != 'cloudflare-browser-run/v1')
  OR (NEW.capture_provider = 'capture_node' AND (NEW.capture_type != 'browser-screenshot' OR NEW.capture_node_id IS NULL
      OR NEW.capture_provider_scope != 'capture-node/' || NEW.capture_node_id || '/v1'
      OR NOT EXISTS (SELECT 1 FROM capture_nodes WHERE node_id = NEW.capture_node_id AND status = 'approved')))
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider assignment');
END;

CREATE TRIGGER IF NOT EXISTS capture_targets_provider_update_guard
BEFORE UPDATE OF capture_provider, capture_node_id, capture_provider_scope, capture_type ON capture_targets
WHEN (NEW.capture_provider = 'cloudflare' AND NEW.capture_node_id IS NOT NULL)
  OR (NEW.capture_provider = 'cloudflare' AND NEW.capture_provider_scope != 'cloudflare-browser-run/v1')
  OR (NEW.capture_provider = 'capture_node' AND (NEW.capture_type != 'browser-screenshot' OR NEW.capture_node_id IS NULL
      OR NEW.capture_provider_scope != 'capture-node/' || NEW.capture_node_id || '/v1'
      OR NOT EXISTS (SELECT 1 FROM capture_nodes WHERE node_id = NEW.capture_node_id AND status = 'approved')))
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider assignment');
END;

CREATE TRIGGER IF NOT EXISTS capture_history_provider_insert_guard
BEFORE INSERT ON capture_history
WHEN (NEW.capture_provider = 'cloudflare' AND (NEW.capture_node_id IS NOT NULL OR NEW.provider_elapsed_ms != 0 OR
      NEW.provider_elapsed_source != 'unknown' OR NEW.capture_provider_scope != 'cloudflare-browser-run/v1'))
  OR (NEW.capture_provider = 'capture_node' AND (NEW.capture_node_id IS NULL OR
      NEW.capture_provider_scope != 'capture-node/' || NEW.capture_node_id || '/v1'))
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider history');
END;

CREATE TRIGGER IF NOT EXISTS capture_history_provider_update_guard
BEFORE UPDATE OF capture_provider, capture_node_id, capture_provider_scope, provider_elapsed_ms, provider_elapsed_source ON capture_history
WHEN (NEW.capture_provider = 'cloudflare' AND (NEW.capture_node_id IS NOT NULL OR NEW.provider_elapsed_ms != 0 OR
      NEW.provider_elapsed_source != 'unknown' OR NEW.capture_provider_scope != 'cloudflare-browser-run/v1'))
  OR (NEW.capture_provider = 'capture_node' AND (NEW.capture_node_id IS NULL OR
      NEW.capture_provider_scope != 'capture-node/' || NEW.capture_node_id || '/v1'))
BEGIN
  SELECT RAISE(ABORT, 'invalid capture provider history');
END;

CREATE TABLE IF NOT EXISTS capture_node_job_leases (
  job_id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  status TEXT NOT NULL CHECK (status IN ('leased', 'completed', 'failed', 'expired')),
  assigned_at INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  finished_at INTEGER,
  completion_attempt_id TEXT,
  completion_sha256 TEXT CHECK (completion_sha256 IS NULL OR length(completion_sha256) = 64),
  failure_attempt_id TEXT,
  failure_code TEXT CHECK (failure_code IS NULL OR failure_code IN (
    'browser_launch_failed', 'navigation_failed', 'selector_timeout', 'capture_timeout', 'egress_denied', 'payload_invalid', 'internal_error'
  )),
  FOREIGN KEY (job_id) REFERENCES capture_jobs(job_id),
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id),
  FOREIGN KEY (node_id) REFERENCES capture_nodes(node_id),
  CHECK ((status IN ('leased', 'expired') AND finished_at IS NULL) OR (status IN ('completed', 'failed') AND finished_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS capture_node_job_leases_node_status_idx ON capture_node_job_leases(node_id, status, lease_until);
CREATE INDEX IF NOT EXISTS capture_node_job_leases_capture_idx ON capture_node_job_leases(capture_id, assigned_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS capture_node_job_completion_attempt_idx
  ON capture_node_job_leases(completion_attempt_id) WHERE completion_attempt_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS capture_node_job_failure_attempt_idx
  ON capture_node_job_leases(failure_attempt_id) WHERE failure_attempt_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS capture_execution_slot (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  owner_type TEXT CHECK (owner_type IS NULL OR owner_type IN ('cloudflare', 'capture_node')),
  owner_id TEXT,
  lease_until INTEGER,
  CHECK ((owner_type IS NULL AND owner_id IS NULL AND lease_until IS NULL) OR
         (owner_type IS NOT NULL AND owner_id IS NOT NULL AND lease_until IS NOT NULL))
);
INSERT OR IGNORE INTO capture_execution_slot (singleton, generation, owner_type, owner_id, lease_until) VALUES (1, 0, NULL, NULL, NULL);

CREATE TRIGGER IF NOT EXISTS capture_jobs_claim_execution_slot
BEFORE UPDATE OF status ON capture_jobs
WHEN NEW.status = 'running' AND (OLD.status != 'running' OR NEW.lease_until IS NOT OLD.lease_until)
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM capture_execution_slot WHERE singleton = 1 AND (owner_id IS NULL OR lease_until <= NEW.started_at)
  ) THEN RAISE(ABORT, 'capture execution slot is held') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM capture_targets t WHERE t.capture_id = NEW.capture_id AND t.capture_provider = 'capture_node'
      AND NOT EXISTS (SELECT 1 FROM capture_nodes n WHERE n.node_id = t.capture_node_id AND n.status = 'approved'
        AND n.available = 1 AND n.last_heartbeat_at >= NEW.started_at - 120000
        AND json_array_length(n.capabilities_json) = 2
        AND EXISTS (SELECT 1 FROM json_each(n.capabilities_json) WHERE value = 'capture_claim')
        AND EXISTS (SELECT 1 FROM json_each(n.capabilities_json) WHERE value = 'capture_publish'))
  ) THEN RAISE(ABORT, 'selected capture node is unavailable') END;
  UPDATE capture_execution_slot
    SET generation = generation + 1,
        owner_type = (SELECT capture_provider FROM capture_targets WHERE capture_id = NEW.capture_id),
        owner_id = NEW.job_id,
        lease_until = NEW.lease_until
    WHERE singleton = 1;
END;

CREATE TRIGGER IF NOT EXISTS capture_jobs_record_execution_generation
AFTER UPDATE OF status ON capture_jobs
WHEN NEW.status = 'running' AND (OLD.status != 'running' OR NEW.lease_until IS NOT OLD.lease_until)
BEGIN
  UPDATE capture_jobs SET execution_generation = (
    SELECT generation FROM capture_execution_slot WHERE singleton = 1 AND owner_id = NEW.job_id
  ) WHERE job_id = NEW.job_id;
  INSERT INTO capture_node_job_leases (job_id, capture_id, node_id, generation, status, assigned_at, lease_until)
    SELECT NEW.job_id, NEW.capture_id, t.capture_node_id, s.generation, 'leased', NEW.started_at, NEW.lease_until
    FROM capture_targets t JOIN capture_execution_slot s ON s.singleton = 1 AND s.owner_id = NEW.job_id
    WHERE t.capture_id = NEW.capture_id AND t.capture_provider = 'capture_node'
  ON CONFLICT(job_id) DO UPDATE SET capture_id = excluded.capture_id, node_id = excluded.node_id,
    generation = excluded.generation, status = 'leased', assigned_at = excluded.assigned_at,
    lease_until = excluded.lease_until, finished_at = NULL, failure_code = NULL,
    completion_attempt_id = NULL, completion_sha256 = NULL, failure_attempt_id = NULL;
END;

CREATE TRIGGER IF NOT EXISTS capture_jobs_release_execution_slot
AFTER UPDATE OF status ON capture_jobs
WHEN OLD.status = 'running' AND NEW.status != 'running'
BEGIN
  UPDATE capture_execution_slot SET owner_type = NULL, owner_id = NULL, lease_until = NULL
    WHERE singleton = 1 AND owner_id = OLD.job_id AND generation = OLD.execution_generation;
  UPDATE capture_node_job_leases
    SET status = CASE WHEN NEW.status = 'succeeded' THEN 'completed'
      WHEN NEW.status = 'failed' THEN 'failed' ELSE 'expired' END,
      finished_at = CASE WHEN NEW.status IN ('succeeded', 'failed') THEN NEW.finished_at ELSE NULL END
    WHERE job_id = OLD.job_id AND generation = OLD.execution_generation AND status = 'leased';
END;

CREATE TRIGGER IF NOT EXISTS capture_node_pause_fences_active_jobs
AFTER UPDATE OF status ON capture_nodes
WHEN NEW.status IN ('paused', 'revoked') AND OLD.status = 'approved'
BEGIN
  UPDATE capture_node_job_leases SET status = 'expired', finished_at = NULL
    WHERE node_id = NEW.node_id AND status = 'leased';
  UPDATE capture_jobs SET lease_until = 0
    WHERE job_id IN (SELECT job_id FROM capture_node_job_leases WHERE node_id = NEW.node_id AND status = 'expired')
      AND status = 'running' AND execution_generation = (SELECT generation FROM capture_node_job_leases WHERE job_id = capture_jobs.job_id);
  UPDATE capture_execution_slot SET owner_type = NULL, owner_id = NULL, lease_until = NULL
    WHERE singleton = 1 AND owner_type = 'capture_node'
      AND owner_id IN (SELECT job_id FROM capture_node_job_leases WHERE node_id = NEW.node_id AND status = 'expired');
END;
CREATE TABLE IF NOT EXISTS capture_quality_reviews (
  capture_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  quality TEXT NOT NULL CHECK (quality IN ('complete', 'incomplete', 'uncertain')),
  reviewer TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  reason TEXT CHECK (reason IN ('loading', 'missing_content', 'authentication', 'layout', 'other')),
  PRIMARY KEY (capture_id, job_id),
  FOREIGN KEY (capture_id, job_id) REFERENCES capture_history(capture_id, job_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS capture_quality_reviews_reviewed_idx ON capture_quality_reviews(reviewed_at, quality);
CREATE TABLE IF NOT EXISTS capture_duration_samples (
  sample_id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  sampled_at INTEGER NOT NULL,
  browser_ms INTEGER NOT NULL CHECK (browser_ms >= 0),
  browser_ms_source TEXT NOT NULL CHECK (browser_ms_source IN ('response_header', 'reserve', 'unknown')),
  reserve_ms INTEGER NOT NULL CHECK (reserve_ms >= 0),
  browser_run_elapsed_ms INTEGER NOT NULL CHECK (browser_run_elapsed_ms >= 0),
  capture_elapsed_ms INTEGER NOT NULL CHECK (capture_elapsed_ms >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  readiness_mode TEXT NOT NULL CHECK (readiness_mode IN ('domcontentloaded', 'selector')),
  readiness_selector TEXT CHECK (readiness_selector IS NULL OR length(readiness_selector) <= 256),
  browser_ms_header_status TEXT NOT NULL DEFAULT 'legacy_unknown'
    CHECK (browser_ms_header_status IN ('present', 'missing', 'invalid', 'unavailable', 'legacy_unknown')),
  UNIQUE (job_id, attempt),
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id),
  FOREIGN KEY (job_id) REFERENCES capture_jobs(job_id)
);
CREATE INDEX IF NOT EXISTS capture_duration_samples_site_time_idx ON capture_duration_samples(capture_id, sampled_at DESC);
CREATE INDEX IF NOT EXISTS capture_duration_samples_time_idx ON capture_duration_samples(sampled_at);
CREATE TABLE IF NOT EXISTS capture_usage (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  usage_day TEXT NOT NULL,
  browser_ms INTEGER NOT NULL DEFAULT 0 CHECK (browser_ms >= 0),
  last_started_at INTEGER
);

CREATE TABLE IF NOT EXISTS managed_assets (
  sha256 TEXT PRIMARY KEY CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^a-f0-9]*'),
  size INTEGER NOT NULL CHECK (size > 0),
  state TEXT NOT NULL CHECK (state IN ('pending', 'staged', 'live', 'deleting')),
  expires_at INTEGER,
  write_lease_until INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK ((state IN ('pending', 'staged') AND expires_at IS NOT NULL) OR
         (state IN ('live', 'deleting') AND expires_at IS NULL))
);
CREATE INDEX IF NOT EXISTS managed_assets_state_idx ON managed_assets(state, expires_at);
CREATE INDEX IF NOT EXISTS managed_assets_updated_idx ON managed_assets(state, updated_at, sha256);
CREATE INDEX IF NOT EXISTS capture_targets_placeholder_digest_idx ON capture_targets(placeholder_sha256);
CREATE INDEX IF NOT EXISTS capture_targets_current_digest_idx ON capture_targets(current_sha256);

CREATE TABLE IF NOT EXISTS asset_reconciliation_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  r2_cursor TEXT,
  reference_cursor TEXT,
  lease_token TEXT,
  lease_until INTEGER,
  last_completed_at INTEGER
);
INSERT OR IGNORE INTO asset_reconciliation_state (singleton) VALUES (1);

CREATE TABLE IF NOT EXISTS asset_integrity_issues (
  sha256 TEXT NOT NULL,
  issue_type TEXT NOT NULL CHECK (issue_type IN ('missing_playlist_asset', 'missing_placeholder_asset')),
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  resolved_at INTEGER,
  PRIMARY KEY (sha256, issue_type)
);
CREATE INDEX IF NOT EXISTS asset_integrity_issues_open_idx
  ON asset_integrity_issues(resolved_at, last_seen_at);

INSERT OR IGNORE INTO managed_assets (sha256, size, state, expires_at, updated_at)
SELECT sha256, MAX(size), 'live', NULL, 0 FROM (
  SELECT sha256, size FROM playlist_assets
  UNION ALL
  SELECT placeholder_sha256 AS sha256, placeholder_size AS size FROM capture_targets
  UNION ALL
  SELECT current_sha256 AS sha256, current_size AS size FROM capture_targets WHERE current_sha256 IS NOT NULL
  UNION ALL
  SELECT sha256, size FROM capture_history
) GROUP BY sha256;

CREATE TRIGGER IF NOT EXISTS playlist_assets_not_deleting_insert
BEFORE INSERT ON playlist_assets
WHEN EXISTS (SELECT 1 FROM managed_assets WHERE sha256 = NEW.sha256 AND state = 'deleting')
BEGIN
  SELECT RAISE(ABORT, 'asset deletion in progress');
END;

CREATE TABLE IF NOT EXISTS capture_skip_approvals (
  capture_id TEXT PRIMARY KEY,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS capture_skip_approvals_expiry_idx
  ON capture_skip_approvals(expires_at);
CREATE TRIGGER IF NOT EXISTS playlist_assets_not_deleting_update
BEFORE UPDATE OF sha256, size ON playlist_assets
WHEN EXISTS (SELECT 1 FROM managed_assets WHERE sha256 = NEW.sha256 AND state = 'deleting')
BEGIN
  SELECT RAISE(ABORT, 'asset deletion in progress');
END;

CREATE TRIGGER IF NOT EXISTS capture_targets_not_deleting_insert
BEFORE INSERT ON capture_targets
WHEN EXISTS (
  SELECT 1 FROM managed_assets
  WHERE sha256 IN (NEW.placeholder_sha256, NEW.current_sha256) AND state = 'deleting'
)
BEGIN
  SELECT RAISE(ABORT, 'asset deletion in progress');
END;
CREATE TRIGGER IF NOT EXISTS capture_targets_not_deleting_update
BEFORE UPDATE OF placeholder_sha256, placeholder_size, current_sha256, current_size ON capture_targets
WHEN EXISTS (
  SELECT 1 FROM managed_assets
  WHERE sha256 IN (NEW.placeholder_sha256, NEW.current_sha256) AND state = 'deleting'
)
BEGIN
  SELECT RAISE(ABORT, 'asset deletion in progress');
END;

CREATE TRIGGER IF NOT EXISTS capture_history_not_deleting_insert
BEFORE INSERT ON capture_history
WHEN EXISTS (SELECT 1 FROM managed_assets WHERE sha256 = NEW.sha256 AND state = 'deleting')
BEGIN
  SELECT RAISE(ABORT, 'asset deletion in progress');
END;
CREATE TRIGGER IF NOT EXISTS capture_history_not_deleting_update
BEFORE UPDATE OF sha256, size ON capture_history
WHEN EXISTS (SELECT 1 FROM managed_assets WHERE sha256 = NEW.sha256 AND state = 'deleting')
BEGIN
  SELECT RAISE(ABORT, 'asset deletion in progress');
END;

CREATE TRIGGER IF NOT EXISTS playlist_assets_register_insert
AFTER INSERT ON playlist_assets
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.sha256, NEW.size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;

CREATE TRIGGER IF NOT EXISTS playlist_assets_register_update
AFTER UPDATE OF sha256, size ON playlist_assets
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.sha256, NEW.size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;

CREATE TRIGGER IF NOT EXISTS capture_targets_register_insert
AFTER INSERT ON capture_targets
WHEN NEW.placeholder_sha256 IS NOT NULL
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.placeholder_sha256, NEW.placeholder_size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;
CREATE TRIGGER IF NOT EXISTS capture_targets_register_current_insert
AFTER INSERT ON capture_targets
WHEN NEW.current_sha256 IS NOT NULL
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.current_sha256, NEW.current_size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;

CREATE TRIGGER IF NOT EXISTS capture_targets_register_placeholder_update
AFTER UPDATE OF placeholder_sha256, placeholder_size ON capture_targets
WHEN NEW.placeholder_sha256 IS NOT NULL
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.placeholder_sha256, NEW.placeholder_size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;

CREATE TRIGGER IF NOT EXISTS capture_targets_register_current_update
AFTER UPDATE OF current_sha256, current_size ON capture_targets
WHEN NEW.current_sha256 IS NOT NULL
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.current_sha256, NEW.current_size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;

CREATE TRIGGER IF NOT EXISTS capture_history_register_insert
AFTER INSERT ON capture_history
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.sha256, NEW.size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;

CREATE TRIGGER IF NOT EXISTS capture_history_register_update
AFTER UPDATE OF sha256, size ON capture_history
BEGIN
  INSERT INTO managed_assets (sha256, size, state, expires_at, write_lease_until, updated_at)
  VALUES (NEW.sha256, NEW.size, 'live', NULL, NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000)
  ON CONFLICT(sha256) DO UPDATE SET
    size = excluded.size,
    state = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN 'pending'
      ELSE 'live'
    END,
    expires_at = CASE
      WHEN managed_assets.state = 'pending'
        AND managed_assets.write_lease_until > excluded.updated_at THEN managed_assets.expires_at
      ELSE NULL
    END,
    write_lease_until = managed_assets.write_lease_until,
    updated_at = excluded.updated_at
  WHERE managed_assets.state != 'deleting';
END;

CREATE TABLE IF NOT EXISTS capture_decisions (
  capture_id TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  assessed_at INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('pending', 'capture', 'defer_once', 'error')),
  reason TEXT NOT NULL,
  deterministic_reasons_json TEXT NOT NULL DEFAULT '[]',
  state_json TEXT,
  decision_json TEXT,
  model TEXT,
  observed_at INTEGER,
  observed_result TEXT CHECK (observed_result IN ('changed', 'unchanged', 'validator_unchanged', 'failed', 'budget_deferred')),
  observed_delay_ms INTEGER CHECK (observed_delay_ms IS NULL OR observed_delay_ms >= 0),
  policy_version TEXT NOT NULL DEFAULT 'legacy',
  execution_status TEXT NOT NULL DEFAULT 'not_applicable'
    CHECK (execution_status IN ('not_applicable', 'pending', 'applied', 'cancelled')),
  action_next_due_at INTEGER,
  executed_at INTEGER,
  execution_reason TEXT,
  PRIMARY KEY (capture_id, due_at),
  FOREIGN KEY (capture_id) REFERENCES capture_targets(capture_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS capture_decisions_age_idx ON capture_decisions(assessed_at);
CREATE INDEX IF NOT EXISTS capture_decisions_execution_status_idx ON capture_decisions(execution_status, executed_at);
