import * as FS from "fs/promises";
import * as fsSync from "fs";
import * as Path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import * as ESBuild from "esbuild";
import type TS from "typescript";
import {shiftSourceMap, addedLines} from "../internal/sourcemap.ts";
import * as Crypto from "crypto";

export interface TypeScriptPluginOptions {
  tsConfigPath?: string;
  outDir: string;
  rootDir: string;
  entryPoints: string[];
  /**
   * Type-check the files and report what is wrong, but write no .d.ts.
   * For bins: a program is run, never imported, so nothing could read its
   * declaration - but its type errors are still worth hearing about.
   */
  checkOnly?: boolean;
}

// libuild's ambient declaration of import.meta.litest, beside this module in
// the source layout (src/litest.d.ts) and at the package root in the published
// one (dist/litest.d.ts), where this code runs from cli.js or a chunk.
function litestDeclarationPath(): string | null {
  for (const relative of ["../litest.d.ts", "./litest.d.ts", "../../litest.d.ts"]) {
    const candidate = new URL(relative, import.meta.url);
    if (candidate.protocol === "file:") {
      // Not candidate.pathname: on Windows that is "/D:/...", which names
      // nothing, and every import.meta.litest then drew a type error.
      const path = fileURLToPath(candidate);
      try {
        if (fsSync.statSync(path).isFile()) return path;
      } catch {}
    }
  }
  return null;
}

/**
 * The tsconfig nearest to the source directory: its compiler options and its
 * whole file list. The program has to hold the same files `tsc -p` does, not
 * just the bundle's: a .d.ts is never a bundle input, so a project's own
 * `declare module "untyped"` would be missing, and since TypeScript 6 no
 * @types package loads on its own - a project gets @types/node only because
 * some file in its tsconfig references it, often a test.
 */
function projectConfig(TS: typeof import("typescript"), rootDir: string): { options: TS.CompilerOptions; files: string[] } {
  const none = { options: {}, files: [] };
  const configPath = TS.findConfigFile(rootDir, TS.sys.fileExists);
  if (!configPath) return none;
  const configFile = TS.readConfigFile(configPath, TS.sys.readFile);
  if (configFile.error) return none;
  const parsed = TS.parseJsonConfigFileContent(configFile.config, TS.sys, Path.dirname(configPath), undefined, configPath);
  return { options: parsed.options, files: parsed.fileNames };
}

/**
 * The project's TypeScript, the one its own `tsc` runs; libuild's only when
 * the project has none. Judging a project with a different compiler version
 * reports errors its tsc does not - 925 of them for termdom on 6.0 under 5.9.
 *
 * Found by walking up for a real node_modules/typescript rather than with
 * createRequire: under bun, a failed resolve falls through to bun's global
 * install cache. And only a module with the compiler API counts - TypeScript
 * 7's native port ships none.
 */
async function projectTypeScript(rootDir: string): Promise<typeof import("typescript")> {
  const usable = (mod: any) => {
    const ts = mod?.default ?? mod;
    return ts && typeof ts.createProgram === "function" ? ts : null;
  };
  for (let dir = Path.resolve(rootDir); ; dir = Path.dirname(dir)) {
    const pkgDir = Path.join(dir, "node_modules", "typescript");
    const pkgJson = Path.join(pkgDir, "package.json");
    if (fsSync.existsSync(pkgJson)) {
      const main = JSON.parse(fsSync.readFileSync(pkgJson, "utf-8")).main ?? "index.js";
      const ts = usable(await import(pathToFileURL(Path.join(pkgDir, main)).href).catch(() => null));
      if (ts) return ts;
      break;
    }
    if (dir === Path.dirname(dir)) break;
  }
  const ts = usable(await import("typescript"));
  if (!ts) throw new Error("No TypeScript with a compiler API is available");
  return ts;
}

