type CapturePngValidationReason = "payload_too_large" | "malformed_png" | "wrong_dimensions";
type CapturePngValidation = { ok: true; width: number; height: number } | { ok: false; reason: CapturePngValidationReason };

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CRC_POLYNOMIAL = 0xedb88320;
const VALID_BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
const PNG_CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ CRC_POLYNOMIAL : crc >>> 1;
  return crc >>> 0;
});

export function validateCapturePng(
  bytes: Uint8Array,
  expected: { width: number; height: number; maxBytes: number },
): CapturePngValidation {
  if (bytes.byteLength > expected.maxBytes) return { ok: false, reason: "payload_too_large" };
  const png = readPng(bytes);
  if (!png) return { ok: false, reason: "malformed_png" };
  if (png.width !== expected.width || png.height !== expected.height) return { ok: false, reason: "wrong_dimensions" };
  return { ok: true, width: png.width, height: png.height };
}

function readPng(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 45 || !hasPngSignature(bytes)) return null;
  return readPngChunkStream(bytes);
}

function readPngChunkStream(bytes: Uint8Array): { width: number; height: number } | null {
  let offset = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  const state: PngChunkState = { sawHeader: false, sawImageData: false, sawEnd: false };
  let chunkIndex = 0;
  while (offset < bytes.byteLength) {
    const parsed = parsePngChunk(bytes, offset, state, chunkIndex);
    if (!parsed) return null;
    if (parsed.dimensions) ({ width, height } = parsed.dimensions);
    offset = parsed.nextOffset;
    chunkIndex += 1;
    if (parsed.done) break;
  }
  return state.sawHeader && state.sawImageData && state.sawEnd && offset === bytes.byteLength ? { width, height } : null;
}

interface PngChunk {
  type: string;
  length: number;
  dataOffset: number;
  nextOffset: number;
}

interface PngChunkState {
  sawHeader: boolean;
  sawImageData: boolean;
  sawEnd: boolean;
}

interface ParsedPngChunk {
  nextOffset: number;
  dimensions: { width: number; height: number } | null;
  done: boolean;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return PNG_SIGNATURE.every((value, index) => bytes[index] === value);
}

function readPngChunk(bytes: Uint8Array, offset: number): PngChunk | null {
  if (offset + 12 > bytes.byteLength) return null;
  const length = readUint32(bytes, offset);
  const dataOffset = offset + 8;
  const crcOffset = dataOffset + length;
  if (crcOffset < dataOffset || crcOffset + 4 > bytes.byteLength) return null;
  const typeOffset = offset + 4;
  const type = String.fromCharCode(bytes[typeOffset], bytes[typeOffset + 1], bytes[typeOffset + 2], bytes[typeOffset + 3]);
  if (!/^[A-Za-z]{4}$/.test(type) || readUint32(bytes, crcOffset) !== pngCrc32(bytes.subarray(typeOffset, crcOffset))) return null;
  return { type, length, dataOffset, nextOffset: crcOffset + 4 };
}

function parsePngChunk(bytes: Uint8Array, offset: number, state: PngChunkState, chunkIndex: number): ParsedPngChunk | null {
  const chunk = readPngChunk(bytes, offset);
  if (!chunk) return null;
  const dimensions = chunkIndex === 0 ? readPngHeader(bytes, chunk) : null;
  if (chunkIndex === 0 && !dimensions || chunkIndex > 0 && chunk.type === "IHDR") return null;
  if (dimensions) state.sawHeader = true;
  if (!acceptPngChunk(chunk, state)) return null;
  return { nextOffset: chunk.nextOffset, dimensions, done: state.sawEnd };
}

function readPngHeader(bytes: Uint8Array, chunk: PngChunk): { width: number; height: number } | null {
  if (chunk.type !== "IHDR" || chunk.length !== 13) return null;
  const width = readUint32(bytes, chunk.dataOffset);
  const height = readUint32(bytes, chunk.dataOffset + 4);
  if (!width || !height || !isValidPngColor(bytes, chunk.dataOffset) || !isValidPngMethods(bytes, chunk.dataOffset)) return null;
  return { width, height };
}

function isValidPngColor(bytes: Uint8Array, dataOffset: number): boolean {
  return VALID_BIT_DEPTHS[bytes[dataOffset + 9]]?.includes(bytes[dataOffset + 8]) ?? false;
}

function isValidPngMethods(bytes: Uint8Array, dataOffset: number): boolean {
  return bytes[dataOffset + 10] === 0 && bytes[dataOffset + 11] === 0 && bytes[dataOffset + 12] <= 1;
}

function acceptPngChunk(chunk: PngChunk, state: PngChunkState): boolean {
  if (chunk.type === "IDAT") return acceptImageData(chunk, state);
  if (chunk.type === "IEND") return acceptEnd(chunk, state);
  return isKnownOrAncillaryChunk(chunk.type);
}

function acceptImageData(chunk: PngChunk, state: PngChunkState): boolean {
  if (!state.sawHeader || state.sawEnd || !chunk.length) return false;
  state.sawImageData = true;
  return true;
}

function acceptEnd(chunk: PngChunk, state: PngChunkState): boolean {
  if (chunk.length !== 0 || !state.sawImageData) return false;
  state.sawEnd = true;
  return true;
}

function isKnownOrAncillaryChunk(type: string): boolean {
  return type === "IHDR" || type === "PLTE" || type.charCodeAt(0) < 65 || type.charCodeAt(0) > 90;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
}

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ PNG_CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}
