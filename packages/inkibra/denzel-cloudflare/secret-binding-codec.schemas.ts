import typia from 'typia/lib/module';
import type { SecretBindingManifest } from './secret-binding-codec';

export const validateParseSecretBindingManifest =
  typia.json.createValidateParse<SecretBindingManifest>();
