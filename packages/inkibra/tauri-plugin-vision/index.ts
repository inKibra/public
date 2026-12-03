import { convertFileSrc, invoke } from '@tauri-apps/api/core';

/**
 * Where the subject sits in the frame, normalised to the source image with the
 * origin top-left.
 *
 * This is the half of a matte that is easy to forget and expensive to omit: a
 * cutout alone lets you composite a person, but only the box lets you place
 * type behind or around them instead of on top of them.
 */
export type SubjectBox = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
};

/**
 * The result of asking for a matte.
 *
 * `no-subject` is an ordinary outcome, not a failure. Most photos in a library
 * are equipment, food, or scenery, and a caller segmenting all of them has to
 * be able to tell "nobody in this one" from "segmentation broke". A rejected
 * promise means the latter.
 */
export type SegmentSubjectResult =
  | {
      kind: 'subject';
      /**
       * `file://` URI of the alpha cutout, written to the app's temp
       * directory — the form native code reads. A WKWebView page cannot
       * `fetch` it; guest code uploading the cutout has to route through
       * Tauri's asset protocol (see `toFetchableUri`), which additionally
       * requires the host app to grant that directory to its
       * `asset_protocol_scope`.
       */
      cutoutUri: string;
      subjectBox: SubjectBox;
      /**
       * Pixel width/height of the oriented source image `subjectBox` is
       * normalised against.
       */
      sourceWidth: number;
      sourceHeight: number;
      /**
       * Mean 8-bit alpha, normalised to 0...1, for each of 48 equal
       * horizontal bands of the alpha mask, top band first. Always exactly
       * 48 entries — measured once, on device, from the same alpha buffer
       * that produced `subjectBox`.
       */
      rowCoverage: number[];
    }
  | { kind: 'noSubject' };

export type SegmentSubjectOptions = {
  /**
   * Smallest fraction of the frame a person must occupy to be worth cutting
   * out, 0...1. Omitted uses the plugin default.
   *
   * A floor exists because Vision will segment a distant silhouette covering a
   * fraction of a percent, and compositing that yields stray pixels rather
   * than a person. It is a product policy rather than a fact about
   * segmentation, which is why the caller can override it — pass 0 to accept
   * anything Vision finds.
   */
  minimumCoverage?: number;
};

/**
 * Cuts the person out of a photo on device, returning the cutout and the
 * subject's extent.
 *
 * iOS only — Vision is an Apple framework, and every other platform rejects
 * rather than pretending. `sourceUri` must be a readable `file://` URI in the
 * app sandbox; as with `saveToPhotos`, the caller owns that trust and must
 * never derive it from a server response or a deep link.
 */
export async function segmentSubject(
  sourceUri: string,
  options?: SegmentSubjectOptions,
): Promise<SegmentSubjectResult> {
  return await invoke<SegmentSubjectResult>('plugin:vision|segment_subject', {
    payload: {
      sourceUri,
      minimumCoverage: options?.minimumCoverage,
    },
  });
}

/**
 * Converts a `cutoutUri` into a URL the webview can actually read.
 *
 * A page cannot `fetch` a `file://` URL, so guest code uploading the cutout
 * goes through Tauri's asset protocol. That also requires the host app to
 * grant this plugin's temp directory to its `asset_protocol_scope`; without
 * the grant the request is refused. Anything already carrying a page-readable
 * scheme is returned unchanged.
 */
export function toFetchableUri(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  return convertFileSrc(decodeURIComponent(uri.slice('file://'.length)));
}
