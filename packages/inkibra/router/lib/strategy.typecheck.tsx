import { strategy } from './strategy';

function TypecheckRoutePage() {
  return null;
}

const validSyncStrategy = strategy.sync(async () => ({
  default: TypecheckRoutePage,
}));
void validSyncStrategy;

// @ts-expect-error strategy modules must expose a default React component export
const missingDefaultStrategy = strategy.sync(async () => ({
  TypecheckRoutePage,
}));
void missingDefaultStrategy;

// @ts-expect-error strategy default export must be a React component
const nonComponentDefaultStrategy = strategy.sync(async () => ({
  default: 'not-a-component',
}));
void nonComponentDefaultStrategy;
