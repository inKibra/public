import { TypedBlob } from '../classes/typed-blob';
import type {
  FileInputDescription,
  MultipleFiles,
  SingleFile,
} from '../constants/file-input-description';
import { resolveAllowedMimeType } from '../constants/mime-type';

export type SingleFileKeys<T> = {
  [P in keyof T]: T[P] extends { maxCount: number }
    ? never
    : T[P] extends SingleFile<infer _U>
      ? P
      : never;
}[keyof T];

export type MultipleFileKeys<T> = {
  [P in keyof T]: T[P] extends MultipleFiles<infer _U> ? P : never;
}[keyof T];

export class TypedFormData<TFileInputDescription extends FileInputDescription> {
  private formData: FormData;
  private readonly fileInputDescription: TFileInputDescription;

  public constructor(fileInputDescription: TFileInputDescription) {
    this.fileInputDescription = fileInputDescription;
    this.formData = new FormData();
  }

  public static fromFormData<
    TFileInputDescription extends FileInputDescription,
  >(
    formData: FormData,
    fileInputDescription: TFileInputDescription,
  ): TypedFormData<TFileInputDescription> {
    const typedFormData = new TypedFormData<TFileInputDescription>(
      fileInputDescription,
    );
    typedFormData.formData = formData;
    return typedFormData;
  }

  // Only allow append for multiple file inputs
  public append<K extends MultipleFileKeys<TFileInputDescription>>(
    name: K,
    value: Blob,
  ): void {
    const description = this.fileInputDescription[name];
    if (description === undefined) {
      throw new TypeError(`File ${String(name)} is not allowed`);
    }
    if (
      resolveAllowedMimeType(value.type, description.allowableMimeTypes) ===
      undefined
    ) {
      throw new TypeError(`File ${String(name)} has incorrect MIME type`);
    }
    this.formData.append(name as string, value);
  }

  // Only allow getAll for multiple file inputs
  public getAll<K extends MultipleFileKeys<TFileInputDescription>>(
    name: K,
  ): TypedBlob<TFileInputDescription[K]['allowableMimeTypes'][number]>[] {
    const description = this.fileInputDescription[name];
    if (description === undefined) {
      throw new TypeError(`File ${String(name)} is not allowed`);
    }
    const data = this.formData.getAll(name as string);
    return data.map((blob) => {
      if (!(blob instanceof Blob)) {
        throw new TypeError(`File ${String(name)} is not a blob`);
      }
      const mimeType = resolveAllowedMimeType(
        blob.type,
        description.allowableMimeTypes,
      );
      if (mimeType === undefined) {
        throw new TypeError(`File ${String(name)} has incorrect MIME type`);
      }
      return TypedBlob.fromBlob(blob, mimeType);
    });
  }

  public get<K extends SingleFileKeys<TFileInputDescription>>(
    name: K,
  ): TypedBlob<TFileInputDescription[K]['allowableMimeTypes'][number]> | null {
    const description = this.fileInputDescription[name];
    if (description === undefined) {
      throw new TypeError(`File ${String(name)} is not allowed`);
    }
    const blob = this.formData.get(name as string);
    if (!(blob instanceof Blob)) {
      return null;
    }
    const mimeType = resolveAllowedMimeType(
      blob.type,
      description.allowableMimeTypes,
    );
    if (mimeType === undefined) {
      throw new TypeError(`File ${String(name)} has incorrect MIME type`);
    }
    return TypedBlob.fromBlob(blob, mimeType);
  }

  // Only allow set for single file inputs
  public set<K extends SingleFileKeys<TFileInputDescription>>(
    name: K,
    value: Blob,
  ): void {
    const description = this.fileInputDescription[name];
    if (description === undefined) {
      throw new TypeError(`File ${String(name)} is not allowed`);
    }
    if (
      resolveAllowedMimeType(value.type, description.allowableMimeTypes) ===
      undefined
    ) {
      throw new TypeError(`File ${String(name)} has incorrect MIME type`);
    }
    this.formData.set(name as string, value);
  }

  public serialize(): FormData {
    return this.formData;
  }

  public serializeWithBody(body: string): FormData {
    this.formData.set('__body__', body);
    return this.formData;
  }

  /*
    TODO: create a class called ValidatedTypedFormData that is returned by a method on TypedFormData called validate
    This class only allows get and getAll.
    We then move serialize to ValidatedTypedFormData and make it return FormData.
  */
}
