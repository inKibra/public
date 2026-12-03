import type { tags } from 'typia/lib/module';

export type PostHogConfig = Readonly<{
  host: string & tags.Format<'url'>;
  apiKey: string;
}>;
