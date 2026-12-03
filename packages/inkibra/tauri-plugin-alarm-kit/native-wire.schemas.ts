import typia from 'typia/lib/module';
import type { AlarmSpec } from './alarm-spec';
import type {
  AlarmIdNativeResponse,
  AuthorizationNativeResponse,
  ListAlarmsNativeResponse,
} from './native-wire';

export const validateAuthorizationNativeResponse =
  typia.createValidate<AuthorizationNativeResponse>();
export const validateAlarmIdNativeResponse =
  typia.createValidate<AlarmIdNativeResponse>();
export const validateListAlarmsNativeResponse =
  typia.createValidate<ListAlarmsNativeResponse>();
export const validateAlarmSpec = typia.createValidate<AlarmSpec>();
