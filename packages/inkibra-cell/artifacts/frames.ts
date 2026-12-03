// The agent's framed answers (agent/agent.ts): one byte of type, a 4-byte
// big-endian length, the payload.

export type Frame = { type: string; payload: Uint8Array };

export async function* readFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Frame> {
  let buffer = new Uint8Array();
  for await (const chunk of body) {
    const joined = new Uint8Array(buffer.length + chunk.length);
    joined.set(buffer);
    joined.set(chunk, buffer.length);
    buffer = joined;
    while (buffer.length >= 5) {
      const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(
        1,
      );
      if (buffer.length < 5 + length) break;
      yield {
        type: String.fromCharCode(buffer[0] as number),
        payload: buffer.slice(5, 5 + length),
      };
      buffer = buffer.slice(5 + length);
    }
  }
  if (buffer.length > 0) throw new Error('the agent ended inside a frame');
}

export const frameJson = <T>(frame: Frame): T =>
  JSON.parse(new TextDecoder().decode(frame.payload)) as T;
