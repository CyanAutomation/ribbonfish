import type { WorkerEnvironment } from "./worker-contracts.ts";
import { auditStatement } from "./admin-audit.ts";

type CaptureAdmissionState = {
  paused: boolean;
  changed_at: number;
  changed_by: string;
};

type CaptureAdmissionRow = { paused: unknown; changed_at: unknown; changed_by: unknown };

const SELECT_STATE = "SELECT paused, changed_at, changed_by FROM capture_admission_control WHERE singleton = 1";

function isValidPauseValue(value: unknown): value is 0 | 1 {
  return typeof value === "number" && (value === 0 || value === 1);
}

function isValidChangedAt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidChangedBy(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 254;
}

export class CaptureAdmissionPausedError extends Error {
  constructor() {
    super("Capture admission is paused for maintenance.");
    this.name = "CaptureAdmissionPausedError";
  }
}

export class CaptureAdmissionControlReadError extends Error {
  constructor() {
    super("Capture admission state could not be read.");
    this.name = "CaptureAdmissionControlReadError";
  }
}

export class CaptureAdmissionControlMissingError extends Error {
  constructor() {
    super("Capture admission control is missing.");
    this.name = "CaptureAdmissionControlMissingError";
  }
}

export class CaptureAdmissionControlInvalidError extends Error {
  constructor() {
    super("Capture admission control is invalid.");
    this.name = "CaptureAdmissionControlInvalidError";
  }
}

export class CaptureAdmissionUpdateIndeterminateError extends Error {
  constructor() {
    super("The admission change outcome is unknown. Read the current state before retrying this PATCH.");
    this.name = "CaptureAdmissionUpdateIndeterminateError";
  }
}

function stateFromRow(row: CaptureAdmissionRow | null | undefined): CaptureAdmissionState {
  if (!row) throw new CaptureAdmissionControlMissingError();
  if (!isValidPauseValue(row.paused) ||
      !isValidChangedAt(row.changed_at) || !isValidChangedBy(row.changed_by)) {
    throw new CaptureAdmissionControlInvalidError();
  }
  return { paused: row.paused === 1, changed_at: row.changed_at, changed_by: row.changed_by };
}

export async function readCaptureAdmissionState(env: WorkerEnvironment): Promise<CaptureAdmissionState> {
  let row: CaptureAdmissionRow | null;
  try {
    row = await env.DB.prepare(SELECT_STATE).first<CaptureAdmissionRow>();
  } catch {
    throw new CaptureAdmissionControlReadError();
  }
  return stateFromRow(row);
}

export async function updateCaptureAdmissionState(
  env: WorkerEnvironment,
  paused: boolean,
  actorID: string,
): Promise<CaptureAdmissionState & { changed: boolean }> {
  await readCaptureAdmissionState(env);
  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare(
        "UPDATE capture_admission_control SET paused = ?, changed_at = ?, changed_by = ? " +
        "WHERE singleton = 1 AND paused != ?",
      ).bind(paused ? 1 : 0, Date.now(), actorID, paused ? 1 : 0),
      auditStatement(env, actorID, paused ? "capture.admission_paused" : "capture.admission_resumed", "capture_admission", "singleton", { paused },
        { onlyWhenPreviousChanged: true }),
      env.DB.prepare(SELECT_STATE),
    ]);
  } catch {
    // D1 may have committed a batch before the response failed in transit. Never
    // replay the PATCH here; the caller must GET state before deciding to retry.
    throw new CaptureAdmissionUpdateIndeterminateError();
  }
  const stateResult = results[2] as { results?: CaptureAdmissionRow[] } | undefined;
  const state = stateFromRow(stateResult?.results?.[0]);
  return { ...state, changed: results[0]?.meta?.changes === 1 };
}
