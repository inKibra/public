import { cell } from '../../../../cell/cell';
import { notesStorage } from './notes-v3';

export const notes = cell(() => ({ count: () => 0 }), {
  id: 'notes',
  storage: notesStorage,
});
