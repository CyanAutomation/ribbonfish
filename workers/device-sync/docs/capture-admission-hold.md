# Capture admission maintenance hold

`0030_capture_admission_hold.sql` adds one durable D1 singleton, initially
unpaused, and a `BEFORE INSERT` trigger on `capture_jobs`. The trigger is the
cross-instance admission fence: it permits new jobs only while one valid
singleton exists and says `paused = 0`. Missing and malformed rows have distinct
trigger diagnostics. Existing capture rows are untouched. Updates to
accepted jobs remain available to Queue consumers, retries, the D1 outbox, and
stale-job recovery. The trigger also applies to older Worker versions that
insert jobs without reading the new setting.

The management API uses the existing Cloudflare Access identity and
`ADMIN_ALLOWED_EMAILS` check:

* `GET /admin/api/capture-admission` returns the durable state.
* `PATCH /admin/api/capture-admission` accepts exactly `{ "paused": boolean }`.
  A real transition and its actor-attributed audit event commit together. A
  repeated same-state request is idempotent, keeps the existing actor and time,
  and does not add an audit event. Concurrent pause/resume writes serialize in
  D1 and each response contains the state snapshot selected by its own batch.
* A missing row returns 503 with `error: "capture_admission_control_missing"`;
  malformed state returns `capture_admission_control_invalid`; a failed D1 read
  returns `capture_admission_read_failed`. All block new admissions and expose
  no raw D1 payloads or error details.
* If PATCH cannot confirm the D1 batch result, it returns
  `capture_admission_update_indeterminate`. The operator must GET the current
  state before deciding whether to retry; the Worker never retries a PATCH
  after an ambiguous transport failure.
* A manual or scheduled admission blocked by a valid active hold returns or
  reports `capture_admission_paused`. Scheduled dispatch reports a distinct
  `capture_queue_unavailable` when the native queue binding is absent.
* A due-time skip approval is a schedule mutation, so its D1 batch checks the
  same open, valid admission state while advancing `next_due_at`, applying the
  automatic decision, and consuming the approval. If a hold races with that
  batch, the approval and due time stay pending for the next dispatch attempt.

## Migration and deployment

1. Confirm the reviewed branch is based on current `main` and inspect the
   remote migration ledger with this read-only command:

   ```sh
   npx wrangler d1 execute ribbonfish-devices --remote \
     --config wrangler.management.toml \
     --command "SELECT name FROM d1_migrations ORDER BY name" --json
   ```

   The approved prerequisite was applied after the ledger at
   `0029_jev_assessment_attempts.sql`. The production ledger was read back with
   `0030_capture_admission_hold.sql` exactly once.
2. Do not rerun migration 0030. It is additive, seeded `paused = 0`, and its
   trigger applies to older Worker insert paths. The separately reviewed
   Archerfish follow-up adds only `0031_capture_nodes.sql`,
   `0032_capture_node_completion_witness.sql`, and
   `0033_capture_node_failure_witness.sql` in that order.
3. The prerequisite readback confirmed the singleton `1`, `paused = 0`, and the three
   `capture_jobs_admission_control_missing`, `capture_jobs_admission_control_invalid`,
   and `capture_jobs_admission_guard` triggers exist. It preserved existing
   capture rows. The hold-capable Workers and normal Queue consumers are now
   deployed and healthy; no Queue or schedule setting was changed for this
   prerequisite.
4. Verify the management Worker reports `GET /admin/api/capture-admission` as
   unpaused, the normal Cloudflare capture path still admits and completes a
   capture, and the native capture and dead-letter Queue consumers are healthy.
   This migration does not enable Archerfish or change the screenshot provider.

## Holding new work before a later maintenance window

1. Use an allowlisted Cloudflare Access administrator session to send
   `PATCH /admin/api/capture-admission` with `{ "paused": true }`. Read the
   endpoint again and confirm `paused: true` before beginning maintenance.
2. Keep scheduled dispatch and both native Queue consumers running. The hold
   prevents new manual, scheduled, and playlist-triggered admissions, while
   accepted work continues through queue publication, retry, recovery, and
   completion. Do not delete queue messages or alter the existing Queue
   configuration.
3. For the Archerfish migration window, use the more specific two-cron-tick
   D1 and Queue drain checks in
   [`capture-node-phase2.md`](../../docs/capture-node-phase2.md#operator-rollout-procedure).
   Keep draining until every queued/running/retry/outbox count and both Queue
   and DLQ pending/in-flight counts are zero on both observations. A nonzero
   count is a stop condition; leave the hold active and let accepted jobs drain.
   The following query is the original compact D1 summary and does not replace
   those separate counters:

   ```sql
   SELECT COUNT(*) AS active_jobs
   FROM capture_jobs
   WHERE status IN ('queued', 'running');

   SELECT COUNT(*) AS due_or_leased_outbox_rows
   FROM capture_jobs
   WHERE status = 'queued'
     AND (retry_after_at IS NOT NULL OR queue_dispatch_lease_until IS NOT NULL
       OR queue_dispatch_after_at IS NULL OR queue_dispatch_after_at <= unixepoch() * 1000);
   ```

   Also confirm the scheduled Worker and both consumers stay healthy.
4. Take a fresh read-only D1 recovery bookmark after the two zero observations
   and confirm the migration ledger before each later migration. Keep the hold
   active while applying and verifying the ordered 0031–0033 Archerfish files
   separately. `npm run migrate:management` applies every pending migration in
   the checked-out package; do not use it for the one-file-at-a-time procedure.
   The normal merge workflow runs `scripts/migration-readiness.ts`; it checks
   `d1_migrations` and blocks both Worker deployments if any repository
   migration is unapplied. It does not apply migrations itself.
5. Verify the deployment and old Cloudflare capture path. Then use the same
   Access-protected PATCH endpoint with `{ "paused": false }`, read the state
   back, and confirm new manual, scheduled, and playlist-triggered work resumes.

If any later Archerfish migration fails, stop before running subsequent files.
Preserve the recovery bookmark, inspect the migration ledger and actual
table/trigger state, and follow the approved D1 recovery procedure before any
retry. Do not drop the hold table or trigger as a rollback shortcut.

The hold is D1 state and is not reset by Worker deployment or code rollback.
If the application is rolled back to a Worker that predates this endpoint while
the hold is active, the database trigger continues rejecting new job inserts
and accepted jobs continue draining. Roll forward a hold-capable Worker before
resuming admission; do not remove the trigger or drop the control table as a
rollback shortcut. If a migration fails, stop, leave the hold active, preserve
the D1 bookmark, and follow the existing D1 recovery procedure before any
retry. Do not resume until schema and Worker compatibility are verified.

This runbook authorizes no production mutation by itself. D1 migration,
deployment, rollback, and hold activation each require the appropriate separate
operator approval.
