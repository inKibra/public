# Workflow usage

Author workflow definitions and call workflow cells with `@inkibra/workflow-api`.

```typescript
import { createWorkflowClient, workflow } from '@inkibra/workflow-api';
import { CellAddress } from '@inkibra/cell';

export const greeting = workflow(
  { name: 'greeting', version: '1.0.0' },
  async ({ input, step }) => ({
    message: await step.run({ name: 'format' }, async () => `Hello, ${input.name}`),
  }),
);

const client = createWorkflowClient({
  address: CellAddress.create('workflow', 'account-123'),
  transport,
});

const started = await client.start(greeting, { name: 'Ada' });
```

Install workflow definitions into a hosted runtime with `createWorkflowCellRuntime()` from `@inkibra/workflow-runtime/cell`. The hosted runtime persists state in the cell's SQLite database and schedules resumptions with the cell alarm.
