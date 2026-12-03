// ops/roll-aws.sh against a stand-in for the AWS APIs it calls: an `aws`
// on PATH that keeps an Auto Scaling group, its launch template and its
// instances in a file, and answers SSM commands as a node would. What it
// proves is the roll's order: one node at a time, the new node serving
// before the old one goes, AZ rebalancing suspended throughout, and a new
// node that never serves terminated with the fleet left as it was.

import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '../../ops/roll-aws.sh');
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

type State = {
  latest: number;
  desired: number;
  next: number;
  instances: { id: string; version: number; state: string; serves: boolean }[];
  events: string[];
  suspended: boolean;
  /** Whether the nodes a scale-out launches serve. */
  newServe: boolean;
  invocations: Record<string, { instance: string; script: string }>;
};

// The stand-in `aws`: argv in, JSON out, state in $AWS_STATE.
const FAKE = `#!/usr/bin/env bun
const fs = require('node:fs');
const file = process.env.AWS_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const argv = process.argv.slice(2);
const arg = (name) => argv[argv.indexOf(name) + 1];
const save = () => fs.writeFileSync(file, JSON.stringify(s));
const out = (value) => process.stdout.write(JSON.stringify(value));
const [service, op] = argv;
const live = () => s.instances.filter((i) => i.state !== 'Terminated');
if (service === 'autoscaling' && op === 'describe-auto-scaling-groups')
  out({ AutoScalingGroups: [{ DesiredCapacity: s.desired,
    MixedInstancesPolicy: { LaunchTemplate: { LaunchTemplateSpecification: { LaunchTemplateId: 'lt-1' } } },
    Instances: live().map((i) => ({ InstanceId: i.id, LifecycleState: i.state })) }] });
else if (service === 'ec2' && op === 'describe-launch-templates')
  out({ LaunchTemplates: [{ LatestVersionNumber: s.latest }] });
else if (service === 'ec2' && op === 'describe-instances') {
  const ids = argv.slice(argv.indexOf('--instance-ids') + 1).filter((a) => a.startsWith('i-'));
  out({ Reservations: [{ Instances: s.instances.filter((i) => ids.includes(i.id)).map((i) => ({
    InstanceId: i.id, Tags: [{ Key: 'aws:ec2launchtemplate:version', Value: String(i.version) }] })) }] });
} else if (service === 'autoscaling' && op === 'set-desired-capacity') {
  const to = Number(arg('--desired-capacity'));
  while (live().length < to) {
    const id = 'i-' + s.next++;
    s.instances.push({ id, version: s.latest, state: 'InService', serves: s.newServe });
    s.events.push('launch ' + id);
  }
  s.desired = to; save();
} else if (service === 'autoscaling' && op === 'terminate-instance-in-auto-scaling-group') {
  const id = arg('--instance-id');
  const inst = s.instances.find((i) => i.id === id);
  inst.state = 'Terminated';
  if (argv.includes('--should-decrement-desired-capacity')) s.desired--;
  s.events.push('terminate ' + id); save();
} else if (service === 'autoscaling' && op === 'suspend-processes') {
  s.suspended = true; s.events.push('suspend ' + arg('--scaling-processes')); save();
} else if (service === 'autoscaling' && op === 'resume-processes') {
  s.suspended = false; s.events.push('resume ' + arg('--scaling-processes')); save();
} else if (service === 'ssm' && op === 'send-command') {
  s.commands = (s.commands ?? 0) + 1;
  const id = 'c-' + s.commands;
  const script = JSON.parse(arg('--parameters')).commands[0];
  s.invocations[id] = { instance: arg('--instance-ids'), script }; save();
  process.stdout.write(id);
} else if (service === 'ssm' && op === 'get-command-invocation') {
  const inv = s.invocations[arg('--command-id')];
  const inst = s.instances.find((i) => i.id === inv.instance);
  const serving = inst.state === 'InService' && inst.serves;
  if (inv.script.includes('http_code}" -m 5')) out({ Status: 'Success', StandardOutputContent: serving ? '200' : '000' });
  else out({ Status: serving ? 'Success' : 'Failed', StandardOutputContent: '' });
} else { process.stderr.write('unexpected aws ' + argv.join(' ')); process.exit(2); }
`;

function fleet(state: Partial<State> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roll-aws-'));
  dirs.push(dir);
  const aws = join(dir, 'aws');
  writeFileSync(aws, FAKE);
  chmodSync(aws, 0o755);
  const file = join(dir, 'state.json');
  const initial: State = {
    latest: 2,
    desired: 2,
    next: 3,
    instances: [
      { id: 'i-1', version: 1, state: 'InService', serves: true },
      { id: 'i-2', version: 1, state: 'InService', serves: true },
    ],
    events: [],
    suspended: false,
    newServe: true,
    invocations: {},
    ...state,
  };
  writeFileSync(file, JSON.stringify(initial));
  const run = (args: string[] = []) =>
    Bun.spawnSync(['bash', SCRIPT, ...args], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        AWS_STATE: file,
        GROUP: 'cell-test',
        REGION: 'us-east-1',
        BUCKET: 'cell-test-bucket',
        SETTLE_S: '0',
        CALM_S: '60',
        READY_S: '3',
        POLL_S: '0',
        SSM_POLL_S: '0',
      },
    });
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as State;
  return { run, read };
}

describe('ops/roll-aws.sh', () => {
  test('--dry-run names the nodes on older template versions and changes nothing', () => {
    const { run, read } = fleet();
    const result = run(['--dry-run']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('2 node(s) to roll: i-1 i-2');
    expect(read().events).toEqual([]);
  });

  test('one node at a time: a new node serves before an old one is terminated', () => {
    const { run, read } = fleet();
    const result = run();
    expect(result.exitCode).toBe(0);
    const state = read();
    expect(state.events).toEqual([
      'suspend AZRebalance',
      'launch i-3',
      'terminate i-1',
      'launch i-4',
      'terminate i-2',
      'resume AZRebalance',
    ]);
    expect(state.desired).toBe(2);
    expect(
      state.instances
        .filter((i) => i.state === 'InService')
        .map((i) => i.version),
    ).toEqual([2, 2]);
  }, 120_000);

  test('a new node that never serves is terminated, and the fleet stays as it was', () => {
    const { run, read } = fleet({ newServe: false });
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toContain('never served');
    const state = read();
    expect(state.events).toEqual([
      'suspend AZRebalance',
      'launch i-3',
      'terminate i-3',
      'resume AZRebalance',
    ]);
    expect(state.desired).toBe(2);
    expect(
      state.instances.filter((i) => i.state === 'InService').map((i) => i.id),
    ).toEqual(['i-1', 'i-2']);
  }, 120_000);

  test('a fleet already on the latest version has nothing to roll', () => {
    const { run, read } = fleet({ latest: 1 });
    expect(run().exitCode).toBe(0);
    expect(read().events).toEqual([]);
  });
});
