/** Decode SSE records without assuming fetch chunk or newline boundaries. */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (event: string, data: string) => void,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let line = '';
  let afterCR = false;
  let event = '';
  let data: string[] = [];
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      const text = decoder.decode(chunk.value, { stream: !chunk.done });
      for (const character of text) {
        if (signal.aborted) break;
        if (afterCR && character === '\n') {
          afterCR = false;
          continue;
        }
        afterCR = character === '\r';
        if (character !== '\r' && character !== '\n') {
          line += character;
          continue;
        }
        if (line === '') {
          if (data.length > 0) onFrame(event || 'message', data.join('\n'));
          event = '';
          data = [];
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          let value = colon === -1 ? '' : line.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'event') event = value;
          if (field === 'data') data.push(value);
        }
        line = '';
      }
      if (chunk.done) break;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
