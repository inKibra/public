import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';

export class Hook extends WorkerEntrypoint {
  async fetch(request) {
    return Response.json({
      by: this.ctx.props.name,
      url: request.url,
      method: request.method,
      body: await request.text(),
    });
  }
}

const text = (b) => new TextDecoder().decode(b);
const caught = async (run) => {
  try {
    await run();
    return null;
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};

export class Box extends DurableObject {
  async ready() {
    for (let i = 0; i < 300; i++) {
      try {
        const r = await this.ctx.container
          .getTcpPort(8080)
          .fetch('http://box.internal/');
        return await r.json();
      } catch (e) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    throw new Error('not ready');
  }
  async out(url, body = '') {
    const r = await this.ctx.container
      .getTcpPort(8080)
      .fetch(`http://box.internal/out?url=${encodeURIComponent(url)}`, {
        method: 'POST',
        body,
      });
    return r.json();
  }
  async lookup(name) {
    const r = await this.ctx.container
      .getTcpPort(8080)
      .fetch(`http://box.internal/lookup?name=${encodeURIComponent(name)}`);
    return r.json();
  }
  async run(name, arg) {
    const c = this.ctx.container;
    switch (name) {
      case 'refusals': {
        const s = (o) => {
          try {
            c.start(o);
            return 'started';
          } catch (e) {
            return `${e.name}: ${e.message}`;
          }
        };
        return {
          instance: s({ instance: 'huge' }),
          custom: s({ instance: { vcpu: 1, memoryMib: 1.5, diskMb: 100 } }),
          both: s({ image: 'a', containerSnapshot: { id: 'b' } }),
          labels: s({
            labels: Object.fromEntries(
              Array.from({ length: 11 }, (_, i) => [`l${i}`, 'v']),
            ),
          }),
          labelName: s({ labels: { 'a-name-longer-than-16': 'v' } }),
        };
      }
      case 'start': {
        const before = await c.inspect();
        if (!c.running)
          c.start({
            env: { GREETING: 'exec' },
            labels: { app: 'drill' },
            enableInternet: arg === 'online',
          });
        await this.ready();
        return { before, info: await c.inspect(), images: c.images ?? null };
      }
      case 'inactivity': {
        const r = {};
        for (const [k, v] of [
          ['zero', 0],
          ['over', 21600001],
          ['bigint', 60000n],
        ]) {
          let p;
          try {
            p = c.setInactivityTimeout(v);
          } catch (e) {
            r[k] = `throws ${e.name}`;
            continue;
          }
          try {
            await p;
            r[k] = 'ok';
          } catch (e) {
            r[k] = `rejects ${e.name}: ${e.message}`;
          }
        }
        return r;
      }
      case 'exec':
        return this.exec(arg);
      case 'intercept': {
        const [kind, addr, who] = arg;
        const f = this.ctx.exports.Hook({ props: { name: who } });
        return caught(async () => {
          if (kind === 'all') await c.interceptAllOutboundHttp(f);
          else if (kind === 'https') await c.interceptOutboundHttps(addr, f);
          else await c.interceptOutboundHttp(addr, f);
        });
      }
      case 'out':
        return this.out(arg[0], arg[1] ?? '');
      case 'lookup':
        return this.lookup(arg);
      case 'destroy':
        await c.destroy();
        return { after: await c.inspect() };
      case 'memory':
        return await (
          await c
            .getTcpPort(8080)
            .fetch('http://box.internal/file?path=/sys/fs/cgroup/memory.max')
        ).json();
    }
  }
  async exec(name) {
    const c = this.ctx.container;
    const cases = {
      async basic() {
        const p = await c.exec(['sh', '-c', 'echo out; echo err >&2; exit 3']);
        const o = await p.output();
        return {
          pid: p.pid > 0,
          isPty: p.isPty,
          stdout: text(o.stdout),
          stderr: text(o.stderr),
          exitCode: o.exitCode,
          again: await caught(() => p.output()),
        };
      },
      async env() {
        const p = await c.exec(
          ['sh', '-c', 'echo "[$GREETING][$X][${PATH:+path}]"'],
          { env: { X: 'y' } },
        );
        return text((await p.output()).stdout);
      },
      async stdin() {
        const p = await c.exec(['cat'], { stdin: 'pipe' });
        const w = p.stdin.getWriter();
        await w.write(new TextEncoder().encode('piped in'));
        await w.close();
        return text((await p.output()).stdout);
      },
      async stdinStream() {
        const p = await c.exec(['cat'], {
          stdin: new Response('streamed in').body,
        });
        return text((await p.output()).stdout);
      },
      async combined() {
        const p = await c.exec(['sh', '-c', 'echo a; sleep 0.1; echo b >&2'], {
          stderr: 'combined',
        });
        return {
          stderr: p.stderr === undefined || p.stderr === null,
          stdout: text((await p.output()).stdout),
        };
      },
      async ignore() {
        const p = await c.exec(
          ['sh', '-c', 'head -c 300000 /dev/zero; echo done >&2'],
          { stdout: 'ignore' },
        );
        const o = await p.output();
        return {
          stdout: p.stdout === undefined || p.stdout === null,
          bytes: o.stdout.byteLength,
          stderr: text(o.stderr),
        };
      },
      async pty() {
        const p = await c.exec(['stty', 'size'], {
          pty: { cols: 100, rows: 30 },
        });
        return { isPty: p.isPty, stdout: text((await p.output()).stdout) };
      },
      async resize() {
        const p = await c.exec(['sh', '-c', 'sleep 1; stty size'], {
          pty: true,
        });
        p.resize(120, 40);
        return text((await p.output()).stdout);
      },
      async kill() {
        const p = await c.exec(['sleep', '30']);
        p.kill(9);
        return await p.exitCode;
      },
      async abort() {
        const a = new AbortController();
        const p = await c.exec(['sleep', '30'], { signal: a.signal });
        a.abort();
        return await p.exitCode;
      },
      preAborted: () =>
        caught(() => c.exec(['true'], { signal: AbortSignal.abort() })),
      async cwdUser() {
        const p = await c.exec(['sh', '-c', 'pwd; id -u'], {
          cwd: '/tmp',
          user: '1000',
        });
        return text((await p.output()).stdout);
      },
      async refusals() {
        return {
          empty: await caught(() => c.exec([])),
          combinedIgnored: await caught(() =>
            c.exec(['true'], { stdout: 'ignore', stderr: 'combined' }),
          ),
          ptyStderr: await caught(() =>
            c.exec(['true'], { pty: true, stderr: 'pipe' }),
          ),
          mode: await caught(() => c.exec(['true'], { stdout: 'file' })),
          resize: await caught(async () =>
            (await c.exec(['true'])).resize(10, 10),
          ),
          kill: await caught(async () => (await c.exec(['true'])).kill(0)),
        };
      },
    };
    return cases[name]();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.headers.get('x-conf') !== env.CONF_KEY)
      return new Response('no', { status: 403 });
    const { object, name, arg } = await request.json();
    const stub = env.BOX.getByName(object);
    try {
      return Response.json({ value: await stub.run(name, arg) });
    } catch (e) {
      return Response.json({ error: `${e.name}: ${e.message}` });
    }
  },
};
