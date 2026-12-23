// Minimal ambient typings for `@stellar/js-xdr`, which ships without
// declarations. Only the surface used by this package is described.
declare module '@stellar/js-xdr' {
  export class XdrReader {
    constructor(source: Buffer | Uint8Array);
    /** True once every byte of the source buffer has been consumed. */
    readonly eof: boolean;
    read(size: number): Buffer;
    readInt32BE(): number;
    readUInt32BE(): number;
    ensureInputConsumed(): void;
  }
}
