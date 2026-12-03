// A Worker with a mailbox, written as for Cloudflare: a Durable Object
// that sends mail with `env.EMAIL`, a Worker that takes inbound mail in
// `email()` and delivery events in `queue()`. On a fleet the three reach
// Cloudflare through the bridge (cloudflare/bridge).

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): {
    fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  };
};
type Sql = {
  exec(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): Record<string, unknown>[] };
};
type State = { storage: { sql: Sql } };
type Mail = {
  send(message: Record<string, unknown>): Promise<{ messageId: string }>;
};
type Env = { MAILBOX: Namespace; EMAIL: Mail; MAIL_DOMAIN?: string };

export class Mailbox {
  constructor(
    private readonly state: State,
    private readonly env: Env,
  ) {
    const sql = state.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS sent (n INTEGER PRIMARY KEY, recipient TEXT NOT NULL, message_id TEXT, refused TEXT)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS received (n INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, subject TEXT NOT NULL, size INTEGER NOT NULL)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS deliveries (event TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL)',
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sql = this.state.storage.sql;
    if (url.pathname === '/send') {
      const n = Number(url.searchParams.get('n'));
      const recipient = url.searchParams.get('to') ?? '';
      // Recorded first: the message leaves only once this is durable.
      sql.exec(
        'INSERT OR IGNORE INTO sent (n, recipient) VALUES (?, ?)',
        n,
        recipient,
      );
      const from = `${url.searchParams.get('from') ?? 'box'}@${this.env.MAIL_DOMAIN ?? 'mail.example.com'}`;
      try {
        const sent = await this.env.EMAIL.send(
          url.searchParams.get('raw') === '1'
            ? {
                from,
                to: recipient,
                raw: `From: ${from}\r\nTo: ${recipient}\r\nSubject: raw ${n}\r\nMessage-ID: <raw-${n}@mail.example.com>\r\nDate: Thu, 12 Nov 2026 12:00:00 +0000\r\n\r\nRaw ${n}.\r\n`,
              }
            : {
                from: { email: from, name: 'The Box' },
                to: [recipient],
                subject: `Message ${n}`,
                text: `Message ${n}.`,
                html: `<p>Message ${n}.</p>`,
                headers: { 'X-Drill': String(n) },
                attachments: [
                  {
                    filename: 'note.txt',
                    type: 'text/plain',
                    disposition: 'attachment',
                    content: new TextEncoder().encode(`attached to ${n}`),
                  },
                ],
              },
        );
        sql.exec(
          'UPDATE sent SET message_id = ? WHERE n = ?',
          sent.messageId,
          n,
        );
      } catch (error) {
        sql.exec(
          'UPDATE sent SET refused = ? WHERE n = ?',
          error instanceof Error ? error.message : String(error),
          n,
        );
      }
    }
    if (url.pathname === '/received') {
      const mail: { sender: string; subject: string; size: number } =
        await request.json();
      sql.exec(
        'INSERT INTO received (sender, subject, size) VALUES (?, ?, ?)',
        mail.sender,
        mail.subject,
        mail.size,
      );
    }
    if (url.pathname === '/delivery') {
      const event: { event: string; status: string; attempts: number } =
        await request.json();
      sql.exec(
        'INSERT OR REPLACE INTO deliveries (event, status, attempts) VALUES (?, ?, ?)',
        event.event,
        event.status,
        event.attempts,
      );
    }
    return Response.json({
      sent: sql
        .exec(
          'SELECT n, recipient, message_id AS messageId, refused FROM sent ORDER BY n',
        )
        .toArray(),
      received: sql
        .exec('SELECT sender, subject, size FROM received ORDER BY n')
        .toArray(),
      deliveries: sql
        .exec('SELECT event, status, attempts FROM deliveries ORDER BY event')
        .toArray(),
    });
  }
}

type Inbound = {
  from: string;
  to: string;
  headers: Headers;
  rawSize: number;
  setReject(reason: string): void;
  forward(to: string): Promise<void>;
};
type Batch = {
  queue: string;
  messages: {
    id: string;
    body: unknown;
    attempts: number;
    ack(): void;
    retry(options?: { delaySeconds?: number }): void;
  }[];
};
type Delivery = { event: string; status: string; refuseFirst?: boolean };

const box = (env: Env) => env.MAILBOX.get(env.MAILBOX.idFromName('box'));
const post = (env: Env, path: string, body: unknown) =>
  box(env).fetch(`https://mailbox.internal${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    return box(env).fetch(
      `https://mailbox.internal${url.pathname}${url.search}`,
      { method: request.method },
    );
  },

  /** Inbound mail: to the mailbox; `nobody@` is refused, `archive@` is forwarded too. */
  async email(message: Inbound, env: Env): Promise<void> {
    if (message.to.startsWith('nobody@'))
      return message.setReject('No such mailbox');
    await post(env, '/received', {
      sender: message.from,
      subject: message.headers.get('subject') ?? '',
      size: message.rawSize,
    });
    if (message.to.startsWith('archive@'))
      await message.forward('keeper@example.org');
  },

  /** Delivery events: recorded in the mailbox. One marked `refuseFirst` is sent back the first time. */
  async queue(batch: Batch, env: Env): Promise<void> {
    for (const message of batch.messages) {
      const delivery = message.body as Delivery;
      if (delivery.refuseFirst === true && message.attempts === 1) {
        message.retry();
        continue;
      }
      await post(env, '/delivery', {
        event: delivery.event,
        status: delivery.status,
        attempts: message.attempts,
      });
      message.ack();
    }
  },
};
