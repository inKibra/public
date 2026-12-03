import { createPreload } from '@inkibra/build-pack';

createPreload({
  packageDir: import.meta.dir,
  matchScripts: ['.test.ts', '.test.tsx', 'test'],
  plugins: {
    loadSchemas: true,
    assetsPath: false,
    clientStub: false,
    clientBuild: false,
  },
});
