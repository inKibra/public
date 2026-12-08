// `env.AI` and `env.EMAIL` on a Cell node, as a Worker uses them: a
// Worker (fixtures/ai-mail/) that binds them by name, on a fleet whose
// capabilities are a stand-in for Workers AI's REST API (replaying
// fixtures/ai/cloudflare.json) and an SMTP server on this machine. The node
// calls them with the credentials it holds (the fleet's, sealed to its
// key); the Worker has none. From its handler (the app process) and from a
// Durable Object.
//
//   1. Aura-2 raw, Whisper, a Nova-3 WebSocket, toMarkdown, websearch,
//      models(), an unknown model: each as Workers AI answers it.
//   2. A message through SMTP: the envelope (Bcc in it), the attachment,
//      AUTH with the secret; a sender the binding does not allow is refused
//      as Cloudflare refuses it, and nothing is sent.
//   3. The same from a Durable Object.
//
// usage: bun drills/ai-mail.ts [--dir DIR] [--base PORT]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Server, ServerWebSocket, Socket } from 'bun';
import {
  createEnvironment,
  initFleet,
  waitForGeneration,
} from '../cli/environments';
import { deploy, waitForNodes } from '../cli/release';
import { setCapabilities } from '../cli/capabilities';
import { generateFleetKey, putFleetKey } from '../cli/secrets';
import { cloudflareOnCell } from '../cloudflare/plugin';
import { Fleet, log, ROOT } from './fleet';

const { values } = parseArgs({
  options: {
    dir: { type: 'string', default: '/tmp/inkibra-cell/ai-mail' },
    /** Ports from here: runs of other drills on one machine keep apart. */
    base: { type: 'string', default: '21140' },
  },
});
const recorded = JSON.parse(
  readFileSync(join(ROOT, 'drills/fixtures/ai/cloudflare.json'), 'utf8'),
) as Record<string, any>;
const speech = readFileSync(join(ROOT, 'drills/fixtures/ai/speech.mp3'));
// (An empty recording would let the speech checks compare nothing with nothing.)
if (speech.length === 0)
  throw new Error(
    'drills/fixtures/ai/speech.mp3 is empty: run drills/ai-record.ts',
  );
const failures: string[] = [];
function check(what: string, ok: boolean, detail?: unknown) {
  log(
    `${ok ? 'ok  ' : 'FAIL'} ${what}${ok || detail === undefined ? '' : ` ${JSON.stringify(detail).slice(0, 600)}`}`,
  );
  if (!ok) failures.push(what);
}

// ---- the stand-ins -----------------------------------------------------------

const BASE = Number(values.base);
const restSeen: string[] = [];
const rest: Server<{ nova: true }> = Bun.serve<{ nova: true }>({
  port: BASE + 50,
  hostname: '127.0.0.1',
  async fetch(request, server) {
    const path = new URL(request.url).pathname.replace(
      '/client/v4/accounts/acct/ai/',
      '',
    );
    restSeen.push(`${path} ${request.headers.get('authorization')}`);
    if (request.headers.get('authorization') !== 'Bearer cf-token')
      return Response.json(
        {
          success: false,
          errors: [{ code: 10000, message: 'Authentication error' }],
        },
        { status: 401 },
      );
    const envelope = (result: unknown) =>
      Response.json({ success: true, result, errors: [], messages: [] });
    if (
      path === 'run/@cf/deepgram/nova-3' &&
      server.upgrade(request, { data: { nova: true } })
    )
      return undefined;
    if (path === 'run/@cf/deepgram/aura-2-en')
      return new Response(speech, {
        headers: { 'content-type': 'audio/mpeg' },
      });
    if (path === 'run/@cf/openai/whisper-large-v3-turbo')
      return envelope(recorded.whisper.value);
    if (path.startsWith('run/'))
      return Response.json(
        {
          success: false,
          errors: [
            { code: 5007, message: `No such model ${path.slice(4)} or task` },
          ],
        },
        { status: 400 },
      );
    if (path === 'tomarkdown') return envelope(recorded.toMarkdownHtml.value);
    if (path === 'websearch/')
      return Response.json(recorded.websearch.value.response.json);
    if (path === 'models/search') return envelope(recorded.modelsTts.value);
    return new Response('not found', { status: 404 });
  },
  websocket: {
    message(socket: ServerWebSocket<{ nova: true }>, message) {
      if (
        typeof message === 'string' &&
        JSON.parse(message).type === 'CloseStream'
      ) {
        for (const answer of recorded.novaStream.value.messages)
          socket.send(JSON.stringify(answer));
        socket.close(1000, '');
      }
    },
  },
});

