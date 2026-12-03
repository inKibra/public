import { type JSX, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { type NshPageProps, query } from '../../index';
import { itemQuery, saveItemMutation } from '../logic.bundle.js';

type Runtime = {
  readonly mutation: (definition: unknown) => {
    readonly run: (args: object) => Promise<unknown>;
  };
};

/** The item: its loader's label, then the query's (live after a save). */
export default function Item(props: NshPageProps): JSX.Element {
  const item = query<string>(props.ctx, itemQuery, {});
  const saving = signal(false);
  const save = async () => {
    saving.set(true);
    await (props.mutation as Runtime['mutation'])(saveItemMutation).run({});
    saving.set(false);
  };
  const loaded = props.loaderData as
    { type: string; value?: string } | undefined;
  return (
    <View testID="item" class="gap-2 p-4">
      <Text testID="item-loaded">{`loaded: ${loaded?.value ?? '-'}`}</Text>
      <Text testID="item-label">{() => `label: ${item.value() ?? '…'}`}</Text>
      <Button testID="save-item" onPress={() => void save()}>
        <Text>{() => (saving() ? 'Saving' : 'Save')}</Text>
      </Button>
    </View>
  );
}

/** While the item loads. */
export function skeleton(): JSX.Element {
  return <View testID="item-skeleton" class="h-24 rounded-2xl bg-secondary" />;
}
