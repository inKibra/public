#!/usr/bin/env bun
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const upstreamRoot = path.join(pluginRoot, 'apple-extension', 'upstream');
const alarmKitWidgetSource = path.join(
  pluginRoot,
  'apple-extension',
  'alarm-kit',
  'VoltraAlarmWidget.swift',
);
const schemaPath = path.join(
  pluginRoot,
  'generator',
  'voltra-consumer-config.schema.json',
);
const bundleIdentifierBuildSetting = '$(PRODUCT_BUNDLE_IDENTIFIER)';
const executableNameBuildSetting = '$(EXECUTABLE_NAME)';
const productNameBuildSetting = '$(PRODUCT_NAME)';

function fail(message) {
  throw new Error(message);
}
async function writeFileIfChanged(filePath, content) {
  const existing = await readFile(filePath, 'utf8').catch(() => undefined);
  if (existing === content) return;
  await writeFile(filePath, content);
}
function swiftStringLiteral(value) {
  return JSON.stringify(value);
}
function assertString(value, name) {
  if (typeof value !== 'string' || value.length === 0)
    fail(`${name} must be a non-empty string`);
  return value;
}
function assertTargetName(value, name) {
  assertString(value, name);
  if (!/^[A-Za-z][A-Za-z0-9_ ]*$/.test(value))
    fail(`${name} is not a valid Xcode target name`);
  return value;
}
function assertBundle(value, name) {
  assertString(value, name);
  if (!/^[A-Za-z0-9.-]+$/.test(value))
    fail(`${name} is not a valid bundle identifier`);
  return value;
}
function assertSwiftType(value) {
  assertString(value, 'homeScreenWidgets[].swiftTypeName');
  if (!/^[A-Z][A-Za-z0-9_]*$/.test(value))
    fail(`${value} is not a Swift type name`);
  return value;
}
function assertDeployment(value, expected, name) {
  assertString(value, name);
  if (value !== expected) fail(`${name} must be ${expected}; got ${value}`);
  return value;
}
function assertAppGroup(value) {
  assertString(value, 'appGroupIdentifier');
  if (!value.startsWith('group.'))
    fail('appGroupIdentifier must start with group.');
  return value;
}
function assertDeepLinkScheme(value) {
  assertString(value, 'tokenRelay.deepLinkScheme');
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(value))
    fail('tokenRelay.deepLinkScheme is malformed');
  return value;
}
function assertDeepLinkHost(value) {
  assertString(value, 'tokenRelay.deepLinkHost');
  if (
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(
      value,
    )
  )
    fail('tokenRelay.deepLinkHost is malformed');
  return value;
}
function assertVersion(value, name) {
  assertString(value, name);
  if (!/^[0-9]+(?:\.[0-9]+)*$/.test(value))
    fail(`${name} must be a dotted numeric version`);
  return value;
}
function assertExtensionFonts(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value))
    fail('extensionFonts must be an array of extension-relative font paths');
  return value.map((entry, index) => {
    assertString(entry, `extensionFonts[${index}]`);
    if (entry.startsWith('/') || entry.includes('..'))
      fail(
        `extensionFonts[${index}] must be a relative path inside the extension directory`,
      );
    if (!/\.(ttf|otf)$/.test(entry))
      fail(`extensionFonts[${index}] must be a .ttf or .otf file`);
    return entry;
  });
}
/**
 * Optional AlarmKit Live Activity support. `sharedSourcesPath` is the
 * consumer-root-relative path to @inkibra/tauri-plugin-alarm-kit's `ios/Shared`
 * folder (metadata type and intents), compiled into the host app and the
 * extension so their type names match.
 */
function assertAlarmKit(
  value: { readonly sharedSourcesPath?: unknown } | undefined,
) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('alarmKit must be an object');
  const sharedSourcesPath = assertString(
    value.sharedSourcesPath,
    'alarmKit.sharedSourcesPath',
  );
  if (path.isAbsolute(sharedSourcesPath))
    fail('alarmKit.sharedSourcesPath must be relative to the consumer root');
  return { sharedSourcesPath };
}

