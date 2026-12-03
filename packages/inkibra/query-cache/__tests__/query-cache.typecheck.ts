import { QueryCache, type CacheEntity } from '../index';

const cache = new QueryCache();
const token = cache.setOptimistic('user', '1', {
  profile: { name: 'Alice' },
});

const read = cache.get<{ profile: { name: string } }>('user', '1');
if (read?.data) {
  const immutableProfile: { readonly name: string } = read.data.profile;
  void immutableProfile;
  // @ts-expect-error Cache reads are deeply immutable.
  read.data.profile.name = 'Changed';
}

const committed: readonly CacheEntity[] = [{ type: 'user', id: '1' }];
cache.commit(token, committed);

// @ts-expect-error Rollback is owned by the token, not entity coordinates.
cache.removeOptimistic('user', '1');
// @ts-expect-error Commit accepts the token and a readonly entity list.
cache.commit(token, { type: 'user', id: '1' });
