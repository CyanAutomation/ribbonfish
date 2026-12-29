type CapturePngValidationReason = "payload_too_large" | "malformed_png" | "wrong_dimensions";
type CapturePngValidation = { ok: true; width: number; height: number } | { ok: false; reason: CapturePngValidationReason };

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CRC_POLYNOMIAL = 0xedb88320;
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
  if (bytes.byteLength < 45 || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) {
    return { ok: false, reason: "malformed_png" };
  }

  let offset = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let sawHeader = false;
  let sawImageData = false;
  let sawEnd = false;
  let chunkIndex = 0;
  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) return { ok: false, reason: "malformed_png" };
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.byteLength - offset);
    const length = view.getUint32(0);
    const typeOffset = offset + 4;
    const dataOffset = offset + 8;
    const endOffset = dataOffset + length;
    const crcOffset = endOffset;
    if (endOffset < dataOffset || crcOffset + 4 > bytes.byteLength) return { ok: false, reason: "malformed_png" };
    const type = String.fromCharCode(bytes[typeOffset], bytes[typeOffset + 1], bytes[typeOffset + 2], bytes[typeOffset + 3]);
    if (!/^[A-Za-z]{4}$/.test(type) || readUint32(bytes, crcOffset) !== pngCrc32(bytes.subarray(typeOffset, endOffset))) {
      return { ok: false, reason: "malformed_png" };
    }

    if (chunkIndex === 0) {
      if (type !== "IHDR" || length !== 13) return { ok: false, reason: "malformed_png" };
      width = readUint32(bytes, dataOffset);
      height = readUint32(bytes, dataOffset + 4);
      const bitDepth = bytes[dataOffset + 8];
      const colorType = bytes[dataOffset + 9];
      const validDepth = colorType === 0 ? [1, 2, 4, 8, 16].includes(bitDepth)
        : colorType === 2 ? [8, 16].includes(bitDepth)
          : colorType === 3 ? [1, 2, 4, 8].includes(bitDepth)
            : colorType === 4 ? [8, 16].includes(bitDepth)
              : colorType === 6 ? [8, 16].includes(bitDepth) : false;
      if (!width || !height || !validDepth || bytes[dataOffset + 10] !== 0 || bytes[dataOffset + 11] !== 0 || bytes[dataOffset + 12] > 1) {
        return { ok: false, reason: "malformed_png" };
      }
      sawHeader = true;
    } else if (type === "IHDR") {
      return { ok: false, reason: "malformed_png" };
    }

    if (type === "IDAT") {
      if (!sawHeader || sawEnd || !length) return { ok: false, reason: "malformed_png" };
      sawImageData = true;
    } else if (type === "IEND") {
      if (length !== 0 || !sawImageData) return { ok: false, reason: "malformed_png" };
      sawEnd = true;
    } else if (type !== "IHDR" && type !== "PLTE" && type.charCodeAt(0) >= 65 && type.charCodeAt(0) <= 90) {
      return { ok: false, reason: "malformed_png" };
    }

    offset = crcOffset + 4;
    chunkIndex += 1;
    if (sawEnd) break;
  }
  if (!sawHeader || !sawImageData || !sawEnd || offset !== bytes.byteLength) return { ok: false, reason: "malformed_png" };
  if (width !== expected.width || height !== expected.height) return { ok: false, reason: "wrong_dimensions" };
  return { ok: true, width, height };
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
}

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ PNG_CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}
