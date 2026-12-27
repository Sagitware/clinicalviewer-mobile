/** The package ships TypeScript sources but no declaration file for its CommonJS build. */
declare module 'jpeg-lossless-decoder-js' {
  export class Decoder {
    constructor(buffer?: ArrayBuffer, numBytes?: number);
    /** Decodes a JPEG Lossless (process 14) image; 1 byte per sample gives Uint8Array, 2 gives Uint16Array. */
    decode(buffer: ArrayBuffer, offset: number, length: number, numBytes?: number): Uint8Array | Uint16Array;
    precision?: number;
  }
}
