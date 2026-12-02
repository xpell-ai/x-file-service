import type { XpellMediaPolicy } from "../shared/mediaPolicy.js";
import { FileServiceError } from "./FileServiceError.js";
import { isoBoxes, mediaPayloadAt, nalBits, validAverageFrameRate, validFrameSpacing, type Box } from "./isoMedia.js";
import { validateCameraFragments, type CameraFragmentTrack } from "./cameraFragments.js";

type VideoPolicy = XpellMediaPolicy["_video"];
type Span = { start: number; end: number };

function invalid(message = "Invalid or unsupported MP4/MOV camera video."): never {
  throw new FileServiceError("E_FILE_INVALID_BYTES", message);
}

function dimensions(width: number, height: number, policy: VideoPolicy) {
  if (width <= 0 || height <= 0 || Math.max(width, height) > policy._max_long_side ||
      Math.min(width, height) > policy._max_short_side) {
    invalid("Video exceeds the configured resolution limit.");
  }
}

function matchBounds(codedWidth: number, codedHeight: number, width: number, height: number,
  policy: VideoPolicy, block: number) {
  dimensions(width, height, policy);
  // A writer may crop several blocks from a smaller frame. Bound the full coded surface.
  if (codedWidth < width || codedHeight < height ||
      Math.max(codedWidth, codedHeight) > policy._max_long_side + block - 1 ||
      Math.min(codedWidth, codedHeight) > policy._max_short_side + block - 1) {
    invalid("Video bitstream dimensions exceed the configured resolution limit.");
  }
}

function avcSize(nal: Buffer, policy: VideoPolicy) {
  if (nal.length < 4 || (nal[0]! & 0x9f) !== 7) invalid();
  const { bits, ue, se } = nalBits(nal, invalid, 1);
  const profile = bits(8);
  bits(16); // constraints and level
  ue(31);
  let chroma = 1;
  if ([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 144, 244].includes(profile)) {
    chroma = ue(3);
    if (chroma === 3 && bits(1)) chroma = 0;
    ue(6);
    ue(6);
    bits(1);
    if (bits(1)) {
      for (let list = 0; list < (chroma === 3 ? 12 : 8); list++) {
        if (!bits(1)) continue;
        let scale = 8;
        for (let i = 0; i < (list < 6 ? 16 : 64) && scale; i++) scale = (scale + se(128) + 256) % 256;
      }
    }
  }
  ue(12);
  const order = ue(2);
  if (order === 0) ue(12);
  if (order === 1) {
    bits(1);
    se(1 << 20);
    se(1 << 20);
    const cycle = ue(255);
    for (let i = 0; i < cycle; i++) se(1 << 20);
  }
  ue(16);
  bits(1);
  const columns = 1 + ue(65_535);
  const rows = 1 + ue(65_535);
  const frame = bits(1);
  if (!frame) bits(1);
  bits(1);
  const codedWidth = 16 * columns;
  const codedHeight = 16 * rows * (2 - frame);
  let width = codedWidth;
  let height = codedHeight;
  if (bits(1)) {
    width -= (chroma === 1 || chroma === 2 ? 2 : 1) * (ue(65_535) + ue(65_535));
    height -= (chroma === 1 ? 2 : 1) * (2 - frame) * (ue(65_535) + ue(65_535));
  }
  matchBounds(codedWidth, codedHeight, width, height, policy, frame ? 16 : 32);
  return { width, height };
}

function hevcSize(nal: Buffer, policy: VideoPolicy) {
  if (nal.length < 4 || (nal[0]! & 0xfe) !== 66 || !(nal[1]! & 7)) invalid();
  const { bits, ue } = nalBits(nal, invalid, 2);
  bits(4);
  const layers = bits(3);
  if (layers > 6) invalid();
  bits(1);
  bits(32); bits(32); bits(32); // general profile_tier_level
  const sublayers = Array.from({ length: layers }, () => ({ profile: bits(1), level: bits(1) }));
  if (layers) bits(2 * (8 - layers));
  for (const layer of sublayers) {
    if (layer.profile) { bits(32); bits(32); bits(24); }
    if (layer.level) bits(8);
  }
  ue(15);
  let chroma = ue(3);
  if (chroma === 3 && bits(1)) chroma = 0;
  const codedWidth = ue(65_535);
  const codedHeight = ue(65_535);
  let width = codedWidth;
  let height = codedHeight;
  if (bits(1)) {
    width -= (chroma === 1 || chroma === 2 ? 2 : 1) * (ue(65_535) + ue(65_535));
    height -= (chroma === 1 ? 2 : 1) * (ue(65_535) + ue(65_535));
  }
  matchBounds(codedWidth, codedHeight, width, height, policy, 64);
  return { width, height };
}

