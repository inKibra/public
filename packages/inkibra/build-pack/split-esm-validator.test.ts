import { describe, expect, test } from 'bun:test';
import { validateSplitEsmOutput } from './split-esm-validator';

function validate(text: string) {
  return validateSplitEsmOutput({ path: 'chunk.js', text });
}

describe('validateSplitEsmOutput', () => {
  test('rejects missing local bindings in direct export facades', () => {
    expect(validate('export { default1631 as default13 };')).toEqual({
      valid: false,
      path: 'chunk.js',
      missingBinding: 'default1631',
      exportName: 'default13',
      exportClauseExcerpt: 'export { default1631 as default13 };',
      message:
        'Invalid split ESM output chunk.js: exported binding default1631 for default13 is not a module-level local binding.',
    });

    const minified = validate('export{$_A as kc};');
    expect(minified.valid).toBe(false);
    if (!minified.valid) {
      expect(minified.missingBinding).toBe('$_A');
      expect(minified.exportName).toBe('kc');
    }
  });

  test('accepts valid local binding sources and forward references', () => {
    expect(
      validate(`
        import defaultSource from './source.js';
        import { source as namedSource } from './source.js';
        import * as namespaceSource from './source.js';
        export { declaredLater };
        const declaredConst = 1;
        let declaredLet = 1;
        var declaredVar = 1, secondDeclaredVar = 2;
        const { destructuredConst } = source;
        let [destructuredLet] = source;
        if (condition) {
          var blockVar = 1;
        }
        function declaredFunction() {}
        class DeclaredClass {}
        export const exportedConst = 1;
        export function exportedFunction() {}
        export class ExportedClass {}
        export default function NamedDefaultFunction() {}
        export default class NamedDefaultClass {}
        const declaredLater = 1;
        export {
          defaultSource,
          namedSource,
          namespaceSource,
          declaredConst,
          declaredLet,
          declaredVar,
          secondDeclaredVar,
          destructuredConst,
          destructuredLet,
          blockVar,
          declaredFunction,
          DeclaredClass,
          exportedConst,
          exportedFunction,
          ExportedClass,
          NamedDefaultFunction,
          NamedDefaultClass,
        };
      `),
    ).toEqual({ valid: true });
  });

  test('ignores re-export forms that do not require local bindings', () => {
    expect(
      validate(`
        export { default as ChevronDown } from './chevron-down.js';
        export * from './icons.js';
      `),
    ).toEqual({ valid: true });
  });

  test('reports the missing specifier in mixed export clauses', () => {
    const result = validate(`
      import valid from './valid.js';
      export { valid, missingLocal as broken };
    `);

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.missingBinding).toBe('missingLocal');
      expect(result.exportName).toBe('broken');
    }
  });

  test.each([
    [
      'function-local const',
      'function outer() { const nestedConst = 1; }',
      'nestedConst',
    ],
    [
      'function-local function',
      'function outer() { function nestedFunction() {} }',
      'nestedFunction',
    ],
    [
      'function-local class',
      'function outer() { class NestedClass {} }',
      'NestedClass',
    ],
    ['block-scoped let', 'if (condition) { let blockLet = 1; }', 'blockLet'],
    [
      'block-scoped function',
      'if (condition) { function blockFunction() {} }',
      'blockFunction',
    ],
    [
      'block-scoped class',
      'if (condition) { class BlockClass {} }',
      'BlockClass',
    ],
  ])(
    'does not count nested non-module bindings: %s',
    (_, declaration, binding) => {
      const result = validate(`
      ${declaration}
      export { ${binding} };
    `);

      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.missingBinding).toBe(binding);
      }
    },
  );

  test('does not treat comments strings templates or regex literals as exports', () => {
    expect(
      validate(`
        const text = "export { missingFromString };";
        const template = \`export { missingFromTemplate };\`;
        const regex = /export\\\\s*\\\\{\\\\s*missingFromRegex\\\\s*\\\\}/;
        // export { missingFromComment };
        /* export { missingFromBlockComment }; */
        const actual = 1;
        export { actual };
      `),
    ).toEqual({ valid: true });
  });
});
