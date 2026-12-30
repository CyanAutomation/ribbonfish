import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";
import { normalizeCaptureHost, validateResolvedCaptureHost } from "../../device-sync/src/capture-node/egress-policy.ts";

export function parseConnectAuthority(value: string): { hostname: string; port: 443 } | null {
  const match = value.match(/^([A-Za-z0-9.-]+):443$/);
  if (!match) return null;
  const hostname = normalizeCaptureHost(match[1]);
  return hostname ? { hostname, port: 443 } : null;
}

export function createRestrictedConnectProxy(options: {
  allowedHosts: readonly string[];
  resolve?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  connect?: typeof connect;
}) {
  const allowedHosts = options.allowedHosts.map(normalizeCaptureHost);
  if (!allowedHosts.length || allowedHosts.some((host) => host === null)) throw new Error("capture_egress_allowlist_invalid");
  const resolve = options.resolve ?? ((hostname: string) => lookup(hostname, { all: true, verbatim: true }));
  const connectToAddress = options.connect ?? connect;
  const server = createServer((_request, response) => {
    response.writeHead(405, { Connection: "close" }).end();
  });
  server.on("connect", (request, client, head) => {
    void connectAllowedTarget(request.url ?? "", client, head, allowedHosts as string[], resolve, connectToAddress);
  });
  server.on("clientError", (_error, socket) => rejectSocket(socket));
  return server;
}

export async function resolvePinnedCaptureTarget(
  authority: string,
  allowedHosts: readonly string[],
  resolve: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<{ hostname: string; address: string; family: number; port: 443 } | null> {
  const target = parseConnectAuthority(authority);
  if (!target || !allowedHosts.includes(target.hostname)) return null;
  let addresses: Array<{ address: string; family: number }>;
  try { addresses = await resolve(target.hostname); } catch { return null; }
  const publicAddresses = validateResolvedCaptureHost(target.hostname, addresses.map(({ address }) => address), allowedHosts);
  if (!publicAddresses) return null;
  const selected = addresses.find(({ address }) => address === publicAddresses[0]);
  return selected ? { hostname: target.hostname, address: selected.address, family: selected.family, port: target.port } : null;
}

async function connectAllowedTarget(
  authority: string,
  client: Duplex,
  head: Buffer,
  allowedHosts: readonly string[],
  resolve: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
  connectToAddress: typeof connect,
) {
  const target = await resolvePinnedCaptureTarget(authority, allowedHosts, resolve);
  if (!target) return rejectSocket(client);
  const upstream = connectToAddress({ host: target.address, port: target.port, family: target.family });
  const timeout = setTimeout(() => {
    rejectSocket(client);
    upstream.destroy();
  }, 5000);
  upstream.once("connect", () => {
    clearTimeout(timeout);
    if (client.destroyed) { upstream.destroy(); return; }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.byteLength) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.once("error", () => {
    clearTimeout(timeout);
    rejectSocket(client);
  });
  client.once("error", () => upstream.destroy());
  client.once("close", () => upstream.destroy());
}

function rejectSocket(socket: Duplex) {
  if (socket.destroyed) return;
  socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}
