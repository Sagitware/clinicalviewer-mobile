/**
 * JPEG-LS decoder (ITU-T T.87 / ISO 14495-1), lossless and near-lossless, for DICOM transfer
 * syntaxes 1.2.840.10008.1.2.4.80 and .81. Supports 2 to 16 bits per sample, one component, or
 * several components in separate scans, line-interleaved or sample-interleaved. The optional
 * mapping tables (palettes) are not supported.
 */

export interface JpeglsImage {
  width: number;
  height: number;
  components: number;
  bitsPerSample: number;
  /** Samples interleaved by pixel (planar configuration 0). */
  samples: Uint16Array;
}

// Run lengths: J[RUNindex] bits are read for an incomplete run (Table A.1).
const J = [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 9, 10, 11, 12, 13, 14, 15];

class JlsError extends Error {
  constructor(message: string) {
    super(`JPEG-LS: ${message}`);
  }
}

/** Reads the scan's entropy-coded bits, skipping the stuffed bit after each 0xFF byte. */
class BitReader {
  private byte = 0;
  private left = 0;
  private lastWasFF = false;
  constructor(
    private readonly data: Uint8Array,
    public pos: number,
  ) {}

  private next() {
    const b = this.pos < this.data.length ? this.data[this.pos] : 0;
    if (this.lastWasFF && b >= 0x80) {
      // A marker: the scan is over. Pad with zeros without consuming it.
      this.byte = 0;
      this.left = 8;
      this.lastWasFF = false;
      return;
    }
    this.pos++;
    if (this.lastWasFF) {
      this.byte = b & 0x7f;
      this.left = 7;
    } else {
      this.byte = b;
      this.left = 8;
    }
    this.lastWasFF = b === 0xff;
  }

  bit(): number {
    if (this.left === 0) this.next();
    this.left--;
    return (this.byte >> this.left) & 1;
  }

  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }

  /** Counts zero bits up to the next one bit, which is consumed. */
  zeros(limit: number): number {
    let n = 0;
    while (this.bit() === 0) {
      if (++n > limit) throw new JlsError('invalid code (too many leading zeros).');
    }
    return n;
  }

  /** Moves to the next marker after the scan (the reader may stop just before it). */
  endOfScan(): number {
    let p = this.pos;
    while (p + 1 < this.data.length && !(this.data[p] === 0xff && this.data[p + 1] >= 0x80)) p++;
    return p;
  }
}

interface Params {
  maxval: number;
  t1: number;
  t2: number;
  t3: number;
  reset: number;
}

const clampT = (i: number, j: number, maxval: number) => (i > maxval || i < j ? j : i);

/** Default thresholds (C.2.4.1.1). */
function defaultParams(maxval: number, near: number): Params {
  const BASIC_T1 = 3;
  const BASIC_T2 = 7;
  const BASIC_T3 = 21;
  let t1: number;
  let t2: number;
  let t3: number;
  if (maxval >= 128) {
    const factor = Math.floor((Math.min(maxval, 4095) + 128) / 256);
    t1 = clampT(factor * (BASIC_T1 - 2) + 2 + 3 * near, near + 1, maxval);
    t2 = clampT(factor * (BASIC_T2 - 3) + 3 + 5 * near, t1, maxval);
    t3 = clampT(factor * (BASIC_T3 - 4) + 4 + 7 * near, t2, maxval);
  } else {
    const factor = Math.floor(256 / (maxval + 1));
    t1 = clampT(Math.max(2, Math.floor(BASIC_T1 / factor) + 3 * near), near + 1, maxval);
    t2 = clampT(Math.max(3, Math.floor(BASIC_T2 / factor) + 5 * near), t1, maxval);
    t3 = clampT(Math.max(4, Math.floor(BASIC_T3 / factor) + 7 * near), t2, maxval);
  }
  return { maxval, t1, t2, t3, reset: 64 };
}

/** Coding state shared by the components of one scan. */
class ScanDecoder {
  private readonly range: number;
  private readonly qbpp: number;
  private readonly limit: number;
  private readonly step: number;
  // Regular contexts (365) and the two run-interruption contexts.
  private readonly A: Int32Array;
  private readonly B = new Int32Array(365);
  private readonly C = new Int32Array(365);
  private readonly N = new Int32Array(365);
  private readonly runA = new Int32Array(2);
  private readonly runN = new Int32Array(2);
  private readonly runNn = new Int32Array(2);

