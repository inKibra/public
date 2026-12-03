import { issueJWT, validateJWT } from '@inkibra/crypto-jwt-claim';
import {
  FetchProvider,
  Err,
  Ok,
  type FetchProviderConfig,
  type WebhookClientCodec,
} from '@inkibra/router/client';
import {
  workflowOperationFailure,
  type WorkflowOperationConfig,
  type WorkflowOperationError,
  type WorkflowOperationInvocation,
} from '@inkibra/workflow-api';
import { validateWorkflowOperationInvocation } from '@inkibra/workflow-api/type-workflow-operation.schemas';
import type {
  WorkflowOperationResolver,
  WorkflowOperationTransport,
} from '@inkibra/workflow-runtime/operation';
import { err, ok, ResultAsync } from 'neverthrow';

export type WorkflowOperationAuthentication = {
  issue: (
    invocation: WorkflowOperationInvocation,
  ) => ResultAsync<string, WorkflowOperationError>;
  authenticate: (
    token: string,
  ) => ResultAsync<WorkflowOperationInvocation, WorkflowOperationError>;
};

export function createWorkflowOperationAuthentication(args: {
  config: WorkflowOperationConfig;
  issuer: string;
  resolver: WorkflowOperationResolver;
}): WorkflowOperationAuthentication {
  const { config, issuer, resolver } = args;
  return {
    issue(invocation) {
      return resolver
        .resolve(invocation)
        .asyncAndThen(() =>
          ResultAsync.fromPromise(
            issueJWT(
              config.secret,
              issuer,
              invocation.operation,
              invocation,
              config.tokenLifetimeSeconds / 60,
            ),
            () => workflowOperationFailure('scope'),
          ).map((issued) => issued.tokenString),
        );
    },
    authenticate(token) {
      return ResultAsync.fromPromise(
        validateJWT<unknown>(config.secret, issuer, token),
        () => workflowOperationFailure('scope'),
      ).andThen((verified) => {
        const validation = validateWorkflowOperationInvocation(
          verified.payload,
        );
        if (
          !validation.success ||
          verified.sub !== validation.data.operation ||
          verified.aud.length !== 2 ||
          !verified.aud.includes(issuer) ||
          !verified.aud.includes(validation.data.operation) ||
          verified.exp.getTime() - verified.iat.getTime() >
            config.tokenLifetimeSeconds * 1000
        )
          return err(workflowOperationFailure('scope'));
        return resolver.resolve(validation.data).map(() => validation.data);
      });
    },
  };
}

export function createWorkflowOperationHttpTransport(args: {
  logger: FetchProviderConfig['logger'];
  authentication: WorkflowOperationAuthentication;
  url: URL;
  timeoutMs: WorkflowOperationConfig['timeoutMs'];
  fetch: (request: Request) => Promise<Response>;
}): WorkflowOperationTransport {
  const provider = new FetchProvider({
    baseUrl: args.url.origin,
    appName: 'workflow-operation',
    logger: args.logger,
    timeoutMs: args.timeoutMs,
    fetch: args.fetch,
  });
  const codec: WebhookClientCodec<string, unknown, 'http' | 'invalid-result'> =
    {
      encode: (token) =>
        Ok({
          headers: { 'content-type': 'application/jwt' },
          body: token,
        }),
      decode: async (response) => {
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return Err('http');
        }
        try {
          return Ok(await response.json());
        } catch {
          return Err('invalid-result');
        }
      },
    };
  const handler = provider.createWebhookHandler(
    {
      method: 'POST',
      path: `${args.url.pathname}${args.url.search}`,
    },
    codec,
  );
  return {
    invoke(invocation) {
      return args.authentication
        .issue(invocation)
        .mapErr(() => 'transport' as const)
        .andThen((token) =>
          ResultAsync.fromPromise(
            handler.execute(token),
            () => 'transport' as const,
          ),
        )
        .andThen((result) =>
          result.isOk
            ? ok(result.value)
            : err(
                typeof result.error === 'string'
                  ? result.error
                  : ('transport' as const),
              ),
        );
    },
  };
}
