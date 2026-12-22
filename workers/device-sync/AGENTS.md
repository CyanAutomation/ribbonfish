# Device Sync Worker agent instructions

This package is the TypeScript Worker and administration UI. From the repository root:

```sh
cd workers/device-sync
npm ci
npm run typecheck
npm test
```

After staging a change, run the existing lockfile-installed Fallow audit from this directory:

```sh
npm run fallow:audit -- --root . --staged --gate new-only
```

Fix or explain newly introduced findings, report the exit status and any limitations, and keep unrelated inherited findings out of the change. Exit 2 is an audit execution error, not a clean result. The PR workflow compares the actual PR merge base and is advisory during rollout; existing validation, tests, security checks, and deployment controls remain unchanged. Scope this audit to Device Sync, not the Raspberry Pi agent.
