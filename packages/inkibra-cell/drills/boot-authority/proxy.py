# Forwards to MinIO; for CUT_S seconds after the first node-lease write, drops every node-lease write.
import asyncio, sys, time
LISTEN, TARGET, CUT_S = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3])
first = None; dropped = 0
async def pipe(r, w, inspect):
    global first, dropped
    try:
        while True:
            data = await r.read(65536)
            if not data: break
            if inspect and data.startswith(b'PUT ') and b'/nodes/' in data.split(b'\r\n',1)[0]:
                now = time.time()
                if first is None: first = now
                if now - first < CUT_S:
                    dropped += 1; print(f'{now-first:6.2f}s dropped lease write #{dropped}', flush=True)
                    w.close(); return
            w.write(data); await w.drain()
    except Exception: pass
    finally:
        try: w.close()
        except Exception: pass
async def handle(cr, cw):
    try: sr, sw = await asyncio.open_connection('127.0.0.1', TARGET)
    except Exception: cw.close(); return
    await asyncio.gather(pipe(cr, sw, True), pipe(sr, cw, False))
async def main():
    s = await asyncio.start_server(handle, '127.0.0.1', LISTEN)
    async with s: await s.serve_forever()
asyncio.run(main())
