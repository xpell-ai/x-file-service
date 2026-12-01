import { FileServiceError } from "./FileServiceError.js";

type Box = { kind: string; data: number; end: number };

function invalid(): never {
  throw new FileServiceError("E_FILE_INVALID_BYTES", "Expected a non-fragmented H.264 MP4 with optional AAC audio");
}

/** Qualify a bounded browser playback profile without decoding samples. */
export function validateMp4(bytes: Buffer): void {
  let count = 0;
  const readBoxes = (start: number, end: number): Box[] => {
    const boxes: Box[] = [];
    let position = start;
    while (position < end) {
      if (++count > 512 || end - position < 8) invalid();
      const declared = bytes.readUInt32BE(position);
      const header = declared === 1 ? 16 : 8;
      if (end - position < header) invalid();
      const size = header === 16 ? bytes.readBigUInt64BE(position + 8) : BigInt(declared);
      if (size < BigInt(header) || size > BigInt(end - position)) invalid();
      const next = position + Number(size);
      boxes.push({ kind: bytes.toString("latin1", position + 4, position + 8),
        data: position + header, end: next });
      position = next;
    }
    return boxes;
  };
  const exactlyOne = (boxes: Box[], kind: string): Box => {
    const matches = boxes.filter((box) => box.kind === kind);
    if (matches.length !== 1) invalid();
    return matches[0]!;
  };
  const children = (parent: Box) => readBoxes(parent.data, parent.end);
  const top = readBoxes(0, bytes.length);
  const type = exactlyOne(top, "ftyp");
  if (top[0] !== type || type.end - type.data < 8 || (type.end - type.data) % 4 !== 0 ||
      !["isom", "iso2", "mp41", "mp42", "avc1"].includes(bytes.toString("latin1", type.data, type.data + 4)) ||
      top.some(({ kind }) => !["ftyp", "moov", "free", "skip", "mdat", "wide"].includes(kind))) invalid();
  const media = exactlyOne(top, "mdat");
  if (media.end === media.data) invalid();
  const movie = children(exactlyOne(top, "moov"));
  if (movie.some(({ kind }) => kind === "mvex")) invalid();
  const tracks = movie.filter(({ kind }) => kind === "trak");
  if (tracks.length < 1 || tracks.length > 2) invalid();
  const handlers = new Set<string>();
  for (const track of tracks) {
    const parts = children(exactlyOne(children(track), "mdia"));
    const handler = exactlyOne(parts, "hdlr");
    if (handler.end - handler.data < 12) invalid();
    const kind = bytes.toString("latin1", handler.data + 8, handler.data + 12);
    if (!["vide", "soun"].includes(kind) || handlers.has(kind)) invalid();
    handlers.add(kind);
    const clock = exactlyOne(parts, "mdhd");
    if (clock.end - clock.data < 20 || bytes[clock.data] !== 0) invalid();
    const timescale = bytes.readUInt32BE(clock.data + 12);
    const duration = bytes.readUInt32BE(clock.data + 16);
    if (timescale === 0 || duration === 0 || duration / timescale > 120) invalid();
    const sampleTable = children(exactlyOne(children(exactlyOne(parts, "minf")), "stbl"));
    const description = exactlyOne(sampleTable, "stsd");
    if (description.end - description.data < 8 || bytes.readUInt32BE(description.data + 4) !== 1) invalid();
    const sizes = exactlyOne(sampleTable, "stsz");
    if (sizes.end - sizes.data < 12) invalid();
    const uniformSize = bytes.readUInt32BE(sizes.data + 4);
    const sampleCount = bytes.readUInt32BE(sizes.data + 8);
    if (sampleCount < 1 || sampleCount > 24_000 ||
        sizes.end - sizes.data !== 12 + (uniformSize ? 0 : 4 * sampleCount)) invalid();
    const offsets = exactlyOne(sampleTable, "stco");
    const layout = exactlyOne(sampleTable, "stsc");
    if (offsets.end - offsets.data < 8 || layout.end - layout.data < 8) invalid();
    const chunks = bytes.readUInt32BE(offsets.data + 4);
    const layouts = bytes.readUInt32BE(layout.data + 4);
    if (!chunks || chunks > sampleCount || !layouts || layouts > chunks ||
        offsets.end - offsets.data !== 8 + 4 * chunks || layout.end - layout.data !== 8 + 12 * layouts) invalid();
    const entries = readBoxes(description.data + 8, description.end);
    if (entries.length !== 1) invalid();
    const entry = entries[0]!;
    let nalLengthBytes: number | undefined;
    if (kind === "vide") {
      if (!["avc1", "avc3"].includes(entry.kind) || entry.end - entry.data < 78) invalid();
      const width = bytes.readUInt16BE(entry.data + 24);
      const height = bytes.readUInt16BE(entry.data + 26);
      if (!width || !height || Math.max(width, height) > 1920 || width * height > 1920 * 1080) invalid();
      const config = exactlyOne(readBoxes(entry.data + 78, entry.end), "avcC");
      if (config.end - config.data < 7 || bytes[config.data] !== 1) invalid();
      nalLengthBytes = 1 + (bytes[config.data + 4]! & 3);
      if (nalLengthBytes === 3) invalid();
    } else if (entry.kind !== "mp4a" || entry.end - entry.data < 28) {
      invalid();
    }
    let layoutIndex = 0;
    let nextChunk = 1;
    let chunkSamples = 0;
    let sample = 0;
    let previousEnd = media.data;
    for (let chunk = 1; chunk <= chunks; chunk++) {
      if (chunk === nextChunk) {
        const index = layout.data + 8 + 12 * layoutIndex++;
        if (index + 12 > layout.end || bytes.readUInt32BE(index) !== chunk ||
            bytes.readUInt32BE(index + 8) !== 1) invalid();
        chunkSamples = bytes.readUInt32BE(index + 4);
        nextChunk = layoutIndex === layouts ? Infinity : bytes.readUInt32BE(index + 12);
        if (nextChunk <= chunk || !chunkSamples || sample + chunkSamples > sampleCount) invalid();
      }
      let offset = bytes.readUInt32BE(offsets.data + 4 + 4 * chunk);
      if (offset < previousEnd) invalid();
      for (let inChunk = 0; inChunk < chunkSamples; inChunk++) {
        if (sample >= sampleCount) invalid();
        const sampleSize = uniformSize || bytes.readUInt32BE(sizes.data + 12 + 4 * sample);
        const end = offset + sampleSize;
        if (!sampleSize || end > media.end) invalid();
        if (nalLengthBytes) {
          let position = offset;
          let picture = false;
          while (position < end) {
            if (end - position <= nalLengthBytes) invalid();
            const length = bytes.readUIntBE(position, nalLengthBytes);
            position += nalLengthBytes;
            const header = bytes[position]!;
            const type = header & 31;
            if (length === 0 || position + length > end || header & 128 || type === 0 || type > 23) invalid();
            picture ||= type >= 1 && type <= 5;
            position += length;
          }
          if (!picture) invalid();
        }
        offset = end;
        sample++;
      }
      previousEnd = offset;
    }
    if (sample !== sampleCount || layoutIndex !== layouts) invalid();
  }
  if (!handlers.has("vide")) invalid();
}
