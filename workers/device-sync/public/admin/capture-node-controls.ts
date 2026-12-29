import { api } from "./api.ts";
import { button, node, statusBadge } from "./ui-primitives.ts";
import type { CaptureNodeManagementSummary, PendingCaptureNodeEnrollment } from "../../src/capture-node/management-api.ts";

interface CaptureProviderControlOptions {
  ownerDocument?: Document;
  captureID: string;
  captureType: "browser-screenshot" | "api-dashboard";
  enabled: boolean;
  provider: "cloudflare" | "capture_node";
  nodeID: string | null;
  nodes: readonly CaptureNodeManagementSummary[];
  update?: (path: string, options: RequestInit) => Promise<unknown>;
  onSaved?: () => void;
}

export function createCaptureProviderControl(options: CaptureProviderControlOptions): HTMLElement | null {
  if (!options.enabled || options.captureType !== "browser-screenshot") return null;
  const ownerDocument = options.ownerDocument ?? document;
  const update = options.update ?? api;
  const root = node("div", undefined, "capture-provider-control", ownerDocument);
  const label = node("label", "Screenshot provider", undefined, ownerDocument);
  const sortedNodes = [...options.nodes].sort((left, right) => left.node_id.localeCompare(right.node_id));
  const select = createProviderSelect(options, sortedNodes, ownerDocument);
  label.append(select);
  root.append(label);
  const health = createProviderHealth(options, sortedNodes, ownerDocument);
  root.append(health);
  select.addEventListener("change", () => { void saveProviderSelection(options, select, health, update); });
  return root;
}

function createProviderSelect(options: CaptureProviderControlOptions, nodes: readonly CaptureNodeManagementSummary[], ownerDocument: Document) {
  const select = node("select", undefined, "form-control", ownerDocument);
  select.setAttribute("aria-label", "Screenshot provider");
  const cloudflareOption = node("option", "Cloudflare Browser Run", undefined, ownerDocument) as HTMLOptionElement;
  cloudflareOption.value = "cloudflare";
  select.append(cloudflareOption);
  for (const captureNode of nodes) {
    const option = node("option", `Archerfish agent ${captureNode.node_id} · ${nodeAvailability(captureNode)}`, undefined, ownerDocument) as HTMLOptionElement;
    option.value = `capture_node:${captureNode.node_id}`;
    option.disabled = captureNode.status !== "approved" || !captureNode.available;
    select.append(option);
  }
  select.value = providerControlValue(options.provider, options.nodeID);
  return select;
}

function createProviderHealth(options: CaptureProviderControlOptions, nodes: readonly CaptureNodeManagementSummary[], ownerDocument: Document) {
  const health = node("p", undefined, "muted capture-provider-control__health", ownerDocument);
  health.setAttribute("role", "status");
  const selectedNode = nodes.find((captureNode) => captureNode.node_id === options.nodeID);
  if (options.provider === "capture_node" && selectedNode && !isHealthyNode(selectedNode)) {
    health.textContent = `Assigned Archerfish agent ${selectedNode.node_id} is ${nodeAvailability(selectedNode)}. The last good screenshot stays on screen; there is no automatic Cloudflare fallback.`;
    health.classList.add("capture-provider-control__warning");
  } else if (options.provider === "capture_node" && selectedNode) {
    health.textContent = `Archerfish agent ${selectedNode.node_id} is available. Last capture: ${selectedNode.last_capture_outcome ?? "not yet captured"}.`;
  } else if (!nodes.some(isHealthyNode)) {
    health.textContent = "No approved Archerfish agent is available. Cloudflare Browser Run remains selected.";
  } else {
    health.textContent = "Cloudflare Browser Run is the current provider.";
  }
  return health;
}

function isHealthyNode(captureNode: CaptureNodeManagementSummary): boolean {
  return captureNode.status === "approved" && captureNode.available;
}

function providerControlValue(provider: CaptureProviderControlOptions["provider"], nodeID: string | null): string {
  return provider === "capture_node" && nodeID ? `capture_node:${nodeID}` : "cloudflare";
}

