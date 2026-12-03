// celld's node starts from a deployment in its bucket. With the Bun engine
// its cells are the releases' (crates/celld/bun_engine.rs), so this one
// declares no Durable Object class and serves nothing.
export default {
  fetch() {
    return new Response('not found', { status: 404 });
  },
};
