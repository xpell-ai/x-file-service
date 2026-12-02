import type { XpellFileMimeTypeV1 } from "../shared/types.js";
import { FileServiceError } from "./FileServiceError.js";

function reject(message: string): never {
  throw new FileServiceError("E_FILE_INVALID_BYTES", message);
}

function webpFrame(bytes: Buffer, kind: string, start: number, size: number) {
  if (kind === "VP8L" && size > 5 && bytes[start] === 0x2f) {
    const header = bytes.readUInt32LE(start + 1);
    if (header >>> 29) reject("Unsupported WebP bitstream version.");
    return { width: 1 + (header & 0x3fff), height: 1 + ((header >>> 14) & 0x3fff), alpha: Boolean(header & 0x10000000) };
  }
  if (kind === "VP8 " && size > 10 && bytes.readUIntBE(start + 3, 3) === 0x9d012a) {
    const tag = bytes.readUIntLE(start, 3);
    const partition = tag >>> 5;
    if (!(tag & 1) && (tag & 0x0e) <= 6 && (tag & 0x10) && partition > 0 && partition <= size - 10) {
      return { width: bytes.readUInt16LE(start + 6) & 0x3fff, height: bytes.readUInt16LE(start + 8) & 0x3fff, alpha: false };
    }
  }
  reject("Expected a complete still WebP frame.");
}

function webpSize(bytes: Buffer) {
  if (bytes.length < 30 || bytes.toString("ascii", 0, 4) !== "RIFF" ||
      bytes.toString("ascii", 8, 12) !== "WEBP" || bytes.readUInt32LE(4) + 8 !== bytes.length) {
    reject("The WebP image is incomplete.");
  }
  let cursor = 12;
  const readChunk = () => {
    if (cursor + 8 > bytes.length) reject("The WebP image is incomplete.");
    const kind = bytes.toString("latin1", cursor, cursor + 4);
    const size = bytes.readUInt32LE(cursor + 4);
    const start = cursor + 8;
    const end = start + size;
    cursor = end + (size & 1);
    if (cursor > bytes.length || ((size & 1) && bytes[end] !== 0)) reject("The WebP image is incomplete.");
    return { kind, start, size };
  };
  const first = readChunk();
  if (first.kind !== "VP8X") {
    if (cursor !== bytes.length) reject("Expected a single WebP image chunk.");
    return webpFrame(bytes, first.kind, first.start, first.size);
  }

  const flags = bytes[first.start]!;
  if (first.size !== 10 || flags & 0xc3 || bytes.readUIntBE(first.start + 1, 3) !== 0) {
    reject("Expected a supported still WebP image.");
  }
  const width = 1 + bytes.readUIntLE(first.start + 4, 3);
  const height = 1 + bytes.readUIntLE(first.start + 7, 3);
  let chunk = readChunk();
  let foundFlags = 0;
  if (chunk.kind === "ICCP" && chunk.size > 0) {
    foundFlags |= 0x20;
    chunk = readChunk();
  }
  if (chunk.kind === "ALPH") {
    const header = bytes[chunk.start]!;
    const compression = header & 3;
    if (chunk.size < 2 || header & 0xe0 || compression > 1 ||
        (compression === 0 && chunk.size !== 1 + width * height)) reject("Invalid WebP alpha data.");
    foundFlags |= 0x10;
    chunk = readChunk();
    if (chunk.kind !== "VP8 ") reject("Expected a lossy frame after WebP alpha data.");
  }
  const frame = webpFrame(bytes, chunk.kind, chunk.start, chunk.size);
  if (frame.width !== width || frame.height !== height) reject("WebP frame and canvas dimensions differ.");
  if (frame.alpha) foundFlags |= 0x10;

  for (let count = 0; cursor < bytes.length; count++) {
    if (count >= 1024) reject("The WebP image has too many chunks.");
    const metadata = readChunk();
    const flag = metadata.kind === "EXIF" ? 0x08 : metadata.kind === "XMP " ? 0x04 : 0;
    if (!flag || foundFlags & flag || metadata.size === 0) reject("Unsupported WebP metadata layout.");
    foundFlags |= flag;
  }
  if (flags !== foundFlags) reject("WebP features do not match its chunks.");
  return { width, height };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function pngCrc(bytes: Buffer, start: number, end: number) {
  let crc = 0xffffffff;
  for (let pos = start; pos < end; pos++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[pos]!) & 0xff]!;
  return (crc ^ 0xffffffff) >>> 0;
}