function cameraCodec(bytes: Buffer, codec: Box, entry: Box, width: number, height: number, policy: VideoPolicy) {
  const hevc = ["hvc1", "hev1", "dvh1", "dvhe"].includes(entry.kind);
  const inBand = ["avc3", "hev1", "dvhe"].includes(entry.kind);
  if (!policy._video_codecs.includes(hevc ? "hevc" : "h264")) invalid("Video codec is disabled by application policy.");
  const config = bytes.subarray(codec.data, codec.end);
  if (config.length < (hevc ? 23 : 7) || config[0] !== 1) invalid();
  const lengthBytes = 1 + (config[hevc ? 21 : 4]! & 3);
  if (lengthBytes === 3) invalid();
  const sps = hevc ? 33 : 7;
  const pps = hevc ? 34 : 8;
  let hasSize = false;
  let hasPps = false;
  const checkNal = (nal: Buffer, expected?: number) => {
    if (nal.length <= (hevc ? 2 : 1) || (nal[0]! & 0x80) || (hevc && !(nal[1]! & 7))) invalid();
    const type = hevc ? (nal[0]! >>> 1) & 63 : nal[0]! & 31;
    if (expected !== undefined && type !== expected) invalid();
    if (type === sps) {
      const size = hevc ? hevcSize(nal, policy) : avcSize(nal, policy);
      if (size.width !== width || size.height !== height) invalid("Video tracks and codec dimensions disagree.");
      hasSize = true;
    }
    if (type === pps) hasPps = true;
    return type;
  };

  let cursor = hevc ? 23 : 6;
  const take = (count: number, type: number) => {
    while (count-- > 0) {
      if (cursor + 2 > config.length) invalid();
      const length = config.readUInt16BE(cursor);
      cursor += 2;
      if (cursor + length > config.length) invalid();
      checkNal(config.subarray(cursor, cursor + length), type);
      cursor += length;
    }
  };
  if (hevc) {
    for (let i = 0; i < config[22]!; i++) {
      if (cursor + 3 > config.length) invalid();
      const type = config[cursor]! & 63;
      const count = config.readUInt16BE(cursor + 1);
      cursor += 3;
      take(count, type);
    }
  } else {
    take(config[5]! & 31, sps);
    if (cursor >= config.length) invalid();
    take(config[cursor++]!, pps);
    if (cursor < config.length) {
      if (cursor + 4 > config.length) invalid();
      cursor += 3; // optional high-profile chroma and bit-depth fields
      take(config[cursor++]!, 13);
    }
  }
  if (cursor !== config.length || (!inBand && (!hasSize || !hasPps))) invalid();

  return (offset: number, end: number) => {
    let picture = false;
    for (let units = 0; offset < end; units++) {
      if (units >= 2048 || end - offset <= lengthBytes) invalid();
      const size = bytes.readUIntBE(offset, lengthBytes);
      offset += lengthBytes;
      if (!size || offset + size > end) invalid();
      const type = checkNal(bytes.subarray(offset, offset + size));
      if (!inBand && (type === sps || type === pps || (hevc && type === 32))) invalid();
      if (hevc ? type <= 9 || (type >= 16 && type <= 21) : type >= 1 && type <= 5) {
        if (!hasSize || !hasPps) invalid();
        picture = true;
      }
      offset += size;
    }
    if (!picture) invalid();
  };
}