/**
 * A consumer-root-relative path as seen from `src-tauri/gen/apple`.
 */
function fromGeneratedProject(consumerRelativePath: string) {
  return path.posix.join('../../..', consumerRelativePath);
}

function clone(value) {
  return structuredClone(value);
}
function pushUniqueByJson(array, item) {
  if (
    !array.some((existing) => JSON.stringify(existing) === JSON.stringify(item))
  )
    array.push(item);
}

export function validateVoltraConsumerConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    fail('config must be an object');
  const tokenRelay = raw.tokenRelay;
  if (
    !tokenRelay ||
    typeof tokenRelay !== 'object' ||
    Array.isArray(tokenRelay)
  )
    fail('tokenRelay is required');
  const config = {
    extensionTargetName: assertTargetName(
      raw.extensionTargetName,
      'extensionTargetName',
    ),
    extensionBundleIdentifier: assertBundle(
      raw.extensionBundleIdentifier,
      'extensionBundleIdentifier',
    ),
    hostBundleIdentifier: assertBundle(
      raw.hostBundleIdentifier,
      'hostBundleIdentifier',
    ),
    appGroupIdentifier: assertAppGroup(raw.appGroupIdentifier),
    hostDeploymentTarget: assertDeployment(
      raw.hostDeploymentTarget,
      '26.0',
      'hostDeploymentTarget',
    ),
    widgetDeploymentTarget: assertDeployment(
      raw.widgetDeploymentTarget,
      '26.0',
      'widgetDeploymentTarget',
    ),
    voltraModuleName: assertString(raw.voltraModuleName, 'voltraModuleName'),
    rendererModule: assertString(raw.rendererModule, 'rendererModule'),
    baseXcodeGenTemplate: assertString(
      raw.baseXcodeGenTemplate,
      'baseXcodeGenTemplate',
    ),
    generatedXcodeGenTemplate: assertString(
      raw.generatedXcodeGenTemplate,
      'generatedXcodeGenTemplate',
    ),
    extensionMarketingVersion: assertVersion(
      raw.extensionMarketingVersion,
      'extensionMarketingVersion',
    ),
    extensionBuildVersion: assertVersion(
      raw.extensionBuildVersion,
      'extensionBuildVersion',
    ),
    tokenRelay: {
      deepLinkScheme: assertDeepLinkScheme(tokenRelay.deepLinkScheme),
      deepLinkHost: assertDeepLinkHost(tokenRelay.deepLinkHost),
    },
    extensionFonts: assertExtensionFonts(raw.extensionFonts),
    alarmKit: assertAlarmKit(raw.alarmKit),
    homeScreenWidgets: raw.homeScreenWidgets,
    initialStates: raw.initialStates,
  };
  if (config.voltraModuleName !== 'VoltraWidget')
    fail('voltraModuleName must be VoltraWidget');
  if (
    !Array.isArray(config.homeScreenWidgets) ||
    config.homeScreenWidgets.length === 0
  )
    fail('homeScreenWidgets must contain at least one widget');
  config.homeScreenWidgets = config.homeScreenWidgets.map((widget, index) => ({
    id: assertString(widget?.id, `homeScreenWidgets[${index}].id`),
    swiftTypeName: assertSwiftType(widget?.swiftTypeName),
    displayName: assertString(
      widget?.displayName,
      `homeScreenWidgets[${index}].displayName`,
    ),
    description: assertString(
      widget?.description,
      `homeScreenWidgets[${index}].description`,
    ),
    supportedFamilies: widget?.supportedFamilies,
  }));
  for (const widget of config.homeScreenWidgets) {
    if (
      !Array.isArray(widget.supportedFamilies) ||
      widget.supportedFamilies.length === 0
    )
      fail(`${widget.id} must declare supportedFamilies`);
    widget.supportedFamilies = widget.supportedFamilies.map((family) =>
      assertString(family, `${widget.id}.supportedFamilies[]`),
    );
  }
  if (
    !config.initialStates ||
    typeof config.initialStates !== 'object' ||
    Array.isArray(config.initialStates)
  )
    fail('initialStates must map widget ids to renderers');
  for (const widget of config.homeScreenWidgets) {
    const spec = config.initialStates[widget.id];
    if (!spec || typeof spec !== 'object' || Array.isArray(spec))
      fail(`initialStates.${widget.id} is required`);
    assertString(spec.renderer, `initialStates.${widget.id}.renderer`);
  }
  return config;
}

