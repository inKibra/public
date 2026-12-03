import type { JSX } from 'nsh';
import { Text, View } from 'nsh';
import { Button } from 'nsh/base';

/** Throws while rendering: its error view shows, as a web page's error boundary. */
export default function Broken(): JSX.Element {
  throw new Error('broken page');
}

export function errorBoundary(props: {
  readonly error: unknown;
  readonly reset: () => void;
}): JSX.Element {
  return (
    <View testID="broken-error" class="gap-2 p-4">
      <Text>{`Failed: ${props.error instanceof Error ? props.error.message : 'unknown'}`}</Text>
      <Button testID="broken-retry" onPress={props.reset}>
        <Text>Try again</Text>
      </Button>
    </View>
  );
}
