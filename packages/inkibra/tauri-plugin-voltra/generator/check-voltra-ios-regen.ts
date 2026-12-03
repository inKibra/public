#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { syncVoltraApple } from './sync-apple.ts';

function fail(message) {
  throw new Error(message);
}
async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, CI: '1' },
  });
  if (result.status !== 0)
    fail(
      `${command} ${args.join(' ')} failed\n${result.stdout}\n${result.stderr}`,
    );
  return `${result.stdout}${result.stderr}`.trim();
}
function assertContains(text, needle, label) {
  if (!text.includes(needle)) fail(`${label} missing ${needle}`);
}
async function restoreGen(genApple, backup) {
  await rm(genApple, { recursive: true, force: true });
  if (backup && (await exists(backup))) await rename(backup, genApple);
}

async function main() {
  const consumerRoot = process.argv[2]
    ? path.resolve(process.argv[2])
    : process.cwd();
  const configPath = process.argv[3]
    ? path.resolve(process.argv[3])
    : path.join(
        consumerRoot,
        'src-tauri',
        'apple',
        'VoltraConsumerConfig.json',
      );
  const srcTauri = path.join(consumerRoot, 'src-tauri');
  const appleRoot = path.join(srcTauri, 'apple');
  const genApple = path.join(srcTauri, 'gen', 'apple');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'voltra-plugin-regen-'));
  const backup = (await exists(genApple))
    ? path.join(tmp, 'apple.backup')
    : null;
  if (backup) await rename(genApple, backup);
  try {
    const rawConfig = JSON.parse(await readFile(configPath, 'utf8'));
    const baseProject = YAML.parse(
      await readFile(
        path.resolve(consumerRoot, rawConfig.baseXcodeGenTemplate),
        'utf8',
      ),
    );
    const preservedBaseTargets = Object.keys(baseProject.targets ?? {}).filter(
      (targetName) => targetName !== 'app_iOS',
    );
    const preservedStoreKit =
      baseProject.schemes?.app_iOS?.run?.storeKitConfiguration;
    const { config, generatedTemplatePath } = await syncVoltraApple({
      consumerRoot,
      configPath,
    });
    const canonicalProject = await readFile(generatedTemplatePath, 'utf8');
    const output = run(
      'bunx',
      ['tauri', 'ios', 'init', '--ci', '--skip-targets-install'],
      consumerRoot,
    );
    if (!(await exists(genApple)))
      fail('Tauri init did not recreate src-tauri/gen/apple');
    const generatedProjectPath = path.join(genApple, 'project.yml');
    const project = await readFile(generatedProjectPath, 'utf8');
    if (project !== canonicalProject)
      fail(
        'Tauri-produced gen/apple/project.yml differs from canonical generated template',
      );
    assertContains(project, 'app_iOS:', 'host target');
    assertContains(
      project,
      `deploymentTarget:\n    iOS: "${config.hostDeploymentTarget}"`,
      'host deployment floor',
    );
    assertContains(project, 'VoltraWidget:', 'VoltraWidget target');
    assertContains(
      project,
      `${config.extensionTargetName}:`,
      'extension target',
    );
    assertContains(
      project,
      `deploymentTarget: "${config.widgetDeploymentTarget}"`,
      'extension/Voltra deployment target',
    );
    assertContains(
      project,
      `Voltra_TokenRelayDeepLinkScheme: ${config.tokenRelay.deepLinkScheme}`,
      'token relay scheme',
    );
    assertContains(
      project,
      `Voltra_TokenRelayDeepLinkHost: ${config.tokenRelay.deepLinkHost}`,
      'token relay host',
    );
    assertContains(
      project,
      `- ${config.appGroupIdentifier}`,
      'App Group entitlement',
    );
    const extensionInfo = await readFile(
      path.join(appleRoot, config.extensionTargetName, 'Info.plist'),
      'utf8',
    );
    assertContains(
      extensionInfo,
      'Voltra_AppGroupIdentifier',
      'extension Info.plist App Group key',
    );
    assertContains(
      extensionInfo,
      config.appGroupIdentifier,
      'extension Info.plist App Group value',
    );
    const extensionEntitlements = await readFile(
      path.join(
        appleRoot,
        config.extensionTargetName,
        `${config.extensionTargetName}.entitlements`,
      ),
      'utf8',
    );
    assertContains(
      extensionEntitlements,
      config.appGroupIdentifier,
      'extension entitlements App Group',
    );
    assertContains(
      project,
      `PRODUCT_BUNDLE_IDENTIFIER: ${config.extensionBundleIdentifier}`,
      'extension bundle id',
    );
    assertContains(
      project,
      `CODE_SIGN_ENTITLEMENTS: ../../apple/${config.extensionTargetName}/${config.extensionTargetName}.entitlements`,
      'extension CODE_SIGN_ENTITLEMENTS source',
    );
    assertContains(
      project,
      `INFOPLIST_FILE: ../../apple/${config.extensionTargetName}/Info.plist`,
      'extension Info.plist source',
    );
    assertContains(
      project,
      `- target: ${config.extensionTargetName}\n        embed: true`,
      'host extension embed dependency',
    );
    assertContains(
      project,
      '- target: VoltraWidget\n        embed: false',
      'extension Voltra dependency',
    );
    assertContains(project, 'ARCHS: arm64', 'modern simulator arch settings');
    assertContains(
      project,
      'LIBRARY_SEARCH_PATHS[sdk=iphonesimulator*]: $(inherited) $(PROJECT_DIR)/Externals/arm64/$(CONFIGURATION)',
      'simulator Tauri library path',
    );
    assertContains(
      project,
      'LIBRARY_SEARCH_PATHS[sdk=iphoneos*]: $(inherited) $(PROJECT_DIR)/Externals/arm64/$(CONFIGURATION)',
      'device Tauri library path',
    );
    if (project.includes('Externals/arm64-sim'))
      fail(
        'Tauri library paths must not reference obsolete Externals/arm64-sim archive directory',
      );
    // eslint-disable-next-line no-template-curly-in-string -- asserts the literal shell placeholder Tauri writes into the build script, not a JS interpolation.
    assertContains(
      project,
      '--platform "${PLATFORM_DISPLAY_NAME:?}"',
      'quoted Tauri xcode-script platform argument',
    );
    if (/ARCHS:\s*(?:\[.*arm64-sim.*\]|.*arm64-sim)/.test(project))
      fail('ARCHS must not contain fake arm64-sim architecture');
    if (project.includes('VALID_ARCHS')) fail('VALID_ARCHS must not be set');
    if (project.includes('EXCLUDED_ARCHS[sdk=iphonesimulator*]: arm64'))
      fail('Simulator arm64 must not be excluded');
    if (
      project.includes(
        `path: ../../apple/${config.extensionTargetName}/Info.plist`,
      )
    )
      fail(
        'extension Info.plist must be referenced by build setting, not mutated by XcodeGen during build',
      );
    if (
      project.includes(
        `path: ../../apple/${config.extensionTargetName}/${config.extensionTargetName}.entitlements`,
      )
    )
      fail(
        'extension entitlements must be referenced by build setting, not mutated by XcodeGen during build',
      );
    for (const targetName of preservedBaseTargets)
      assertContains(
        project,
        `${targetName}:`,
        `base target preserved (${targetName})`,
      );
    if (typeof preservedStoreKit === 'string')
      assertContains(project, preservedStoreKit, 'StoreKit preservation');
    if (project.includes('excludes:'))
      fail(
        'VoltraWidget target must compile all vendored podspec Swift files without source excludes',
      );
    if (project.includes('-disable-availability-checking'))
      fail('Compiler availability suppression is forbidden');
    if (
      project.includes(
        `- target: VoltraWidget\n        embed: false\n      - target: ${config.extensionTargetName}`,
      )
    )
      fail('app_iOS must not depend directly on VoltraWidget');
    const bundle = await readFile(
      path.join(
        appleRoot,
        config.extensionTargetName,
        'VoltraWidgetBundle.swift',
      ),
      'utf8',
    );
    const initial = await readFile(
      path.join(
        appleRoot,
        config.extensionTargetName,
        'VoltraWidgetInitialStates.swift',
      ),
      'utf8',
    );
    const atMain =
      (bundle.match(/@main/g) ?? []).length +
      (initial.match(/@main/g) ?? []).length;
    if (atMain !== 1) fail(`Expected one @main, found ${atMain}`);
    run('xcodegen', ['generate', '--spec', generatedProjectPath], genApple);
    const pbxproj = await readFile(
      path.join(genApple, 'app.xcodeproj', 'project.pbxproj'),
      'utf8',
    );
    assertContains(
      pbxproj,
      `${config.extensionTargetName}.entitlements`,
      'generated pbxproj extension CODE_SIGN_ENTITLEMENTS',
    );
    assertContains(pbxproj, 'VoltraWidget', 'generated pbxproj');
    assertContains(pbxproj, config.extensionTargetName, 'generated pbxproj');
    for (const targetName of preservedBaseTargets)
      assertContains(
        pbxproj,
        targetName,
        `generated pbxproj base target preservation (${targetName})`,
      );
    console.log(
      `Voltra plugin iOS regeneration verified from absent gen/apple using: bunx tauri ios init --ci --skip-targets-install${output ? `\n${output.split('\n').slice(-6).join('\n')}` : ''}`,
    );
  } finally {
    await restoreGen(genApple, backup).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
