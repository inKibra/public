// `cloudflare:email`, as the bridge Worker uses it (the Workers runtime provides it).
declare module 'cloudflare:email' {
  export class EmailMessage {
    constructor(from: string, to: string, raw: ReadableStream | string);
  }
}
