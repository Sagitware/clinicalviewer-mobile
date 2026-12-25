/**
 * Compressed pixel data: turns one encoded frame into the raw little-endian samples the rest of
 * the viewer handles. All decoders are plain JavaScript, so they run in Hermes (which has no
 * WebAssembly) and in Expo Go, on the JS thread.
 */
import * as jpegJs from 'jpeg-js';
import { Decoder as LosslessDecoder } from 'jpeg-lossless-decoder-js';
import { decodeJpegls } from './jpegls';
import { decodeRle } from './rle';
import { DEFLATED_LE, EXPLICIT_BE, EXPLICIT_LE, IMPLICIT_LE, syntaxName } from './syntaxes';

export * from './syntaxes';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JpxImage } = require('./jpx/jpx.js') as typeof import('./jpx/jpx');

/**
 * The transfer syntax of a DICOMweb frame sent without a transfer-syntax parameter, from its media
 * type (PS3.18 Table 8.7.3-2). Undefined means raw little endian.
 */
export function syntaxForMediaType(contentType: string, data: Uint8Array): string | undefined {
  const type = contentType.split(';')[0].trim().toLowerCase();
  switch (type) {
    case 'image/jpeg':
      // Baseline, extended and lossless share the media type; the frame header tells them apart.
      return jpegProcess(data);
    case 'image/jls':
      return '1.2.840.10008.1.2.4.80';
    case 'image/jp2':
    case 'image/j2c':
    case 'image/jpx':
      return '1.2.840.10008.1.2.4.90';
    case 'image/dicom-rle':
      return '1.2.840.10008.1.2.5';
    default:
      return undefined;
  }
}

function jpegProcess(data: Uint8Array): string {
  for (let p = 2; p + 4 < data.length; ) {
    if (data[p] !== 0xff) break;
    const marker = data[p + 1];
    if (marker === 0xc3 || marker === 0xc7) return '1.2.840.10008.1.2.4.70';
    if (marker === 0xc1 || marker === 0xc2) return '1.2.840.10008.1.2.4.51';
    if (marker === 0xc0) return '1.2.840.10008.1.2.4.50';
    p += 2 + ((data[p + 2] << 8) | data[p + 3]);
  }
  return '1.2.840.10008.1.2.4.50';
}

/** What a frame needs to be decoded. */
export interface FrameFormat {
  rows: number;
  columns: number;
  samplesPerPixel: number;
  bitsAllocated: number;
  photometric: string;
}

/** Raw samples after decoding, and how the header should now be read. */
export interface Decompressed {
  bytes: Uint8Array;
  /** Decoders that convert colour return RGB, whatever the header said (for example YBR_FULL_422). */
  photometric: string;
  /** 0 when the decoder interleaved the samples; undefined keeps the header's value. */
  planarConfiguration?: number;
}

/** Writes samples as little-endian bytes of `bitsAllocated` (two's complement for negatives). */
function toBytes(samples: ArrayLike<number>, bitsAllocated: number): Uint8Array {
  if (bitsAllocated === 8) {
    const out = new Uint8Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      out[i] = v < 0 ? v & 0xff : v > 255 ? 255 : v;
    }
    return out;
  }
  const out = new Uint8Array(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] & 0xffff;
    out[i * 2] = v & 0xff;
    out[i * 2 + 1] = v >> 8;
  }
  return out;
}

function check(what: string, width: number, height: number, components: number, f: FrameFormat) {
  if (width !== f.columns || height !== f.rows) {
    throw new Error(`${what} image is ${width}×${height} but the header says ${f.columns}×${f.rows}.`);
  }
  if (components !== f.samplesPerPixel) {
    throw new Error(`${what} image has ${components} components but the header says ${f.samplesPerPixel}.`);
  }
}

function jpegBaseline(data: Uint8Array, f: FrameFormat): Decompressed {
  // jpeg-js reads 8-bit JPEG only; 12-bit (JPEG Extended) is refused rather than shown wrong.
  const sof = findSofPrecision(data);
  if (sof != null && sof !== 8) throw new Error(`${sof}-bit JPEG (JPEG Extended) can't be decoded on this device yet.`);
  const img = jpegJs.decode(data, { useTArray: true, formatAsRGBA: false, tolerantDecoding: true, maxMemoryUsageInMB: 1024 });
  if (img.width !== f.columns || img.height !== f.rows) {
    throw new Error(`JPEG image is ${img.width}×${img.height} but the header says ${f.columns}×${f.rows}.`);
  }
  const n = f.rows * f.columns;
  if (f.samplesPerPixel === 1) {
    // jpeg-js returns RGB even for grayscale; take one channel.
    const gray = new Uint8Array(n);
    for (let i = 0; i < n; i++) gray[i] = img.data[i * 3];
    return { bytes: toBytes(gray, f.bitsAllocated), photometric: f.photometric, planarConfiguration: 0 };
  }
  if (f.samplesPerPixel !== 3 || f.bitsAllocated !== 8) {
    throw new Error(`JPEG colour image doesn't match the header (${f.samplesPerPixel} samples at ${f.bitsAllocated} bits).`);
  }
  // jpeg-js converts YCbCr to RGB, as libjpeg does.
  return { bytes: img.data.subarray(0, n * 3), photometric: 'RGB', planarConfiguration: 0 };
}

