/**
 * DICOM RLE Lossless (PS3.5 Annex G): a 64-byte header of segment offsets, then one PackBits
 * segment per byte plane, most significant byte first for each sample.
 */

/**
 * Decodes one RLE frame into little-endian bytes, samples interleaved (planar configuration 0),
 * which is what the uncompressed path expects.
 */
export function decodeRle(data: Uint8Array, rows: number, columns: number, samplesPerPixel: number, bitsAllocated: number): Uint8Array {
  if (data.length < 64) throw new Error('RLE frame is too short.');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const segments = view.getUint32(0, true);
  const bytesPerSample = bitsAllocated / 8;
  if (!Number.isInteger(bytesPerSample) || bytesPerSample < 1) throw new Error(`RLE with ${bitsAllocated} bits allocated is not supported.`);
  const expected = samplesPerPixel * bytesPerSample;
  if (segments !== expected || segments > 15) {
    throw new Error(`RLE frame has ${segments} segments; ${expected} were expected.`);
  }
  const offsets: number[] = [];
  for (let i = 0; i < segments; i++) offsets.push(view.getUint32(4 + i * 4, true));
  offsets.push(data.length);

  const pixels = rows * columns;
  const out = new Uint8Array(pixels * expected);
  for (let s = 0; s < segments; s++) {
    const sample = Math.floor(s / bytesPerSample);
    // Segment order within a sample is most significant byte first; output is little-endian.
    const byteInSample = bytesPerSample - 1 - (s % bytesPerSample);
    const start = offsets[s];
    const end = Math.min(offsets[s + 1], data.length);
    if (start < 64 || start > end) throw new Error('RLE segment offsets are invalid.');
    unpackBits(data, start, end, out, sample * bytesPerSample + byteInSample, expected, pixels);
  }
  return out;
}

/** PackBits into every `stride`-th byte of `out` from `first`, stopping after `count` bytes. */
function unpackBits(src: Uint8Array, start: number, end: number, out: Uint8Array, first: number, stride: number, count: number) {
  let p = start;
  let n = 0;
  let o = first;
  while (p < end && n < count) {
    const header = src[p++];
    if (header < 128) {
      // Copy the next header + 1 bytes literally.
      const len = Math.min(header + 1, count - n, end - p);
      for (let i = 0; i < len; i++, o += stride) out[o] = src[p + i];
      p += header + 1;
      n += len;
    } else if (header > 128) {
      // Repeat the next byte 257 - header times.
      const len = Math.min(257 - header, count - n);
      const value = src[p++];
      for (let i = 0; i < len; i++, o += stride) out[o] = value;
      n += len;
    }
    // 128 is a no-op.
  }
  if (n < count) throw new Error('RLE segment ended early.');
}
