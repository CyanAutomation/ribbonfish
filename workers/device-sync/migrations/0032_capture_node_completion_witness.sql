ALTER TABLE capture_nodes
  ADD COLUMN approval_request_id TEXT REFERENCES capture_node_enrollment_requests(request_id);
CREATE UNIQUE INDEX capture_nodes_approval_request_idx
  ON capture_nodes(approval_request_id) WHERE approval_request_id IS NOT NULL;

ALTER TABLE capture_node_job_leases
  ADD COLUMN completion_attempt_id TEXT;
ALTER TABLE capture_node_job_leases
  ADD COLUMN completion_sha256 TEXT CHECK (completion_sha256 IS NULL OR length(completion_sha256) = 64);
CREATE UNIQUE INDEX capture_node_job_completion_attempt_idx
  ON capture_node_job_leases(completion_attempt_id) WHERE completion_attempt_id IS NOT NULL;

DROP TRIGGER capture_jobs_record_execution_generation;
CREATE TRIGGER capture_jobs_record_execution_generation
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
    completion_attempt_id = NULL, completion_sha256 = NULL;
END;
