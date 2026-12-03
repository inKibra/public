# Crash forensics for a Tauri iOS app

An uncatchable ObjC exception from a Swift plugin looks like a plain `SIGABRT`:
the app disappears, the guest promise never settles, and the Tauri dev log says
nothing useful. You do not need Xcode to find the throwing frame.

## Find the report

```bash
ls -t ~/Library/Logs/DiagnosticReports/*.ips | head -3
```

Simulator crashes land here alongside host crashes, named after the product
(`inKibra Tauri Plugin Testbed-2026-08-06-182734.ips`).

## Read it

An `.ips` file is a one-line JSON header followed by a JSON body, so it needs a
two-step parse:

```python
import json
p = '<path>.ips'
d = json.loads(open(p).read().split('\n', 1)[1])
print(d['exception'])        # {'type': 'EXC_CRASH', 'signal': 'SIGABRT', …}
print(d['termination'])      # {'indicator': 'Abort trap: 6', …}
```

## Symbolize the throw

`lastExceptionBacktrace` plus `usedImages` gives a symbolized frame list
directly — no `atos`, no dSYM wrangling:

```python
imgs = d.get('usedImages', [])
for f in d.get('lastExceptionBacktrace', [])[:14]:
    i = f.get('imageIndex')
    name = imgs[i].get('name') if i is not None and i < len(imgs) else '?'
    print(name, f.get('symbol'), f.get('symbolLocation'))
```

Real output from the `mediaTypes` crash, which named the culprit immediately:

```text
CoreFoundation                __exceptionPreprocess 160
libobjc.A.dylib               objc_exception_throw 72
UIKitCore                     -[UIImagePickerController mediaTypes] 0
inKibra Tauri Plugin Testbed  NativeCameraCapture.present(options:completion:) 1356
inKibra Tauri Plugin Testbed  closure #1 in CameraPlugin.capturePhoto(_:) 144
libdispatch.dylib             _dispatch_call_block_and_release 24
```

The UIKit frame is the throw site and the frame below it is your code — enough
to fix without reproducing under a debugger.

## Runtime logs, when there is no crash

```bash
xcrun simctl spawn <UDID> log show --last 5m \
  --predicate 'process CONTAINS "<AppName>"' --style compact
```

Useful for permission and extension lifecycle (`com.apple.PlugInKit`,
`com.apple.UIKit`), less so for Swift-level state — the Tauri dev log carries
Rust output only, and the webview's JS console is not forwarded.

## The two-simulator ghost — check WHICH device before debugging anything

`agent-device` without `--device` picks among **all booted simulators**. Extra
phones get booted incidentally (xcodebuild destination churn does it), and from
that moment your `simctl` commands and your agent-device probes can silently
talk to **different devices** — one running the current build, one running a
weeks-old install with old state.

The failure signature is *impossible observations*:

- the app executing a JS file that exists nowhere on disk
- state "surviving" `simctl uninstall` (the uninstall ran on the other phone)
- your new error strings verifiably present in the installed binary but absent
  at runtime
- a "fixed" bug reproducing after redeploy

In earlier preview-verification work one ghost install manufactured a fake
OTA regression and a day of debugging. The rule: **any impossible observation
means enumerate `xcrun simctl list devices booted` FIRST**. Do not shut down a
simulator you do not clearly own for the current session without HUMAN
confirmation. Pin the UDID on every command —
`agent-device --device <UDID>` and explicit `<UDID>` (never `booted`) for
`simctl`. Only then is the observation about your code.

## Never loosen a guard that is firing

A guard assertion that starts failing after your change is evidence, not an
obstacle. The same session loosened the OTA plugin's duplicate-cache-path
guard to get a boot through; the guard had actually caught a real producer bug
(manifest responders rewriting `entryUrl` absolute while leaving `outputs[]`
relative — two URL strings, one cache path). Loosening it masked the bug for a
day and turned the next day's legitimate firing into a phantom regression.

Fix the producer, keep the guard — and if the guard's message names nothing,
improve the message (which path, which two values conflict) instead of
weakening the check. An anonymous error invites the next person to loosen it.
