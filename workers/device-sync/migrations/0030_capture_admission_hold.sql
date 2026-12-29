CREATE TABLE capture_admission_control (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (typeof(paused) = 'integer' AND paused IN (0, 1)),
  changed_at INTEGER NOT NULL DEFAULT 0 CHECK (typeof(changed_at) = 'integer' AND changed_at >= 0),
  changed_by TEXT NOT NULL DEFAULT 'migration' CHECK (typeof(changed_by) = 'text' AND length(changed_by) BETWEEN 1 AND 254)
);

INSERT INTO capture_admission_control (singleton, paused, changed_at, changed_by)
VALUES (1, 0, 0, 'migration');

CREATE TRIGGER capture_jobs_admission_control_missing
BEFORE INSERT ON capture_jobs
WHEN NOT EXISTS (SELECT 1 FROM capture_admission_control WHERE singleton = 1)
BEGIN
  SELECT RAISE(ABORT, 'capture_admission_control_missing');
END;

CREATE TRIGGER capture_jobs_admission_control_invalid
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

CREATE TRIGGER capture_jobs_admission_guard
BEFORE INSERT ON capture_jobs
WHEN EXISTS (
  SELECT 1 FROM capture_admission_control WHERE singleton = 1 AND typeof(paused) = 'integer' AND paused = 1 AND
    typeof(changed_at) = 'integer' AND changed_at >= 0 AND typeof(changed_by) = 'text' AND length(changed_by) BETWEEN 1 AND 254
)
BEGIN
  SELECT RAISE(ABORT, 'capture_admission_paused');
END;
