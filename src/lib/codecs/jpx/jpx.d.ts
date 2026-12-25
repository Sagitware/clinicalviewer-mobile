/** Types for the vendored JPEG 2000 decoder (jpx.js). */
export class JpxImage {
  /** fig-dicom: return exact Int32 samples instead of 8-bit output. */
  fullPrecision: boolean;
  failOnCorruptedImage: boolean;
  width: number;
  height: number;
  componentsCount: number;
  componentInfo: { precision: number; isSigned: boolean }[];
  tiles: { left: number; top: number; width: number; height: number; items: Int32Array }[];
  parse(data: Uint8Array): void;
}
