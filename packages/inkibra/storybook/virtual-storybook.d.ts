/**
 * Type declarations for the virtual:storybook module.
 *
 * This module is generated at runtime by the storybook plugin.
 */

declare module 'virtual:storybook' {
  type Module = import('@inkibra/storybook/types').VirtualStorybookModule;

  export const storybookConfig: Module['storybookConfig'];
  export const manifest: Module['manifest'];
  export const importModuleByFilePath: Module['importModuleByFilePath'];
}
