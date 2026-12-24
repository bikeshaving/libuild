import * as FS from "fs/promises";
import * as Path from "path";
import {build as esbuildBuild} from "./esbuild.ts";

/**
 * Checks that each built file's imports of the package's own files are
 * there: every relative import or require names a file in dist, and every
 * name an ES module imports from one is exported by it. Nothing is run.
 *
 * A build can succeed and still write a package that cannot be imported:
 * an import pointed at the wrong built file ("does not provide an export
 * named ...") only fails when someone loads it. esbuild, linking the built
 * files back together with every package left external, reports that as an
 * error without running any of the code.
 */
export async function checkBuiltImports(distDir: string): Promise<void> {
  const files = (await FS.readdir(distDir, {recursive: true}))
    .filter((file) => /\.(?:js|mjs|cjs)$/.test(file) && !file.split(Path.sep).includes("node_modules"))
    .sort();
  const problems: string[] = [];
  for (const file of files) {
    const result = await esbuildBuild({
      entryPoints: [Path.join(distDir, file)],
      absWorkingDir: distDir,
      bundle: true,
      write: false,
      packages: "external",
      platform: "node",
      format: file.endsWith(".cjs") ? "cjs" : "esm",
      target: "esnext",
      logLevel: "silent",
      plugins: [{
        name: "only-code",
        setup(build) {
          // Only links between code are checked: any other file the package
          // imports (JSON, WASM, an asset) must exist, and is left alone.
          build.onResolve({filter: /^\.\.?\//}, async (args) => {
            if (/\.(?:js|mjs|cjs)$/.test(args.path) || !/\.[A-Za-z0-9]+$/.test(args.path)) return undefined;
            const path = Path.resolve(args.resolveDir, args.path);
            const exists = await FS.stat(path).then(() => true, () => false);
            return exists ? {path, external: true} : undefined;
          });
        },
      }],
    }).catch((error: {errors?: {text: string; location?: {file: string; line: number} | null}[]}) => {
      if (!Array.isArray(error.errors)) throw error;
      return {errors: error.errors};
    });
    for (const message of result.errors ?? []) {
      const where = message.location ? `${message.location.file}:${message.location.line}: ` : "";
      problems.push(`  ${where || `${file}: `}${message.text}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `The build wrote files that cannot be imported:\n${[...new Set(problems)].join("\n")}\n` +
      `This is a libuild bug; please report it with the layout of src/.`,
    );
  }
}
