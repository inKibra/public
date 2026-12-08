import { afterEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import {
  createRouterModuleState,
  handleHealthCheck,
  healthCheck,
  requestLogging,
} from './router-modules';

afterEach(() => {
  setSystemTime();
});

function loggingState() {
  const lines: string[] = [];
  const logger = { info: (message: string) => lines.push(message) };
  const state = createRouterModuleState([
    requestLogging({ logger }),
    healthCheck('/', /GoogleHC\//),
  ]);
  return { lines, state };
}

const probe = () =>
  new Request('https://site.example/', {
    headers: { 'user-agent': 'GoogleHC/1.0' },
  });

test('router module state schedules no timer, so a router built per request leaves nothing running', () => {
  const setInterval = spyOn(globalThis, 'setInterval');
  for (let built = 0; built < 100; built++) loggingState();
  expect(setInterval).not.toHaveBeenCalled();
  setInterval.mockRestore();
});

test('health checks are counted, and the first check after the interval logs the count', () => {
  setSystemTime(new Date('2026-12-06T00:00:00.000Z'));
  const { lines, state } = loggingState();
  expect(handleHealthCheck(probe(), state)?.status).toBe(200);
  expect(lines).toEqual(['Denzel Server Reported Healthy.']);
  setSystemTime(new Date('2026-12-06T00:00:10.000Z'));
  handleHealthCheck(probe(), state);
  setSystemTime(new Date('2026-12-06T00:00:20.000Z'));
  handleHealthCheck(probe(), state);
  expect(lines).toHaveLength(1);
  setSystemTime(new Date('2026-12-06T00:00:31.000Z'));
  handleHealthCheck(probe(), state);
  expect(lines.at(-1)).toBe(
    'Number of health checks passed last 31 seconds: 3',
  );
  // Not a health check: another path or another agent is not answered here.
  expect(
    handleHealthCheck(new Request('https://site.example/'), state),
  ).toBeNull();
});
