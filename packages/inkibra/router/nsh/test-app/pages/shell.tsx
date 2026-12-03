import { type JSX, View } from 'nsh';
import type { NshPageProps } from '../../index';

/** The root page: its outlet, as a web layout renders `<MainOutlet />`. */
export default function Shell(props: NshPageProps): JSX.Element {
  const Main = props.getOutlet('main');
  return (
    <View testID="shell" style={{ flex: 1 }}>
      <Main />
    </View>
  );
}
