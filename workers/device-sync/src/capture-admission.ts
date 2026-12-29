import type { WorkerEnvironment } from "./worker-contracts.ts";
import { auditStatement } from "./admin-audit.ts";

type CaptureAdmissionState = {
  paused: boolean;
  changed_at: number;
  changed_by: string;
};

type CaptureAdmissionRow = { paused: number; changed_at: number; changed_by: string };

export class CaptureAdmissionPausedError extends Error {
  constructor() {
    super("Capture admission is paused for maintenance.");
    this.name = "CaptureAdmissionPausedError";
  }
}

export class CaptureAdmissionControlUnavailableError extends Error {
  constructor() {
    super("Capture admission control is unavailable.");
    this.name = "CaptureAdmissionControlUnavailableError";
  }
}

export async function readCaptureAdmissionState(env: WorkerEnvironment): Promise<CaptureAdmissionState> {
  try {
    const row = await env.DB.prepare(
      "SELECT paused, changed_at, changed_by FROM capture_admission_control WHERE singleton = 1",
    ).first<CaptureAdmissionRow>();
    if (!row || (row.paused !== 0 && row.paused !== 1) || !Number.isSafeInteger(row.changed_at) || typeof row.changed_by !== "string") {
      throw new CaptureAdmissionControlUnavailableError();
    }
    return { paused: row.paused === 1, changed_at: row.changed_at, changed_by: row.changed_by };
  } catch {
    throw new CaptureAdmissionControlUnavailableError();
  }
}

export async function updateCaptureAdmissionState(
  env: WorkerEnvironment,
  paused: boolean,
  actorID: string,
): Promise<CaptureAdmissionState & { changed: boolean }> {
  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        "UPDATE capture_admission_control SET paused = ?, changed_at = ?, changed_by = ? " +
        "WHERE singleton = 1 AND paused != ?",
      ).bind(paused ? 1 : 0, Date.now(), actorID, paused ? 1 : 0),
      auditStatement(env, actorID, paused ? "capture.admission_paused" : "capture.admission_resumed", "capture_admission", "singleton", { paused },
        { onlyWhenPreviousChanged: true }),
    ]);
    const state = await readCaptureAdmissionState(env);
    return { ...state, changed: results[0]?.meta?.changes === 1 };
  } catch {
    throw new CaptureAdmissionControlUnavailableError();
  }
}
