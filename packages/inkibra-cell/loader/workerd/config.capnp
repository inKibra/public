# The Worker Loader's workerd (docs/environments.md, "Worker Loader"): one
# per environment per node, in the loader sandbox, its directory mounted at
# /run/loader. It listens on a socket there and nowhere else; it has no
# network (the sandbox has none) and no disk but that directory.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [ (name = "bridge", worker = .bridge) ],
  sockets = [ (name = "http", address = "unix:/run/loader/workerd.sock", http = (), service = "bridge") ],
);

const bridge :Workerd.Worker = (
  modules = [ (name = "bridge.js", esModule = embed "bridge.js") ],
  compatibilityDate = "2026-11-25",
  bindings = [
    (name = "LOADER", workerLoader = (id = "loaded")),
    (name = "HUB", durableObjectNamespace = "Hub"),
  ],
  durableObjectNamespaces = [ (className = "Hub", uniqueKey = "cell-loader-hub") ],
  durableObjectStorage = (inMemory = void),
);