  constructor(
    private readonly r: BitReader,
    private readonly p: Params,
    private readonly near: number,
    bitsPerSample: number,
  ) {
    const { maxval } = p;
    this.range = Math.floor((maxval + 2 * near) / (2 * near + 1)) + 1;
    this.qbpp = Math.ceil(Math.log2(this.range));
    const bpp = Math.max(2, Math.ceil(Math.log2(maxval + 1)));
    this.limit = 2 * (bpp + Math.max(8, bpp));
    this.step = 2 * near + 1;
    void bitsPerSample;
    const a0 = Math.max(2, Math.floor((this.range + 32) / 64));
    this.A = new Int32Array(365).fill(a0);
    this.N.fill(1);
    this.runA.fill(a0);
    this.runN.fill(1);
  }

  private quantize(d: number): number {
    const { t1, t2, t3 } = this.p;
    const near = this.near;
    if (d <= -t3) return -4;
    if (d <= -t2) return -3;
    if (d <= -t1) return -2;
    if (d < -near) return -1;
    if (d <= near) return 0;
    if (d < t1) return 1;
    if (d < t2) return 2;
    if (d < t3) return 3;
    return 4;
  }

  /** Limited-length Golomb code (A.5.3). */
  private value(k: number, limit: number): number {
    const high = this.r.zeros(limit);
    if (high >= limit - (this.qbpp + 1)) return this.r.bits(this.qbpp) + 1;
    return k === 0 ? high : high * (1 << k) + this.r.bits(k);
  }

  /** Brings a reconstructed value back into range (A.4.4 / A.6.2). */
  private fix(v: number): number {
    const { maxval } = this.p;
    if (v < -this.near) v += this.range * this.step;
    else if (v > maxval + this.near) v -= this.range * this.step;
    return v < 0 ? 0 : v > maxval ? maxval : v;
  }

  private regular(q: number, ra: number, rb: number, rc: number): number {
    const sign = q < 0 ? -1 : 1;
    if (q < 0) q = -q;
    const { maxval, reset } = this.p;
    const A = this.A;
    const B = this.B;
    const C = this.C;
    const N = this.N;

    // Median edge detector, then bias correction.
    let px: number;
    if (rc >= Math.max(ra, rb)) px = Math.min(ra, rb);
    else if (rc <= Math.min(ra, rb)) px = Math.max(ra, rb);
    else px = ra + rb - rc;
    px += sign * C[q];
    px = px < 0 ? 0 : px > maxval ? maxval : px;

    let k = 0;
    while (N[q] * (1 << k) < A[q]) k++;
    const m = this.value(k, this.limit);
    let err = m & 1 ? -((m + 1) >> 1) : m >> 1;
    if (k === 0 && this.near === 0 && 2 * B[q] + N[q] - 1 < 0) err = -err - 1;

    // Context update (A.6.1) and bias computation (A.6.2).
    B[q] += err * this.step;
    A[q] += Math.abs(err);
    if (N[q] === reset) {
      A[q] >>= 1;
      B[q] >>= 1;
      N[q] >>= 1;
    }
    N[q]++;
    if (B[q] + N[q] <= 0) {
      B[q] += N[q];
      if (B[q] <= -N[q]) B[q] = -N[q] + 1;
      if (C[q] > -128) C[q]--;
    } else if (B[q] > 0) {
      B[q] -= N[q];
      if (B[q] > 0) B[q] = 0;
      if (C[q] < 127) C[q]++;
    }
    return this.fix(px + sign * err * this.step);
  }

  /** Run interruption sample (A.7.2). */
  private interruption(ra: number, rb: number, runIndex: number, forceType?: 0): number {
    const type = forceType ?? (Math.abs(ra - rb) <= this.near ? 1 : 0);
    const temp = this.runA[type] + (this.runN[type] >> 1) * type;
    let k = 0;
    for (let n = this.runN[type]; n < temp; n *= 2) k++;
    const em = this.value(k, this.limit - J[runIndex] - 1);
    const t = em + type;
    const map = t & 1;
    const abs = (t + map) >> 1;
    // A.7.2.2: the mapping is inverted when k is 0 and fewer than half the errors were negative.
    const err = (k !== 0 || 2 * this.runNn[type] >= this.runN[type] ? 1 : 0) === map ? -abs : abs;

    if (err < 0) this.runNn[type]++;
    this.runA[type] += (em + 1 - type) >> 1;
    if (this.runN[type] === this.p.reset) {
      this.runA[type] >>= 1;
      this.runN[type] >>= 1;
      this.runNn[type] >>= 1;
    }
    this.runN[type]++;

    if (type === 1) return this.fix(ra + err * this.step);
    return this.fix(rb + err * this.step * (rb - ra >= 0 ? 1 : -1));
  }

