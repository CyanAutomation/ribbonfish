export function canBindEmulatorIdentity(
  current: { nodeID: string; publicKey: Uint8Array } | null,
  candidate: { nodeID: string; publicKey: Uint8Array },
) {
  if (current === null) return true;
  return current.nodeID === candidate.nodeID && Buffer.from(current.publicKey).equals(Buffer.from(candidate.publicKey));
}

export async function closeQualificationServer(server: import("node:http").Server) {
  if (!server.listening) return;
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => error ? reject(error) : resolveClose());
    server.closeAllConnections();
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
