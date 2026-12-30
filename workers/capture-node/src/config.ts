import { readFile, stat } from "node:fs/promises";
import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { normalizeCaptureHost } from "../../device-sync/src/capture-node/egress-policy.ts";
import { encodeBase64Url } from "../../device-sync/src/capture-node/protocol.ts";

export interface CaptureNodeConfig {
  enabled: boolean;
  nodeID: string;
  apiBaseURL: URL;
  privateKey: KeyObject;
  publicKey: string;
  egressProxyURL: URL;
  allowedHosts: string[];
  softwareVersion: string;
  pollIntervalMs: number;
}

export async function loadCaptureNodeConfig(env: NodeJS.ProcessEnv): Promise<CaptureNodeConfig> {
  if (env.CAPTURE_NODE_ENABLED !== "true") throw new Error("capture_node_disabled");
  const nodeID = env.CAPTURE_NODE_ID ?? "";
  const apiBaseURL = parseHTTPSURL(env.RIBBONFISH_API_BASE_URL ?? "");
  const privateKeyPath = env.CAPTURE_NODE_PRIVATE_KEY_FILE ?? "";
  const egressProxyURL = parseProxyURL(env.CAPTURE_NODE_EGRESS_PROXY ?? "http://capture-egress:3128");
  const allowedHosts = parseHostList(env.CAPTURE_NODE_ALLOWED_HOSTS ?? "");
  const softwareVersion = env.CAPTURE_NODE_VERSION ?? "0.1.0";
  const pollIntervalMs = parseBoundedInteger(env.CAPTURE_NODE_POLL_INTERVAL_MS ?? "15000", 1000, 60_000);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(nodeID) || !apiBaseURL || !privateKeyPath || !egressProxyURL ||
      !allowedHosts.length || !softwareVersion || pollIntervalMs === null) throw new Error("capture_node_configuration_invalid");

  const keyStats = await stat(privateKeyPath);
  if (!keyStats.isFile() || (keyStats.mode & 0o077) !== 0) throw new Error("capture_node_key_permissions_invalid");
  const privateKey = createPrivateKey(await readFile(privateKeyPath));
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("capture_node_key_type_invalid");
  const publicDER = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const publicKey = encodeBase64Url(new Uint8Array(publicDER.subarray(publicDER.byteLength - 32)));
  if (!allowedHosts.includes(apiBaseURL.hostname.toLowerCase())) throw new Error("capture_node_controller_host_not_allowlisted");
  return { enabled: true, nodeID, apiBaseURL, privateKey, publicKey, egressProxyURL, allowedHosts, softwareVersion, pollIntervalMs };
}

export function parseHostList(value: string): string[] {
  if (!value.trim()) return [];
  const parts = value.split(",").map((part) => part.trim());
  if (parts.some((part) => !part)) return [];
  const hosts = parts.map(normalizeCaptureHost);
  if (hosts.some((host) => host === null) || new Set(hosts).size !== hosts.length) return [];
  return hosts as string[];
}

function parseHTTPSURL(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && !url.port ? url : null;
  } catch { return null; }
}

function parseProxyURL(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

function parseBoundedInteger(value: string, minimum: number, maximum: number): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}
