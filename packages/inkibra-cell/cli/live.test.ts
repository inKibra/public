// The cell an operator stops or retires is named by its whole scope.

import { expect, test } from 'bun:test';
import { LiveChangeError, scopeOf } from './live';

test('a stop names a cell of the environment by its whole scope; a scope of another shape is refused, not recorded', () => {
  expect(() =>
    scopeOf(
      'stop',
      'construct',
      'pr-1-20261118-q882',
      'construct:construct$pr-1-20261118-q882$b.Y29u',
    ),
  ).not.toThrow();
  // As one was written on a preview: recorded, it stopped nothing.
  expect(() =>
    scopeOf('stop', 'construct', 'pr-1-20261118-q882', 'construct:b.Y29u'),
  ).toThrow(LiveChangeError);
  expect(() =>
    scopeOf(
      'stop',
      'construct',
      'pr-1-20261118-q882',
      'construct:construct$main-20261118-aaaa$b.Y29u',
    ),
  ).toThrow(/TYPE:construct\$pr-1-20261118-q882\$KEY/);
});