  /**
   * Decodes one line into cur[1..width], with prev[1..width] the line above. Index 0 and width + 1
   * are the edge samples (A.2.1). Returns the updated run index for this component.
   */
  line(prev: Int32Array, cur: Int32Array, width: number, runIndex: number): number {
    prev[width + 1] = prev[width];
    cur[0] = prev[1];
    let x = 1;
    while (x <= width) {
      const ra = cur[x - 1];
      const rb = prev[x];
      const rc = prev[x - 1];
      const rd = prev[x + 1];
      const q = (this.quantize(rd - rb) * 9 + this.quantize(rb - rc)) * 9 + this.quantize(rc - ra);
      if (q !== 0) {
        cur[x] = this.regular(q, ra, rb, rc);
        x++;
        continue;
      }
      // Run mode (A.7.1): copies of Ra, then possibly an interruption sample.
      const remaining = width - x + 1;
      let n = 0;
      while (this.r.bit() === 1) {
        const count = Math.min(1 << J[runIndex], remaining - n);
        n += count;
        if (count === 1 << J[runIndex] && runIndex < 31) runIndex++;
        if (n === remaining) break;
      }
      if (n !== remaining && J[runIndex] > 0) n += this.r.bits(J[runIndex]);
      if (n > remaining) throw new JlsError('run past the end of a line.');
      for (let i = 0; i < n; i++) cur[x + i] = ra;
      x += n;
      if (n === remaining) continue;
      cur[x] = this.interruption(ra, prev[x], runIndex);
      if (runIndex > 0) runIndex--;
      x++;
    }
    return runIndex;
  }

  /**
   * Sample-interleaved line (ILV 2): all components of a pixel are coded together. Run mode is
   * entered only when every component is flat, and a run copies the whole pixel.
   */
  pixelLine(prev: Int32Array[], cur: Int32Array[], width: number, runIndex: number): number {
    const n = prev.length;
    for (let c = 0; c < n; c++) {
      prev[c][width + 1] = prev[c][width];
      cur[c][0] = prev[c][1];
    }
    const qs = new Array<number>(n);
    let x = 1;
    while (x <= width) {
      let flat = true;
      for (let c = 0; c < n; c++) {
        const p = prev[c];
        const ra = cur[c][x - 1];
        qs[c] = (this.quantize(p[x + 1] - p[x]) * 9 + this.quantize(p[x] - p[x - 1])) * 9 + this.quantize(p[x - 1] - ra);
        if (qs[c] !== 0) flat = false;
      }
      if (!flat) {
        for (let c = 0; c < n; c++) cur[c][x] = this.regular(qs[c], cur[c][x - 1], prev[c][x], prev[c][x - 1]);
        x++;
        continue;
      }
      const remaining = width - x + 1;
      let count = 0;
      while (this.r.bit() === 1) {
        const step = Math.min(1 << J[runIndex], remaining - count);
        count += step;
        if (step === 1 << J[runIndex] && runIndex < 31) runIndex++;
        if (count === remaining) break;
      }
      if (count !== remaining && J[runIndex] > 0) count += this.r.bits(J[runIndex]);
      if (count > remaining) throw new JlsError('run past the end of a line.');
      for (let c = 0; c < n; c++) {
        const ra = cur[c][x - 1];
        for (let i = 0; i < count; i++) cur[c][x + i] = ra;
      }
      x += count;
      if (count === remaining) continue;
      // Interruption: each component uses the "Ra differs from Rb" context, as CharLS does.
      for (let c = 0; c < n; c++) cur[c][x] = this.interruption(cur[c][x - 1], prev[c][x], runIndex, 0);
      if (runIndex > 0) runIndex--;
      x++;
    }
    return runIndex;
  }
}

