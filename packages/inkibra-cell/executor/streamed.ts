// Response bodies streaming back to this process from the host
// (`fetch-chunk`, `fetch-end`), by request id: a service binding's or a
// static asset's response in an app process, a container port's in a cell.
import { fromBase64 } from './protocol';

const streamed = new Map<
  number,
  { part: (data: string) => void; end: (error: string | null) => void }
>();

/**
 * The body of request `id`, made before the request leaves: its parts may
 * follow its head at once, and wait in the stream until they are read.
 */
export function streamedBody(id: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamed.set(id, {
        part: (data) => controller.enqueue(fromBase64(data)),
        end: (error) => {
          streamed.delete(id);
          if (error === null) controller.close();
          else controller.error(new Error(error));
        },
      });
    },
    // The reader went away: the rest is dropped as it arrives.
    cancel() {
      streamed.set(id, { part: () => {}, end: () => streamed.delete(id) });
    },
  });
}

/** A request whose body did not stream after all (it failed, or came whole). */
export function forgetStreamed(id: number): void {
  streamed.delete(id);
}

/** The host's `fetch-chunk` and `fetch-end` messages. */
export function receiveStreamed(
  message:
    | { t: 'fetch-chunk'; id: number; data: string }
    | { t: 'fetch-end'; id: number; error?: string | null },
): void {
  if (message.t === 'fetch-chunk') streamed.get(message.id)?.part(message.data);
  else streamed.get(message.id)?.end(message.error ?? null);
}
