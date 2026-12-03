// A release that does not validate: its namespace grants a service nothing declares.
import { cell, namespace } from '../../../cell/cell';

export const broken = namespace('broken', { services: ['nowhere'] });
export const lonely = cell(() => ({ ping: () => 'pong' }), {
  id: 'lonely',
  namespace: broken,
});