async function saveProviderSelection(
  options: CaptureProviderControlOptions,
  select: HTMLSelectElement,
  health: HTMLElement,
  update: NonNullable<CaptureProviderControlOptions["update"]>,
) {
  const selection = providerSelectionFromValue(select.value);
  if (!isAvailableProviderSelection(selection, options.nodes)) {
    select.value = providerControlValue(options.provider, options.nodeID);
    health.textContent = "Choose an approved, available Archerfish agent.";
    return;
  }
  select.disabled = true;
  try {
    await update(`/admin/api/captures/${encodeURIComponent(options.captureID)}/provider`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(selection),
    });
    health.textContent = providerSavedMessage(selection);
    options.onSaved?.();
  } catch (error) {
    select.value = providerControlValue(options.provider, options.nodeID);
    health.textContent = error instanceof Error ? error.message : "Provider setting could not be saved.";
    health.classList.add("capture-provider-control__warning");
  } finally {
    select.disabled = false;
  }
}

type CaptureProviderSelection = { provider: "cloudflare" } | { provider: "capture_node"; node_id: string };

function providerSelectionFromValue(value: string): CaptureProviderSelection {
  if (value === "cloudflare") return { provider: "cloudflare" };
  return { provider: "capture_node", node_id: value.startsWith("capture_node:") ? value.slice(13) : "" };
}

function isAvailableProviderSelection(selection: CaptureProviderSelection, nodes: readonly CaptureNodeManagementSummary[]): boolean {
  if (selection.provider === "cloudflare") return true;
  return nodes.some((captureNode) => captureNode.node_id === selection.node_id && isHealthyNode(captureNode));
}

function providerSavedMessage(selection: CaptureProviderSelection): string {
  return selection.provider === "cloudflare"
    ? "Cloudflare Browser Run selected."
    : `Archerfish agent ${selection.node_id} selected for this site.`;
}

interface CaptureNodeManagementPanelOptions {
  ownerDocument?: Document;
  enabled: boolean;
  nodes: readonly CaptureNodeManagementSummary[];
  pendingEnrollments: readonly PendingCaptureNodeEnrollment[];
  request?: (path: string, options: RequestInit) => Promise<unknown>;
  confirmRevoke?: (nodeID: string) => Promise<boolean>;
  onChanged?: () => void;
  onError?: (error: unknown) => void;
}

export function createCaptureNodeManagementPanel(options: CaptureNodeManagementPanelOptions): HTMLElement {
  const ownerDocument = options.ownerDocument ?? document;
  const request = options.request ?? api;
  const panel = node("section", undefined, "capture-node-management", ownerDocument);
  panel.hidden = !options.enabled;
  panel.setAttribute("aria-label", "Archerfish agent management");
  if (!options.enabled) return panel;

  panel.append(node("h2", "Archerfish agents", undefined, ownerDocument));
  panel.append(createPendingEnrollmentSection(options, ownerDocument, request));
  panel.append(createRegisteredNodeSection(options, ownerDocument, request));
  return panel;
}

function createPendingEnrollmentSection(options: CaptureNodeManagementPanelOptions, ownerDocument: Document,
  request: NonNullable<CaptureNodeManagementPanelOptions["request"]>) {
  const section = node("section", undefined, "capture-node-management__pending", ownerDocument);
  section.append(node("h3", "Pending enrollments", undefined, ownerDocument));
  if (!options.pendingEnrollments.length) {
    section.append(node("p", "No pending Archerfish agent enrollments.", "muted", ownerDocument));
    return section;
  }
  const list = node("ul", undefined, "capture-node-management__list", ownerDocument);
  for (const enrollment of options.pendingEnrollments) list.append(createEnrollmentRecord(enrollment, options, ownerDocument, request));
  section.append(list);
  return section;
}

