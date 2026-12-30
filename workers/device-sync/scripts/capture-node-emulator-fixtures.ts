import type { Server } from "node:http";
import type { Server as NetServer, Socket } from "node:net";

type QualificationServer = Server | NetServer;
const qualificationServerSockets = new WeakMap<QualificationServer, Set<Socket>>();

export interface QualificationCleanup {
  defer(label: string, cleanup: () => void | Promise<void>): void;
}

export function createQualificationCleanup(test: { after(callback: () => void | Promise<void>): void }): QualificationCleanup {
  const actions: Array<{ label: string; cleanup: () => void | Promise<void> }> = [];
  let completed = false;
  test.after(async () => {
    if (completed) return;
    completed = true;
    const failures: Error[] = [];
    for (const action of actions.reverse()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(action.cleanup),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`qualification_cleanup_timeout:${action.label}`)), 10_000);
          }),
        ]);
      } catch (error) {
        failures.push(new Error(`qualification_cleanup_failed:${action.label}`, { cause: error }));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "qualification cleanup did not complete cleanly");
  });
  return {
    defer(label, cleanup) {
      if (completed) throw new Error("qualification_cleanup_already_completed");
      actions.push({ label, cleanup });
    },
  };
}

export function trackQualificationServer<T extends QualificationServer>(server: T): T {
  if (qualificationServerSockets.has(server)) return server;
  const sockets = new Set<Socket>();
  qualificationServerSockets.set(server, sockets);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return server;
}

export function canBindEmulatorIdentity(
  current: { nodeID: string; publicKey: Uint8Array } | null,
  candidate: { nodeID: string; publicKey: Uint8Array },
) {
  if (current === null) return true;
  return current.nodeID === candidate.nodeID && Buffer.from(current.publicKey).equals(Buffer.from(candidate.publicKey));
}

export function redactQualificationSecret(logs: string, secret: string) {
  const marker = "[redacted private key]";
  let redacted = logs;
  const normalizedSecret = secret.trim();
  if (normalizedSecret) redacted = redacted.split(normalizedSecret).join(marker);
  const keyBlocks = normalizedSecret.matchAll(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----([\s\S]*?)-----END \1-----/g);
  for (const match of keyBlocks) {
    redacted = redacted.split(match[0]).join(marker);
    const encodedKey = match[2]?.replace(/\s+/g, "") ?? "";
    if (encodedKey) redacted = redacted.split(encodedKey).join(marker);
  }
  return redacted.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, marker);
}

export function assertQualificationDockerResourceRemoved(
  kind: string,
  name: string,
  removalStatus: number,
  remainingNames: readonly string[],
) {
  if (remainingNames.includes(name)) {
    throw new Error(`qualification_docker_cleanup_failed:${kind}:${name}:rm_status=${removalStatus}:resource_still_exists`);
  }
}

export async function closeQualificationServer(server: QualificationServer) {
  const sockets = qualificationServerSockets.get(server) ?? new Set<Socket>();
  const destroySockets = () => {
    for (const socket of sockets) socket.destroy();
  };
  if (!server.listening) {
    destroySockets();
    return;
  }
  await new Promise<void>((resolveClose, reject) => {
    let settled = false;
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolveClose();
    };
    const timer = setTimeout(() => {
      destroySockets();
      finish(new Error("qualification_server_close_timeout"));
    }, 5_000);
    server.close((error) => finish(error));
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    destroySockets();
  });
}

export function independentPNGDimensions(bytes: Uint8Array) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (bytes.byteLength < signature.byteLength || !Buffer.from(bytes.subarray(0, 8)).equals(signature)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = signature.byteLength;
  let state: PNGValidationState = { dimensions: null, sawIDAT: false };
  while (offset < bytes.byteLength) {
    const chunk = readPNGChunk(bytes, view, offset);
    if (!chunk) return null;
    const next = acceptPNGChunk(state, chunk, view, bytes.byteLength);
    if (!next) return null;
    if (next.complete) return next.state.dimensions;
    state = next.state;
    offset = chunk.end;
  }
  return null;
}

type PNGDimensions = { width: number; height: number };
type PNGValidationState = { dimensions: PNGDimensions | null; sawIDAT: boolean };
type PNGChunk = { type: string; length: number; dataStart: number; end: number };

function acceptPNGChunk(state: PNGValidationState, chunk: PNGChunk, view: DataView, totalLength: number) {
  if (!state.dimensions) {
    const dimensions = readPNGDimensions(chunk, view);
    return dimensions ? { state: { dimensions, sawIDAT: false }, complete: false } : null;
  }
  if (chunk.type === "IHDR") return null;
  const nextState = { dimensions: state.dimensions, sawIDAT: state.sawIDAT || chunk.type === "IDAT" };
  if (chunk.type !== "IEND") return { state: nextState, complete: false };
  if (chunk.length !== 0 || !nextState.sawIDAT || chunk.end !== totalLength) return null;
  return { state: nextState, complete: true };
}

function readPNGChunk(bytes: Uint8Array, view: DataView, offset: number) {
  if (bytes.byteLength - offset < 12) return null;
  const length = view.getUint32(offset, false);
  if (length > bytes.byteLength - offset - 12) return null;
  const typeStart = offset + 4;
  const dataStart = offset + 8;
  const dataEnd = dataStart + length;
  const end = dataEnd + 4;
  const type = Buffer.from(bytes.subarray(typeStart, dataStart)).toString("ascii");
  if (!/^[A-Za-z]{4}$/.test(type) || view.getUint32(dataEnd, false) !== pngCRC32(bytes, typeStart, dataEnd)) return null;
  return { type, length, dataStart, end };
}

function readPNGDimensions(chunk: PNGChunk, view: DataView): PNGDimensions | null {
  if (chunk.type !== "IHDR" || chunk.length !== 13) return null;
  const width = view.getUint32(chunk.dataStart, false);
  const height = view.getUint32(chunk.dataStart + 4, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

function pngCRC32(bytes: Uint8Array, start: number, end: number) {
  let crc = 0xffffffff;
  for (let offset = start; offset < end; offset += 1) {
    crc ^= bytes[offset]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}
