# Agent Device on iOS

Use the installed `agent-device` CLI for supported simulator/device interaction.
Read version-matched help before constructing commands:

```bash
agent-device help manual-qa
```

Topic help includes the CLI version. Follow the installed version's topic links
for targeting, snapshots, screenshots, interaction, and evidence. Do not guess
flags, and do not silently switch to a different device-automation toolchain.

## Keep it up to date

Prefer the latest `agent-device`. Before a device session, compare the
installed version with the published one, and upgrade the global install when
it is behind; newer versions fix real failures (0.20.0 timed out capturing
Native Shell screens that 0.21.36 reads and drives):

```bash
agent-device --version
npm view agent-device version
```

The daemon and its state (`~/.agent-device`) are shared by every workspace on
the machine, so upgrade it as a whole, in this order:

1. Stop the running daemon with the **installed (old)** CLI:
   `agent-device daemon stop`. Leave out `--clean`: other workspaces' runners
   on their simulators stay alive.
2. Upgrade the global install: `bun add -g agent-device@latest`.
3. Verify: `agent-device --version`, `agent-device devices --platform ios`
   (the new daemon starts on first use), then read the new version's help.

Never leave a newer CLI talking to an older running daemon (the CLI refuses,
or replaces the daemon mid-session), and never run another version against
the shared state directory. If the CLI is missing or lacks the documented
help/version header, install it the same way and report what changed.

Select the exact authorized simulator/device and app. Inspect the current UI,
perform the requested interaction, and verify its visible result. Use real app
flows and preserve screenshots or observed state as workspace evidence. Do not
claim success from a dispatched tap alone. Re-inspect after navigation changes.

Do not shut down a simulator you did not boot, erase a device, reset app data,
or trigger purchases/other consequential operations without authorization.
Simulator success does not establish hardware-only behavior; use the hardware
requirements in the parent Tauri guide. CLI platform support does not establish
that an iOS workflow works unchanged on desktop, Android, or TV.

This is an on-demand operational reference, not another implementation or
review process. Browser tasks use the harness's browser capability instead.
