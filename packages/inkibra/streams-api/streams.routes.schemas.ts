import { defineRouteSchema } from '@inkibra/router/lib/api-route';
import { defineEventStreamSchema } from '@inkibra/router/lib/event-stream-route';
import type {
  AppendStreamEventContract,
  FollowStreamContract,
  LatestStreamCursorContract,
  ReadStreamContract,
} from './streams.routes';

export const appendStreamEventSchema =
  defineRouteSchema<AppendStreamEventContract>();
export const readStreamSchema = defineRouteSchema<ReadStreamContract>();
export const latestStreamCursorSchema =
  defineRouteSchema<LatestStreamCursorContract>();
export const followStreamSchema =
  defineEventStreamSchema<FollowStreamContract>();
