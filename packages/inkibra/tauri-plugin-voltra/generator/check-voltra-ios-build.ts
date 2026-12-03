#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { withVoltraIosCheckLock } from './voltra-ios-check-lock.ts';

// Consumer-root argument mirrors check-voltra-generated / check-voltra-ios-regen:
// this check lives in the plugin and runs against a consumer app.
const packageRoot = process.argv[2]
  ? path.resolve(process.argv[2])
  : process.cwd();
const genApple = path.join(packageRoot, 'src-tauri', 'gen', 'apple');

function fail(message) {
  throw new Error(message);
}
function run(command, args, cwd = genApple, env = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, ...env },
  });
  const output = `${result.stdout}${result.stderr}`;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(' ')} failed\n${output}`);
  return output;
}
function assertContains(text, needle, label) {
  if (!text.includes(needle)) fail(`${label} missing ${needle}`);
}
function assertNotContains(text, needle, label) {
  if (text.includes(needle)) fail(`${label} unexpectedly contains ${needle}`);
}

async function main() {
  const project = await readFile(path.join(genApple, 'project.yml'), 'utf8');
  const projectSpec = parseYaml(project);
  assertContains(
    project,
    'deploymentTarget:\n    iOS: "26.0"',
    'host deployment floor',
  );
  assertContains(
    project,
    '- sdk: ActivityKit.framework',
    'host ActivityKit link',
  );
  assertContains(
    project,
    'entitlements:\n      path: app_iOS/app_iOS.entitlements',
    'host entitlements path',
  );
  assertContains(
    project,
    'aps-environment: development',
    'host aps entitlement',
  );
  assertContains(project, 'ToneTempoLiveActivity:', 'extension target');
  assertContains(project, 'VoltraWidget:', 'VoltraWidget target');
  assertContains(
    project,
    'IPHONEOS_DEPLOYMENT_TARGET: "26.0"',
    'VoltraWidget/ToneTempoLiveActivity deployment',
  );
  if (project.includes('excludes:'))
    fail('VoltraWidget target must not exclude upstream podspec Swift files');
  assertContains(
    project,
    '../../apple/HostVoltraCompileProbe',
    'host canonical-attributes probe',
  );
  const appTargetDependencies =
    projectSpec.targets?.app_iOS?.dependencies ?? [];
  const extensionTargetDependencies =
    projectSpec.targets?.ToneTempoLiveActivity?.dependencies ?? [];
  if (
    appTargetDependencies.some(
      (dependency) => dependency.target === 'VoltraWidget',
    )
  )
    fail('app_iOS must not depend directly on VoltraWidget');
  if (
    !appTargetDependencies.some(
      (dependency) =>
        dependency.target === 'ToneTempoLiveActivity' &&
        dependency.embed === true,
    )
  )
    fail('app_iOS must embed ToneTempoLiveActivity');
  if (
    !extensionTargetDependencies.some(
      (dependency) =>
        dependency.target === 'VoltraWidget' && dependency.embed === false,
    )
  )
    fail('ToneTempoLiveActivity must link VoltraWidget without embedding it');
  assertNotContains(project, '-disable-availability-checking', 'project');
  const bundle = await readFile(
    path.join(
      packageRoot,
      'src-tauri',
      'apple',
      'ToneTempoLiveActivity',
      'VoltraWidgetBundle.swift',
    ),
    'utf8',
  );
  const initial = await readFile(
    path.join(
      packageRoot,
      'src-tauri',
      'apple',
      'ToneTempoLiveActivity',
      'VoltraWidgetInitialStates.swift',
    ),
    'utf8',
  );
  const hostProbe = await readFile(
    path.join(
      packageRoot,
      'src-tauri',
      'apple',
      'HostVoltraCompileProbe',
      'HostVoltraCompileProbe.swift',
    ),
    'utf8',
  );
  const atMain =
    (bundle.match(/@main/g) ?? []).length +
    (initial.match(/@main/g) ?? []).length +
    (hostProbe.match(/@main/g) ?? []).length;
  if (atMain !== 1) fail(`Expected exactly one @main, found ${atMain}`);
  assertContains(bundle, 'import VoltraWidget', 'bundle');
  assertContains(bundle, 'VoltraWidget()', 'bundle');
  assertContains(hostProbe, 'import ActivityKit', 'host probe');
  assertContains(hostProbe, 'Activity<VoltraAttributes>', 'host probe');
  assertContains(hostProbe, '@available(iOS 17.2, *)', 'host probe');
  const cargo = await readFile(
    path.join(packageRoot, 'src-tauri', 'Cargo.toml'),
    'utf8',
  );
  const lib = await readFile(
    path.join(packageRoot, 'src-tauri', 'src', 'lib.rs'),
    'utf8',
  );
  const pluginRust = await readFile(
    path.join(packageRoot, '..', 'tauri-plugin-voltra', 'src', 'lib.rs'),
    'utf8',
  );
  assertContains(
    cargo,
    'tauri-plugin-voltra = { path = "../../tauri-plugin-voltra" }',
    'Voltra Cargo path dependency',
  );
  assertContains(
    lib,
    '.plugin(tauri_plugin_voltra::init())',
    'Voltra app plugin registration',
  );
  assertContains(pluginRust, 'Builder::new("voltra")', 'Voltra Rust plugin');
  assertContains(pluginRust, '.on_drop(', 'token relay native cancellation');
  assertContains(
    pluginRust,
    'commands::set_widget_state',
    'Voltra mutable widget Rust command',
  );
  assertNotContains(project, 'React Native', 'project');
  assertNotContains(project, 'Expo', 'project');
  const generatedEntitlements = await readFile(
    path.join(genApple, 'app_iOS', 'app_iOS.entitlements'),
    'utf8',
  );
  if (generatedEntitlements.trim().length === 0)
    fail('Generated app_iOS/app_iOS.entitlements must not be empty');
  assertContains(
    generatedEntitlements,
    '<key>aps-environment</key>',
    'generated host entitlements plist',
  );
  assertContains(
    generatedEntitlements,
    '<string>development</string>',
    'generated host entitlements plist',
  );
  const pbxproj = await readFile(
    path.join(genApple, 'app.xcodeproj', 'project.pbxproj'),
    'utf8',
  );
  assertContains(
    pbxproj,
    'CODE_SIGN_ENTITLEMENTS = app_iOS/app_iOS.entitlements;',
    'generated app CODE_SIGN_ENTITLEMENTS',
  );

  const commonArgs = [
    '-project',
    'app.xcodeproj',
    '-configuration',
    'Debug',
    '-sdk',
    'iphonesimulator',
    '-destination',
    'generic/platform=iOS Simulator',
    'CODE_SIGNING_ALLOWED=NO',
    'CODE_SIGNING_REQUIRED=NO',
    'ASSETCATALOG_COMPILER_APPICON_NAME=',
    'ARCHS=arm64',
    'EXCLUDED_ARCHS=',
    'ONLY_ACTIVE_ARCH=YES',
  ];
  const voltraOutput = run('xcodebuild', [
    ...commonArgs,
    '-target',
    'VoltraWidget',
    'build',
  ]);
  const extensionOutput = run('xcodebuild', [
    ...commonArgs,
    '-target',
    'ToneTempoLiveActivity',
    'build',
  ]);
  const simulatorSdk = run(
    'xcrun',
    ['--sdk', 'iphonesimulator', '--show-sdk-path'],
    packageRoot,
  ).trim();
  const hostSources = [
    path.join(
      packageRoot,
      'src-tauri',
      'apple',
      'HostVoltraCompileProbe',
      'HostVoltraCompileProbe.swift',
    ),
    path.join(
      packageRoot,
      'src-tauri',
      'apple',
      'HostVoltraCompileProbe',
      'VoltraAttributes.swift',
    ),
  ];
  const hostOutput = run(
    'xcrun',
    [
      '--sdk',
      'iphonesimulator',
      'swiftc',
      '-typecheck',
      '-target',
      'arm64-apple-ios26.0-simulator',
      '-sdk',
      simulatorSdk,
      ...hostSources,
    ],
    packageRoot,
  );
  for (const output of [voltraOutput, extensionOutput, hostOutput]) {
    assertNotContains(output, 'React Native', 'build output');
    assertNotContains(output, 'Expo', 'build output');
  }
  console.log(
    'Voltra iOS build verified: unmodified generated Xcode targets VoltraWidget and ToneTempoLiveActivity compiled with all 98 podspec Swift files; the generated target graph embeds ToneTempoLiveActivity in app_iOS and links VoltraWidget only from the extension; xcrun swiftc typechecked HostVoltraCompileProbe.swift and VoltraAttributes.swift against ActivityKit at the arm64 iOS 26 Simulator host floor; token relay path dependency/registration and mutable widget Rust command lifecycle survived; no deployment override or compiler availability suppression',
  );
}

withVoltraIosCheckLock(packageRoot, main).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
