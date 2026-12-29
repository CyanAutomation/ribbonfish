# Capture admission maintenance hold

`0030_capture_admission_hold.sql` adds one durable D1 singleton, initially
unpaused, and a `BEFORE INSERT` trigger on `capture_jobs`. The trigger is the
cross-instance admission fence: it permits new jobs only while the singleton
exists and says `paused = 0`. Existing capture rows are untouched. Updates to
accepted jobs remain available to Queue consumers, retries, the D1 outbox, and
stale-job recovery. The trigger also applies to older Worker versions that
insert jobs without reading the new setting.

The management API uses the existing Cloudflare Access identity and
`ADMIN_ALLOWED_EMAILS` check:

* `GET /admin/api/capture-admission` returns the durable state.
* `PATCH /admin/api/capture-admission` accepts exactly `{ "paused": boolean }`.
  A real transition and its actor-attributed audit event commit together. A
  repeated request is idempotent and does not add an audit event.
* Missing or unreadable control state returns 503 and blocks admission. A
  manual capture blocked by the hold returns 503 with
  `error: "capture_admission_paused"`.

## Migration and deployment

1. Confirm the reviewed branch is based on current `main` and inspect the
   remote migration ledger with this read-only command:

   ```sh
   npx wrangler d1 execute ribbonfish-devices --remote \
     --config wrangler.management.toml \
     --command "SELECT name FROM d1_migrations ORDER BY name" --json
   ```

   At the time this prerequisite was authorized, the expected latest entry was
   `0029_jev_assessment_attempts.sql`. Stop if the ledger differs or contains
   another pending migration; do not apply a migration without separate
   operator approval.
2. Apply only `0030_capture_admission_hold.sql` through the approved migration
   procedure. It is additive and seeds `paused = 0`, so old Workers continue
   admitting work. It does not need a capture drain. Do not include Archerfish
   migrations `0030`–`0032` from PR #224; they must be renumbered to `0031`–
   `0033` after this migration is reviewed and applied.
3. Verify the new table has exactly singleton `1`, `paused = 0`, and the
   `capture_jobs_admission_guard` trigger exists. Verify existing queued and
   running capture rows were preserved. Then deploy the hold-capable Worker
   with its regular deployment controls. Do not change Queue consumers or
   schedules as part of this migration.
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
3. Wait for the following to reach zero before a later schema change requires
   quiescence:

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

   Also confirm in the Cloudflare Queue dashboard that both
   `ribbonfish-captures` and `ribbonfish-capture-dead-letter` have no pending
   messages, and confirm the scheduled Worker is healthy. A nonzero count is a
   stop condition; leave the hold active and let accepted jobs drain.
4. Take the approved D1 recovery bookmark and confirm the migration ledger
   immediately before applying any later migration. Keep the hold active while
   applying and verifying all ordered migrations and deploying the compatible
   Worker. `npm run migrate:management` applies every pending migration in the
   checked-out package, so review that exact pending list before running it.
   The normal merge workflow runs `scripts/migration-readiness.ts`; it checks
   `d1_migrations` and blocks both Worker deployments if any repository
   migration is unapplied. It does not apply migrations itself.
5. Verify the deployment and old Cloudflare capture path. Then use the same
   Access-protected PATCH endpoint with `{ "paused": false }`, read the state
   back, and confirm new manual, scheduled, and playlist-triggered work resumes.

If `0030` fails, stop before deploying the Worker. Preserve the recovery
bookmark, inspect the migration ledger and actual table/trigger state, and
follow the approved D1 recovery procedure before retrying. Do not drop the
hold table or trigger as a rollback shortcut. If a later schema migration
fails, stop before running subsequent migrations and leave the hold active.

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
