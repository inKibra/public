// inKibra Cell spike 13: the soak's kill switch. A budget notification
// (Pub/Sub, as a CloudEvent) carries the cost so far this month; past
// KILL_AT_USD, the soak's instance group is resized to 0. Idempotent: a
// later notification resizes again, which changes nothing.

const functions = require('@google-cloud/functions-framework');

async function token() {
  const response = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'metadata-flavor': 'Google' } });
  return (await response.json()).access_token;
}

functions.cloudEvent('killSwitch', async (event) => {
  const data = JSON.parse(Buffer.from(event.data.message.data, 'base64').toString('utf8'));
  const cost = Number(data.costAmount ?? 0);
  const limit = Number(process.env.KILL_AT_USD ?? 50);
  console.log(JSON.stringify({ budget: data.budgetDisplayName, cost, limit, interval: data.costIntervalStart }));
  if (!(cost >= limit)) return;
  const url = `https://compute.googleapis.com/compute/v1/projects/${process.env.PROJECT}/regions/${process.env.REGION}/instanceGroupManagers/${process.env.GROUP}/resize?size=0`;
  const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${await token()}` } });
  console.log(JSON.stringify({ killed: response.ok, status: response.status, body: (await response.text()).slice(0, 300) }));
});
