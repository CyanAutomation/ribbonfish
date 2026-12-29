import type { CaptureNodeCapability, CaptureNodeStatus, DevicePrincipalRole } from "./protocol.ts";

export interface CapturePrincipal {
  role: DevicePrincipalRole;
  status: CaptureNodeStatus | "enabled" | "disabled";
  capabilities: readonly string[];
}

export function canClaimCapture(principal: CapturePrincipal): boolean {
  return principal.role === "capture_node" && principal.status === "approved" &&
    principal.capabilities.includes("capture_claim");
}

export function canPublishCapture(principal: CapturePrincipal): boolean {
  return principal.role === "capture_node" && principal.status === "approved" &&
    principal.capabilities.includes("capture_publish");
}

export function canAccessAdmin(principal: CapturePrincipal): boolean {
  return principal.role === "administrator" && principal.status === "enabled";
}
