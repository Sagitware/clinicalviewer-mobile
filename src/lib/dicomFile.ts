/**
 * Reading DICOM Part 10 files: parsing (including Deflated Explicit VR Little Endian) and pulling
 * single frames out of native or encapsulated (compressed) pixel data.
 */
import dicomParser, { type DataSet, type Element, type ParseDicomOptions } from 'dicom-parser';
import { inflateSync } from 'fflate';

/** dicom-parser only inflates by itself under Node; give it fflate's raw inflate. */
function inflater(bytes: Uint8Array, position: number): Uint8Array {
  const inflated = inflateSync(bytes.subarray(position));
  const full = new Uint8Array(position + inflated.length);
  full.set(bytes.subarray(0, position));
  full.set(inflated, position);
  return full;
}

/**
 * Parses a Part 10 file. For deflated files the data set reads from an inflated copy, so use
 * `ds.byteArray` (not the input) with element offsets.
 */
export function parsePart10(bytes: Uint8Array, untilTag?: string): DataSet {
  // The declared inflater type returns void, but parseDicom uses the returned bytes.
  const options = { inflater, ...(untilTag ? { untilTag } : {}) } as unknown as ParseDicomOptions;
  return dicomParser.parseDicom(bytes, options);
}

const JPEG_SYNTAXES = ['1.2.840.10008.1.2.4.50', '1.2.840.10008.1.2.4.51', '1.2.840.10008.1.2.4.57', '1.2.840.10008.1.2.4.70'];

/** True where a fragment starts a JPEG, JPEG-LS (FFD8) or JPEG 2000 codestream (FF4F). */
function startsCodestream(ds: DataSet, f: { position: number; length: number }): boolean {
  const b = ds.byteArray as Uint8Array;
  return f.length >= 2 && b[f.position] === 0xff && (b[f.position + 1] === 0xd8 || b[f.position + 1] === 0x4f);
}

/**
 * Returns a reader for frame `i` (0-based) of encapsulated pixel data. Frames are found from the
 * Basic Offset Table when there is one, else one fragment per frame, else by where codestreams
 * start. Reading is lazy: nothing is copied until a frame is shown.
 */
export function encapsulatedFrames(ds: DataSet, pixel: Element, frames: number, syntax: string): (i: number) => Uint8Array {
  const read = readerFor(ds, pixel, frames, syntax);
  return (i) => read(i) as Uint8Array;
}

function readerFor(ds: DataSet, pixel: Element, frames: number, syntax: string): (i: number) => ArrayLike<number> {
  const fragments = pixel.fragments ?? [];
  if (fragments.length === 0) throw new Error('The compressed image has no data.');
  if (frames === 1) {
    return () => dicomParser.readEncapsulatedPixelDataFromFragments(ds, pixel, 0, fragments.length);
  }
  if (pixel.basicOffsetTable && pixel.basicOffsetTable.length === frames) {
    return (i) => dicomParser.readEncapsulatedImageFrame(ds, pixel, i);
  }
  if (fragments.length === frames) {
    return (i) => dicomParser.readEncapsulatedPixelDataFromFragments(ds, pixel, i, 1);
  }
  if (JPEG_SYNTAXES.includes(syntax)) {
    const table = dicomParser.createJPEGBasicOffsetTable(ds, pixel);
    return (i) => dicomParser.readEncapsulatedImageFrame(ds, pixel, i, table);
  }
  const starts: number[] = [];
  fragments.forEach((f, i) => {
    if (startsCodestream(ds, f)) starts.push(i);
  });
  if (starts.length !== frames) {
    throw new Error(`Can't tell where each of the ${frames} compressed frames starts.`);
  }
  return (i) => {
    const end = i + 1 < starts.length ? starts[i + 1] : fragments.length;
    return dicomParser.readEncapsulatedPixelDataFromFragments(ds, pixel, starts[i], end - starts[i]);
  };
}
