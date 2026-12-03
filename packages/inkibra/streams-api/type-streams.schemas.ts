import typia from 'typia/lib/module';
import type { StreamWireValue } from './type-stream-wire';

export const validateStreamWireValue = typia.createValidate<StreamWireValue>();