function checkAac(bytes: Buffer, esds: Box) {
  if (esds.end - esds.data < 6 || bytes.readUInt32BE(esds.data) !== 0) invalid();
  const descriptor = (pos: number, limit: number, type: number) => {
    if (pos + 2 > limit || bytes[pos++] !== type) invalid();
    let size = 0;
    for (let i = 0; i < 4 && pos < limit; i++) {
      const octet = bytes[pos++]!;
      size = 128 * size + (octet & 127);
      if (!(octet & 128)) {
        if (pos + size > limit) invalid();
        return { start: pos, end: pos + size };
      }
    }
    return invalid();
  };
  const es = descriptor(esds.data + 4, esds.end, 3);
  if (es.end !== esds.end || es.end - es.start < 4) invalid();
  const flags = bytes[es.start + 2]!;
  let next = es.start + 3;
  if (flags & 0x80) next += 2;
  if (flags & 0x40) {
    if (next >= es.end) invalid();
    next += 1 + bytes[next]!;
  }
  if (flags & 0x20) next += 2;
  const decoder = descriptor(next, es.end, 4);
  if (decoder.end - decoder.start < 15 ||
      ![0x40, 0x66, 0x67, 0x68].includes(bytes[decoder.start]!) ||
      bytes[decoder.start + 1]! >>> 2 !== 5) invalid("Expected AAC audio.");
  const config = descriptor(decoder.start + 13, decoder.end, 5);
  if (config.end - config.start < 2) invalid();
  const first = bytes[config.start]! >>> 3;
  const object = first === 31 ? 32 + ((bytes[config.start]! & 7) << 3) + (bytes[config.start + 1]! >>> 5) : first;
  if (![1, 2, 3, 4, 5, 6, 17, 19, 20, 22, 23, 29, 39, 42].includes(object)) invalid("Expected AAC audio.");
}

