// Spike 11: the `billing` deployment's app process. A request another
// deployment sends with `service().fetch` arrives here with its caller named
// by the receiving node (`x-cell-caller`), never by the sender.

Bun.serve({
  async fetch(request) {
    const url = new URL(request.url);
    return Response.json({
      path: url.pathname,
      method: request.method,
      caller: request.headers.get('x-cell-caller'),
      body: request.method === 'GET' ? null : await request.text(),
    });
  },
});
