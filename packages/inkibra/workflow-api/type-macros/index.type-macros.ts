// eslint-disable-next-line no-restricted-imports -- type-macro templates are expanded before preparation converts their concrete callsites.
import typia from 'typia';
import type { JsonValue } from '../type-workflow';

export function defineWorkflowSchema<T extends JsonValue>() {
  const stringify = typia.json.createStringify<T>();
  const validate = typia.createValidate<T>();
  return {
    validate: (raw: unknown) => {
      const validated = validate(raw);
      if (!validated.success) return validated;
      const parsed: unknown = globalThis.JSON.parse(stringify(validated.data));
      return validate(parsed);
    },
    jsonSchema: typia.json.schema<T, '3.1'>(),
  };
}
