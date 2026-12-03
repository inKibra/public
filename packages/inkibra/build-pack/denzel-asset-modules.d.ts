// Types every `import x from '<image>' with { type: 'denzel-asset' }`
// (TypeScript 7.1 ambient modules with import attributes). The attribute
// makes these more specific than attribute-free wildcards such as Remotion's
// `declare module '*.png'`, which would otherwise type the import as a URL
// string. Only image files may be denzel assets, so no other extension
// resolves. Referenced from `denzel-asset.ts`, so any program that uses
// `@inkibra/build-pack` sees it.

declare module '*.png' with { type: 'denzel-asset' } {
  const asset: import('./denzel-asset').DenzelAssetDescriptor;
  export default asset;
}

declare module '*.jpg' with { type: 'denzel-asset' } {
  const asset: import('./denzel-asset').DenzelAssetDescriptor;
  export default asset;
}

declare module '*.jpeg' with { type: 'denzel-asset' } {
  const asset: import('./denzel-asset').DenzelAssetDescriptor;
  export default asset;
}

declare module '*.svg' with { type: 'denzel-asset' } {
  const asset: import('./denzel-asset').DenzelAssetDescriptor;
  export default asset;
}

declare module '*.gif' with { type: 'denzel-asset' } {
  const asset: import('./denzel-asset').DenzelAssetDescriptor;
  export default asset;
}

declare module '*.webp' with { type: 'denzel-asset' } {
  const asset: import('./denzel-asset').DenzelAssetDescriptor;
  export default asset;
}

declare module '*.ico' with { type: 'denzel-asset' } {
  const asset: import('./denzel-asset').DenzelAssetDescriptor;
  export default asset;
}
