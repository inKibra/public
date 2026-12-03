import { secretBindingCountLimit } from './secret-binding-codec';
import {
  validateParseDeploymentSecretNames,
  validateParseDeploymentWranglerVars,
  validateParseWorkerSecretsResponse,
} from './check-deployment-bindings.schemas';

export type DeploymentSecretNames = Record<string, unknown>;
export type DeploymentWranglerVars = { vars: Record<string, string> };
export type WorkerSecretsResponse =
  | { success: true; result: { name: string }[] }
  | { success: false; errors: { code: number }[] };

const secretsPath = process.argv[2];
const wranglerPath = process.argv[3];
if (secretsPath === undefined || wranglerPath === undefined) {
  throw new Error('Binding preflight requires secrets and Wrangler JSON paths');
}
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
const workerName = process.env.CELLS_WORKER_NAME;
if (!accountId || !apiToken || !workerName) {
  throw new Error(
    'Binding preflight requires CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, CELLS_WORKER_NAME',
  );
}
const secrets = validateParseDeploymentSecretNames(
  await Bun.file(secretsPath).text(),
);
if (!secrets.success) throw new Error('Invalid deployment secrets JSON');
const wrangler = validateParseDeploymentWranglerVars(
  await Bun.file(wranglerPath).text(),
);
if (!wrangler.success) throw new Error('Invalid deployment Wrangler vars JSON');

const response = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(workerName)}/secrets`,
  { headers: { Authorization: `Bearer ${apiToken}` } },
).catch(() => {
  throw new Error('Cloudflare secret-name request failed');
});
const responseText = await response.text().catch(() => {
  throw new Error('Cloudflare secret-name response could not be read');
});
const parsed = validateParseWorkerSecretsResponse(responseText);
if (!parsed.success) throw new Error('Invalid Cloudflare secret-name response');
const names = new Set([
  ...Object.keys(secrets.data),
  ...Object.keys(wrangler.data.vars),
]);
if (response.ok && parsed.data.success) {
  for (const secret of parsed.data.result) names.add(secret.name);
} else if (
  response.status === 404 &&
  !parsed.data.success &&
  parsed.data.errors.length > 0 &&
  parsed.data.errors.every((error) => error.code === 10007)
) {
  // Cloudflare's WORKER_NOT_FOUND_ERR_CODE permits the first deployment.
} else {
  throw new Error(
    `Cloudflare secret-name request rejected: HTTP ${response.status}`,
  );
}
if (names.size > secretBindingCountLimit) {
  throw new Error(
    `Deployment binding count ${names.size} exceeds ${secretBindingCountLimit}`,
  );
}
console.log(
  `Deployment binding count: ${names.size}/${secretBindingCountLimit}`,
);
