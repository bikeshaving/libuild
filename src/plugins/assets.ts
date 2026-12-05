import * as ESBuild from "esbuild";
import * as Crypto from "crypto";
import * as FS from "fs/promises";
import * as Path from "path";

/**
 * File imports:
 *
 *   import grammar from "./grammars/c.wasm" with {type: "file"};
 *
 * The default export is the path of the file, as a string, for the program
 * to read when it wants to. It is the attribute Bun understands natively, so
 * the same line runs from source under Bun and in a Bun-compiled binary,
 * where the file is embedded. In a library build the file is copied into
 * dist/_assets/ and the import becomes its path there; in a test bundle it
 * becomes the path of the original.
 *
 * A build that copies files into a package that is then published must not
 * be talked into copying the wrong ones - "../../.env", a key in the home
 * directory. So a file import (and a relative JSON import, whose contents
 * are bundled the same way) is refused unless the file is inside the
 * project, or inside the package its specifier names, and is not a dotfile
 * or under a dot-directory. Symbolic links are followed before the check.
 */

/** A file a build embedded, for the list the build prints. */
export interface AssetRecord {
  /** The file's real path. */
  path: string;
  size: number;
  sha256: string;
}

export interface AssetImportsOptions {
  /** The project directory. Files must be inside it. */
  root: string;
  /**
   * "copy": the file goes into the output directory and the import is its
   * path there. "source": the import is the path of the original, for a
   * bundle that runs in place and is never published.
   */
  mode: "copy" | "source";
  /** Filled with every file copied, keyed by real path. */
  assets?: Map<string, AssetRecord>;
  /** Hold relative JSON imports to the same containment rule. */
  checkJSON?: boolean;
}

const realpath = (path: string): Promise<string> =>
  FS.realpath(path).catch(() => path);

const isInside = (dir: string, file: string): boolean => {
  const relative = Path.relative(dir, file);
  return relative !== "" && !relative.startsWith("..") && !Path.isAbsolute(relative);
};

const hasDotSegment = (dir: string, file: string): boolean =>
  Path.relative(dir, file).split(Path.sep).some((segment) => segment.startsWith("."));

/** "@scope/name/file" -> "@scope/name"; a relative or absolute path -> null. */
function packageNameOf(specifier: string): string | null {
  if (specifier.startsWith(".") || Path.isAbsolute(specifier) || specifier.includes(":")) return null;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return name || null;
}

/** The directory of the package called `name` that contains `file`, or null. */
async function packageDirOf(file: string, name: string): Promise<string | null> {
  for (let dir = Path.dirname(file); dir !== Path.dirname(dir); dir = Path.dirname(dir)) {
    const manifest = await FS.readFile(Path.join(dir, "package.json"), "utf-8").catch(() => null);
    if (manifest === null) continue;
    try {
      if (JSON.parse(manifest).name === name) return dir;
    } catch {
      // Not a manifest anyone can read; keep looking upward.
    }
  }
  return null;
}

/**
 * Why a file may not be brought into the build, or null when it may.
 * `file` and `root` are real paths. Exported for unit tests.
 */
export async function assetRefusal(specifier: string, file: string, root: string): Promise<string | null> {
  const name = packageNameOf(specifier);
  let base: string | null = null;
  if (name !== null) {
    base = await packageDirOf(file, name);
    if (base === null) {
      return `"${specifier}" resolves to ${file}, which is not inside the package "${name}"`;
    }
  } else if (isInside(root, file)) {
    base = root;
  } else {
    return `"${specifier}" resolves to ${file}, which is outside the project (${root}). A build only takes files from inside the project, or from a package named in the import`;
  }
  if (hasDotSegment(base, file)) {
    return `"${specifier}" resolves to ${file}, a dotfile or a file under a dot-directory, which a build does not take`;
  }
  return null;
}

