import { mediaPayloadAt, validAverageFrameRate, validFrameSpacing, type Box, type isoBoxes } from "./isoMedia.js";

type SampleValidator = ((start: number, end: number) => void) | undefined;
export type CameraFragmentTrack = {
  video: boolean;
  audio: boolean;
  scale: number;
  count: number;
  validators: SampleValidator[];
  decodeEnd: number;
  sampleDuration: number;
  presentation: number[];
};

export function validateCameraFragments(bytes: Buffer, fragments: Box[], defaults: Box[],
  readBoxes: ReturnType<typeof isoBoxes>, media: Box[], spans: Array<{ start: number; end: number }>,
  tracks: Map<number, CameraFragmentTrack>, maxSeconds: number, maxFrameRate: number, invalid: (message?: string) => never) {
  const trex = new Map<number, { description: number; duration: number; size: number }>();
  for (const box of defaults.filter(value => value.kind === "trex")) {
    if (box.end - box.data !== 24 || bytes.readUInt32BE(box.data)) invalid();
    const id = bytes.readUInt32BE(box.data + 4);
    const track = tracks.get(id);
    const description = bytes.readUInt32BE(box.data + 8);
    if (!track || trex.has(id) || !description || description > track.validators.length) invalid();
    trex.set(id, { description, duration: bytes.readUInt32BE(box.data + 12), size: bytes.readUInt32BE(box.data + 16) });
  }
  if (trex.size !== tracks.size) invalid();
  let sequence = -1;
  for (const fragment of fragments) {
    const children = readBoxes(fragment.data, fragment.end);
    const headers = children.filter(box => box.kind === "mfhd");
    const header = headers[0];
    if (!header || headers.length !== 1 || header.end - header.data !== 8 || bytes.readUInt32BE(header.data)) invalid();
    const nextSequence = bytes.readUInt32BE(header.data + 4);
    if (nextSequence <= sequence) invalid();
    sequence = nextSequence;
    let nextData = fragment.start;
    const ids = new Set<number>();
    for (const part of children.filter(box => box.kind === "traf")) {
      const components = readBoxes(part.data, part.end);
      const headers = components.filter(box => box.kind === "tfhd");
      const header = headers[0];
      if (!header || headers.length !== 1 || header.end - header.data < 8) invalid();
      const flags = bytes.readUInt32BE(header.data);
      const id = bytes.readUInt32BE(header.data + 4);
      const track = tracks.get(id);
      const fallback = trex.get(id);
      if (flags & ~0x03003b || !track || !fallback || ids.has(id)) invalid();
      ids.add(id);
      let cursor = header.data + 8;
      const u32 = () => {
        if (cursor + 4 > header.end) invalid();
        const value = bytes.readUInt32BE(cursor);
        cursor += 4;
        return value;
      };
      let base = flags & 0x020000 ? fragment.start : nextData;
      if (flags & 1) {
        if (cursor + 8 > header.end || flags & 0x020000) invalid();
        base = Number(bytes.readBigUInt64BE(cursor));
        cursor += 8;
      }
      const description = flags & 2 ? u32() : fallback.description;
      const defaultDuration = flags & 8 ? u32() : fallback.duration;
      const defaultSize = flags & 16 ? u32() : fallback.size;
      if (flags & 32) u32();
      if (cursor !== header.end || !Number.isSafeInteger(base) || base > bytes.length ||
          !description || description > track.validators.length) invalid();
      const validateSample = track.validators[description - 1];

      const clocks = components.filter(box => box.kind === "tfdt");
      const clock = clocks[0];
      if (clocks.length > 1) invalid();
      if (clock) {
        if (clock.end - clock.data < 8) invalid();
        const version = bytes.readUInt32BE(clock.data);
        if (version === 0 ? clock.end - clock.data !== 8 :
          version !== 0x01000000 || clock.end - clock.data !== 12) invalid();
        const decodeStart = version ? Number(bytes.readBigUInt64BE(clock.data + 4)) : bytes.readUInt32BE(clock.data + 4);
        if (decodeStart < track.decodeEnd || decodeStart > maxSeconds * track.scale) invalid();
        track.decodeEnd = decodeStart;
      }

      let offset = base;
      const runs = components.filter(box => box.kind === "trun");
      if (Boolean(runs.length) === Boolean(flags & 0x010000)) invalid();
      for (const run of runs) {
        if (run.end - run.data < 8) invalid();
        const options = bytes.readUInt32BE(run.data);
        const count = bytes.readUInt32BE(run.data + 4);
        if (options & ~0x01000f05 || !count ||
            count + track.count > 500_000 || (track.video && count + track.count > maxSeconds * maxFrameRate)) invalid();
        let position = run.data + 8;
        if (options & 1) {
          if (position + 4 > run.end) invalid();
          offset = base + bytes.readInt32BE(position);
          position += 4;
        }
        if (options & 4) position += 4;
        const fields = [0x100, 0x200, 0x400, 0x800].filter(flag => options & flag);
        if (run.end !== position + fields.length * count * 4) invalid();
        const start = offset;
        const payload = mediaPayloadAt(media, offset);
        if (!payload) invalid();
        for (let sample = 0; sample < count; sample++) {
          const read = () => {
            const value = bytes.readUInt32BE(position);
            position += 4;
            return value;
          };
          const duration = options & 0x100 ? read() : defaultDuration;
          const size = options & 0x200 ? read() : defaultSize;
          if (options & 0x400) read();
          let composition = options & 0x800 ? read() : 0;
          if (options & 0x01000000 && composition >= 0x80000000) composition -= 0x100000000;
          if (!duration || !size || offset + size > payload.end) invalid();
          if (track.video) {
            if ((duration + 1) * maxFrameRate < track.scale) invalid("Video exceeds the frame-rate limit.");
            track.presentation.push(track.decodeEnd + composition);
            // A gap between fragments does not contribute to sample duration.
            track.sampleDuration += duration;
          }
          track.decodeEnd += duration;
          if (track.decodeEnd > maxSeconds * track.scale) invalid("Video exceeds the duration limit.");
          validateSample?.(offset, offset + size);
          offset += size;
        }
        track.count += count;
        spans.push({ start, end: offset });
        if (spans.length > 500_000) invalid();
      }
      nextData = offset;
    }
    if (!ids.size) invalid();
  }
  for (const track of tracks.values()) {
    if ((track.video || track.audio) && !track.count) invalid("Empty audio or video track.");
    if (!track.video) continue;
    if (!validAverageFrameRate(track.count, track.sampleDuration, track.scale, maxFrameRate)) {
      invalid("Video exceeds the configured frame rate limit.");
    }
    const presentation = track.presentation.sort((a, b) => a - b);
    if (presentation.at(-1)! - presentation[0]! > maxSeconds * track.scale ||
        presentation.some((time, index) => index > 0 && !validFrameSpacing(time - presentation[index - 1]!,
          track.scale, maxFrameRate))) invalid("Video exceeds the configured frame rate or duration limit.");
  }
}