/** Inspect bounded container, codec headers, timeline and local sample spans without decoding frames. */
export function validateCameraVideo(bytes: Buffer, mime: string, policy: VideoPolicy): void {
  if (!Buffer.isBuffer(bytes) || !bytes.length) invalid();
  if (bytes.length > policy._max_bytes) {
    throw new FileServiceError("E_FILE_TOO_LARGE", "Video exceeds the configured byte limit.");
  }
  const boxes = isoBoxes(bytes, invalid, 8192);
  const children = (box: Box) => boxes(box.data, box.end);
  const one = (list: Box[], kind: string, optional = false) => {
    const matches = list.filter(box => box.kind === kind);
    if (matches.length > 1 || (!optional && !matches.length)) invalid();
    return matches[0]!;
  };
  const clock = (box: Box, allowEmpty = false, audioPadding = 0) => {
    const version = bytes[box.data];
    const offset = version === 1 ? 20 : 12;
    if ((version !== 0 && version !== 1) || box.end - box.data < offset + (version === 1 ? 12 : 8)) invalid();
    const scale = bytes.readUInt32BE(box.data + offset);
    const duration = version === 1 ? Number(bytes.readBigUInt64BE(box.data + offset + 4)) : bytes.readUInt32BE(box.data + offset + 4);
    if (!scale || (!allowEmpty && !duration) || !Number.isSafeInteger(duration) || duration > policy._max_seconds * scale + audioPadding) {
      invalid("Video exceeds the configured duration limit or has invalid timing.");
    }
    return { scale, duration };
  };

  const top = boxes(0, bytes.length, true);
  const ftyp = one(top, "ftyp", mime === "video/quicktime");
  if (ftyp) {
    const brandBytes = ftyp.end - ftyp.data;
    if (brandBytes < 8 || brandBytes > 1024 || brandBytes % 4) invalid();
    const brand = bytes.toString("latin1", ftyp.data, ftyp.data + 4);
    if ((brand === "qt  ") !== (mime === "video/quicktime")) invalid("Video container does not match its extension.");
    const mp4Brand = /^(?:iso[m2-9]|mp4[12]|avc1|hvc1|hev1|M4V |MSNV)$/u;
    let compatible = brand === "qt  " || mp4Brand.test(brand);
    for (let pos = ftyp.data + 8; !compatible && pos < ftyp.end; pos += 4) {
      compatible = mp4Brand.test(bytes.toString("latin1", pos, pos + 4));
    }
    if (!compatible) invalid();
  }
  const movie = children(one(top, "moov"));
  const fragments = top.filter(box => box.kind === "moof");
  const extension = one(movie, "mvex", true);
  if (Boolean(fragments.length) !== Boolean(extension)) invalid("Incomplete fragmented movie.");
  const media = top.filter(box => box.kind === "mdat" && box.end > box.data);
  if (!media.length) invalid();
  const movieClock = clock(one(movie, "mvhd"), Boolean(extension));
  const tracks = movie.filter(box => box.kind === "trak");
  if (!tracks.length || tracks.length > 32) invalid();

  let videoTracks = 0;
  let audioTracks = 0;
  const spans: Span[] = [];
  const fragmentTracks = new Map<number, CameraFragmentTrack>();
  const trackIds = new Set<number>();
  for (const track of tracks) {
    const parts = children(track);
    const header = one(parts, "tkhd");
    const headerVersion = bytes[header.data];
    const durationOffset = headerVersion === 1 ? 28 : 20;
    if ((headerVersion !== 0 && headerVersion !== 1) ||
        header.end - header.data !== (headerVersion === 1 ? 96 : 84)) invalid();
    const trackId = bytes.readUInt32BE(header.data + durationOffset - 8);
    if (!trackId || trackIds.has(trackId)) invalid();
    trackIds.add(trackId);
    const trackDuration = headerVersion === 1 ? Number(bytes.readBigUInt64BE(header.data + durationOffset))
      : bytes.readUInt32BE(header.data + durationOffset);
    if (movieClock.duration && trackDuration > movieClock.duration) invalid();
    const mdia = children(one(parts, "mdia"));
    const handler = one(mdia, "hdlr");
    if (handler.end - handler.data < 12) invalid();
    const kind = bytes.toString("latin1", handler.data + 8, handler.data + 12);
    const video = kind === "vide";
    const audio = kind === "soun";
    if (video && ++videoTracks !== 1) invalid("Expected one video track.");
    if (audio) {
      audioTracks++;
      if (!policy._audio_codecs.includes("aac")) invalid("Expected AAC audio.");
    }
    if (!video && !audio && !["meta", "mdta", "tmcd"].includes(kind)) invalid("Unsupported video companion track.");

    const info = children(one(mdia, "minf"));
    const dref = one(children(one(info, "dinf")), "dref");
    if (dref.end - dref.data < 8 || bytes.readUInt32BE(dref.data) !== 0) invalid();
    const refs = boxes(dref.data + 8, dref.end);
    const local = refs.map(ref => (ref.kind === "url " || ref.kind === "alis") &&
      ref.end - ref.data === 4 && bytes.readUInt32BE(ref.data) === 1);
    if (!local.length || local.some(value => !value) || local.length !== bytes.readUInt32BE(dref.data + 4)) invalid();

    const table = children(one(info, "stbl"));
    const description = one(table, "stsd");
    if (description.end - description.data < 8 || bytes.readUInt32BE(description.data) !== 0) invalid();
    const entries = boxes(description.data + 8, description.end);
    if (!entries.length || entries.length > 32 || entries.length !== bytes.readUInt32BE(description.data + 4)) invalid();
    const validators = entries.map(entry => {
      if (entry.end - entry.data < 8 || !local[bytes.readUInt16BE(entry.data + 6) - 1]) invalid();
      if (video) {
        if (entry.end - entry.data < 78 || !["avc1", "avc3", "hvc1", "hev1", "dvh1", "dvhe"].includes(entry.kind)) invalid("Expected H.264 or HEVC.");
        const width = bytes.readUInt16BE(entry.data + 24);
        const height = bytes.readUInt16BE(entry.data + 26);
        dimensions(width, height, policy);
        const config = one(boxes(entry.data + 78, entry.end), entry.kind.startsWith("avc") ? "avcC" : "hvcC");
        const trackWidth = bytes.readUInt32BE(header.end - 8) / 65_536;
        const trackHeight = bytes.readUInt32BE(header.end - 4) / 65_536;
        dimensions(trackWidth, trackHeight, policy);
        return cameraCodec(bytes, config, entry, width, height, policy);
      }
      if (audio) {
        if (entry.kind !== "mp4a" || entry.end - entry.data < 28) invalid("Expected AAC audio.");
        const version = bytes.readUInt16BE(entry.data + 8);
        const offset = version === 0 ? 28 : version === 1 ? 44 : version === 2 ? 64 : invalid();
        if (entry.data + offset > entry.end) invalid();
        const config = boxes(entry.data + offset, entry.end);
        const wave = one(config, "wave", true);
        checkAac(bytes, one(wave ? children(wave) : config, "esds"));
      }
      return undefined;
    });

    const sizes = one(table, "stsz", true);
    const compact = one(table, "stz2", true);
    if (Boolean(sizes) === Boolean(compact)) invalid();
    const sizeBox = sizes || compact;
    if (sizeBox.end - sizeBox.data < 12 || bytes.readUInt32BE(sizeBox.data) !== 0) invalid();
    const count = bytes.readUInt32BE(sizeBox.data + 8);
    const uniform = sizes ? bytes.readUInt32BE(sizes.data + 4) : 0;
    const field = compact ? bytes[compact.data + 7]! : 32;
    if (![4, 8, 16, 32].includes(field) || (compact && field === 32) ||
        (count === 0 && !extension) || count > 500_000 || (video && count > policy._max_seconds * policy._max_frame_rate) ||
        sizeBox.end - sizeBox.data !== 12 + (uniform ? 0 : Math.ceil(count * field / 8))) invalid();
    const edit = one(parts, "edts", true);
    // AAC samples may include encoder priming and padding trimmed out by the edit list.
    const trackClock = clock(one(mdia, "mdhd"), Boolean(extension), audio && edit ? 4096 : 0);
    if (extension) {
      fragmentTracks.set(trackId, { video, audio, scale: trackClock.scale, count, validators,
        decodeEnd: trackClock.duration, sampleDuration: trackClock.duration, presentation: [] });
    }
    if (!count) {
      for (const empty of [one(table, "stts"), one(table, "stsc"),
        one(table, "stco", true) ?? one(table, "co64")]) {
        if (empty.end - empty.data !== 8 || bytes.readBigUInt64BE(empty.data) !== 0n) invalid();
      }
      if (trackClock.duration) invalid();
      continue;
    }
    const sampleSize = (i: number) => uniform || (field === 4
      ? (bytes[sizeBox.data + 12 + (i >>> 1)]! >>> (i % 2 ? 0 : 4)) & 15
      : bytes.readUIntBE(sizeBox.data + 12 + i * field / 8, field / 8));

    const timing = one(table, "stts");
    const composition = one(table, "ctts", true);
    const presentation = video ? new Array<number>(count) : undefined;
    const timingRuns = (box: Box, signed: boolean, visit: (n: number, value: number) => void) => {
      if (box.end - box.data < 16) invalid();
      const flags = bytes.readUInt32BE(box.data);
      const entries = bytes.readUInt32BE(box.data + 4);
      if ((flags !== 0 && (!signed || flags !== 0x01000000)) || entries > count ||
          box.end - box.data !== 8 + entries * 8) invalid();
      let parsed = 0;
      for (let pos = box.data + 8; pos < box.end; pos += 8) {
        const run = bytes.readUInt32BE(pos);
        if (!run || run > count - parsed) invalid();
        const value = flags ? bytes.readInt32BE(pos + 4) : bytes.readUInt32BE(pos + 4);
        visit(run, value);
        parsed += run;
      }
      if (parsed !== count) invalid();
    };
    let ticks = 0;
    let frame = 0;
    timingRuns(timing, false, (run, delta) => {
      if (!delta || (video && (delta + 1) * policy._max_frame_rate < trackClock.scale)) {
        invalid("Video exceeds the configured frame rate limit or has invalid timing.");
      }
      if (presentation) for (let i = 0; i < run; i++) presentation[frame++] = ticks + i * delta;
      ticks += run * delta;
      if (!Number.isSafeInteger(ticks) || ticks > trackClock.duration) invalid();
    });
    if (ticks !== trackClock.duration ||
        (video && !validAverageFrameRate(count, ticks, trackClock.scale, policy._max_frame_rate))) {
      invalid("Video exceeds the configured frame rate limit or has invalid timing.");
    }
    if (composition) {
      frame = 0;
      timingRuns(composition, true, (run, offset) => {
        if (presentation) for (let i = 0; i < run; i++, frame++) presentation[frame] = presentation[frame]! + offset;
      });
    }
    if (presentation) {
      fragmentTracks.get(trackId)?.presentation.push(...presentation);
      presentation.sort((a, b) => a - b);
      if (presentation.at(-1)! - presentation[0]! > policy._max_seconds * trackClock.scale ||
          presentation.some((value, index) => index > 0 && !validFrameSpacing(value - presentation[index - 1]!,
            trackClock.scale, policy._max_frame_rate))) invalid("Video exceeds the configured frame rate or duration limit.");
    }
    if (edit) {
      const list = one(children(edit), "elst");
      if (list.end - list.data < 8) invalid();
      const version = bytes.readUInt32BE(list.data);
      const count = bytes.readUInt32BE(list.data + 4);
      const stride = version === 0 ? 12 : version === 0x01000000 ? 20 : invalid();
      if (!count || count > 1024 || list.end - list.data !== 8 + count * stride) invalid();
      let sum = 0;
      for (let pos = list.data + 8; pos < list.end; pos += stride) {
        const duration = stride === 12 ? bytes.readUInt32BE(pos) : Number(bytes.readBigUInt64BE(pos));
        const start = stride === 12 ? bytes.readInt32BE(pos + 4) : Number(bytes.readBigInt64BE(pos + 8));
        if (start < -1 || start > trackClock.duration || bytes.readUInt32BE(pos + stride - 4) !== 0x00010000) invalid();
        if (start !== -1 && duration * trackClock.scale >
            (trackClock.duration - start) * movieClock.scale + trackClock.scale) {
          // The presented interval must fit the source, up to one movie-clock tick.
          if (!presentation || duration * trackClock.scale >
              (trackClock.duration + presentation[0]! - start) * movieClock.scale + trackClock.scale) invalid();
        }
        sum += duration;
        if (sum > trackDuration) invalid();
      }
      // QuickTime writers can round a track and its edit list independently.
      if (trackDuration - sum > 1) invalid();
    }

    const offsets32 = one(table, "stco", true);
    const offsets64 = one(table, "co64", true);
    if (Boolean(offsets32) === Boolean(offsets64)) invalid();
    const offsets = offsets32 || offsets64;
    const stride = offsets64 ? 8 : 4;
    const mapping = one(table, "stsc");
    if (offsets.end - offsets.data < 8 || mapping.end - mapping.data < 8 ||
        bytes.readUInt32BE(offsets.data) !== 0 || bytes.readUInt32BE(mapping.data) !== 0) invalid();
    const chunks = bytes.readUInt32BE(offsets.data + 4);
    const maps = bytes.readUInt32BE(mapping.data + 4);
    if (!chunks || chunks > count || !maps || maps > chunks ||
        offsets.end - offsets.data !== 8 + stride * chunks || mapping.end - mapping.data !== 8 + 12 * maps) invalid();
    let nextChunk = 1;
    let map = 0;
    let sample = 0;
    let perChunk = 0;
    let validateSample: ((offset: number, end: number) => void) | undefined;
    for (let chunk = 1; chunk <= chunks; chunk++) {
      if (chunk === nextChunk) {
        const pos = mapping.data + 8 + 12 * map++;
        const id = bytes.readUInt32BE(pos + 8);
        if (!id || id > entries.length || bytes.readUInt32BE(pos) !== chunk) invalid();
        perChunk = bytes.readUInt32BE(pos + 4);
        validateSample = validators[id - 1];
        nextChunk = map === maps ? Infinity : bytes.readUInt32BE(pos + 12);
        if (nextChunk <= chunk) invalid();
      }
      if (!perChunk || perChunk > count - sample) invalid();
      const pos = offsets.data + 8 + stride * (chunk - 1);
      const start = stride === 8 ? Number(bytes.readBigUInt64BE(pos)) : bytes.readUInt32BE(pos);
      const payload = mediaPayloadAt(media, start);
      if (!payload) invalid();
      let offset = start;
      for (let index = 0; index < perChunk; index++, sample++) {
        const length = sampleSize(sample);
        const end = offset + length;
        if (!length || end > payload.end) invalid();
        validateSample?.(offset, end);
        offset = end;
      }
      spans.push({ start, end: offset });
      if (spans.length > 500_000) invalid();
    }
    if (sample !== count || map !== maps) invalid();
  }
  if (extension) validateCameraFragments(bytes, fragments, children(extension), boxes, media, spans, fragmentTracks,
    policy._max_seconds, policy._max_frame_rate, invalid);
  spans.sort((a, b) => a.start - b.start);
  if (spans.some((span, i) => i > 0 && span.start < spans[i - 1]!.end)) invalid();
  if (videoTracks !== 1 || (!audioTracks && !policy._audio_codecs.includes("none"))) invalid();
}
