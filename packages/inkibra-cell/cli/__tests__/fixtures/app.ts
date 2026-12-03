// A small application for the deployment tooling's tests: a namespace whose
// limits and outbound hosts come from the deploy-time environment, a flag and
// a setting. (The typed, Typia-validated form of such a config module is
// inKibra's: spike 11's deploy-config.ts, since removed.)

import {
  cell,
  config,
  flag,
  namespace,
  setting,
  type Validation,
} from '../../../cell/cell';

/** The deploy-time variables this deployment reads: names and their parse. */
const parseConstructsEnv = (
  vars: Readonly<Record<string, string | undefined>>,
): Validation<{ memoryMiB: number; outbound: string[] }> => {
  const memoryMiB = Number(vars.CONSTRUCTS_MEMORY_MIB ?? '256');
  const outbound = (vars.CONSTRUCTS_OUTBOUND ?? '')
    .split(',')
    .filter((host) => host !== '');
  return Number.isInteger(memoryMiB) && memoryMiB > 0
    ? { success: true, data: { memoryMiB, outbound } }
    : {
        success: false,
        errors: [
          {
            path: 'CONSTRUCTS_MEMORY_MIB',
            expected: 'a positive integer',
            value: vars.CONSTRUCTS_MEMORY_MIB,
          },
        ],
      };
};

export const constructsEnv = config('constructs', {
  fromEnvironment: parseConstructsEnv,
});

export const constructs = namespace('constructs', (environment) => {
  const env = constructsEnv.resolve(environment);
  return {
    outbound: { hosts: env.outbound },
    limits: { memoryMiB: env.memoryMiB, inFlight: 16 },
  };
});

export const newPlanner = flag('new-planner', { default: false });

export const followUpDelayHours = setting('follow-up-delay-hours', {
  validate: (input: unknown): Validation<number> =>
    typeof input === 'number' &&
    Number.isInteger(input) &&
    input >= 1 &&
    input <= 72
      ? { success: true, data: input }
      : {
          success: false,
          errors: [{ expected: 'an integer 1-72', value: input }],
        },
  // What `typia.json.schema<number & tags.Type<'int32'> & tags.Minimum<1> & tags.Maximum<72>, '3.1'>()` emits.
  schema: {
    version: '3.1',
    schema: { type: 'integer', minimum: 1, maximum: 72 },
    components: {},
  },
  default: 24,
});

export const planner = cell(
  () => ({
    plan: (subject: string) => ({
      planner: newPlanner.enabled(subject) ? 'new' : 'old',
      delayHours: followUpDelayHours.get(subject),
    }),
  }),
  { id: 'planner', namespace: constructs },
);
