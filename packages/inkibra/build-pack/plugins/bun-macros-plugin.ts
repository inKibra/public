import { AsyncResource } from 'node:async_hooks';
import { dirname } from 'node:path';
import type { BunPlugin } from 'bun';
import { isImportDeclaration, isStringLiteral } from 'tsrs/ast';
import { withSourceFile } from '../tsrs-syntax';

/** Expand explicit macro modules for direct Bun execution as well as bundling. */
export const bunMacrosPlugin: BunPlugin = {
  name: 'bun-macros-plugin',
  setup(build) {
    const onLoad: Parameters<typeof build.onLoad>[1] = async ({ path }) => {
      const source = await Bun.file(path).text();
      if (!source.includes('macro')) return { contents: source, loader: 'ts' };
      // The transpiler has no source filename option. Resolve only macro imports;
      // ordinary imports retain their original module-relative resolution.
      const splices = withSourceFile(path, source, (file) =>
        file.statements.flatMap((statement) => {
          if (
            !isImportDeclaration(statement) ||
            !isStringLiteral(statement.moduleSpecifier) ||
            !statement.attributes?.attributes.some(
              (attribute) =>
                attribute.name.text === 'type' &&
                isStringLiteral(attribute.value) &&
                attribute.value.text === 'macro',
            )
          )
            return [];
          const specifier = statement.moduleSpecifier;
          return [
            {
              start: specifier.getStart(file),
              end: specifier.end,
              text: JSON.stringify(
                Bun.resolveSync(specifier.text, dirname(path)),
              ),
            },
          ];
        }),
      );
      if (splices.length === 0) return { contents: source, loader: 'ts' };
      let input = source;
      for (const splice of splices.toReversed())
        input =
          input.slice(0, splice.start) + splice.text + input.slice(splice.end);
      const contents = await new Bun.Transpiler({
        loader: 'ts',
        target: 'bun',
      }).transform(input);
      return { contents, loader: 'js' };
    };
    build.onLoad({ filter: /\.macro\.ts$/ }, AsyncResource.bind(onLoad));
  },
};
