// git's pre-receive hook in the repository's container: hands the push's ref
// updates and its quarantine to the agent, which asks the cell, and exits as
// the cell decided. Nothing of the push is visible until the cell committed it.

const agent = process.env.ARTIFACTS_AGENT ?? 'http://127.0.0.1:8080';
const txn = process.env.ARTIFACTS_TXN;
const quarantine = process.env.GIT_QUARANTINE_PATH ?? '';
const input = await new Response(Bun.stdin.stream()).text();
const updates = input
  .split('\n')
  .filter((line) => line.trim() !== '')
  .map((line) => {
    const [old = '', next = '', ref = ''] = line.split(' ');
    return { ref, old, new: next };
  });
if (txn === undefined) {
  console.error('no transaction');
  process.exit(1);
}
const response = await fetch(`${agent}/hook/${txn}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ updates, quarantine }),
});
const { exit, message } = (await response.json()) as {
  exit: number;
  message?: string;
};
if (message !== undefined) console.error(message);
process.exit(exit);
