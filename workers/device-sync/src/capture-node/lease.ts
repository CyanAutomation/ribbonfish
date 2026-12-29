export type CaptureSlotOwnerType = "cloudflare" | "capture_node";
export interface GlobalCaptureSlot {
  generation: number;
  ownerType: CaptureSlotOwnerType;
  ownerID: string;
  leaseUntil: number;
}

export interface CaptureNodeCandidate {
  nodeID: string;
  status: "pending" | "approved" | "paused" | "revoked";
  available: boolean;
  heartbeatAt: number | null;
  capabilities: readonly string[];
}

export function chooseCaptureNode(
  captureID: string,
  candidates: readonly CaptureNodeCandidate[],
  now: number,
  heartbeatFreshnessMs: number,
): CaptureNodeCandidate | null {
  if (!captureID) return null;
  return [...candidates]
    .filter((node) => node.status === "approved" && node.available && node.heartbeatAt !== null &&
      now - node.heartbeatAt >= 0 && now - node.heartbeatAt <= heartbeatFreshnessMs &&
      node.capabilities.includes("capture_claim") && node.capabilities.includes("capture_publish"))
    .sort((left, right) => left.nodeID.localeCompare(right.nodeID))[0] ?? null;
}

export function acquireGlobalCaptureSlot(
  current: GlobalCaptureSlot | null,
  owner: { ownerType: CaptureSlotOwnerType; ownerID: string },
  now: number,
  leaseMs: number,
): { acquired: boolean; slot: GlobalCaptureSlot | null } {
  if (!owner.ownerID || !Number.isSafeInteger(now) || !Number.isInteger(leaseMs) || leaseMs < 1) {
    return { acquired: false, slot: current };
  }
  if (current && current.leaseUntil > now) return { acquired: false, slot: current };
  return {
    acquired: true,
    slot: { generation: (current?.generation ?? 0) + 1, ownerType: owner.ownerType, ownerID: owner.ownerID, leaseUntil: now + leaseMs },
  };
}

export function validateFencedCompletion(
  slot: GlobalCaptureSlot,
  completion: { ownerType: CaptureSlotOwnerType; ownerID: string; generation: number },
  now: number,
): boolean {
  return slot.ownerType === completion.ownerType && slot.ownerID === completion.ownerID && slot.generation === completion.generation &&
    slot.leaseUntil > now;
}

const RETRY_BACKOFF_MS = [5_000, 30_000, 120_000, 300_000] as const;

export function nextCaptureNodeRetryAt(attempt: number, now: number): number {
  const index = Math.max(0, Math.min(RETRY_BACKOFF_MS.length - 1, Math.trunc(attempt) - 1));
  return now + RETRY_BACKOFF_MS[index];
}
