import type { CaptureRenderSpec } from "./protocol.ts";

const MAX_CAPTURE_PIXELS = 3840 * 2160;

function ipv4Octets(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const values = parts.map(Number);
  return values.some((value) => value < 0 || value > 255) ? null : values;
}

function ipv6Words(address: string): number[] | null {
  const value = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  if (!value.includes(":") || value.includes("%") || value.includes(".")) return null;
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const parts = [...left, ...right];
  if (parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null;
  if (halves.length === 1 && parts.length !== 8) return null;
  if (halves.length === 2 && parts.length >= 8) return null;
  return [...left.map((part) => Number.parseInt(part, 16)), ...Array(Math.max(0, 8 - parts.length)).fill(0),
    ...right.map((part) => Number.parseInt(part, 16))];
}

function isIpAddress(address: string): boolean {
  return ipv4Octets(address) !== null || ipv6Words(address) !== null;
}

export function normalizeCaptureHost(value: string): string | null {
  const host = value.toLowerCase();
  if (host.length < 1 || host.length > 253 || host.endsWith(".") || host.startsWith(".") || host.includes("..") ||
      !/^[a-z0-9.-]+$/.test(host) || isIpAddress(host)) return null;
  const labels = host.split(".");
  if (labels.some((label) => label.length < 1 || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) return null;
  return host;
}

export function validateCaptureNavigation(value: string, allowedHosts: readonly string[]): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || url.hash) return false;
    const host = normalizeCaptureHost(url.hostname);
    if (!host) return false;
    const normalized = allowedHosts.map(normalizeCaptureHost);
    return normalized.includes(host);
  } catch {
    return false;
  }
}

export function validateResolvedCaptureHost(hostValue: string, addresses: readonly string[], allowedHosts: readonly string[]): string[] | null {
  const host = normalizeCaptureHost(hostValue);
  const normalizedAllowed = allowedHosts.map(normalizeCaptureHost);
  if (!host || !normalizedAllowed.includes(host) || !addresses.length || addresses.some((address) => !isPublicCaptureAddress(address))) return null;
  return [...addresses];
}

export function isPublicCaptureAddress(address: string): boolean {
  const octets = ipv4Octets(address);
  if (octets) {
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || (b === 0 && c <= 2) || (b === 88 && c === 99))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  const words = ipv6Words(address);
  if (!words) return false;
  if (words.every((word) => word === 0) || words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return false;
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff) return false;
  const first = words[0];
  if (first < 0x2000 || first >= 0x4000) return false; // Only global unicast 2000::/3.
  if (first === 0x2002 || first === 0x3fff && words[1] <= 0x0fff) return false;
  if (words[0] === 0x2001 && (words[1] <= 0x03ff || words[1] === 0x0db8)) return false;
  return true;
}

export type CaptureRenderSpecError = "invalid_url" | "host_not_allowlisted" | "invalid_viewport" | "invalid_timeout" | "invalid_selector";
export type CaptureRenderSpecResult = { ok: true } | { ok: false; reason: CaptureRenderSpecError };

export function validateCaptureRenderSpec(render: CaptureRenderSpec): CaptureRenderSpecResult {
  let url: URL;
  try {
    url = new URL(render.url);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443") || url.hash) {
    return { ok: false, reason: "invalid_url" };
  }
  const host = normalizeCaptureHost(url.hostname);
  const allowedHosts = render.allowed_hosts.map(normalizeCaptureHost);
  if (!host || !allowedHosts.includes(host) || allowedHosts.some((entry) => entry === null)) {
    return { ok: false, reason: "host_not_allowlisted" };
  }
  const { width, height } = render.viewport;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || width > 3840 || height < 240 || height > 2160 ||
      width * height > MAX_CAPTURE_PIXELS) return { ok: false, reason: "invalid_viewport" };
  if (!Number.isInteger(render.timeout_ms) || render.timeout_ms < 1000 || render.timeout_ms > 45_000) {
    return { ok: false, reason: "invalid_timeout" };
  }
  if (render.wait_for_selector !== null && (render.wait_for_selector.length > 256 || /[\u0000-\u001f]/.test(render.wait_for_selector))) {
    return { ok: false, reason: "invalid_selector" };
  }
  return { ok: true };
}
