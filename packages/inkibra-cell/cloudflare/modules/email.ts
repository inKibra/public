// `cloudflare:email` for a bundle that runs on Cell (spike 8).
export class EmailMessage {
  constructor(
    readonly from: string,
    readonly to: string,
    readonly raw: ReadableStream | string,
  ) {}
}
