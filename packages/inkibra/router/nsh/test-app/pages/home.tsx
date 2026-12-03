import { type JSX, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import type { NshPageProps } from '../../index';
import { paths } from '../logic.bundle.js';

export default function Home(props: NshPageProps): JSX.Element {
  const go = (to: Parameters<NshPageProps['navigate']>[0]) => () =>
    props.navigate(to);
  return (
    <View testID="home" class="gap-2 p-4">
      <Text>Home</Text>
      <Button testID="open-item" onPress={go(paths.home.item.makeLink({}))}>
        <Text>Item</Text>
      </Button>
      <Button testID="open-child" onPress={go(paths.parent.child.makeLink({}))}>
        <Text>Child</Text>
      </Button>
      <Button testID="open-broken" onPress={go(paths.home.broken.makeLink({}))}>
        <Text>Broken</Text>
      </Button>
    </View>
  );
}
