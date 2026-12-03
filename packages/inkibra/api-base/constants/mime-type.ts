export enum MimeType {
  APPLICATION_OCTET_STREAM = 'application/octet-stream',
  MESSAGE_RFC822 = 'message/rfc822',
  APPLICATION_JSON = 'application/json',
  APPLICATION_PDF = 'application/pdf',
  APPLICATION_DATA = 'application/data',
  APPLICATION_MSWORD = 'application/msword',
  APPLICATION_VND_MS_EXCEL = 'application/vnd.ms-excel',
  APPLICATION_VND_MS_POWERPOINT = 'application/vnd.ms-powerpoint',
  APPLICATION_VND_OPENXMLFORMATS_OFFICEDOCUMENT_PRESENTATIONML_PRESENTATION = 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  APPLICATION_VND_OPENXMLFORMATS_OFFICEDOCUMENT_SPREADSHEETML_SHEET = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  APPLICATION_VND_OPENXMLFORMATS_OFFICEDOCUMENT_WORDPROCESSINGML_DOCUMENT = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  APPLICATION_TYPESCRIPT = 'application/typescript',
  IMAGE_JPEG = 'image/jpeg',
  IMAGE_PNG = 'image/png',
  IMAGE_WEBP = 'image/webp',
  IMAGE_HEIC = 'image/heic',
  IMAGE_HEIF = 'image/heif',
  TEXT_JAVASCRIPT = 'text/javascript',
  TEXT_MARKDOWN = 'text/markdown',
  TEXT_X_MARKDOWN = 'text/x-markdown',
  TEXT_TYPESCRIPT = 'text/typescript',
  TEXT_PYTHON = 'text/python',
  TEXT_X_PYTHON = 'text/x-python',
  TEXT_HTML = 'text/html',
  TEXT_XML = 'text/xml',
  TEXT_PLAIN = 'text/plain',
  TEXT_CSS = 'text/css',
  TEXT_CSV = 'text/csv',
  TEXT_EVENT_STREAM = 'text/event-stream',
  AUDIO_MPEG = 'audio/mpeg',
  AUDIO_WAV = 'audio/wav',
  AUDIO_MP4 = 'audio/x-m4a',
  AUDIO_MPEG4 = 'audio/mp4',
  AUDIO_WEBM = 'audio/webm',
  AUDIO_OGG = 'audio/ogg',
  AUDIO_FLAC = 'audio/flac',
  AUDIO_AAC = 'audio/aac',
  AUDIO_CAF = 'audio/x-caf',
  VIDEO_MP4 = 'video/mp4',
  MULTIPART_FORM_DATA = 'multipart/form-data',
}

const MIME_TYPE_VALUES = Object.values(MimeType);

export function getMimeTypeEssence(mimeType: string): string {
  const parameterIndex = mimeType.indexOf(';');
  const essence =
    parameterIndex === -1 ? mimeType : mimeType.slice(0, parameterIndex);
  return essence.trim().toLowerCase();
}

export function resolveAllowedMimeType<TMimeType extends string>(
  mimeType: string,
  allowableMimeTypes: readonly TMimeType[],
): TMimeType | undefined {
  const essence = getMimeTypeEssence(mimeType);
  const equivalent =
    essence === 'audio/vnd.wave' ||
    essence === 'audio/x-wav' ||
    essence === 'audio/wave'
      ? MimeType.AUDIO_WAV
      : essence;
  return allowableMimeTypes.find(
    (allowableMimeType) =>
      allowableMimeType === essence || allowableMimeType === equivalent,
  );
}

export function parseMimeType(mimeType: string): MimeType | undefined {
  return resolveAllowedMimeType(mimeType, MIME_TYPE_VALUES);
}
/**
 * Get MIME type from file extension
 * @param extension - The file extension (without the dot)
 * @returns The corresponding MIME type or null if not recognized
 */
export function getMimeTypeFromExtension(extension: string): MimeType | null {
  switch (extension.toLowerCase()) {
    case 'jpg':
    case 'jpeg':
      return MimeType.IMAGE_JPEG;
    case 'png':
      return MimeType.IMAGE_PNG;
    case 'webp':
      return MimeType.IMAGE_WEBP;
    case 'heic':
      return MimeType.IMAGE_HEIC;
    case 'heif':
      return MimeType.IMAGE_HEIF;
    case 'mp3':
      return MimeType.AUDIO_MPEG;
    case 'wav':
      return MimeType.AUDIO_WAV;
    case 'm4a':
      return MimeType.AUDIO_MP4;
    case 'ogg':
    case 'opus':
      return MimeType.AUDIO_OGG;
    case 'flac':
      return MimeType.AUDIO_FLAC;
    case 'aac':
      return MimeType.AUDIO_AAC;
    case 'caf':
      return MimeType.AUDIO_CAF;
    case 'webm':
      return MimeType.AUDIO_WEBM;
    case 'mp4':
      return MimeType.VIDEO_MP4;
    case 'pdf':
      return MimeType.APPLICATION_PDF;
    case 'doc':
      return MimeType.APPLICATION_MSWORD;
    case 'docx':
      return MimeType.APPLICATION_VND_OPENXMLFORMATS_OFFICEDOCUMENT_WORDPROCESSINGML_DOCUMENT;
    case 'xls':
      return MimeType.APPLICATION_VND_MS_EXCEL;
    case 'xlsx':
      return MimeType.APPLICATION_VND_OPENXMLFORMATS_OFFICEDOCUMENT_SPREADSHEETML_SHEET;
    case 'ppt':
      return MimeType.APPLICATION_VND_MS_POWERPOINT;
    case 'pptx':
      return MimeType.APPLICATION_VND_OPENXMLFORMATS_OFFICEDOCUMENT_PRESENTATIONML_PRESENTATION;
    case 'json':
      return MimeType.APPLICATION_JSON;
    case 'html':
    case 'htm':
      return MimeType.TEXT_HTML;
    case 'css':
      return MimeType.TEXT_CSS;
    case 'js':
      return MimeType.TEXT_JAVASCRIPT;
    case 'xml':
      return MimeType.TEXT_XML;
    case 'txt':
      return MimeType.TEXT_PLAIN;
    case 'md':
    case 'markdown':
      return MimeType.TEXT_MARKDOWN;
    case 'csv':
      return MimeType.TEXT_CSV;
    default:
      return null;
  }
}
