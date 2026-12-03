import type {
  PlainLiveActivityJsonState,
  VoltraActivityOwner,
  VoltraLiveActivityIntent,
  VoltraLiveActivityManager,
  WidgetFamilyJsonState,
} from '@inkibra/tauri-plugin-voltra';
import { createVoltraLiveActivityManager } from '@inkibra/tauri-plugin-voltra';

type ExternalOwner = VoltraActivityOwner<'external-fixture'>;
type ExternalWidgetId = 'external-summary';

const owner: ExternalOwner = {
  namespace: 'external-fixture',
  id: 'consumer-1',
};
const liveState: PlainLiveActivityJsonState = {
  type: 'voltraPlainLiveActivityJson',
  uiJsonData: '{"fixture":true}',
};
const widgetState: WidgetFamilyJsonState = {
  type: 'voltraWidgetFamilyJson',
  uiJsonData: '{"systemSmall":{"type":"text"}}',
};

const intent: VoltraLiveActivityIntent<ExternalOwner, ExternalWidgetId> = {
  owner,
  lifecycle: 'active',
  activityName: 'External Fixture Activity',
  state: liveState,
  widgets: [{ widgetId: 'external-summary', state: widgetState }],
};

export async function createExternalFixtureManager(): Promise<
  VoltraLiveActivityManager<ExternalOwner, ExternalWidgetId> | undefined
> {
  const result = await createVoltraLiveActivityManager<
    ExternalOwner,
    ExternalWidgetId
  >({
    availabilityOwner: { type: 'external-fixture-availability' },
  });
  if (result.status !== 'ready') return undefined;
  await result.manager.sync(intent);
  return result.manager;
}