export function assetImportsPlugin(options: AssetImportsOptions): ESBuild.Plugin {
  return {
    name: "asset-imports",
    setup(build) {
      const root = realpath(options.root);
      const cjs = build.initialOptions.format === "cjs";
      const browser = build.initialOptions.platform === "browser";
      if (options.mode === "copy") {
        build.initialOptions.assetNames ??= "_assets/[name]-[hash]";
      }

      // esbuild does not know {type: "file"} and stops the build on it, so
      // every such import is claimed here, before esbuild sees it.
      build.onResolve({filter: /.*/}, async (args) => {
        if (args.pluginData?.assetImports) return undefined;
        const isFile = args.with?.type === "file";
        const isJSON = !isFile && options.checkJSON === true && /^\.\.?\/.*\.json$/.test(args.path);
        if (!isFile && !isJSON) return undefined;
        if (isFile && browser) {
          return {errors: [{text: `"${args.path}" is a file import, which gives a path on disk; there is none in a browser`}]};
        }

        const resolved = await build.resolve(args.path, {
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: {...args.pluginData, assetImports: true},
        });
        if (resolved.errors.length > 0) return {errors: resolved.errors};

        if (resolved.external) {
          if (isJSON) return undefined;
          // A file of a dependency, in a build that leaves dependencies
          // where they are: the running program asks where it is.
          if (packageNameOf(args.path) === null) {
            return {errors: [{text: `"${args.path}" could not be resolved to a file`}]};
          }
          return {path: args.path, namespace: "libuild-asset-package"};
        }

        const file = await realpath(resolved.path);
        const refusal = await assetRefusal(args.path, file, await root);
        if (refusal !== null) return {errors: [{text: refusal}]};
        if (isJSON) return undefined;
        return {path: file, namespace: "libuild-asset"};
      });

      build.onLoad({filter: /.*/, namespace: "libuild-asset-package"}, (args) => ({
        contents: cjs
          ? `module.exports = require.resolve(${JSON.stringify(args.path)});\n`
          : `import {fileURLToPath} from "node:url";\nexport default fileURLToPath(import.meta.resolve(${JSON.stringify(args.path)}));\n`,
        loader: "js",
      }));

      build.onLoad({filter: /.*/, namespace: "libuild-asset"}, (args) => {
        if (options.mode === "source") {
          return {contents: `export default ${JSON.stringify(args.path)};\n`, loader: "js"};
        }
        // esbuild's file loader copies the file and gives its path from the
        // built file the import ended up in - the dist root, bin/ or
        // _chunks/ - which is turned into an absolute path where it runs.
        const copied = JSON.stringify(`libuild-asset-file:${args.path}`);
        return {
          contents: `import relative from ${copied};\nimport {assetPath} from "libuild-asset-helper:";\nexport default assetPath(relative, ${cjs ? "__dirname" : "import.meta.url"});\n`,
          loader: "js",
        };
      });

      // One helper for every file import, not a copy of it per file.
      build.onResolve({filter: /^libuild-asset-helper:$/}, (args) => ({
        path: args.path,
        namespace: "libuild-asset-helper",
      }));
      build.onLoad({filter: /.*/, namespace: "libuild-asset-helper"}, () => ({
        contents: cjs
          ? `import * as Path from "node:path";\nexport const assetPath = (relative, dir) => Path.resolve(dir, relative);\n`
          : `import {fileURLToPath} from "node:url";\nexport const assetPath = (relative, url) => fileURLToPath(new URL(relative, url));\n`,
        loader: "js",
      }));

      build.onResolve({filter: /^libuild-asset-file:/}, (args) => ({
        path: args.path.slice("libuild-asset-file:".length),
        namespace: "libuild-asset-file",
      }));

      build.onLoad({filter: /.*/, namespace: "libuild-asset-file"}, async (args) => {
        const contents = await FS.readFile(args.path);
        options.assets?.set(args.path, {
          path: args.path,
          size: contents.length,
          sha256: Crypto.createHash("sha256").update(contents).digest("hex"),
        });
        return {contents, loader: "file"};
      });
    },
  };
}