/** Whether a TypeScript compiler can be found for the project, so declarations are expected. */
export async function typeScriptAvailable(rootDir: string): Promise<boolean> {
  try {
    await projectTypeScript(rootDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `file` is inside `dir`. TypeScript names every file with forward
 * slashes, on Windows too, where the directories this plugin holds have
 * backslashes - so comparing the two as strings said no declaration belonged
 * in the output directory, and none was written. Path.relative reads either
 * separator, and on Windows ignores case. `path` is a parameter for tests.
 */
export function isInside(dir: string, file: string, path: Pick<typeof Path, "relative" | "isAbsolute"> = Path): boolean {
  const relative = path.relative(dir, file);
  return relative !== "" && relative !== ".." && !/^\.\.[\\/]/.test(relative) && !path.isAbsolute(relative);
}

export function dtsPlugin(options: TypeScriptPluginOptions): ESBuild.Plugin {
  return {
    name: "dts",
    setup(build) {
      const entryFiles: string[] = [];

      // Collect TypeScript files during the build
      build.onLoad({filter: /\.tsx?$/}, async (args) => {
        if (!entryFiles.includes(args.path)) {
          entryFiles.push(args.path);
        }
        return undefined; // Let esbuild handle the file normally
      });

      // Generate declarations after build
      build.onEnd(async (result) => {
        if (result.errors.length > 0) {
          return; // Don't generate declarations if there are errors
        }

        // Try to import TypeScript
        let TS: typeof import("typescript");
const immutableSourceFiles = new Map<string, any>();

// -----------------------------------------------------------------------------
// Immutable declaration inputs - TypeScript's own lib files and node_modules
// types - parsed ONCE per process instead of once per createProgram. Every
// build was re-parsing lib.d.ts and the dependency tree from scratch; in
// libuild's own suite that meant 136 fresh programs each paying the full parse
// cost, which dominated the suite's compute. Fixture/source files are never
// cached (they change per build); SourceFile objects are immutable, and every
// program here uses identical compiler options, so sharing is safe.
// -----------------------------------------------------------------------------
        try {
          TS = await projectTypeScript(options.rootDir);
        } catch (error) {
          // TypeScript not available - skip .d.ts generation
          return;
        }

        // Ensure output directory exists
        await FS.mkdir(options.outDir, { recursive: true });
        const checkOnly = options.checkOnly === true;

        // Resolve symlinks in paths to ensure consistency
        // (e.g., /tmp -> /private/tmp on macOS)
        const fs = await import("fs");
        const resolvedRootDir = fs.realpathSync(options.rootDir);
        const resolvedOutDir = fs.realpathSync(options.outDir);

        // Collect all TypeScript files for declaration generation
        // This includes internal modules so their .d.ts files are generated
        // Filter to only files within rootDir to prevent emitting .d.ts to wrong locations
        // onLoad sees only the files no earlier plugin claimed - a plugin that
        // returns contents (the litest strip) hides its files from every onLoad
        // after it, and a source file using import.meta.litest shipped with no
        // declaration that way. The metafile lists every input regardless.
        const absWorkingDir = build.initialOptions.absWorkingDir ?? process.cwd();
        const inputs = Object.keys(result.metafile?.inputs ?? {}).map((input) => Path.resolve(absWorkingDir, input));
        const tsFiles = [...new Set([...entryFiles, ...inputs])]
          .filter(file => (file.endsWith('.ts') || file.endsWith('.tsx')) && !file.endsWith('.d.ts'))
          .filter(file => !/[\\/]node_modules[\\/]/.test(file))
          .map(f => fs.realpathSync(f))
          .filter(f => isInside(resolvedRootDir, f));

        if (tsFiles.length === 0) {
          return;
        }

        const resolvedTsFiles = tsFiles;

        try {
          // Start from the project's own tsconfig, so the program judges the
          // project the way `tsc -p .` does - its lib, types, module settings,
          // allowImportingTsExtensions, paths - and override only what emitting
          // declarations into the flat layout needs. Without it, a project
          // clean under tsc drew a wall of false errors here.
          const project = projectConfig(TS, resolvedRootDir);
          const compilerOptions: TS.CompilerOptions = {
            ...project.options,
            declaration: true,
            emitDeclarationOnly: true,
            noEmit: false,
            noEmitOnError: false,
            outDir: resolvedOutDir,
            rootDir: resolvedRootDir,
            declarationDir: undefined,
            composite: false,
            incremental: false,
            tsBuildInfoFile: undefined,
            skipLibCheck: true,
          };
          compilerOptions.esModuleInterop ??= true;
          compilerOptions.target ??= TS.ScriptTarget.ES2020;
          compilerOptions.module ??= TS.ModuleKind.ESNext;
          compilerOptions.moduleResolution ??= TS.ModuleResolutionKind.Bundler;

          // .tsx entries need a jsx setting to parse; preserve needs no
          // runtime resolution.
          if (tsFiles.some(f => f.endsWith('.tsx'))) {
            compilerOptions.jsx ??= TS.JsxEmit.Preserve;
          }

          // Between builds the type-check is cached (see declarationCache):
          // TypeScript's incremental build info, and the declarations it
          // wrote, so a rebuild checks and emits only what changed.
          const cache = declarationCache(TS, resolvedRootDir, resolvedOutDir, checkOnly);
          if (cache) {
            // An option set to undefined is saved in the build info as a
            // path ("declarationDir": "../..") and read back as a change, so
            // every build re-emitted everything. Unset means absent.
            for (const key of Object.keys(compilerOptions)) {
              if (compilerOptions[key] === undefined) delete compilerOptions[key];
            }
            compilerOptions.incremental = true;
            compilerOptions.tsBuildInfoFile = cache.buildInfo;
            compilerOptions.outDir = cache.outDir;
          }

          // Create program with explicit config to avoid tsconfig.json
          // interference, on a host that reuses parsed immutable inputs.
          const host = cache ? TS.createIncrementalCompilerHost(compilerOptions) : TS.createCompilerHost(compilerOptions);
          const realGetSourceFile = host.getSourceFile.bind(host);
          host.getSourceFile = (fileName: string, languageVersion: any, ...rest: any[]) => {
            const immutable = /[\\/]node_modules[\\/]/.test(fileName) ||
              /[\\/]typescript[\\/]lib[\\/]/.test(fileName);
            if (!immutable) return realGetSourceFile(fileName, languageVersion, ...rest);
            // A parse depends on the compiler and the language settings, which
            // now differ by project, so both are part of the key.
            const key = `${TS.version}\0${JSON.stringify(languageVersion)}\0${fileName}`;
            let cached = immutableSourceFiles.get(key);
            if (!cached) {
              cached = realGetSourceFile(fileName, languageVersion, ...rest);
              if (cached) immutableSourceFiles.set(key, cached);
            }
            return cached;
          };
          // import.meta.litest is legal in any source file, so the program is
          // told its type by libuild's own ambient declaration. It emits
          // nothing: a .d.ts root produces no output.
          const litestTypes = litestDeclarationPath();
          const rootFiles = [...new Set([...resolvedTsFiles, ...project.files, ...(litestTypes ? [litestTypes] : [])])];
          // A diagnostics builder, not an emitting one: it says which files
          // changed since the last build and keeps their diagnostics, while
          // the declarations are emitted below for the bundle's files alone.
          // (An emitting builder emits every file of the program, the tests
          // and scripts too, checking each to do it.)
          const builder = cache
            ? TS.createSemanticDiagnosticsBuilderProgram(rootFiles, compilerOptions, host, TS.readBuilderProgram(compilerOptions, host))
            : null;
          const program = builder ? builder.getProgram() : TS.createProgram(rootFiles, compilerOptions, host);
          const inRoot = (sf: TS.SourceFile) => isInside(resolvedRootDir, fs.realpathSync(sf.fileName));
          // The files changed since the last build, or whose types did:
          // checked now, and their declarations written again. Files outside
          // the source directory are passed over unchecked, since their
          // errors are not the build's to report.
          const affected = new Set<string>();
          let everything = !builder;
          if (builder) {
            for (;;) {
              const next = builder.getSemanticDiagnosticsOfNextAffectedFile(undefined, (sf) => !inRoot(sf));
              if (!next) break;
              if (next.affected === program || !("fileName" in next.affected)) everything = true;
              else affected.add(Path.resolve(fs.realpathSync(next.affected.fileName)));
            }
          }
          // The builder answers from the build info for files that have not
          // changed; the plain program checks them.
          const diagnosticsOf = (sf: TS.SourceFile) => builder
            ? [...builder.getSyntacticDiagnostics(sf), ...builder.getSemanticDiagnostics(sf)]
            : [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)];

          // tsc writes declarations despite type errors, and so does this; but
          // an error here is otherwise invisible, since nothing type-checks
          // the project in a build. Say so, naming the file and the error.
          // Only files under the source directory: tests and scripts are in the
          // program so it sees what tsc sees, and their own errors are not the
          // build's to report. Per file, so program-wide diagnostics - a test
          // lying outside rootDir - are not reported either.
          const typeErrors = program.getSourceFiles()
            .filter(inRoot)
            .flatMap(diagnosticsOf)
            .filter((d) => d.category === TS.DiagnosticCategory.Error)
            // TS6059, a file outside rootDir, comes from the rootDir set here
            // (bin/ importing src/), not from anything the project wrote.
            .filter((d) => d.code !== 6059);
          if (typeErrors.length > 0) {
            const text = TS.formatDiagnosticsWithColorAndContext(typeErrors, {
              getCanonicalFileName: path => path,
              getCurrentDirectory: () => process.cwd(),
              getNewLine: () => '\n'
            });
            result.warnings.push({
              id: "typescript-type-errors",
              pluginName: "dts",
              text: checkOnly
                ? `TypeScript reported ${typeErrors.length} error(s):\n${text}`
                : `TypeScript reported ${typeErrors.length} error(s) while generating declarations (declarations were still written):\n${text}`,
              location: null,
              notes: [],
              detail: undefined
            });
          }

          // The output directory the program writes to: the cache's when
          // there is one, from which the bundle's declarations are copied.
          const emitDir = cache && !checkOnly ? cache.outDir : resolvedOutDir;
          // Custom writeFile to prevent emitting .d.ts files outside outDir
          // This can happen when files import from outside rootDir (e.g., bin importing from src)
          const writeFile: TS.WriteFileCallback = (fileName, data, writeByteOrderMark) => {
            // Only write files that would go into the outDir
            if (!isInside(emitDir, fileName)) {
              return; // Skip files outside outDir
            }
            TS.sys.writeFile(fileName, data, writeByteOrderMark);
          };

          // Declarations for the bundle's files only; the rest of the program
          // is there to be seen, not emitted. With a cache, only those that
          // changed (or that the cache lacks) are emitted, into the cache,
          // and every one is copied from there.
          const emitDiagnostics: TS.Diagnostic[] = [];
          if (!checkOnly) {
            for (const file of resolvedTsFiles) {
              const sourceFile = program.getSourceFile(file);
              if (!sourceFile) continue;
              const stale = everything || affected.has(Path.resolve(file)) ||
                (cache !== null && !fs.existsSync(declarationPath(file, resolvedRootDir, cache.outDir)));
              if (stale) emitDiagnostics.push(...program.emit(sourceFile, writeFile).diagnostics);
              if (cache) await copyDeclaration(file, resolvedRootDir, cache.outDir, resolvedOutDir);
            }
          }
          // emitBuildInfo is on every builder TypeScript has shipped since
          // incremental builds came in (3.4), but it is not in the typings.
          if (builder && cache) (builder as any).emitBuildInfo?.((fileName: string, data: string) => TS.sys.writeFile(fileName, data));

          if (emitDiagnostics.length > 0) {
            const diagnostics = TS.formatDiagnosticsWithColorAndContext(emitDiagnostics, {
              getCanonicalFileName: path => path,
              getCurrentDirectory: () => process.cwd(),
              getNewLine: () => '\n'
            });

            result.errors.push({
              id: "typescript-declarations",
              pluginName: "dts",
              text: `TypeScript declaration generation failed:\n${diagnostics}`,
              location: null,
              notes: [],
              detail: undefined
            });
          }
        } catch (error: any) {
          result.errors.push({
            id: "typescript-plugin-error",
            pluginName: "dts",
            text: `TypeScript plugin error: ${error.message}`,
            location: null,
            notes: [],
            detail: undefined
          });
        }

        if (checkOnly) return;

        // Add triple-slash references to JS files for Deno compatibility
        await addTripleSlashReferences(resolvedTsFiles, resolvedOutDir, resolvedRootDir);

        // Add triple-slash references to ambient .d.ts files in generated .d.ts files
        await addAmbientReferences(resolvedTsFiles, resolvedOutDir, resolvedRootDir);
      });
    }
  };
}

/**
 * Where a project keeps libuild's type-check between builds, or null when it
 * keeps none: under the project's own node_modules/.cache, the usual place
 * for a tool's cache, and only a real node_modules directory of the project's
 * own - a symlinked one is shared (libuild's suite links fixtures to its own),
 * and a cache there would collect an entry per temporary directory, forever.
 *
 * One entry per source directory, output directory and mode, so a project's
 * cache stays the size of the project. TypeScript reads its version and the
 * compiler options from the build info and starts over when they change.
 */
function declarationCache(TS: typeof import("typescript"), rootDir: string, outDir: string, checkOnly: boolean): {buildInfo: string; outDir: string} | null {
  if (process.env.LIBUILD_NO_CACHE) return null;
  for (const projectDir of [rootDir, Path.dirname(rootDir)]) {
    const modules = Path.join(projectDir, "node_modules");
    let stat: fsSync.Stats;
    try {
      stat = fsSync.lstatSync(modules);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) return null;
    const key = Crypto.createHash("sha256")
      .update(`${TS.version}\0${rootDir}\0${outDir}\0${checkOnly}`)
      .digest("hex").slice(0, 16);
    const dir = Path.join(modules, ".cache", "libuild", "dts", key);
    fsSync.mkdirSync(dir, {recursive: true});
    return {buildInfo: Path.join(dir, "build.tsbuildinfo"), outDir: Path.join(dir, "out")};
  }
  return null;
}

/**
 * Copy one source file's declaration (and its map) from the cache to the
 * output directory. A map's sources are relative to where it lies, so they
 * are rewritten for the place it is copied to. False when the cache has no
 * declaration for the file.
 */
function declarationPath(source: string, rootDir: string, outDir: string): string {
  const relative = Path.relative(rootDir, source);
  const ext = Path.extname(relative);
  const dtsExt = ext === ".mts" ? ".d.mts" : ext === ".cts" ? ".d.cts" : ".d.ts";
  return Path.join(outDir, relative.slice(0, relative.length - ext.length) + dtsExt);
}

async function copyDeclaration(source: string, rootDir: string, cacheDir: string, outDir: string): Promise<boolean> {
  const from = declarationPath(source, rootDir, cacheDir);
  const to = declarationPath(source, rootDir, outDir);
  let text: string;
  try {
    text = await FS.readFile(from, "utf-8");
  } catch {
    return false;
  }
  await FS.mkdir(Path.dirname(to), {recursive: true});
  await FS.writeFile(to, text);
  const map = await FS.readFile(`${from}.map`, "utf-8").catch(() => null);
  if (map !== null) {
    const parsed = JSON.parse(map);
    parsed.sources = (parsed.sources ?? []).map((src: string) =>
      Path.relative(Path.dirname(to), Path.resolve(Path.dirname(from), src)).split(Path.sep).join("/"));
    await FS.writeFile(`${to}.map`, JSON.stringify(parsed));
  }
  return true;
}

async function addTripleSlashReferences(tsFiles: string[], outDir: string, rootDir: string) {
  for (const tsFile of tsFiles) {
    // Get relative path from rootDir to preserve directory structure
    const relativePath = Path.relative(rootDir, tsFile);
    const relativeDir = Path.dirname(relativePath);
    const baseName = Path.basename(tsFile, Path.extname(tsFile));

    // Build paths preserving subdirectory structure
    const outputSubDir = relativeDir === '.' ? outDir : Path.join(outDir, relativeDir);
    const jsPath = Path.join(outputSubDir, `${baseName}.js`);
    const dtsPath = Path.join(outputSubDir, `${baseName}.d.ts`);

    // Only add reference if both files exist
    const [jsExists, dtsExists] = await Promise.all([
      FS.access(jsPath).then(() => true).catch(() => false),
      FS.access(dtsPath).then(() => true).catch(() => false)
    ]);

    if (!jsExists || !dtsExists) continue;

    const content = await FS.readFile(jsPath, "utf-8");
    const referenceComment = `/// <reference types="./${baseName}.d.ts" />`;

    let modifiedContent: string;
    // Check if file starts with shebang
    if (content.startsWith("#!")) {
      const firstNewline = content.indexOf("\n");
      if (firstNewline !== -1) {
        modifiedContent = content.slice(0, firstNewline + 1) +
                         `${referenceComment}\n` +
                         content.slice(firstNewline + 1);
      } else {
        modifiedContent = content + `\n${referenceComment}`;
      }
    } else {
      modifiedContent = `${referenceComment}\n${content}`;
    }

    // Write the modified content
    await FS.writeFile(jsPath, modifiedContent);
    await shiftSourceMap(jsPath, addedLines(content, modifiedContent));
  }
}

async function addAmbientReferences(tsFiles: string[], outDir: string, rootDir: string) {
  // Find all ambient .d.ts files in the source directory
  // rootDir is already pointing to the src/ directory
  let ambientFiles: string[] = [];

  try {
    const files = await FS.readdir(rootDir);
    ambientFiles = files.filter(f => f.endsWith('.d.ts'));
  } catch {
    // Directory doesn't exist or can't be read
    return;
  }

  if (ambientFiles.length === 0) return;

  // Add references to each generated .d.ts file
  for (const tsFile of tsFiles) {
    // Get relative path from rootDir to preserve directory structure
    const relativePath = Path.relative(rootDir, tsFile);
    const relativeDir = Path.dirname(relativePath);
    const baseName = Path.basename(tsFile, Path.extname(tsFile));

    // Build paths preserving subdirectory structure
    const outputSubDir = relativeDir === '.' ? outDir : Path.join(outDir, relativeDir);
    const dtsPath = Path.join(outputSubDir, `${baseName}.d.ts`);

    const dtsExists = await FS.access(dtsPath).then(() => true).catch(() => false);
    if (!dtsExists) continue;

    const content = await FS.readFile(dtsPath, "utf-8");

    // Calculate relative path from this .d.ts file back to the ambient files in root
    const relativeToRoot = relativeDir === '.' ? './' : '../'.repeat(relativeDir.split(Path.sep).length);

    // Generate triple-slash reference directives for each ambient file
    const references = ambientFiles
      .map(ambientFile => `/// <reference path="${relativeToRoot}${ambientFile}" />`)
      .join('\n');

    // Prepend references to the generated .d.ts file
    const modifiedContent = `${references}\n${content}`;
    await FS.writeFile(dtsPath, modifiedContent);
  }
}


