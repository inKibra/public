# @inkibra/site-driver-cli

`site-driver` compiles and operates Site Driver deployments.

```bash
site-driver deploy compile|dry-run|apply|destroy --config-file <site-driver.json> [--json] [--stdin]
site-driver layout-seed check|update|verify [--config-file layout-seed.config.ts] [--all] [/path ...]
```

## Layout seeds

See `design/architecture/layout-contracts.md` ("Build seeds") for the
contract this implements.

A layout seed lets a server-rendered page paint its final arrangement before
scripts run. Components that decide layout by measuring can be seeded:

- **Composed headings:** where lines break.
- **Grids:** default or compact columns.
- **Fitted metrics:** scale.

The seed format lives in `@inkibra/site-driver-core/layout-seed-format`; the
components that read seeds import it from there. This command measures a built
site and writes the seed.

- **`check`:** recomputes each seeded page's fingerprint without a browser and fails if any page is stale. A fingerprint covers:
  - every workspace source file in the page's import graph (code, styles, tokens and imported content);
  - the manifest of every external package the page reaches;
  - the lockfile;
  - hashed directories, such as fonts;
  - the config file.

  It is cheap enough for a commit hook.
- **`update`:** re-seeds stale pages (or `--all`, or the named paths). It runs the config's `prepare` steps and builds the site, serves the built worker, and sweeps each page from 320 to 1440 px in Chrome with the real fonts. It then writes the seed module and rebuilds so the seed's CSS is in the output. The scratch directory receives `probe.json` and `report.json`.
- **`verify`:** builds and serves the site. At 29 widths it compares a no-JavaScript render with a fresh hydrated load. It fails if any participant changes size or never measures.

`update` and `verify` need `@playwright/test` with Chrome (an optional
dependency); `check` never loads it.

A site opts in by:

1. adding a default-exported `defineLayoutSeedConfig({...})` in `layout-seed.config.ts` (see `layout-seed/config.ts`);
2. wrapping its route root in `LayoutSeedProvider` with the current path;
3. adding `layoutSeedGlobalCss(layoutSeeds)` to its Panda `globalCss`, and registering `--grid-seed-columns` as a non-inheriting global var.
