import { createPreload } from '@inkibra/build-pack';

createPreload({
  packageDir: import.meta.dir,
  matchScripts: ['bench', '.test.ts', 'test'],
  plugins: {
    loadSchemas: true,
    assetsPath: false,
    clientStub: false,
  },
});
