/**
 * A SliceSource is an ordered stack of frames, from the server or from local files.
 * The viewer only knows this interface.
 */
import { File } from 'expo-file-system';
import { expandArchives, type NamedBytes } from './archive';
import type { DicomwebClient, SeriesSummary, StudySummary } from './dicomClient';
import { Tag, formatDate, formatPersonName, getNumber, getNumbers, getString, type DicomJson } from './dicomJson';
import { canDecode, isCompressed, syntaxName } from './codecs';
import { encapsulatedFrames, parsePart10 } from './dicomFile';
import { decodeFrame, frameByteLength, toSpacing, type DecodedFrame, type PixelMeta } from './pixels';
import { middleIndex } from './thumbnail';
import type { SliceGeometry } from './volume';

export interface SliceSource {
  readonly count: number;
  readonly modality: string;
  readonly seriesDescription: string;
  readonly patientName: string;
  readonly studyDate: string;
  /** Where each slice sits in the patient, in slice order. MPR needs it. */
  readonly geometry?: SliceGeometry[];
  /** Which study and series this is, and a stable key per slice, so annotations can be saved and found again. */
  readonly ids?: SeriesIds;
  load(index: number): Promise<DecodedFrame>;
}

export interface SliceRef {
  instanceNumber: number;
  frame: number;
  position?: number[];
  orientation?: number[];
}

/** Sort along the slice normal when geometry exists, else by instance number. */
export function sortSlices<T extends SliceRef>(refs: T[]): T[] {
  const o = refs.find((r) => r.orientation?.length === 6)?.orientation;
  const geometric = o && refs.every((r) => r.position?.length === 3);
  if (o && geometric) {
    const n = [o[1] * o[5] - o[2] * o[4], o[2] * o[3] - o[0] * o[5], o[0] * o[4] - o[1] * o[3]];
    const key = (r: T) => (r.position as number[]).reduce((s, p, i) => s + p * n[i], 0);
    return [...refs].sort((a, b) => key(a) - key(b) || a.frame - b.frame);
  }
  return [...refs].sort((a, b) => a.instanceNumber - b.instanceNumber || a.frame - b.frame);
}

export interface SeriesIds {
  study: string;
  series: string;
  /** One per slice, in slice order: the SOP Instance UID and, for multi-frame images, the frame number. */
  slices: string[];
}

/** A slice's key: the instance, plus the frame when the instance has more than one. */
const sliceKey = (sop: string, frame: number, frames: number) => (frames > 1 ? `${sop}#${frame}` : sop);

const geometryOf = (refs: SliceRef[]): SliceGeometry[] => refs.map((r) => ({ position: r.position, orientation: r.orientation }));

/* ---------- Remote (DICOMweb) ---------- */

function metaFromJson(ds: DicomJson): PixelMeta {
  return {
    rows: getNumber(ds, Tag.Rows) ?? 0,
    columns: getNumber(ds, Tag.Columns) ?? 0,
    bitsAllocated: getNumber(ds, Tag.BitsAllocated) ?? 16,
    bitsStored: getNumber(ds, Tag.BitsStored) ?? getNumber(ds, Tag.BitsAllocated) ?? 16,
    pixelRepresentation: getNumber(ds, Tag.PixelRepresentation) ?? 0,
    samplesPerPixel: getNumber(ds, Tag.SamplesPerPixel) ?? 1,
    planarConfiguration: getNumber(ds, Tag.PlanarConfiguration) ?? 0,
    photometric: getString(ds, Tag.PhotometricInterpretation) || 'MONOCHROME2',
    slope: getNumber(ds, Tag.RescaleSlope) ?? 1,
    intercept: getNumber(ds, Tag.RescaleIntercept) ?? 0,
    windowCenter: getNumber(ds, Tag.WindowCenter),
    windowWidth: getNumber(ds, Tag.WindowWidth),
    pixelSpacing: toSpacing(getNumbers(ds, Tag.PixelSpacing)) ?? toSpacing(getNumbers(ds, Tag.ImagerPixelSpacing)),
  };
}

