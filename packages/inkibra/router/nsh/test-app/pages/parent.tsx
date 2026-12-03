import { type JSX, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import type { NshPageProps } from '../../index';
import { paths } from '../logic.bundle.js';

/**
 * Hands its outlet a capability, as a web parent page does, and keeps a
 * count of its own: the page is not drawn again when its outlet fills or
 * empties. The outlet retains its last page, as a sheet closing would.
 */
export default function Parent(props: NshPageProps): JSX.Element {
  const Detail = props.getOutlet('detail');
  const count = signal(0);
  return (
    <View testID="parent" class="gap-2 p-4">
      <Text>Parent</Text>
      <Text testID="parent-count">{`count: ${count()}`}</Text>
      <Text testID="parent-detail">
        {props.outletFilled('detail') ? 'detail: filled' : 'detail: empty'}
      </Text>
      <Button testID="parent-add" onPress={() => count.set(count() + 1)}>
        <Text>Add</Text>
      </Button>
      <Button
        testID="parent-open"
        onPress={() => props.navigate(paths.parent.child.makeLink({}))}
      >
        <Text>Open</Text>
      </Button>
      <Button testID="parent-close" onPress={() => props.closeOutlet('detail')}>
        <Text>Close</Text>
      </Button>
      <Detail
        retain
        capabilities={{
          greeting: (params) => `Hello, ${(params as { name: string }).name}`,
        }}
      />
    </View>
  );
}
