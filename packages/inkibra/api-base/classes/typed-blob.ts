import type { MimeType } from '../constants/mime-type';

// take a Blob and give a certain MimeType
export class TypedBlob<TMimeType extends MimeType> extends Blob {
  public readonly mimeType: TMimeType;
  public readonly name?: string;

  public constructor(
    blobParts: BlobPart[],
    options: BlobPropertyBag,
    mimeType: TMimeType,
    name?: string,
  ) {
    super(blobParts, options);
    this.mimeType = mimeType;
    this.name = name;
  }

  public static fromBlob<TMimeType extends MimeType>(
    blob: Blob,
    mimeType: TMimeType,
  ): TypedBlob<TMimeType> {
    const maybeNamedBlob = blob as Blob & { name?: unknown };
    const name =
      blob instanceof File
        ? blob.name
        : typeof maybeNamedBlob.name === 'string'
          ? maybeNamedBlob.name
          : undefined;
    return new TypedBlob<TMimeType>(
      [blob],
      { type: mimeType as string },
      mimeType,
      name,
    );
  }
  public static fromUint8Array<TMimeType extends MimeType>(
    uint8Array: Uint8Array,
    mimeType: TMimeType,
  ): TypedBlob<TMimeType> {
    return new TypedBlob<TMimeType>(
      [TypedBlob.toArrayBuffer(uint8Array)],
      { type: mimeType as string },
      mimeType,
    );
  }
  public static fromArrayBuffer<TMimeType extends MimeType>(
    arrayBuffer: ArrayBuffer,
    mimeType: TMimeType,
  ): TypedBlob<TMimeType> {
    return new TypedBlob<TMimeType>(
      [arrayBuffer],
      { type: mimeType as string },
      mimeType,
    );
  }
  public static fromBuffer<TMimeType extends MimeType>(
    buffer: Buffer,
    mimeType: TMimeType,
  ): TypedBlob<TMimeType> {
    return new TypedBlob<TMimeType>(
      [TypedBlob.toArrayBuffer(buffer)],
      { type: mimeType as string },
      mimeType,
    );
  }
  private static toArrayBuffer(uint8Array: Uint8Array): ArrayBuffer {
    const arrayBuffer = new ArrayBuffer(uint8Array.byteLength);
    new Uint8Array(arrayBuffer).set(uint8Array);
    return arrayBuffer;
  }

  public static fromString<TMimeType extends MimeType>(
    string: string,
    mimeType: TMimeType,
  ): TypedBlob<TMimeType> {
    return new TypedBlob<TMimeType>(
      [string],
      { type: mimeType as string },
      mimeType,
    );
  }
}
