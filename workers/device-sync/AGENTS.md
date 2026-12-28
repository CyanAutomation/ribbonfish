# Device Sync Worker agent instructions

This package is the TypeScript Worker and administration UI. From the repository root:

```sh
cd workers/device-sync
npm ci
npm run typecheck
npm test
```

Use the exact lockfile-installed Fallow `4.0.1` under Node `26`. The advisory workflow checks the declared, locked, installed, and executable versions. After staging a change, run the changed-code audit from this directory:

```sh
npm run --silent fallow:audit -- --root . --staged --gate new-only --format json --quiet
```

Fix or explain newly introduced findings, report the exit status and any limitations, and keep unrelated inherited findings out of the change. Exit 2 is an audit execution error, not a clean result. The PR workflow compares the actual PR merge base, retains a validated report for seven days and fails on execution errors. Valid findings remain advisory during rollout; existing validation, tests, security checks, and deployment controls remain unchanged. Scope this audit to Device Sync, not the Raspberry Pi agent.

Before pushing or declaring the PR ready, also audit the full proposed PR delta (including previously committed changes), using the same installed tool and scope. Set `TARGET_BRANCH` to the actual PR target branch before running the commands (for example, `main`). Refresh the target branch, resolve its full SHA and exactly one merge base, and resolve the full checked-out head; from this package directory run:

```sh
: "${TARGET_BRANCH:?Set TARGET_BRANCH to the actual PR target branch}" &&
  git fetch --no-tags origin "refs/heads/$TARGET_BRANCH" &&
  target_sha=$(git rev-parse --verify 'FETCH_HEAD^{commit}') &&
  base=$(bash scripts/resolve-fallow-merge-base.sh "$target_sha") &&
  head=$(git rev-parse --verify 'HEAD^{commit}') &&
  printf 'Fallow merge base: %s\nFallow PR head: %s\n' "$base" "$head" &&
  npm run --silent fallow:audit -- --root . --base "$base" --gate new-only --format json --quiet
```

Do not confuse a successful staged audit with a clean full-PR audit. Report the actual verdict (clean, warnings, introduced findings, or execution error), distinguishing new findings from inherited findings. Fix or explain new findings without weakening tests or adding broad suppressions; if the target or audit cannot be resolved, report that limitation instead of claiming a pass. CI reporting is advisory; its green job status alone is not proof of a clean audit.