export async function openRemoteSeries(
  client: DicomwebClient,
  study: StudySummary,
  series: SeriesSummary,
): Promise<SliceSource> {
  const instances = await client.seriesMetadata(study.studyUID, series.seriesUID);
  type RemoteRef = SliceRef & { sop: string; meta: PixelMeta; key: string };
  const refs: RemoteRef[] = [];
  for (const ds of instances) {
    const meta = metaFromJson(ds);
    if (!meta.rows || !meta.columns) continue; // SR, KO, PR and other non-image objects
    const frames = getNumber(ds, Tag.NumberOfFrames) ?? 1;
    for (let f = 1; f <= frames; f++) {
      refs.push({
        sop: getString(ds, Tag.SOPInstanceUID),
        key: sliceKey(getString(ds, Tag.SOPInstanceUID), f, frames),
        frame: f,
        meta,
        instanceNumber: getNumber(ds, Tag.InstanceNumber) ?? 0,
        position: frames === 1 ? getNumbers(ds, Tag.ImagePositionPatient) : undefined,
        orientation: getNumbers(ds, Tag.ImageOrientationPatient),
      });
    }
  }
  if (refs.length === 0) throw new Error('This series has no displayable images.');
  const sorted = sortSlices(refs);

  return {
    count: sorted.length,
    modality: series.modality,
    seriesDescription: series.description,
    patientName: study.patientName,
    studyDate: study.studyDate,
    geometry: geometryOf(sorted),
    ids: { study: study.studyUID, series: series.seriesUID, slices: sorted.map((r) => r.key) },
    async load(i) {
      const r = sorted[i];
      const { bytes, syntax } = await client.frame(study.studyUID, series.seriesUID, r.sop, r.frame);
      return decodeFrame(bytes, { ...r.meta, transferSyntax: syntax });
    },
  };
}

/** The image in the middle of a server series, for its thumbnail. */
export async function remoteMiddleImage(client: DicomwebClient, study: StudySummary, series: SeriesSummary): Promise<DecodedFrame> {
  const source = await openRemoteSeries(client, study, series);
  return source.load(middleIndex(source.count));
}

/* ---------- Local files (Part 10, native or compressed) ---------- */

export interface LocalSeries {
  uid: string;
  description: string;
  modality: string;
  source: SliceSource;
}

/** A displayable DICOM file with the metadata the local library indexes it by. */
export interface StoredInstance {
  sopUid: string;
  studyUid: string;
  seriesUid: string;
  patientName: string;
  studyDate: string;
  studyDescription: string;
  modality: string;
  seriesDescription: string;
  seriesNumber: number | null;
  fileName: string;
  bytes: Uint8Array;
}

export interface LocalImportResult {
  series: LocalSeries[];
  skipped: { name: string; reason: string }[];
  /** Every accepted file, for saving to the local library. */
  instances?: StoredInstance[];
}

