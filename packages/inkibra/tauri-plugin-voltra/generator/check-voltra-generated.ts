#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import {
  generatedBundle,
  generatedEntitlements,
  generatedHostMirror,
  generatedHostStorageContract,
  generatedInfoPlist,
  generatedInitialStates,
  mergeXcodeGenProject,
  stringifyXcodeGenProject,
  validateVoltraConsumerConfig,
} from './sync-apple.ts';

const pluginRoot = path.resolve(import.meta.dirname, '..');

function fail(message) {
  throw new Error(message);
}
function assertContains(text, needle, label) {
  if (!text.includes(needle)) fail(`${label} missing ${needle}`);
}
function canonicalSwift(text) {
  return text
    .replace(/\/\/.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function stringLiteralForConstant(text, name) {
  const start = text.indexOf(`static let ${name}`);
  if (start < 0) fail(`VoltraStorageKeys missing constant ${name}`);
  const line = text.slice(start, text.indexOf('\n', start));
  const match = line.match(/"([^"]+)"/);
  if (!match) fail(`VoltraStorageKeys missing constant literal ${name}`);
  return match[1];
}
function functionTemplateForKey(text, name) {
  const start = text.indexOf(
    `static func ${name}(_ widgetId: String) -> String`,
  );
  if (start < 0) fail(`VoltraStorageKeys missing function ${name}`);
  const body = text.slice(start, text.indexOf('}', start));
  const match = body.match(/"([^"]+)\\\(widgetId\)"/);
  if (!match) fail(`VoltraStorageKeys missing function template ${name}`);
  return `${match[1]}\\(widgetId)`;
}
function assertHostStorageParity(
  upstreamConstants,
  hostStorage,
  appGroupIdentifier,
) {
  const functionKeys = [
    'widgetJson',
    'widgetDeepLinkUrl',
    'widgetTimeline',
    'widgetServerUrl',
  ];
  for (const key of functionKeys)
    assertContains(
      hostStorage,
      functionTemplateForKey(upstreamConstants, key),
      `host storage parity ${key}`,
    );
  const literalKeys = [
    'widgetKindPrefix',
    'devServerURL',
    'widgetIds',
    'enablePushNotifications',
    'widgetServerUrls',
    'widgetServerIntervals',
    'widgetServerRefresh',
    'keychainGroup',
  ];
  for (const key of literalKeys)
    assertContains(
      hostStorage,
      stringLiteralForConstant(upstreamConstants, key),
      `host storage parity ${key}`,
    );
  assertContains(
    hostStorage,
    stringLiteralForConstant(upstreamConstants, 'appGroupIdentifier'),
    'host storage parity appGroupIdentifier',
  );
  assertContains(
    hostStorage,
    stringLiteralForConstant(upstreamConstants, 'legacyAppGroupIdentifier'),
    'host storage parity legacyAppGroupIdentifier',
  );
  assertContains(
    hostStorage,
    appGroupIdentifier,
    'host storage configured App Group',
  );
  assertContains(
    hostStorage,
    'allowedWidgetIds',
    'host storage configured widget allow-list',
  );
}
function assertAttributesWireShape(upstreamAttributes, generatedMirror) {
  const normalizedUpstream = canonicalSwift(upstreamAttributes);
  const normalizedGenerated = canonicalSwift(generatedMirror);
  for (const needle of [
    'struct VoltraAttributes: ActivityAttributes',
    'struct ContentState: Codable, Hashable',
    'let uiJsonData: String',
    'var name: String',
    'var deepLinkUrl: String?',
  ]) {
    assertContains(
      normalizedUpstream,
      needle,
      `upstream attributes wire shape ${needle}`,
    );
    assertContains(
      normalizedGenerated,
      needle,
      `generated attributes wire shape ${needle}`,
    );
  }
}
async function listSwiftFiles(dir, base = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory())
      files.push(...(await listSwiftFiles(absolute, base)));
    else if (entry.name.endsWith('.swift'))
      files.push(path.relative(base, absolute).replaceAll(path.sep, '/'));
  }
  return files.sort();
}
async function verifySwiftRoot(label, root, manifestFiles) {
  const files = await listSwiftFiles(root);
  const expected = [...manifestFiles.keys()].sort();
  const missing = expected.filter((file) => !files.includes(file));
  const extras = files.filter((file) => !manifestFiles.has(file));
  if (files.length !== 98 || missing.length > 0 || extras.length > 0)
    fail(
      `${label} Swift set mismatch: count=${files.length}, missing=${missing.join(',') || 'none'}, extras=${extras.join(',') || 'none'}`,
    );
  const changed = [];
  for (const file of expected)
    if (
      sha256(await readFile(path.join(root, file))) !==
      manifestFiles.get(file).sha256
    )
      changed.push(file);
  if (changed.length > 0)
    fail(`${label} Swift bytes differ from manifest: ${changed.join(',')}`);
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
  const appleRoot = path.join(consumerRoot, 'src-tauri', 'apple');
  const config = validateVoltraConsumerConfig(
    JSON.parse(await readFile(configPath, 'utf8')),
  );
  const extensionRoot = path.join(appleRoot, config.extensionTargetName);
  const rendererModule = await import(
    path.resolve(consumerRoot, config.rendererModule)
  );
  const states = {};
  for (const widget of config.homeScreenWidgets) {
    const renderer = rendererModule[config.initialStates[widget.id].renderer];
    if (typeof renderer !== 'function')
      fail(`Renderer missing for ${widget.id}`);
    states[widget.id] = await renderer();
  }
  const manifest = JSON.parse(
    await readFile(
      path.join(
        pluginRoot,
        'apple-extension',
        'upstream',
        'VoltraSourceManifest.json',
      ),
      'utf8',
    ),
  );
  const manifestFiles = new Map(
    manifest.files.map((file) => [file.path, file]),
  );
  if (manifestFiles.size !== 98)
    fail(
      `Manifest file list must contain exactly 98 Swift files, got ${manifestFiles.size}`,
    );
  await verifySwiftRoot(
    'plugin authority',
    path.join(pluginRoot, 'apple-extension', 'upstream', 'voltra', 'ios'),
    manifestFiles,
  );
  await verifySwiftRoot(
    'generated consumer copy',
    path.join(appleRoot, 'voltra', 'ios'),
    manifestFiles,
  );
  const upstreamConstants = await readFile(
    path.join(
      pluginRoot,
      'apple-extension',
      'upstream',
      'voltra',
      'ios',
      'shared',
      'VoltraConstants.swift',
    ),
    'utf8',
  );
  const upstreamAttributes = await readFile(
    path.join(
      pluginRoot,
      'apple-extension',
      'upstream',
      'voltra',
      'ios',
      'shared',
      'VoltraAttributes.swift',
    ),
    'utf8',
  );
  const hostStorage = generatedHostStorageContract(config);
  assertHostStorageParity(
    upstreamConstants,
    hostStorage,
    config.appGroupIdentifier,
  );
  if (
    (await readFile(
      path.join(extensionRoot, 'VoltraWidgetBundle.swift'),
      'utf8',
    )) !== generatedBundle(config)
  )
    fail('VoltraWidgetBundle.swift differs from plugin generator');
  if (config.alarmKit) {
    const alarmWidget = await readFile(
      path.join(
        pluginRoot,
        'apple-extension',
        'alarm-kit',
        'VoltraAlarmWidget.swift',
      ),
      'utf8',
    );
    if (
      (await readFile(
        path.join(extensionRoot, 'VoltraAlarmWidget.swift'),
        'utf8',
      )) !== alarmWidget
    )
      fail('VoltraAlarmWidget.swift differs from the plugin source');
  }
  if (
    (await readFile(
      path.join(extensionRoot, 'VoltraWidgetInitialStates.swift'),
      'utf8',
    )) !== generatedInitialStates(states)
  )
    fail('VoltraWidgetInitialStates.swift differs from plugin generator');
  const generatedInfo = await readFile(
    path.join(extensionRoot, 'Info.plist'),
    'utf8',
  );
  if (generatedInfo !== generatedInfoPlist(config))
    fail('Info.plist differs from plugin generator');
  for (const needle of [
    'CFBundleDevelopmentRegion',
    'CFBundleExecutable',
    'CFBundleIdentifier',
    'CFBundleInfoDictionaryVersion',
    'CFBundleName',
    'CFBundlePackageType',
    'CFBundleShortVersionString',
    'CFBundleVersion',
    'Voltra_AppGroupIdentifier',
    config.appGroupIdentifier,
    'NSExtension',
  ])
    assertContains(generatedInfo, needle, 'extension Info.plist');
  const generatedEntitlement = await readFile(
    path.join(extensionRoot, `${config.extensionTargetName}.entitlements`),
    'utf8',
  );
  if (generatedEntitlement !== generatedEntitlements(config))
    fail('extension entitlements differ from plugin generator');
  assertContains(
    generatedEntitlement,
    config.appGroupIdentifier,
    'extension entitlements',
  );
  const generatedAttributesMirror = await readFile(
    path.join(appleRoot, 'HostVoltraCompileProbe', 'VoltraAttributes.swift'),
    'utf8',
  );
  if (generatedAttributesMirror !== generatedHostMirror())
    fail('Host VoltraAttributes.swift differs from plugin generator');
  assertAttributesWireShape(upstreamAttributes, generatedAttributesMirror);
  if (
    (await readFile(
      path.join(
        appleRoot,
        'HostVoltraCompileProbe',
        'VoltraWidgetStorageContract.swift',
      ),
      'utf8',
    )) !== hostStorage
  )
    fail(
      'Host VoltraWidgetStorageContract.swift differs from plugin generator',
    );
  const baseProject = YAML.parse(
    await readFile(
      path.resolve(consumerRoot, config.baseXcodeGenTemplate),
      'utf8',
    ),
  );
  const packageVersion = JSON.parse(
    await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
  ).version;
  if (
    baseProject.targets?.app_iOS?.info?.properties
      ?.CFBundleShortVersionString !== packageVersion
  )
    fail('host CFBundleShortVersionString must match package version');
  if (
    baseProject.targets?.app_iOS?.info?.properties?.CFBundleVersion !==
    packageVersion
  )
    fail('host CFBundleVersion must match package version');
  if (config.extensionMarketingVersion !== packageVersion)
    fail('extensionMarketingVersion must match package version');
  if (config.extensionBuildVersion !== packageVersion)
    fail('extensionBuildVersion must match package version');
  const preservedBaseTargets = Object.keys(baseProject.targets ?? {}).filter(
    (targetName) => targetName !== 'app_iOS',
  );
  const preservedStoreKit =
    baseProject.schemes?.app_iOS?.run?.storeKitConfiguration;
  const expectedProject = stringifyXcodeGenProject(
    mergeXcodeGenProject(baseProject, config),
  );
  const generatedProjectPath = path.resolve(
    consumerRoot,
    config.generatedXcodeGenTemplate,
  );
  const generatedProjectText = await readFile(generatedProjectPath, 'utf8');
  if (generatedProjectText !== expectedProject)
    fail(
      `${config.generatedXcodeGenTemplate} differs from plugin XcodeGen merger`,
    );
  assertContains(
    generatedProjectText,
    `Voltra_TokenRelayDeepLinkScheme: ${config.tokenRelay.deepLinkScheme}`,
    'generated XcodeGen project',
  );
  assertContains(
    generatedProjectText,
    `Voltra_TokenRelayDeepLinkHost: ${config.tokenRelay.deepLinkHost}`,
    'generated XcodeGen project',
  );
  for (const widget of config.homeScreenWidgets)
    assertContains(
      generatedProjectText,
      widget.id,
      'generated XcodeGen widget allow-list',
    );
  assertContains(
    generatedProjectText,
    `- ${config.appGroupIdentifier}`,
    'generated XcodeGen project',
  );
  assertContains(
    generatedProjectText,
    `PRODUCT_BUNDLE_IDENTIFIER: ${config.extensionBundleIdentifier}`,
    'generated XcodeGen project',
  );
  assertContains(
    generatedProjectText,
    `CODE_SIGN_ENTITLEMENTS: ../../apple/${config.extensionTargetName}/${config.extensionTargetName}.entitlements`,
    'extension CODE_SIGN_ENTITLEMENTS source',
  );
  assertContains(
    generatedProjectText,
    'path: ../../apple/voltra/ios/target',
    'compiled podspec target sources',
  );
  assertContains(
    generatedProjectText,
    'ARCHS: arm64',
    'modern simulator arch settings',
  );
  assertContains(
    generatedProjectText,
    'LIBRARY_SEARCH_PATHS[sdk=iphonesimulator*]: $(inherited) $(PROJECT_DIR)/Externals/arm64/$(CONFIGURATION)',
    'simulator Tauri library path',
  );
  assertContains(
    generatedProjectText,
    'LIBRARY_SEARCH_PATHS[sdk=iphoneos*]: $(inherited) $(PROJECT_DIR)/Externals/arm64/$(CONFIGURATION)',
    'device Tauri library path',
  );
  if (generatedProjectText.includes('Externals/arm64-sim'))
    fail(
      'Tauri library paths must not reference obsolete Externals/arm64-sim archive directory',
    );
  // eslint-disable-next-line no-template-curly-in-string -- asserts the literal shell placeholder Tauri writes into the build script, not a JS interpolation.
  assertContains(
    generatedProjectText,
    '--platform "${PLATFORM_DISPLAY_NAME:?}"',
    'quoted Tauri xcode-script platform argument',
  );
  if (/ARCHS:\s*(?:\[.*arm64-sim.*\]|.*arm64-sim)/.test(generatedProjectText))
    fail('ARCHS must not contain fake arm64-sim architecture');
  if (generatedProjectText.includes('VALID_ARCHS'))
    fail('VALID_ARCHS must not be set');
  if (
    generatedProjectText.includes('EXCLUDED_ARCHS[sdk=iphonesimulator*]: arm64')
  )
    fail('Simulator arm64 must not be excluded');
  if (
    generatedProjectText.includes(
      `path: ../../apple/${config.extensionTargetName}/Info.plist`,
    )
  )
    fail(
      'extension Info.plist must be referenced by build setting, not mutated by XcodeGen during build',
    );
  if (
    generatedProjectText.includes(
      `path: ../../apple/${config.extensionTargetName}/${config.extensionTargetName}.entitlements`,
    )
  )
    fail(
      'extension entitlements must be referenced by build setting, not mutated by XcodeGen during build',
    );
  for (const targetName of preservedBaseTargets)
    assertContains(
      generatedProjectText,
      `${targetName}:`,
      `consumer base target preservation (${targetName})`,
    );
  if (typeof preservedStoreKit === 'string')
    assertContains(
      generatedProjectText,
      preservedStoreKit,
      'consumer StoreKit preservation',
    );
  const generatedBundleText = generatedBundle(config);
  const atMain = (generatedBundleText.match(/@main/g) ?? []).length;
  if (atMain !== 1)
    fail(`Expected exactly one @main in generated bundle, found ${atMain}`);
  if (canonicalSwift(hostStorage).includes('VoltraWidget()'))
    fail('host-safe storage contract must not link VoltraWidget');
  const packageJson = JSON.parse(
    await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
  );
  if (
    packageJson.scripts?.tauri !==
    'bun ../tauri-plugin-voltra/generator/tauri-with-voltra-sync.ts'
  )
    fail('package tauri script must use Voltra sync wrapper');
  const wrapper = await readFile(
    path.join(pluginRoot, 'generator', 'tauri-with-voltra-sync.ts'),
    'utf8',
  );
  assertContains(
    wrapper,
    "args[0] === 'ios' && args[1] === 'xcode-script'",
    'tauri wrapper xcode-script bypass',
  );
  assertContains(
    wrapper,
    "['init', 'dev', 'build'].includes(args[1] ?? '')",
    'tauri wrapper user-facing sync flows',
  );
  if (
    wrapper.includes('sync:voltra-apple') &&
    !wrapper.includes('shouldSyncVoltraApple')
  )
    fail('tauri wrapper must not unconditionally sync during Xcode prebuild');
  console.log(
    `Voltra generated output verified across plugin authority ${path.join(pluginRoot, 'apple-extension', 'upstream', 'voltra', 'ios')} and generated consumer copy ${path.join(appleRoot, 'voltra', 'ios')}`,
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
