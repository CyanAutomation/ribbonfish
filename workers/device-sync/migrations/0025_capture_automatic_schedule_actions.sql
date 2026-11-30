ALTER TABLE capture_decisions ADD COLUMN execution_status TEXT NOT NULL DEFAULT 'not_applicable'
  CHECK (execution_status IN ('not_applicable', 'pending', 'applied', 'cancelled'));
ALTER TABLE capture_decisions ADD COLUMN action_next_due_at INTEGER;
ALTER TABLE capture_decisions ADD COLUMN executed_at INTEGER;
ALTER TABLE capture_decisions ADD COLUMN execution_reason TEXT;

CREATE INDEX capture_decisions_execution_status_idx
  ON capture_decisions(execution_status, executed_at);
