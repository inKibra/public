import { describe, expect, test } from 'bun:test';
import { validateWorkflowInstance } from './storage-dal.schemas';

const baseInstance = {
  id: 'i1',
  workflowName: 'w',
  version: '1.0.0',
  status: 'running',
  currentStage: '__function__',
  snapshot: {},
  eventTokens: ['ok'],
  contextData: {},
  nextEventSequence: 1,
  nextOutputSequence: 1,
  priorLives: 0,
  terminalOutputCount: 0,
  created: '2026-01-01T00:00:00.000Z',
  modified: '2026-01-01T00:00:00.000Z',
};

type InstanceDocument = Record<string, unknown>;

function documentWith(fields: InstanceDocument): InstanceDocument {
  return { ...baseInstance, ...fields };
}

function expectAccepted(document: InstanceDocument): void {
  const result = validateWorkflowInstance(document);
  expect(result.success).toBe(true);
}

function expectRejectedAt(document: InstanceDocument, field: string): void {
  const result = validateWorkflowInstance(document);
  expect(result.success).toBe(false);
  if (result.success) return;
  expect(result.errors.some((error) => error.path.includes(field))).toBe(true);
}

describe('validateWorkflowInstance typia constraints', () => {
  test('enforces the non-empty event token constraint', () => {
    expectAccepted(documentWith({ eventTokens: ['ok'] }));
    expectRejectedAt(documentWith({ eventTokens: [''] }), 'eventTokens');
  });

  test('enforces ISO date-time values for dueAt', () => {
    expectAccepted({
      ...baseInstance,
      dueAt: '2026-01-01T00:00:00.000Z',
    });
    expectRejectedAt(documentWith({ dueAt: 'tomorrow' }), 'dueAt');
  });

  test('enforces ISO date-time values for claimExpiresAt', () => {
    expectAccepted({
      ...baseInstance,
      claimExpiresAt: '2026-01-01T00:00:00.000Z',
    });
    expectRejectedAt(
      documentWith({ claimExpiresAt: 'tomorrow' }),
      'claimExpiresAt',
    );
  });

  test('enforces unsigned integral claimEpoch values', () => {
    expectAccepted(documentWith({ claimEpoch: 1 }));
    expectRejectedAt(documentWith({ claimEpoch: -1 }), 'claimEpoch');
    expectRejectedAt(documentWith({ claimEpoch: 1.5 }), 'claimEpoch');
  });

  test('enforces unsigned integral attemptCount values', () => {
    expectAccepted(documentWith({ attemptCount: 1 }));
    expectRejectedAt(documentWith({ attemptCount: -1 }), 'attemptCount');
    expectRejectedAt(documentWith({ attemptCount: 1.5 }), 'attemptCount');
  });

  test('enforces a non-empty claim holder id', () => {
    expectAccepted(documentWith({ claimHolderId: 'execution-1' }));
    expectRejectedAt(documentWith({ claimHolderId: '' }), 'claimHolderId');
  });

  test('rejects excess properties under exact validation', () => {
    expectRejectedAt(documentWith({ type: 'workflow' }), 'type');
  });
});