export function generatedBundle(config) {
  const widgets = config.homeScreenWidgets
    .map((widget) => {
      const supportedFamilies = widget.supportedFamilies
        .map((family) => `.${family}`)
        .join(', ');
      const constantName = `${widget.swiftTypeName[0].toLowerCase()}${widget.swiftTypeName.slice(1)}Id`;
      return `private let ${constantName} = ${swiftStringLiteral(widget.id)}\n\nstruct ${widget.swiftTypeName}: Widget {\n  private let kind = "\\(VoltraStorageKeys.widgetKindPrefix)\\(${constantName})"\n\n  var body: some WidgetConfiguration {\n    StaticConfiguration(\n      kind: kind,\n      provider: VoltraHomeWidgetProvider(\n        widgetId: ${constantName},\n        initialState: VoltraWidgetInitialStates.getInitialState(for: ${constantName})\n      )\n    ) { entry in\n      VoltraHomeWidgetView(entry: entry)\n    }\n    .configurationDisplayName(${swiftStringLiteral(widget.displayName)})\n    .description(${swiftStringLiteral(widget.description)})\n    .supportedFamilies([${supportedFamilies}])\n    .contentMarginsDisabled()\n  }\n}`;
    })
    .join('\n\n');
  const bundleEntries = [
    ...(config.alarmKit ? ['    VoltraAlarmWidget()'] : []),
    ...config.homeScreenWidgets.map(
      (widget) => `    ${widget.swiftTypeName}()`,
    ),
  ].join('\n');
  return `//\n//  VoltraWidgetBundle.swift\n//\n//  Auto-generated by tauri-plugin-voltra/generator/sync-apple.mjs.\n//\n\nimport SwiftUI\nimport WidgetKit\nimport VoltraWidget\n\n${widgets}\n\n@main\nstruct VoltraWidgetBundle: WidgetBundle {\n  var body: some Widget {\n    VoltraWidget()\n${bundleEntries}\n  }\n}\n`;
}

