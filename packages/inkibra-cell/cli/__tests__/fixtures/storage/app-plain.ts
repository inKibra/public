// The `notes` cell before it declared any storage.
import { cell } from '../../../../cell/cell';

export const notes = cell(() => ({ count: () => 0 }), { id: 'notes' });