/** Parses in-memory DICOM Part 10 files (zips already expanded) and groups them by series. */
export function importDicomBuffers(files: NamedBytes[], initialSkipped: LocalImportResult['skipped'] = []): LocalImportResult {
  type LocalRef = SliceRef & { read: () => Uint8Array; meta: PixelMeta; key: string };
  const groups = new Map<
    string,
    { description: string; modality: string; patientName: string; studyDate: string; studyUid: string; refs: LocalRef[] }
  >();
  const skipped: LocalImportResult['skipped'] = [...initialSkipped];
  const instances: StoredInstance[] = [];

  for (const file of files) {
    try {
      const bytes = file.bytes;
      let ds;
      try {
        ds = parsePart10(bytes);
      } catch {
        skipped.push({ name: file.name, reason: 'Not a DICOM file' });
        continue;
      }
      const syntax = (ds.string('x00020010') ?? '1.2.840.10008.1.2').trim();
      const pixel = ds.elements.x7fe00010;
      if (!pixel) {
        skipped.push({ name: file.name, reason: 'No image data' });
        continue;
      }
      if (!canDecode(syntax)) {
        skipped.push({ name: file.name, reason: `${syntaxName(syntax)} images can't be shown yet` });
        continue;
      }
      const num = (tag: string, fallback: number) => {
        const v = ds.uint16(tag);
        return v == null ? fallback : v;
      };
      const float = (tag: string) => {
        const v = ds.floatString(tag, 0);
        return v == null || Number.isNaN(v) ? undefined : v;
      };
      const meta: PixelMeta = {
        transferSyntax: syntax,
        rows: num('x00280010', 0),
        columns: num('x00280011', 0),
        bitsAllocated: num('x00280100', 16),
        bitsStored: num('x00280101', num('x00280100', 16)),
        pixelRepresentation: num('x00280103', 0),
        samplesPerPixel: num('x00280002', 1),
        planarConfiguration: num('x00280006', 0),
        photometric: (ds.string('x00280004') ?? 'MONOCHROME2').trim(),
        slope: float('x00281053') ?? 1,
        intercept: float('x00281052') ?? 0,
        windowCenter: float('x00281050'),
        windowWidth: float('x00281051'),
        pixelSpacing:
          toSpacing(ds.string('x00280030')?.split('\\').map(Number)) ??
          toSpacing(ds.string('x00181164')?.split('\\').map(Number)),
      };
      const frameLen = frameByteLength(meta);
      const frames = Number(ds.intString('x00280008') ?? 1) || 1;
      const uid = ds.string('x0020000e') ?? file.name;
      const group = groups.get(uid) ?? {
        description: ds.string('x0008103e') ?? '',
        modality: ds.string('x00080060') ?? '',
        patientName: formatPersonName(ds.string('x00100010') ?? ''),
        studyDate: formatDate(ds.string('x00080020') ?? ''),
        studyUid: ds.string('x0020000d') ?? 'unknown-study',
        refs: [],
      };
      groups.set(uid, group);
      const seriesNumber = ds.intString('x00200011');
      const sopUid = ds.string('x00080018') ?? `${uid}/${file.name}`;
      instances.push({
        sopUid,
        studyUid: ds.string('x0020000d') ?? 'unknown-study',
        seriesUid: uid,
        patientName: group.patientName,
        studyDate: group.studyDate,
        studyDescription: ds.string('x00081030') ?? '',
        modality: group.modality,
        seriesDescription: group.description,
        seriesNumber: seriesNumber == null || Number.isNaN(seriesNumber) ? null : seriesNumber,
        fileName: file.name,
        bytes,
      });
      const split = (tag: string) => ds.string(tag)?.split('\\').map(Number);
      // Deflated files are read from the inflated copy, so offsets come from ds.byteArray.
      const data = ds.byteArray as Uint8Array;
      if (!!pixel.encapsulatedPixelData !== isCompressed(syntax)) {
        throw new Error(`Pixel data doesn't match its transfer syntax (${syntaxName(syntax)}).`);
      }
      const readFrame = pixel.encapsulatedPixelData
        ? encapsulatedFrames(ds, pixel, frames, syntax)
        : (f: number) => data.subarray(pixel.dataOffset + f * frameLen, pixel.dataOffset + (f + 1) * frameLen);
      for (let f = 0; f < frames; f++) {
        group.refs.push({
          read: () => readFrame(f),
          meta,
          key: sliceKey(sopUid, f + 1, frames),
          frame: f + 1,
          instanceNumber: Number(ds.intString('x00200013') ?? 0) || 0,
          position: frames === 1 ? split('x00200032') : undefined,
          orientation: split('x00200037'),
        });
      }
    } catch (e) {
      skipped.push({ name: file.name, reason: e instanceof Error ? e.message : 'Could not read the image' });
    }
  }

  const series: LocalSeries[] = [];
  for (const [uid, g] of groups) {
    const sorted = sortSlices(g.refs);
    series.push({
      uid,
      description: g.description,
      modality: g.modality,
      source: {
        count: sorted.length,
        modality: g.modality,
        seriesDescription: g.description,
        patientName: g.patientName,
        studyDate: g.studyDate,
        geometry: geometryOf(sorted),
        ids: { study: g.studyUid, series: uid, slices: sorted.map((r) => r.key) },
        load: async (i) => decodeFrame(sorted[i].read(), sorted[i].meta),
      },
    });
  }
  return { series, skipped, instances };
}

/** Files picked with the system picker (device, iCloud, or any provider in the Files app). */
export async function importLocalFiles(files: { uri: string; name: string }[]): Promise<LocalImportResult> {
  const items: NamedBytes[] = [];
  const skipped: LocalImportResult['skipped'] = [];
  for (const f of files) {
    try {
      items.push({ name: f.name, bytes: new Uint8Array(await new File(f.uri).arrayBuffer()) });
    } catch (e) {
      skipped.push({ name: f.name, reason: e instanceof Error ? e.message : 'Could not read the file' });
    }
  }
  return importBytes(items, skipped);
}

/** Entry point for every import path: expands zips, then parses. */
export function importBytes(items: NamedBytes[], skipped: LocalImportResult['skipped'] = []): LocalImportResult {
  const { files, errors } = expandArchives(items);
  return importDicomBuffers(files, [...skipped, ...errors]);
}

const MAX_URL_BYTES = 1024 * 1024 * 1024;

/** Downloads a DICOM file or .zip from a direct http(s) link and imports it. */
export async function importFromUrl(rawUrl: string): Promise<LocalImportResult> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error('Enter a valid link starting with http:// or https://');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http:// and https:// links are supported.');
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > MAX_URL_BYTES) throw new Error('The file is larger than 1 GB.');
  const bytes = new Uint8Array(await res.arrayBuffer());
  const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '');
  return importBytes([{ name: last || 'download', bytes }]);
}