/** Decodes a JPEG-LS codestream. */
export function decodeJpegls(data: Uint8Array): JpeglsImage {
  const u16 = (p: number) => (data[p] << 8) | data[p + 1];
  if (u16(0) !== 0xffd8) throw new JlsError('missing start of image.');
  let pos = 2;
  let width = 0;
  let height = 0;
  let bits = 0;
  let components = 0;
  const ids: number[] = [];
  let preset: Partial<Params> = {};
  let samples: Uint16Array | null = null;

  while (pos + 4 <= data.length) {
    if (data[pos] !== 0xff) {
      pos++;
      continue;
    }
    const marker = u16(pos);
    pos += 2;
    if (marker === 0xffd9) break; // EOI
    // Markers without a length: RSTn, TEM, and the SOI that follows a SPIFF header's end entry.
    if ((marker >= 0xffd0 && marker <= 0xffd8) || marker === 0xff01) continue;
    const len = u16(pos);
    const seg = pos + 2;
    pos += len;
    switch (marker) {
      case 0xfff7: {
        // SOF55: JPEG-LS frame header.
        bits = data[seg];
        height = u16(seg + 1);
        width = u16(seg + 3);
        components = data[seg + 5];
        for (let i = 0; i < components; i++) ids.push(data[seg + 6 + i * 3]);
        if (bits < 2 || bits > 16) throw new JlsError(`${bits} bits per sample is not supported.`);
        if (!width || !height) throw new JlsError('image size is missing.');
        samples = new Uint16Array(width * height * components);
        break;
      }
      case 0xfff8: {
        // LSE: preset parameters (id 1). Mapping tables (2, 3) are not supported.
        const id = data[seg];
        if (id !== 1) throw new JlsError('mapping tables are not supported.');
        const v = (o: number) => u16(seg + 1 + o * 2);
        preset = { maxval: v(0) || undefined, t1: v(1) || undefined, t2: v(2) || undefined, t3: v(3) || undefined, reset: v(4) || undefined };
        break;
      }
      case 0xffda: {
        // SOS: scan header, then the entropy-coded scan.
        if (!samples) throw new JlsError('scan before frame header.');
        const ns = data[seg];
        const scanComps: number[] = [];
        for (let i = 0; i < ns; i++) {
          const c = ids.indexOf(data[seg + 1 + i * 2]);
          if (c < 0) throw new JlsError('scan names an unknown component.');
          scanComps.push(c);
        }
        const near = data[seg + 1 + ns * 2];
        const ilv = data[seg + 2 + ns * 2];
        const al = data[seg + 3 + ns * 2] & 0x0f;
        if (ilv === 0 && ns !== 1) throw new JlsError('non-interleaved scan with several components.');

        const maxval = preset.maxval ?? (1 << bits) - 1;
        const defaults = defaultParams(maxval, near);
        const params: Params = {
          maxval,
          t1: preset.t1 ?? defaults.t1,
          t2: preset.t2 ?? defaults.t2,
          t3: preset.t3 ?? defaults.t3,
          reset: preset.reset ?? defaults.reset,
        };
        const reader = new BitReader(data, pos);
        const dec = new ScanDecoder(reader, params, near, bits);
        const lines = scanComps.map(() => [new Int32Array(width + 2), new Int32Array(width + 2)]);
        const runIndex = scanComps.map(() => 0);
        for (let y = 0; y < height; y++) {
          if (ilv === 2 && scanComps.length > 1) {
            const prevs = lines.map((l) => l[0]);
            const curs = lines.map((l) => l[1]);
            runIndex[0] = dec.pixelLine(prevs, curs, width, runIndex[0]);
            const row = y * width;
            for (let s = 0; s < scanComps.length; s++) {
              const c = scanComps[s];
              const cur = curs[s];
              for (let x = 0; x < width; x++) samples[(row + x) * components + c] = cur[x + 1] << al;
              lines[s] = [cur, prevs[s]];
            }
            continue;
          }
          for (let s = 0; s < scanComps.length; s++) {
            const [prev, cur] = lines[s];
            runIndex[s] = dec.line(prev, cur, width, runIndex[s]);
            const c = scanComps[s];
            const row = y * width;
            for (let x = 0; x < width; x++) samples[(row + x) * components + c] = cur[x + 1] << al;
            lines[s] = [cur, prev];
          }
        }
        pos = reader.endOfScan();
        break;
      }
      default:
        // APPn, COM and others carry nothing needed here.
        break;
    }
  }
  if (!samples) throw new JlsError('no frame header found.');
  return { width, height, components, bitsPerSample: bits, samples };
}