const smtpSent: { from: string; to: string[]; data: string; user: string }[] =
  [];
type Session = {
  buffer: string;
  from: string;
  to: string[];
  data: string[] | undefined;
  user: string;
};
const smtp = Bun.listen<Session>({
  hostname: '127.0.0.1',
  port: BASE + 51,
  socket: {
    open(socket: Socket<Session>) {
      socket.data = { buffer: '', from: '', to: [], data: undefined, user: '' };
      socket.write('220 drill ESMTP\r\n');
    },
    data(socket: Socket<Session>, chunk) {
      const session = socket.data;
      session.buffer += chunk.toString();
      for (
        let end = session.buffer.indexOf('\r\n');
        end !== -1;
        end = session.buffer.indexOf('\r\n')
      ) {
        const line = session.buffer.slice(0, end);
        session.buffer = session.buffer.slice(end + 2);
        if (session.data !== undefined) {
          if (line === '.') {
            smtpSent.push({
              from: session.from,
              to: session.to,
              data: session.data.join('\r\n'),
              user: session.user,
            });
            session.data = undefined;
            socket.write('250 queued\r\n');
          } else session.data.push(line);
          continue;
        }
        const verb = line.split(' ')[0];
        if (verb === 'EHLO') socket.write('250-drill\r\n250 AUTH PLAIN\r\n');
        else if (verb === 'AUTH') {
          const [, user, password] = Buffer.from(
            line.split(' ')[2] ?? '',
            'base64',
          )
            .toString()
            .split('\u0000');
          session.user = user ?? '';
          socket.write(
            password === 'smtp-password' ? '235 ok\r\n' : '535 no\r\n',
          );
        } else if (verb === 'MAIL') {
          session.from = /<(.*)>/.exec(line)?.[1] ?? '';
          session.to = [];
          socket.write('250 ok\r\n');
        } else if (verb === 'RCPT') {
          session.to.push(/<(.*)>/.exec(line)?.[1] ?? '');
          socket.write('250 ok\r\n');
        } else if (verb === 'DATA') {
          session.data = [];
          socket.write('354 go\r\n');
        } else if (verb === 'QUIT') {
          socket.write('221 bye\r\n');
          socket.end();
        } else socket.write('502 no\r\n');
      }
    },
  },
});

// ---- the node and the Worker ---------------------------------------------------

const fleet = new Fleet(values.dir as string);
const port = BASE + 2;
const bucket = await fleet.bucket('cell-ai-mail', BASE);
await initFleet(bucket.store, 'dev', 'example.dev');
const key = generateFleetKey();
await putFleetKey(bucket.store, 'dev', key.publicKey);
const keyFile = join(fleet.dir, 'fleet.key');
writeFileSync(keyFile, key.privateKey, { mode: 0o600 });
await fleet.start({
  name: 'n0',
  port,
  bucket,
  fleet: 'dev',
  appPort: port + 100,
  keyFile,
});
const made = await createEnvironment(bucket.store, 'dev', 'assistant', 'main', {
  switches: { effects: 'on' },
});
await waitForGeneration(bucket.store, 'dev', made.generation, {
  timeoutMs: 30_000,
  intervalMs: 100,
});
await setCapabilities(
  bucket.store,
  'dev',
  {
    ai: {
      providers: {
        cloudflare: {
          kind: 'cloudflare',
          accountId: 'acct',
          token: 'CF_AI_TOKEN',
          baseUrl: `http://127.0.0.1:${rest.port}/client/v4`,
        },
      },
    },
    mail: {
      providers: {
        mailer: {
          kind: 'smtp',
          host: '127.0.0.1',
          port: smtp.port,
          security: 'none',
          username: 'SMTP_USER',
          password: 'SMTP_PASSWORD',
        },
        open: {
          kind: 'smtp',
          host: '127.0.0.1',
          port: smtp.port,
          security: 'none',
        },
      },
      default: 'mailer',
    },
  },
  {
    CF_AI_TOKEN: 'cf-token',
    SMTP_USER: 'mailer',
    SMTP_PASSWORD: 'smtp-password',
  },
);
const built = await Bun.build({
  entrypoints: [join(ROOT, 'drills/fixtures/ai-mail/cell.ts')],
  target: 'bun',
  format: 'esm',
  plugins: [cloudflareOnCell],
});
if (!built.success) throw new Error(built.logs.join('\n'));
const bundle = join(fleet.dir, 'ai-mail.js');
writeFileSync(bundle, await built.outputs[0]!.text());
const deployed = await deploy({
  store: bucket.store,
  bundle,
  app: bundle,
  deployment: 'assistant',
  environment: made.route.id,
  name: 'main',
  vars: {},
});
if (deployed.seq !== null)
  await waitForNodes(bucket.store, 'assistant', made.route.id, deployed.seq, {
    timeoutMs: 60_000,
  });