function pngSize(bytes: Buffer) {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") {
    reject("The PNG image is incomplete.");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (pngCrc(bytes, 12, 29) !== bytes.readUInt32BE(29)) reject("Invalid PNG image header.");
  const depths: Record<number, readonly number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  if (!depths[bytes[25]!]?.includes(bytes[24]!) || bytes[26] || bytes[27] || bytes[28]! > 1) {
    reject("Invalid PNG image header.");
  }
  let data = 0;
  let cursor = 33;
  for (let chunks = 0; cursor + 12 <= bytes.length && chunks < 1024; chunks++) {
    const size = bytes.readUInt32BE(cursor);
    const type = bytes.toString("latin1", cursor + 4, cursor + 8);
    const start = cursor;
    cursor += 12 + size;
    if (cursor > bytes.length || type === "IHDR") break;
    if (pngCrc(bytes, start + 4, cursor - 4) !== bytes.readUInt32BE(cursor - 4)) reject("Invalid PNG image chunk.");
    if (type === "acTL" || type === "fcTL" || type === "fdAT") reject("Expected a still PNG image.");
    if (type === "IDAT") data += size;
    if (type === "IEND") {
      if (!size && data && cursor === bytes.length) return { width, height };
      break;
    }
  }
  return reject("The PNG image is incomplete.");
}

function jpegSize(bytes: Buffer) {
  const frames = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
  let width = 0;
  let height = 0;
  let cursor = 2;
  let scanned = false;
  for (let segments = 0; cursor + 1 < bytes.length && segments < 1024; segments++) {
    if (bytes[cursor++] !== 0xff) break;
    while (cursor < bytes.length && bytes[cursor] === 0xff) cursor++;
    const marker = bytes[cursor++]!;
    if (marker === 0xd9) {
      if (scanned && cursor === bytes.length) return { width, height };
      break;
    }
    if (cursor + 2 > bytes.length || marker === 0xd8 || marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) break;
    const length = bytes.readUInt16BE(cursor);
    if (length < 2 || cursor + length > bytes.length) break;
    if (frames.includes(marker)) {
      if (length < 11 || width || height || length !== 8 + 3 * bytes[cursor + 7]!) break;
      height = bytes.readUInt16BE(cursor + 3);
      width = bytes.readUInt16BE(cursor + 5);
    }
    if (marker === 0xda && (!width || !height || length < 8 || length !== 6 + 2 * bytes[cursor + 2]!)) break;
    cursor += length;
    if (marker !== 0xda) continue;
    const start = cursor;
    while (cursor < bytes.length) {
      const next = bytes.indexOf(0xff, cursor);
      if (next === -1 || next + 1 >= bytes.length) return reject("The JPEG image is incomplete.");
      let flag = next + 1;
      while (bytes[flag] === 0xff) flag++;
      const code = bytes[flag]!;
      if (code === 0 || (code >= 0xd0 && code <= 0xd7)) {
        cursor = flag + 1;
        continue;
      }
      cursor = next;
      break;
    }
    if (cursor === start) break;
    scanned = true;
  }
  return reject("The JPEG image is incomplete.");
}

/** Inspect the still image envelope and bound decoded dimensions before storage. */
export function validateStillImage(bytes: Buffer, mime: XpellFileMimeTypeV1, maxPixels: number): void {
  const { width, height } = mime === "image/png" ? pngSize(bytes)
    : mime === "image/jpeg" ? jpegSize(bytes) : webpSize(bytes);
  if (!width || !height || width * height > maxPixels) {
    reject("The still image exceeds the configured pixel limit.");
  }
}
