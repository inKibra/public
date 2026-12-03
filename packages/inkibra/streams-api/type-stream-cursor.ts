import type { tags } from 'typia/lib/module';

export type StreamCursor = string & tags.Pattern<'^[0-9]+$'>;
