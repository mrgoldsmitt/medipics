declare module 'jpeg-lossless-decoder-js' {
  export class Decoder {
    constructor();
    decode(buf: ArrayBuffer, offset?: number, length?: number, bytesPerElement?: number): ArrayBuffer;
  }
}
