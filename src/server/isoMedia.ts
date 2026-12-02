export type Box = { kind: string; start: number; data: number; end: number };

export function isoBoxes(bytes: Buffer, invalid: () => never, boxLimit: number) {
  let count = 0;
  return (start: number, end: number, allowToEnd = false): Box[] => {
    const boxes: Box[] = [];
    let position = start;
    while (position < end) {
      if (++count > boxLimit || end - position < 8) invalid();
      const declared = bytes.readUInt32BE(position);
      const header = declared === 1 ? 16 : 8;
      if (end - position < header) invalid();
      const size = header === 16 ? bytes.readBigUInt64BE(position + 8) : BigInt(declared || (allowToEnd ? end - position : 0));
      if (size < BigInt(header) || size > BigInt(end - position)) invalid();
      const next = position + Number(size);
      boxes.push({ kind: bytes.toString("latin1", position + 4, position + 8),
        start: position, data: position + header, end: next });
      position = next;
    }
    return boxes;
  };
}

export function validFrameSpacing(delta: number, scale: number, frameRate: number): boolean {
  // Container time bases may round a frame interval down by a single tick.
  return delta > 0 && (delta + 1) * frameRate >= scale;
}

/** Check the measured rate over the declared sample durations. */
export function validAverageFrameRate(sampleCount: number, sampleDuration: number, scale: number, maxFrameRate: number): boolean {
  return sampleCount * scale <= sampleDuration * maxFrameRate;
}

export function mediaPayloadAt(boxes: readonly Box[], offset: number): Box | undefined {
  let first = 0;
  let end = boxes.length;
  while (first < end) {
    const mid = (first + end) >>> 1;
    const box = boxes[mid]!;
    if (offset < box.data) end = mid;
    else if (offset >= box.end) first = mid + 1;
    else return box;
  }
}

export function nalBits(nal: Buffer, invalid: () => never, headerBytes: number, maxBytes = nal.length - headerBytes) {
  // Strip emulation-prevention bytes from the parameter set or slice header.
  const rbsp = new Uint8Array(Math.min(nal.length - headerBytes, maxBytes));
  let size = 0;
  let zeros = 0;
  for (let index = headerBytes; index < nal.length && size < rbsp.length; index++) {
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
