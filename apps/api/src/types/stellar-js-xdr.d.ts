declare module '@stellar/js-xdr' {
  export const XdrLargeInt: any;
  export const XdrSmallInt: any;
  export const XdrString: any;
  export const XdrOpaque: any;
  export const XdrArray: any;
  export const XdrStruct: any;
  export const XdrUnion: any;
  export const XdrEnum: any;
  export class XdrReader {
    constructor(bytes: Uint8Array);
    readonly eof: boolean;
    readString(): string;
    readOpaque(): Uint8Array;
  }
}
