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
  const label = node("label", "Capture provider", undefined, ownerDocument);
  const select = node("select", undefined, "form-control", ownerDocument);
  select.setAttribute("aria-label", "Capture provider");
  const cloudflareOption = node("option", "Cloudflare Browser Run", undefined, ownerDocument) as HTMLOptionElement;
  cloudflareOption.value = "cloudflare";
  select.append(cloudflareOption);

  const sortedNodes = [...options.nodes].sort((left, right) => left.node_id.localeCompare(right.node_id));
  for (const captureNode of sortedNodes) {
    const healthy = captureNode.status === "approved" && captureNode.available;
    const option = node("option", `${captureNode.node_id} · ${nodeAvailability(captureNode)}`, undefined, ownerDocument) as HTMLOptionElement;
    option.value = `capture_node:${captureNode.node_id}`;
    option.disabled = !healthy;
    select.append(option);
  }
  select.value = options.provider === "capture_node" && options.nodeID
    ? `capture_node:${options.nodeID}`
    : "cloudflare";
  label.append(select);
  root.append(label);

  const health = node("p", undefined, "muted capture-provider-control__health", ownerDocument);
  health.setAttribute("role", "status");
  const selectedNode = options.nodes.find((captureNode) => captureNode.node_id === options.nodeID);
  if (options.provider === "capture_node" && selectedNode && (selectedNode.status !== "approved" || !selectedNode.available)) {
    health.textContent = `Assigned node ${selectedNode.node_id} is ${nodeAvailability(selectedNode)}. The last good screenshot stays on screen; there is no automatic Cloudflare fallback.`;
    health.classList.add("capture-provider-control__warning");
  } else if (options.provider === "capture_node" && selectedNode) {
    health.textContent = `${selectedNode.node_id} is available. Last capture: ${selectedNode.last_capture_outcome ?? "not yet captured"}.`;
  } else if (!sortedNodes.some((captureNode) => captureNode.status === "approved" && captureNode.available)) {
    health.textContent = "No approved capture node is available. Cloudflare Browser Run remains selected.";
  } else {
    health.textContent = "Cloudflare Browser Run is the current provider.";
  }
  root.append(health);

  select.addEventListener("change", async () => {
    const selected = select.value;
    const selection = selected === "cloudflare"
      ? { provider: "cloudflare" as const }
      : { provider: "capture_node" as const, node_id: selected.slice("capture_node:".length) };
    const nodeChoice = selection.provider === "capture_node"
      ? options.nodes.find((captureNode) => captureNode.node_id === selection.node_id)
      : null;
    if (selection.provider === "capture_node" && (!nodeChoice || nodeChoice.status !== "approved" || !nodeChoice.available)) {
      select.value = options.provider === "capture_node" && options.nodeID ? `capture_node:${options.nodeID}` : "cloudflare";
      health.textContent = "Choose an approved, available capture node.";
      return;
    }
    select.disabled = true;
    try {
      await update(`/admin/api/captures/${encodeURIComponent(options.captureID)}/provider`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(selection),
      });
      health.textContent = selection.provider === "cloudflare"
        ? "Cloudflare Browser Run selected."
        : `${selection.node_id} selected. This site will use the approved capture node.`;
      options.onSaved?.();
    } catch (error) {
      select.value = options.provider === "capture_node" && options.nodeID ? `capture_node:${options.nodeID}` : "cloudflare";
      health.textContent = error instanceof Error ? error.message : "Provider setting could not be saved.";
      health.classList.add("capture-provider-control__warning");
    } finally {
      select.disabled = false;
    }
  });
  return root;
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
  panel.setAttribute("aria-label", "Capture node management");
  if (!options.enabled) return panel;

  panel.append(node("h2", "Capture nodes", undefined, ownerDocument));
  const pendingSection = node("section", undefined, "capture-node-management__pending", ownerDocument);
  pendingSection.append(node("h3", "Pending enrollments", undefined, ownerDocument));
  if (!options.pendingEnrollments.length) {
    pendingSection.append(node("p", "No pending capture-node enrollments.", "muted", ownerDocument));
  } else {
    const list = node("ul", undefined, "capture-node-management__list", ownerDocument);
    for (const enrollment of options.pendingEnrollments) {
      const item = node("li", undefined, "capture-node-management__record", ownerDocument);
      item.append(node("strong", enrollment.node_id, undefined, ownerDocument));
      item.append(node("span", ` Fingerprint ${enrollment.fingerprint} · version ${enrollment.software_version}`, "muted", ownerDocument));
      const decide = async (decision: "approve" | "reject") => {
        try {
          await request(`/admin/api/capture-nodes/enrollment-requests/${encodeURIComponent(enrollment.request_id)}/${decision}`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
          });
          options.onChanged?.();
        } catch (error) { options.onError?.(error); }
      };
      const approve = button("Approve", "primary", ownerDocument);
      approve.addEventListener("click", () => { void decide("approve"); });
      const reject = button("Reject", "secondary", ownerDocument);
      reject.addEventListener("click", () => { void decide("reject"); });
      item.append(approve, reject);
      list.append(item);
    }
    pendingSection.append(list);
  }
  panel.append(pendingSection);

  const nodeSection = node("section", undefined, "capture-node-management__registered", ownerDocument);
  nodeSection.append(node("h3", "Registered nodes", undefined, ownerDocument));
  if (!options.nodes.length) {
    nodeSection.append(node("p", "No capture nodes enrolled yet. Approve a signed node enrollment to make a node available for browser screenshots.",
      "muted", ownerDocument));
  } else {
    const list = node("ul", undefined, "capture-node-management__list", ownerDocument);
    for (const captureNode of options.nodes) {
      const item = node("li", undefined, "capture-node-management__record", ownerDocument);
      const heading = node("div", undefined, "capture-node-management__heading", ownerDocument);
      heading.append(node("strong", captureNode.node_id, undefined, ownerDocument));
      heading.append(statusBadge(nodeAvailability(captureNode), captureNode.status === "approved" && captureNode.available ? "success" : "warning", ownerDocument));
      item.append(heading);
      item.append(node("p", `Version ${captureNode.software_version} · Last capture ${captureNode.last_capture_outcome ?? "none"}`,
        "muted", ownerDocument));
      if (captureNode.status !== "revoked") {
        const action = captureNode.status === "paused" ? "resume" : "pause";
        const actionButton = button(action === "resume" ? "Enable node" : "Disable node", "secondary", ownerDocument);
        actionButton.addEventListener("click", () => { void runNodeAction(action); });
        const revokeButton = button("Revoke node", "danger", ownerDocument);
        revokeButton.addEventListener("click", () => { void runNodeAction("revoke"); });
        item.append(actionButton, revokeButton);
      }
      async function runNodeAction(action: "pause" | "resume" | "revoke") {
        try {
          if (action === "revoke" && options.confirmRevoke && !await options.confirmRevoke(captureNode.node_id)) return;
          await request(`/admin/api/capture-nodes/${encodeURIComponent(captureNode.node_id)}/${action}`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
          });
          options.onChanged?.();
        } catch (error) { options.onError?.(error); }
      }
      list.append(item);
    }
    nodeSection.append(list);
  }
  panel.append(nodeSection);
  return panel;
}

function nodeAvailability(captureNode: CaptureNodeManagementSummary): string {
  if (captureNode.status !== "approved") return captureNode.status;
  return captureNode.available ? "available" : "offline";
}
