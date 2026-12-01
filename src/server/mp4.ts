import { FileServiceError } from "./FileServiceError.js";

type Box = { kind: string; data: number; end: number };
const MAX_SECONDS = 120;
const MAX_SAMPLES = 24_000;
const MAX_SIDE = 1920;
const MAX_PIXELS = 1920 * 1080;
const MAX_FRAME_RATE = 120;
const AVC_LEVELS = [10, 11, 12, 13, 20, 21, 22, 30, 31, 32, 40, 41, 42];

function invalid(): never {
  throw new FileServiceError("E_FILE_INVALID_BYTES", "Expected a bounded, video-only H.264 MP4");
}

function h264Bits(nal: Buffer, maxBytes = nal.length - 1) {
  // Strip emulation-prevention bytes from the parameter set or slice header.
  const rbsp = new Uint8Array(Math.min(nal.length - 1, maxBytes));
  let size = 0;
  let zeros = 0;
  for (let index = 1; index < nal.length && size < rbsp.length; index++) {
    const byte = nal[index]!;
    if (zeros === 2 && byte <= 3) {
      if (byte !== 3 || index + 1 >= nal.length || nal[index + 1]! > 3) invalid();
      zeros = 0;
      continue;
    }
    rbsp[size++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  let offset = 0;
  const bits = (count: number) => {
    if (offset + count > size * 8) invalid();
    let value = 0;
    for (let bit = 0; bit < count; bit++, offset++) {
      value = value * 2 + ((rbsp[offset >>> 3]! >>> (7 - (offset & 7))) & 1);
    }
    return value;
  };
  const ue = (max: number) => {
    let leading = 0;
    while (!bits(1)) {
      if (++leading > 24) invalid();
    }
    const value = 2 ** leading - 1 + bits(leading);
    if (value > max) invalid();
    return value;
  };
  const se = (max: number) => {
    const value = ue(2 * max);
    return value % 2 ? (value + 1) / 2 : -value / 2;
  };
  const trailing = () => {
    const remaining = size * 8 - offset;
    return remaining > 0 && remaining <= 8 &&
      (rbsp[offset >>> 3]! & ((1 << remaining) - 1)) === 1 << (remaining - 1);
  };
  return { bits, ue, se, trailing };
}

function checkVui(reader: ReturnType<typeof h264Bits>, macroblocks: number, references: number): void {
  const { bits, ue } = reader;
  if (bits(1)) {
    const aspect = bits(8);
    if (aspect > 1 && (aspect !== 255 || bits(16) !== 1 || bits(16) !== 1)) invalid();
  }
  if (bits(1)) bits(1); // overscan
  if (bits(1)) {
    bits(4); // video format and full-range flag
    if (bits(1)) bits(24); // colour description
  }
  if (bits(1)) {
    ue(5);
    ue(5);
  }
  if (bits(1)) {
    if (!bits(32) || !bits(32)) invalid();
    bits(1);
  }
  if (bits(1) || bits(1)) invalid(); // HRD parameters are outside this profile.
  bits(1); // pic_struct_present_flag
  if (bits(1)) {
    bits(1);
    ue(16);
    ue(16);
    ue(16);
    ue(16);
    const reorder = ue(16);
    const buffering = ue(16);
    if (buffering < references || reorder > buffering || macroblocks * buffering > 32_768) invalid();
  }
}

function avcConfiguration(config: Buffer, width: number, height: number) {
  if (config.length < 11 || config[0] !== 1 || (config[4]! & 0xfc) !== 0xfc || config[5] !== 0xe1) invalid();
  const lengthBytes = 1 + (config[4]! & 3);
  if (lengthBytes === 3) invalid();
  let index = 6;
  const parameterSet = (type: number) => {
    if (index + 2 > config.length) invalid();
    const length = config.readUInt16BE(index);
    index += 2;
    if (length < 2 || length > 1024 || index + length > config.length ||
        (config[index]! & 0x9f) !== type || !(config[index]! & 0x60)) invalid();
    const nal = config.subarray(index, index + length);
    index += length;
    return h264Bits(nal);
  };
  const sps = parameterSet(7);
  const { bits, ue, se } = sps;
  const profile = bits(8);
  const compatibility = bits(8);
  const level = bits(8);
  if (![66, 77, 100].includes(profile) || profile !== config[1] || compatibility !== config[2] ||
      level !== config[3] || (compatibility & 3) !== 0 || !AVC_LEVELS.includes(level)) invalid();
  const spsId = ue(31);
  // High profile uses the ordinary 8-bit, 4:2:0 format and default matrices.
  if (profile === 100 && (ue(3) !== 1 || ue(6) !== 0 || ue(6) !== 0 || bits(1) || bits(1))) invalid();
  const frameBits = 4 + ue(12);
  const order = ue(2);
  const orderBits = order === 0 ? 4 + ue(12) : 0;
  if (order === 1) invalid();
  const references = ue(16);
  if (bits(1)) invalid(); // gaps_in_frame_num_value_allowed_flag
  const columns = 1 + ue(MAX_SIDE / 16 - 1);
  const rows = 1 + ue(MAX_SIDE / 16 - 1);
  const macroblocks = columns * rows;
  if (macroblocks > 8160 || macroblocks * references > 32_768 || !bits(1)) invalid();
  bits(1); // direct_8x8_inference_flag
  let croppedWidth = columns * 16;
  let croppedHeight = rows * 16;
  if (bits(1)) {
    croppedWidth -= 2 * (ue(MAX_SIDE / 2) + ue(MAX_SIDE / 2));
    croppedHeight -= 2 * (ue(MAX_SIDE / 2) + ue(MAX_SIDE / 2));
  }
  if (croppedWidth !== width || croppedHeight !== height) invalid();
  if (bits(1)) checkVui(sps, macroblocks, references);
  if (!sps.trailing()) invalid();

  if (config[index++] !== 1) invalid();
  const pps = parameterSet(8);
  const ppsId = pps.ue(255);
  if (pps.ue(31) !== spsId || (pps.bits(1) && profile === 66)) invalid();
  const bottomFieldOrder = Boolean(pps.bits(1));
  pps.ue(0); // slice groups
  pps.ue(31);
  pps.ue(31);
  pps.bits(1);
  if (pps.bits(2) > 2) invalid();
  pps.se(26);
  pps.se(26);
  pps.se(12);
  pps.bits(3);
  if (!pps.trailing()) {
    if (profile !== 100) invalid();
    pps.bits(1); // transform_8x8_mode_flag
    if (pps.bits(1)) invalid(); // non-default scaling matrices
    pps.se(12);
    if (!pps.trailing()) invalid();
  }

  if (index !== config.length) {
    if (profile !== 100 || config.length - index !== 4 ||
        !config.subarray(index).equals(Buffer.from([0xfd, 0xf8, 0xf8, 0]))) invalid();
  }
  return { lengthBytes, ppsId, macroblocks, frameBits, orderBits, bottomFieldOrder };
}

function playbackBounds(bytes: Buffer, timing: Box, composition: Box | undefined, count: number,
  duration: number, timescale: number) {
  function runs(box: Box, signed: boolean) {
    if (box.end - box.data < 16) invalid();
    const flags = bytes.readUInt32BE(box.data);
    const entries = bytes.readUInt32BE(box.data + 4);
    if ((flags !== 0 && (!signed || flags !== 0x01000000)) || entries > count ||
        box.end - box.data !== 8 + entries * 8) invalid();
    const values: number[] = [];
    for (let pos = box.data + 8; pos < box.end; pos += 8) {
      const repeat = bytes.readUInt32BE(pos);
      const value = flags ? bytes.readInt32BE(pos + 4) : bytes.readUInt32BE(pos + 4);
      if (!repeat || repeat > count - values.length || (!signed && value * MAX_FRAME_RATE < timescale)) invalid();
      for (let sample = 0; sample < repeat; sample++) values.push(value);
    }
    if (values.length !== count) invalid();
    return values;
  }
  const deltas = runs(timing, false);
  const offsets = composition ? runs(composition, true) : undefined;
  let decode = 0;
  const segments = deltas.map((length, index) => {
    const start = decode + (offsets?.[index] ?? 0);
    decode += length;
    if (start < 0 || decode > duration) invalid();
    return { start, end: start + length };
  });
  if (decode !== duration) invalid();
  if (offsets) segments.sort((a, b) => a.start - b.start);
  const start = segments[0]!.start;
  let end = start;
  for (const frame of segments) {
    if (frame.start !== end) invalid();
    end = frame.end;
  }
  return { start, end };
}

function unscaledMatrix(bytes: Buffer, offset: number): boolean {
  return bytes.subarray(offset, offset + 36).equals(
    Buffer.from("000100000000000000000000000000000001000000000000000000000000000040000000", "hex")
  );
}

/** Qualify a bounded browser playback profile without decoding sample bodies. */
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
  const select = (boxes: Box[], kind: string, optional = false): Box | undefined => {
    const matches = boxes.filter((box) => box.kind === kind);
    if (matches.length > 1 || (!optional && !matches.length)) invalid();
    return matches[0];
  };
  const one = (boxes: Box[], kind: string) => select(boxes, kind)!;
  const children = (parent: Box) => readBoxes(parent.data, parent.end);
  const top = readBoxes(0, bytes.length);
  const type = one(top, "ftyp");
  if (top[0] !== type || type.end - type.data < 8 || (type.end - type.data) % 4 !== 0 ||
      !["isom", "iso2", "mp41", "mp42", "avc1"].includes(bytes.toString("latin1", type.data, type.data + 4)) ||
      top.some(({ kind }) => !["ftyp", "moov", "free", "skip", "mdat", "wide"].includes(kind))) invalid();

  const media = one(top, "mdat");
  if (media.end === media.data) invalid();
  const movie = children(one(top, "moov"));
  if (movie.some(({ kind }) => !["mvhd", "trak", "udta", "meta", "free"].includes(kind))) invalid();
  const movieHeader = one(movie, "mvhd");
  if (movieHeader.end - movieHeader.data !== 100 || bytes.readUInt32BE(movieHeader.data) !== 0 ||
      bytes.readUInt32BE(movieHeader.data + 20) !== 0x00010000 || !unscaledMatrix(bytes, movieHeader.data + 36)) invalid();
  const movieScale = bytes.readUInt32BE(movieHeader.data + 12);
  const movieDuration = bytes.readUInt32BE(movieHeader.data + 16);
  if (!movieScale || !movieDuration || movieDuration > MAX_SECONDS * movieScale) invalid();

  const track = children(one(movie, "trak"));
  const trackHeader = one(track, "tkhd");
  if (trackHeader.end - trackHeader.data !== 84 || bytes[trackHeader.data] !== 0 ||
      !(bytes[trackHeader.data + 3]! & 1) || !unscaledMatrix(bytes, trackHeader.data + 40) ||
      bytes.readUInt32BE(trackHeader.data + 20) !== movieDuration) invalid();
  const parts = children(one(track, "mdia"));
  const handler = one(parts, "hdlr");
  if (handler.end - handler.data < 12 || bytes.toString("latin1", handler.data + 8, handler.data + 12) !== "vide") invalid();
  const clock = one(parts, "mdhd");
  if (clock.end - clock.data !== 24 || bytes.readUInt32BE(clock.data) !== 0) invalid();
  const timescale = bytes.readUInt32BE(clock.data + 12);
  const duration = bytes.readUInt32BE(clock.data + 16);
  if (!timescale || !duration || duration > MAX_SECONDS * timescale) invalid();

  const mediaInfo = children(one(parts, "minf"));
  const references = one(children(one(mediaInfo, "dinf")), "dref");
  if (references.end - references.data !== 20 || bytes.readUInt32BE(references.data) !== 0 ||
      bytes.readUInt32BE(references.data + 4) !== 1) invalid();
  const url = one(readBoxes(references.data + 8, references.end), "url ");
  if (url.end - url.data !== 4 || bytes.readUInt32BE(url.data) !== 1) invalid();

  const table = children(one(mediaInfo, "stbl"));
  if (table.some(({ kind }) => !["stsd", "stts", "ctts", "stss", "sdtp", "stsz", "stco", "stsc"].includes(kind))) invalid();
  const description = one(table, "stsd");
  if (description.end - description.data < 8 || bytes.readUInt32BE(description.data) !== 0 ||
      bytes.readUInt32BE(description.data + 4) !== 1) invalid();
  const entries = readBoxes(description.data + 8, description.end);
  if (entries.length !== 1) invalid();
  const entry = one(entries, "avc1");
  if (entry.end - entry.data < 78 || bytes.readUInt16BE(entry.data + 6) !== 1) invalid();
  const width = bytes.readUInt16BE(entry.data + 24);
  const height = bytes.readUInt16BE(entry.data + 26);
  if (!width || !height || Math.max(width, height) > MAX_SIDE || width * height > MAX_PIXELS ||
      bytes.readUInt32BE(trackHeader.data + 76) !== width * 65_536 ||
      bytes.readUInt32BE(trackHeader.data + 80) !== height * 65_536) invalid();
  const codecs = readBoxes(entry.data + 78, entry.end);
  if (codecs.some(({ kind }) => !["avcC", "fiel", "chrm", "colr", "btrt", "pasp"].includes(kind))) invalid();
  const aspect = select(codecs, "pasp", true);
  if (aspect && (aspect.end - aspect.data !== 8 || !bytes.readUInt32BE(aspect.data) ||
      bytes.readUInt32BE(aspect.data) !== bytes.readUInt32BE(aspect.data + 4))) invalid();
  const config = one(codecs, "avcC");
  const avc = avcConfiguration(bytes.subarray(config.data, config.end), width, height);

  const sizes = one(table, "stsz");
  if (sizes.end - sizes.data < 12 || bytes.readUInt32BE(sizes.data) !== 0) invalid();
  const uniformSize = bytes.readUInt32BE(sizes.data + 4);
  const sampleCount = bytes.readUInt32BE(sizes.data + 8);
  if (!sampleCount || sampleCount > MAX_SAMPLES ||
      sizes.end - sizes.data !== 12 + (uniformSize ? 0 : 4 * sampleCount)) invalid();

  const { start, end } = playbackBounds(bytes, one(table, "stts"), select(table, "ctts", true), sampleCount,
    duration, timescale);
  const edit = select(track, "edts", true);
  if (edit) {
    const list = one(children(edit), "elst");
    if (list.end - list.data !== 20 || bytes.readUInt32BE(list.data) !== 0 ||
        bytes.readUInt32BE(list.data + 4) !== 1 || bytes.readUInt32BE(list.data + 8) !== movieDuration ||
        bytes.readInt32BE(list.data + 12) !== start || bytes.readUInt32BE(list.data + 16) !== 0x00010000) invalid();
  } else if (start !== 0) {
    invalid();
  }
  // Track duration may be rounded to the closest movie clock tick.
  const difference = BigInt(end - start) * BigInt(movieScale) - BigInt(movieDuration) * BigInt(timescale);
  if (end - start > MAX_SECONDS * timescale || difference <= -BigInt(timescale) || difference >= BigInt(timescale)) invalid();

  const offsets = one(table, "stco");
  const layout = one(table, "stsc");
  if (offsets.end - offsets.data < 8 || layout.end - layout.data < 8 ||
      bytes.readUInt32BE(offsets.data) !== 0 || bytes.readUInt32BE(layout.data) !== 0) invalid();
  const chunks = bytes.readUInt32BE(offsets.data + 4);
  const layouts = bytes.readUInt32BE(layout.data + 4);
  if (!chunks || chunks > sampleCount || !layouts || layouts > chunks ||
      offsets.end - offsets.data !== 8 + 4 * chunks || layout.end - layout.data !== 8 + 12 * layouts) invalid();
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
      const sampleEnd = offset + sampleSize;
      if (!sampleSize || sampleEnd > media.end) invalid();

      let picture: string | undefined;
      let lastBlock = -1;
      for (let units = 0; offset < sampleEnd; units++) {
        if (units >= 256 || sampleEnd - offset <= avc.lengthBytes) invalid();
        const length = bytes.readUIntBE(offset, avc.lengthBytes);
        offset += avc.lengthBytes;
        const header = bytes[offset]!;
        const type = header & 31;
        // avc1 uses the validated out-of-band parameter sets for every picture.
        if (!length || offset + length > sampleEnd || header & 0x80 || ![1, 5, 6, 9, 12].includes(type)) invalid();
        if (type === 1 || type === 5) {
          const slice = h264Bits(bytes.subarray(offset, offset + length), 24);
          const firstBlock = slice.ue(avc.macroblocks - 1);
          slice.ue(9);
          if (slice.ue(255) !== avc.ppsId || (!picture && firstBlock !== 0) ||
              firstBlock <= lastBlock || (type === 5 && !(header & 0x60)) || (!sample && type !== 5)) invalid();
          const frame = slice.bits(avc.frameBits);
          const idr = type === 5 ? slice.ue(65_535) : -1;
          const order = slice.bits(avc.orderBits);
          const bottom = avc.orderBits && avc.bottomFieldOrder ? slice.se(1 << 20) : 0;
          const identity = [frame, idr, order, bottom, Boolean(header & 0x60)].join(",");
          if (picture && picture !== identity) invalid();
          picture = identity;
          lastBlock = firstBlock;
        }
        offset += length;
      }
      if (!picture) invalid();
      sample++;
    }
    previousEnd = offset;
  }
  if (sample !== sampleCount || layoutIndex !== layouts) invalid();
}