const host = made.route.hostnames[0] as string;
const ask = async (path: string): Promise<any> => {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`http://127.0.0.1:${port + 100}${path}`, {
      headers: { host },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (response.status < 500 || attempt > 40) {
      try {
        return JSON.parse(text);
      } catch {
        return { status: response.status, text };
      }
    }
    await Bun.sleep(300);
  }
};

try {
  for (const where of ['', '/object']) {
    const from = where === '' ? 'the Worker' : 'a Durable Object';
    const speechAnswer = await ask(`${where}/speech`);
    check(
      `1 ${from}: Aura-2 raw is the audio`,
      speechAnswer.status === 200 &&
        speechAnswer.type === 'audio/mpeg' &&
        speechAnswer.bytes === speech.byteLength,
      speechAnswer,
    );
    const whisper = await ask(`${where}/whisper`);
    check(
      `1 ${from}: Whisper's result`,
      JSON.stringify(whisper) === JSON.stringify(recorded.whisper.value),
      whisper,
    );
    const nova = await ask(`${where}/nova`);
    const expectedTypes = (
      recorded.novaStream.value.messages as { type: string }[]
    ).map((message) => message.type);
    check(
      `1 ${from}: Nova-3's stream over a WebSocket`,
      nova.status === 101 &&
        nova.closed === 1000 &&
        JSON.stringify(nova.types) === JSON.stringify(expectedTypes),
      nova,
    );
    const markdown = await ask(`${where}/markdown`);
    check(
      `1 ${from}: toMarkdown`,
      markdown[0]?.format === 'markdown' &&
        markdown[0]?.data === recorded.toMarkdownHtml.value[0].data,
      markdown,
    );
    const search = await ask(`${where}/search`);
    check(
      `1 ${from}: websearch`,
      search.status === 200 &&
        search.body.items.length ===
          recorded.websearch.value.response.json.items.length,
      search,
    );
    const models = await ask(`${where}/models`);
    check(
      `1 ${from}: models()`,
      JSON.stringify(models) ===
        JSON.stringify(
          recorded.modelsTts.value.map((model: { name: string }) => model.name),
        ),
      models,
    );
    const unknown = await ask(`${where}/unknown`);
    check(
      `1 ${from}: an unknown model fails as on Workers AI`,
      unknown.threw === recorded.unknownModel.threw &&
        unknown.name === recorded.unknownModel.name &&
        unknown.message === recorded.unknownModel.message,
      unknown,
    );
    const before = smtpSent.length;
    const sent = await ask(`${where}/mail`);
    const message = smtpSent[before];
    check(
      `2 ${from}: a message through SMTP, Bcc in the envelope, AUTH with the secret`,
      typeof sent.messageId === 'string' &&
        message !== undefined &&
        message.from === 'noreply@cell.example' &&
        JSON.stringify(message.to) ===
          '["alice@example.com","dave@example.com"]' &&
        message.user === 'mailer' &&
        message.data.includes('filename="a.pdf"') &&
        !message.data.includes('dave@'),
      {
        sent,
        message: message && { ...message, data: message.data.slice(0, 200) },
      },
    );
    const refused = await ask(`${where}/mail-refused`);
    check(
      `2 ${from}: a sender the binding does not allow is refused as Cloudflare refuses it, and nothing is sent`,
      refused.code === 'E_SENDER_NOT_VERIFIED' &&
        refused.message === 'email from noreply@cell.example not allowed' &&
        smtpSent.length === before + 1,
      refused,
    );
  }
  check(
    'the token reached the provider from both processes',
    restSeen.every((entry) => entry.endsWith('Bearer cf-token')),
    restSeen.slice(0, 4),
  );
} finally {
  fleet.stop();
  rest.stop(true);
  smtp.stop(true);
}
log(
  failures.length === 0
    ? 'all checks pass'
    : `${failures.length} checks fail: ${failures.join('; ')}`,
);
process.exit(failures.length === 0 ? 0 : 1);
