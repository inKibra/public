import { createPreload } from '@inkibra/build-pack';

createPreload({
  packageDir: import.meta.dir,
  matchScripts: [
    '.test.ts',
    '.test.tsx',
    'test',
    'check-deployment-bindings.ts',
  ],
  plugins: {
    loadSchemas: true,
    assetsPath: false,
    clientStub: false,
    clientBuild: false,
  },
});
