import * as ESBuild from "esbuild";
import * as FS from "fs/promises";
import * as Path from "path";
import {shiftSourceMapColumns, type ColumnEdit} from "../internal/sourcemap.ts";

export interface ExternalEntrypointsOptions {
  /**
   * Every entry of the build: the absolute path of its source file, and the
   * path of its output under outdir without the extension ("address",
   * "bin/cli").
   */
  entries: {source: string; out: string}[];
  outputExtension: string;
}

// An import of an entry is left as an import of that entry's built file, so
// each entry's code exists once in dist. The specifier has to be relative to
// the file the importer is WRITTEN to, and that is not known when the import
// is resolved: the importing module may be inlined into an entry at the dist
// root, an entry under bin/, or hoisted into a shared chunk under _chunks/.
// So the import is resolved to a placeholder naming the target, and once the
// build has decided where everything goes each placeholder is replaced by
// the path from the file it landed in.
const PLACEHOLDER = "libuild-entry:";

const realpath = (path: string): Promise<string> =>
  FS.realpath(path).catch(() => path);

export function externalEntrypointsPlugin(options: ExternalEntrypointsOptions): ESBuild.Plugin {
  return {
    name: "external-entrypoints",
    setup(build) {
      const {outputExtension} = options;
      // The rewrite reads where each import landed from the metafile.
      build.initialOptions.metafile = true;

      // esbuild resolves through symlinks, so entries are compared by real path.
      const entriesByPath = Promise.all(
        options.entries.map(async ({source, out}) => [await realpath(source), out] as const),
      ).then((pairs) => new Map(pairs));

      // An entry is identified by the file the import resolves to, not by how
      // the specifier is spelled: "../network.ts" from a subdirectory is the
      // entry, and "./network.ts" inside src/isolate/ is not.
      build.onResolve({filter: /^\.\.?\//}, async (args) => {
        if (args.kind === "entry-point" || args.pluginData?.externalEntrypoints) return undefined;
        const resolved = await build.resolve(args.path, {
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          kind: args.kind,
          with: args.with,
          pluginData: {...args.pluginData, externalEntrypoints: true},
        });
        // Let esbuild report a failed resolution itself.
        if (resolved.errors.length > 0 || resolved.external) return undefined;
        const out = (await entriesByPath).get(await realpath(resolved.path));
        if (out === undefined) return undefined;
        if (await realpath(args.importer) === await realpath(resolved.path)) return undefined;
        return {
          path: PLACEHOLDER + out.split(Path.sep).join("/") + outputExtension,
          external: true,
        };
      });

      build.onEnd(async (result) => {
        if (!result.metafile || result.errors.length > 0) return;
        const workingDir = build.initialOptions.absWorkingDir ?? process.cwd();
        const outDir = Path.resolve(
          workingDir,
          build.initialOptions.outdir ?? Path.dirname(build.initialOptions.outfile ?? "."),
        );
        await Promise.all(Object.entries(result.metafile.outputs).map(async ([outputPath, output]) => {
          const placeholders = new Set(
            output.imports.map((imported) => imported.path).filter((path) => path.startsWith(PLACEHOLDER)),
          );
          if (placeholders.size === 0) return;
          const file = Path.resolve(workingDir, outputPath);
          const lines = (await FS.readFile(file, "utf-8")).split("\n");
          const edits: ColumnEdit[] = [];
          for (const placeholder of placeholders) {
            const target = Path.join(outDir, placeholder.slice(PLACEHOLDER.length));
            let specifier = Path.relative(Path.dirname(file), target).split(Path.sep).join("/");
            if (!specifier.startsWith(".")) specifier = `./${specifier}`;
            // Quoted, so one placeholder that is a prefix of another is not
            // mistaken for it.
            for (const quote of [`"`, `'`, "`"]) {
              const from = quote + placeholder + quote;
              const to = quote + specifier + quote;
              for (let line = 0; line < lines.length; line++) {
                let at = lines[line].indexOf(from);
                while (at !== -1) {
                  lines[line] = lines[line].slice(0, at) + to + lines[line].slice(at + from.length);
                  edits.push({line, column: at + to.length, delta: to.length - from.length});
                  at = lines[line].indexOf(from, at + to.length);
                }
              }
            }
          }
          await FS.writeFile(file, lines.join("\n"));
          await shiftSourceMapColumns(file, edits);
        }));
      });
    }
  };
}