/** Bits per sample from a JPEG frame header, or null if none is found. */
function findSofPrecision(data: Uint8Array): number | null {
  for (let p = 2; p + 4 < data.length; ) {
    if (data[p] !== 0xff) return null;
    const marker = data[p + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return data[p + 4];
    p += 2 + ((data[p + 2] << 8) | data[p + 3]);
  }
  return null;
}

// jpeg-lossless-decoder-js computes predictor 7 as (Ra + Rb) / 2, a fraction that is later
// truncated toward zero and so goes wrong when the sum wraps below 0 (signed 16-bit images).
// The standard's integer form is (Ra + Rb) >> 1 (ITU-T T.81 Table H.1).
type Select7 = { getPreviousX(c?: number): number; getPreviousY(c?: number): number };
(LosslessDecoder.prototype as unknown as { select7(this: Select7, c?: number): number }).select7 = function (c) {
  return (this.getPreviousX(c) + this.getPreviousY(c)) >> 1;
};

function jpegLossless(data: Uint8Array, f: FrameFormat): Decompressed {
  const decoder = new LosslessDecoder();
  const out = decoder.decode(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength, f.bitsAllocated > 8 ? 2 : 1);
  const n = f.rows * f.columns * f.samplesPerPixel;
  if (!out || out.length < n) throw new Error('JPEG Lossless frame decoded to the wrong size.');
  // Lossless JPEG has no colour transform: the samples are whatever the header says.
  return { bytes: toBytes(out.subarray(0, n), f.bitsAllocated), photometric: f.photometric, planarConfiguration: 0 };
}

function jpegls(data: Uint8Array, f: FrameFormat): Decompressed {
  const img = decodeJpegls(data);
  check('JPEG-LS', img.width, img.height, img.components, f);
  return { bytes: toBytes(img.samples, f.bitsAllocated), photometric: f.photometric, planarConfiguration: 0 };
}

function jpeg2000(data: Uint8Array, f: FrameFormat): Decompressed {
  const jpx = new JpxImage();
  jpx.fullPrecision = true;
  jpx.parse(data);
  check('JPEG 2000', jpx.width, jpx.height, jpx.componentsCount, f);
  const c = jpx.componentsCount;
  const samples = new Int32Array(jpx.width * jpx.height * c);
  // Put the tiles together into one image.
  for (const tile of jpx.tiles) {
    for (let y = 0; y < tile.height; y++) {
      const src = y * tile.width * c;
      const dst = ((tile.top + y) * jpx.width + tile.left) * c;
      samples.set(tile.items.subarray(src, src + tile.width * c), dst);
    }
  }
  // With the colour transform applied, the samples are RGB.
  const photometric = c === 3 && /^YBR_(ICT|RCT)/.test(f.photometric) ? 'RGB' : f.photometric;
  return { bytes: toBytes(samples, f.bitsAllocated), photometric, planarConfiguration: 0 };
}

/** Big-endian samples to little-endian (only 16-bit words need swapping). */
function fromBigEndian(data: Uint8Array, f: FrameFormat): Decompressed {
  if (f.bitsAllocated !== 16) return { bytes: data, photometric: f.photometric };
  const out = new Uint8Array(data.length);
  for (let i = 0; i + 1 < data.length; i += 2) {
    out[i] = data[i + 1];
    out[i + 1] = data[i];
  }
  return { bytes: out, photometric: f.photometric };
}

/**
 * Decodes one frame stored in `syntax`. Returns null for native little-endian data, which needs
 * no work.
 */
export function decompress(data: Uint8Array, syntax: string | undefined, f: FrameFormat): Decompressed | null {
  if (!syntax || syntax === IMPLICIT_LE || syntax === EXPLICIT_LE || syntax === DEFLATED_LE) return null;
  switch (syntax) {
    case EXPLICIT_BE:
      return fromBigEndian(data, f);
    case '1.2.840.10008.1.2.4.50':
    case '1.2.840.10008.1.2.4.51':
      return jpegBaseline(data, f);
    case '1.2.840.10008.1.2.4.57':
    case '1.2.840.10008.1.2.4.70':
      return jpegLossless(data, f);
    case '1.2.840.10008.1.2.4.80':
    case '1.2.840.10008.1.2.4.81':
      return jpegls(data, f);
    case '1.2.840.10008.1.2.4.90':
    case '1.2.840.10008.1.2.4.91':
      return jpeg2000(data, f);
    case '1.2.840.10008.1.2.5':
      return { bytes: decodeRle(data, f.rows, f.columns, f.samplesPerPixel, f.bitsAllocated), photometric: f.photometric, planarConfiguration: 0 };
    default:
      throw new Error(`${syntaxName(syntax)} images can't be decoded on this device.`);
  }
}