export function generatedInitialStates(states) {
  const rows = Object.entries(states)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([widgetId, state]) =>
        `    ${swiftStringLiteral(widgetId)}: ${swiftStringLiteral(Buffer.from(state, 'utf8').toString('base64'))},`,
    )
    .join('\n');
  return `//\n//  VoltraWidgetInitialStates.swift\n//\n//  Auto-generated by tauri-plugin-voltra/generator/sync-apple.mjs.\n//\n\nimport Foundation\n\npublic enum VoltraWidgetInitialStates {\n  private static let states: [String: String] = [\n${rows}\n  ]\n\n  public static func getInitialState(for widgetId: String) -> Data? {\n    guard let encodedState = states[widgetId] else { return nil }\n    return Data(base64Encoded: encodedState)\n  }\n}\n`;
}
export function generatedInfoPlist(config) {
  // XcodeGen adds resource files flat into the bundle root, so UIAppFonts
  // entries must be basenames regardless of the source subdirectory.
  const fontRows =
    config.extensionFonts.length === 0
      ? ''
      : `\n\t<key>UIAppFonts</key>\n\t<array>\n${config.extensionFonts.map((font) => `\t\t<string>${font.split('/').at(-1)}</string>`).join('\n')}\n\t</array>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>CFBundleDevelopmentRegion</key>\n\t<string>$(DEVELOPMENT_LANGUAGE)</string>\n\t<key>CFBundleExecutable</key>\n\t<string>${executableNameBuildSetting}</string>\n\t<key>CFBundleIdentifier</key>\n\t<string>${bundleIdentifierBuildSetting}</string>\n\t<key>CFBundleInfoDictionaryVersion</key>\n\t<string>6.0</string>\n\t<key>CFBundleName</key>\n\t<string>${productNameBuildSetting}</string>\n\t<key>CFBundleDisplayName</key>\n\t<string>${productNameBuildSetting}</string>\n\t<key>CFBundlePackageType</key>\n\t<string>XPC!</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>${config.extensionMarketingVersion}</string>\n\t<key>CFBundleVersion</key>\n\t<string>${config.extensionBuildVersion}</string>\n\t<key>Voltra_AppGroupIdentifier</key>\n\t<string>${config.appGroupIdentifier}</string>${fontRows}\n\t<key>NSExtension</key>\n\t<dict>\n\t\t<key>NSExtensionPointIdentifier</key>\n\t\t<string>com.apple.widgetkit-extension</string>\n\t</dict>\n</dict>\n</plist>\n`;
}
export function generatedEntitlements(config) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n\t<key>com.apple.security.application-groups</key>\n\t<array>\n\t\t<string>${config.appGroupIdentifier}</string>\n\t</array>\n</dict>\n</plist>\n`;
}
export function generatedHostMirror() {
  return 'import ActivityKit\nimport Foundation\n\n@available(iOS 17.2, *)\nstruct VoltraAttributes: ActivityAttributes {\n  struct ContentState: Codable, Hashable {\n    let uiJsonData: String\n  }\n\n  var name: String\n  var deepLinkUrl: String?\n}\n';
}
export function generatedHostStorageContract(config) {
  return `import Foundation\n\nenum VoltraWidgetStorageContract {\n  static let appGroupIdentifier = ${swiftStringLiteral(config.appGroupIdentifier)}\n  static func widgetJson(_ widgetId: String) -> String { "Voltra_Widget_JSON_\\(widgetId)" }\n  static func widgetDeepLinkUrl(_ widgetId: String) -> String { "Voltra_Widget_DeepLinkURL_\\(widgetId)" }\n  static func widgetTimeline(_ widgetId: String) -> String { "Voltra_Widget_Timeline_\\(widgetId)" }\n  static func widgetServerUrl(_ widgetId: String) -> String { "Voltra_Widget_ServerUrl_\\(widgetId)" }\n  static let widgetKindPrefix = "Voltra_Widget_"\n  static let devServerURL = "Voltra_DevServerURL"\n  static let widgetIds = "Voltra_WidgetIds"\n  static let allowedWidgetIds: Set<String> = [${config.homeScreenWidgets
    .map((widget) => swiftStringLiteral(widget.id))
    .sort()
    .join(
      ', ',
    )}]\n  static let enablePushNotifications = "Voltra_EnablePushNotifications"\n  static let widgetServerUrls = "Voltra_WidgetServerUrls"\n  static let widgetServerIntervals = "Voltra_WidgetServerIntervals"\n  static let widgetServerRefresh = "Voltra_WidgetServerRefresh"\n  static let appGroupIdentifierInfoPlistKey = "Voltra_AppGroupIdentifier"\n  static let legacyAppGroupIdentifierInfoPlistKey = "AppGroupIdentifier"\n  static let keychainGroup = "Voltra_KeychainGroup"\n}\n`;
}

export function mergeXcodeGenProject(baseProject, config) {
  const project = clone(baseProject);
  project.schemes ??= {};
  project.schemes.app_iOS ??= {};
  project.schemes.app_iOS.build ??= {};
  project.schemes.app_iOS.build.targets ??= {};
  project.schemes.app_iOS.build.targets[config.extensionTargetName] = 'all';
  project.schemes.app_iOS.build.targets.VoltraWidget = 'all';
  project.targets ??= {};
  const appTarget = project.targets.app_iOS;
  if (!appTarget) fail('base XcodeGen template must define targets.app_iOS');
  // The host floor lives in the base template; the generator only validates it.
  const hostFloor = project.options?.deploymentTarget?.iOS;
  if (String(hostFloor) !== config.hostDeploymentTarget)
    fail(
      `base XcodeGen template options.deploymentTarget.iOS must be ${config.hostDeploymentTarget}; got ${hostFloor}`,
    );
  appTarget.sources ??= [];
  pushUniqueByJson(appTarget.sources, {
    path: '../../apple/HostVoltraCompileProbe',
  });
  appTarget.info ??= {};
  appTarget.info.properties ??= {};
  appTarget.info.properties.NSSupportsLiveActivities = true;
  appTarget.info.properties.Voltra_AppGroupIdentifier =
    config.appGroupIdentifier;
  appTarget.info.properties.Voltra_WidgetIds = config.homeScreenWidgets
    .map((widget) => widget.id)
    .sort((a, b) => a.localeCompare(b));
  appTarget.info.properties.Voltra_TokenRelayDeepLinkScheme =
    config.tokenRelay.deepLinkScheme;
  appTarget.info.properties.Voltra_TokenRelayDeepLinkHost =
    config.tokenRelay.deepLinkHost;
  appTarget.entitlements ??= {};
  appTarget.entitlements.properties ??= {};
  appTarget.entitlements.properties['com.apple.security.application-groups'] = [
    config.appGroupIdentifier,
  ];
  appTarget.dependencies ??= [];
  pushUniqueByJson(appTarget.dependencies, {
    target: config.extensionTargetName,
    embed: true,
  });
  pushUniqueByJson(appTarget.dependencies, { sdk: 'ActivityKit.framework' });
  if (config.alarmKit) {
    // The alarm intents run in the app's process, so the app compiles them too.
    pushUniqueByJson(appTarget.sources, {
      path: fromGeneratedProject(config.alarmKit.sharedSourcesPath),
    });
  }
  project.targets.VoltraWidget = {
    type: 'framework.static',
    platform: 'iOS',
    deploymentTarget: config.widgetDeploymentTarget,
    sources: [
      { path: '../../apple/voltra/ios/ui' },
      { path: '../../apple/voltra/ios/shared' },
      { path: '../../apple/voltra/ios/target' },
    ],
    settings: {
      base: {
        PRODUCT_NAME: 'VoltraWidget',
        PRODUCT_BUNDLE_IDENTIFIER: `${config.hostBundleIdentifier}.voltrawidget`,
        SKIP_INSTALL: true,
        CODE_SIGNING_ALLOWED: false,
        DEFINES_MODULE: true,
        SWIFT_VERSION: 5.9,
        IPHONEOS_DEPLOYMENT_TARGET: config.widgetDeploymentTarget,
      },
    },
    dependencies: [
      { sdk: 'ActivityKit.framework' },
      { sdk: 'Compression.framework' },
      { sdk: 'SwiftUI.framework' },
      { sdk: 'WidgetKit.framework' },
    ],
  };
  project.targets[config.extensionTargetName] = {
    type: 'app-extension',
    platform: 'iOS',
    deploymentTarget: config.widgetDeploymentTarget,
    sources: [
      { path: `../../apple/${config.extensionTargetName}` },
      ...(config.alarmKit
        ? [{ path: fromGeneratedProject(config.alarmKit.sharedSourcesPath) }]
        : []),
    ],
    settings: {
      base: {
        PRODUCT_NAME: config.extensionTargetName,
        PRODUCT_BUNDLE_IDENTIFIER: config.extensionBundleIdentifier,
        SKIP_INSTALL: true,
        SWIFT_VERSION: 5.9,
        IPHONEOS_DEPLOYMENT_TARGET: config.widgetDeploymentTarget,
        GENERATE_INFOPLIST_FILE: false,
        INFOPLIST_FILE: `../../apple/${config.extensionTargetName}/Info.plist`,
        CODE_SIGN_ENTITLEMENTS: `../../apple/${config.extensionTargetName}/${config.extensionTargetName}.entitlements`,
      },
    },
    dependencies: [
      { target: 'VoltraWidget', embed: false },
      { sdk: 'ActivityKit.framework' },
      { sdk: 'SwiftUI.framework' },
      { sdk: 'WidgetKit.framework' },
    ],
  };
  return project;
}
export function stringifyXcodeGenProject(project) {
  return YAML.stringify(project, { lineWidth: 0 });
}

async function renderInitialStates(config, consumerRoot) {
  const rendererUrl = pathToFileURL(
    path.resolve(consumerRoot, config.rendererModule),
  );
  const module = await import(rendererUrl.href);
  const states = {};
  for (const widget of config.homeScreenWidgets) {
    const rendererName = config.initialStates[widget.id].renderer;
    const renderer = module[rendererName];
    if (typeof renderer !== 'function')
      fail(
        `Renderer ${rendererName} is not exported by ${config.rendererModule}`,
      );
    const rendered = await renderer();
    if (typeof rendered !== 'string')
      fail(`Renderer ${rendererName} must return a string`);
    const root = JSON.parse(rendered);
    for (const family of widget.supportedFamilies)
      if (!Object.hasOwn(root, family))
        fail(`${rendererName} output missing ${family}`);
    states[widget.id] = rendered;
  }
  return states;
}

export async function syncVoltraApple({ consumerRoot, configPath }) {
  const absoluteConsumerRoot = path.resolve(consumerRoot);
  const appleRoot = path.join(absoluteConsumerRoot, 'src-tauri', 'apple');
  const config = validateVoltraConsumerConfig(
    JSON.parse(await readFile(configPath, 'utf8')),
  );
  const extensionRoot = path.join(appleRoot, config.extensionTargetName);
  await mkdir(extensionRoot, { recursive: true });
  await rm(path.join(appleRoot, 'voltra'), { recursive: true, force: true });
  await cp(path.join(upstreamRoot, 'voltra'), path.join(appleRoot, 'voltra'), {
    recursive: true,
  });
  await cp(
    path.join(upstreamRoot, 'VoltraSourceManifest.json'),
    path.join(appleRoot, 'VoltraSourceManifest.json'),
  );
  const states = await renderInitialStates(config, absoluteConsumerRoot);
  await writeFileIfChanged(
    path.join(extensionRoot, 'VoltraWidgetBundle.swift'),
    generatedBundle(config),
  );
  const alarmWidgetPath = path.join(extensionRoot, 'VoltraAlarmWidget.swift');
  if (config.alarmKit) {
    await writeFileIfChanged(
      alarmWidgetPath,
      await readFile(alarmKitWidgetSource, 'utf8'),
    );
  } else {
    await rm(alarmWidgetPath, { force: true });
  }
  await writeFileIfChanged(
    path.join(extensionRoot, 'VoltraWidgetInitialStates.swift'),
    generatedInitialStates(states),
  );
  await writeFileIfChanged(
    path.join(extensionRoot, 'Info.plist'),
    generatedInfoPlist(config),
  );
  await writeFileIfChanged(
    path.join(extensionRoot, `${config.extensionTargetName}.entitlements`),
    generatedEntitlements(config),
  );
  await mkdir(path.join(appleRoot, 'HostVoltraCompileProbe'), {
    recursive: true,
  });
  await writeFileIfChanged(
    path.join(appleRoot, 'HostVoltraCompileProbe', 'VoltraAttributes.swift'),
    generatedHostMirror(),
  );
  await writeFileIfChanged(
    path.join(
      appleRoot,
      'HostVoltraCompileProbe',
      'VoltraWidgetStorageContract.swift',
    ),
    generatedHostStorageContract(config),
  );
  const baseTemplatePath = path.resolve(
    absoluteConsumerRoot,
    config.baseXcodeGenTemplate,
  );
  const generatedTemplatePath = path.resolve(
    absoluteConsumerRoot,
    config.generatedXcodeGenTemplate,
  );
  const baseProject = YAML.parse(await readFile(baseTemplatePath, 'utf8'));
  const generatedProject = mergeXcodeGenProject(baseProject, config);
  await writeFileIfChanged(
    generatedTemplatePath,
    stringifyXcodeGenProject(generatedProject),
  );
  return { config, schemaPath, generatedTemplatePath, baseTemplatePath };
}

if (import.meta.main) {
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
  syncVoltraApple({ consumerRoot, configPath })
    .then(({ config, generatedTemplatePath }) => {
      console.log(
        `Synced Voltra Apple sources for ${config.extensionTargetName}; generated ${generatedTemplatePath}`,
      );
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}
