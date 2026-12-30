import type { CaptureRenderSpec } from "./protocol.ts";

const MAX_CAPTURE_PIXELS = 3840 * 2160;
const BLOCKED_IPV4_PREFIXES: readonly (readonly [number, number])[] = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8],
  [0xa9fe0000, 16], [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24],
  [0xc0586300, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24],
  [0xcb007100, 24], [0xe0000000, 4], [0xf0000000, 4],
];

function ipv4Octets(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const values = parts.map(Number);
  return values.some((value) => value < 0 || value > 255) ? null : values;
}

function ipv6Words(address: string): number[] | null {
  const value = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  if (!hasIPv6TextSyntax(value)) return null;
  const halves = value.split("::");
  if (halves.length > 2) return null;
  return halves.length === 1 ? parseUncompressedIPv6(halves[0]) : parseCompressedIPv6(halves);
}

function hasIPv6TextSyntax(value: string): boolean {
  return value.includes(":") && !value.includes("%") && !value.includes(".");
}

function parseUncompressedIPv6(value: string): number[] | null {
  const words = parseIPv6Side(value);
  return words?.length === 8 ? words : null;
}

function parseCompressedIPv6(halves: string[]): number[] | null {
  const left = parseIPv6Side(halves[0]);
  if (!left) return null;
  const right = parseIPv6Side(halves[1]);
  if (!right) return null;
  const gapLength = 8 - left.length - right.length;
  if (gapLength < 1) return null;
  return [...left, ...Array(gapLength).fill(0), ...right];
}

function parseIPv6Side(value: string): number[] | null {
  if (!value) return [];
  const parts = value.split(":");
  if (parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null;
  return parts.map((part) => Number.parseInt(part, 16));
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
  const words = ipv6Words(address);
  if (octets) return !isBlockedIPv4(octets);
  return words ? isPublicIPv6(words) : false;
}

function isBlockedIPv4(octets: number[]): boolean {
  const address = octets.reduce((value, octet) => value * 256 + octet, 0);
  return BLOCKED_IPV4_PREFIXES.some(([network, bits]) => {
    const divisor = 2 ** (32 - bits);
    return Math.floor(address / divisor) === Math.floor(network / divisor);
  });
}

function isPublicIPv6(words: number[]): boolean {
  const first = words[0];
  const globalUnicast = first >= 0x2000 && first < 0x4000;
  return globalUnicast && !isIPv6LoopbackOrMapped(words) && !isIPv6Reserved(words);
}

function isIPv6LoopbackOrMapped(words: number[]): boolean {
  const zeroPrefix = words.slice(0, 7).every((word) => word === 0);
  return words.every((word) => word === 0) || zeroPrefix && words[7] === 1 ||
    words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff;
}

function isIPv6Reserved(words: number[]): boolean {
  const first = words[0];
  const second = words[1];
  return first === 0x2002 || first === 0x3fff && second <= 0x0fff ||
    first === 0x2001 && (second <= 0x03ff || second === 0x0db8);
}

type CaptureRenderSpecError = "invalid_url" | "host_not_allowlisted" | "invalid_viewport" | "invalid_timeout" | "invalid_selector";
type CaptureRenderSpecResult = { ok: true } | { ok: false; reason: CaptureRenderSpecError };

export function validateCaptureRenderSpec(render: CaptureRenderSpec): CaptureRenderSpecResult {
  const hostError = validateRenderHost(render);
  if (hostError) return { ok: false, reason: hostError };
  if (!isValidRenderViewport(render.viewport)) return { ok: false, reason: "invalid_viewport" };
  if (!Number.isInteger(render.timeout_ms) || render.timeout_ms < 1000 || render.timeout_ms > 45_000) {
    return { ok: false, reason: "invalid_timeout" };
  }
  if (render.wait_for_selector !== null && (typeof render.wait_for_selector !== "string" ||
      render.wait_for_selector.length > 256 || /[\u0000-\u001f]/.test(render.wait_for_selector))) {
    return { ok: false, reason: "invalid_selector" };
  }
  return { ok: true };
}

function validateRenderHost(render: CaptureRenderSpec): CaptureRenderSpecError | null {
  const url = parsePublicHTTPSURL(render.url);
  if (!url) return "invalid_url";
  return hasExactAllowedHost(url.hostname, render.allowed_hosts) ? null : "host_not_allowlisted";
}

function parsePublicHTTPSURL(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && (!url.port || url.port === "443") && !url.hash ? url : null;
  } catch {
    return null;
  }
}

function hasExactAllowedHost(hostname: string, allowedHosts: unknown): boolean {
  if (!Array.isArray(allowedHosts)) return false;
  const host = normalizeCaptureHost(hostname);
  if (!host) return false;
  const normalized = allowedHosts.map((entry) => typeof entry === "string" ? normalizeCaptureHost(entry) : null);
  return normalized.length > 0 && normalized.every((entry) => entry !== null) && normalized.includes(host);
}

function isValidRenderViewport(viewport: CaptureRenderSpec["viewport"]): boolean {
  if (!viewport || typeof viewport !== "object") return false;
  const { width, height } = viewport;
  return Number.isInteger(width) && Number.isInteger(height) && width >= 320 && width <= 3840 && height >= 240 && height <= 2160 &&
    width * height <= MAX_CAPTURE_PIXELS;
}
