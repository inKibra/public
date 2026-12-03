/** Runtime validators for framework-provided wire types. */

import {
  isPagePresentationData,
  type PagePresentationSnapshot,
} from '@inkibra/site-driver-core';
import type { IValidation } from 'typia/lib/module';
import type { EventStreamChannelWireMessage } from './lib/event-stream-channel';
import { isSerializableResultErr, isSerializableResultOk } from './lib/result';

function invalid<T>(value: unknown, expected: string): IValidation<T> {
  return {
    success: false,
    data: value,
    errors: [{ path: '$input', expected, value }],
  };
}

/** Validates the first-party page-presentation response context. */
export function validatePagePresentationSnapshot(
  value: unknown,
): IValidation<PagePresentationSnapshot | undefined> {
  if (value === undefined) return { success: true, data: undefined };
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'data' in value &&
    isPagePresentationData(value.data)
  ) {
    return { success: true, data: { data: value.data } };
  }
  return invalid(value, 'PagePresentationSnapshot | undefined');
}

/** Parses and validates the JSON envelope used by external channel transports. */
export function validateParseEventStreamChannelWireMessage(
  input: string,
): IValidation<EventStreamChannelWireMessage> {
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return invalid(input, 'JSON encoded EventStreamChannelWireMessage');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return invalid(value, 'EventStreamChannelWireMessage');
  }
  if (
    'type' in value &&
    value.type === 'event' &&
    'event' in value &&
    typeof value.event === 'string' &&
    'data' in value
  ) {
    return {
      success: true,
      data: { type: 'event', event: value.event, data: value.data },
    };
  }
  if ('type' in value && value.type === 'complete' && 'result' in value) {
    if (isSerializableResultOk(value.result)) {
      return {
        success: true,
        data: {
          type: 'complete',
          result: { type: 'Ok', value: value.result.value },
        },
      };
    }
    if (isSerializableResultErr(value.result)) {
      return {
        success: true,
        data: {
          type: 'complete',
          result: { type: 'Err', error: value.result.error },
        },
      };
    }
  }
  return invalid(value, 'EventStreamChannelWireMessage');
}
