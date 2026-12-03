import { type JSX, Text, View } from 'nsh';
import type { NshPageProps } from '../../index';

type Slot = { readonly available: boolean };

/** Uses the capability its parent's outlet provides, through the router's slot. */
export default function Child(props: NshPageProps): JSX.Element {
  const slot = props.capabilities.greeting as Slot | undefined;
  return (
    <View testID="child" class="gap-2 p-4">
      <Text testID="child-greeting">
        {slot?.available ? 'greeting available' : 'no greeting'}
      </Text>
    </View>
  );
}