function createEnrollmentRecord(enrollment: PendingCaptureNodeEnrollment, options: CaptureNodeManagementPanelOptions,
  ownerDocument: Document, request: NonNullable<CaptureNodeManagementPanelOptions["request"]>) {
  const item = node("li", undefined, "capture-node-management__record", ownerDocument);
  item.append(node("strong", enrollment.node_id, undefined, ownerDocument));
  item.append(node("span", ` Fingerprint ${enrollment.fingerprint} · version ${enrollment.software_version}`, "muted", ownerDocument));
  for (const decision of ["approve", "reject"] as const) {
    const action = button(decision === "approve" ? "Approve" : "Reject", decision === "approve" ? "primary" : "secondary", ownerDocument);
    action.addEventListener("click", () => { void decideEnrollment(enrollment, decision, options, request); });
    item.append(action);
  }
  return item;
}

async function decideEnrollment(enrollment: PendingCaptureNodeEnrollment, decision: "approve" | "reject",
  options: CaptureNodeManagementPanelOptions, request: NonNullable<CaptureNodeManagementPanelOptions["request"]>) {
  try {
    await request(`/admin/api/capture-nodes/enrollment-requests/${encodeURIComponent(enrollment.request_id)}/${decision}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    options.onChanged?.();
  } catch (error) { options.onError?.(error); }
}

function createRegisteredNodeSection(options: CaptureNodeManagementPanelOptions, ownerDocument: Document,
  request: NonNullable<CaptureNodeManagementPanelOptions["request"]>) {
  const section = node("section", undefined, "capture-node-management__registered", ownerDocument);
  section.append(node("h3", "Registered Archerfish agents", undefined, ownerDocument));
  if (!options.nodes.length) {
    section.append(node("p", "No Archerfish agents enrolled yet. Approve a signed agent enrollment to make an agent available for browser screenshots.",
      "muted", ownerDocument));
    return section;
  }
  const list = node("ul", undefined, "capture-node-management__list", ownerDocument);
  for (const captureNode of options.nodes) list.append(createRegisteredNodeRecord(captureNode, options, ownerDocument, request));
  section.append(list);
  return section;
}

function createRegisteredNodeRecord(captureNode: CaptureNodeManagementSummary, options: CaptureNodeManagementPanelOptions,
  ownerDocument: Document, request: NonNullable<CaptureNodeManagementPanelOptions["request"]>) {
  const item = node("li", undefined, "capture-node-management__record", ownerDocument);
  const heading = node("div", undefined, "capture-node-management__heading", ownerDocument);
  heading.append(node("strong", captureNode.node_id, undefined, ownerDocument));
  heading.append(statusBadge(nodeAvailability(captureNode), isHealthyNode(captureNode) ? "success" : "warning", ownerDocument));
  item.append(heading);
  item.append(node("p", `Version ${captureNode.software_version} · Last capture ${captureNode.last_capture_outcome ?? "none"}`,
    "muted", ownerDocument));
  if (captureNode.status !== "revoked") appendNodeActions(item, captureNode, options, ownerDocument, request);
  return item;
}

function appendNodeActions(item: HTMLElement, captureNode: CaptureNodeManagementSummary, options: CaptureNodeManagementPanelOptions,
  ownerDocument: Document, request: NonNullable<CaptureNodeManagementPanelOptions["request"]>) {
  const action = captureNode.status === "paused" ? "resume" : "pause";
  const actionButton = button(action === "resume" ? "Enable agent" : "Disable agent", "secondary", ownerDocument);
  actionButton.addEventListener("click", () => { void runNodeAction(captureNode.node_id, action, options, request); });
  const revokeButton = button("Revoke agent", "danger", ownerDocument);
  revokeButton.addEventListener("click", () => { void runNodeAction(captureNode.node_id, "revoke", options, request); });
  item.append(actionButton, revokeButton);
}

async function runNodeAction(nodeID: string, action: "pause" | "resume" | "revoke", options: CaptureNodeManagementPanelOptions,
  request: NonNullable<CaptureNodeManagementPanelOptions["request"]>) {
  try {
    if (action === "revoke" && options.confirmRevoke && !await options.confirmRevoke(nodeID)) return;
    await request(`/admin/api/capture-nodes/${encodeURIComponent(nodeID)}/${action}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    options.onChanged?.();
  } catch (error) { options.onError?.(error); }
}

function nodeAvailability(captureNode: CaptureNodeManagementSummary): string {
  if (captureNode.status !== "approved") return captureNode.status;
  return captureNode.available ? "available" : "offline";
}
