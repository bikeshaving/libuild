import * as FS from "fs/promises";
import * as Path from "path";
import {spawn} from "child_process";

// All builds go through this wrapper so a dead esbuild service recovers instead
// of cascading into every later build (see internal/esbuild.ts).
import { build as esbuildBuild } from "./esbuild.ts";
import {shiftSourceMap, addedLines, rootSourcesInDist} from "./sourcemap.ts";
import {checkBuiltImports} from "./linkcheck.ts";
import { formatMessages } from "esbuild";
import {umdPlugin} from "../plugins/umd.js";
import {externalEntrypointsPlugin} from "../plugins/external.js";
import {litestStripPlugin} from "../plugins/litest.js";
import {dtsPlugin, typeScriptAvailable} from "../plugins/dts.js";
import {assetImportsPlugin, type AssetRecord} from "../plugins/assets.ts";
import {bunShebangFlags, unsafeFlag} from "./shebang.ts";
import {isApplication, shrinkwrapFor} from "./shrinkwrap.ts";

// Generate runtime detection banner for bin entries
function generateRuntimeBanner(pkg: PackageJSON): string {
  const prefersBun = pkg.engines?.bun !== undefined;

  if (prefersBun) {
    // Allow bun for direct execution if engines.bun is specified
    return '\':\' //; exec "$({ [ "${npm_config_user_agent#bun/}" != "$npm_config_user_agent" ] || true; } && command -v bun || command -v node)" "$0" "$@"';
  } else {
    // Only use bun when explicitly bun run is used
    return '\':\' //; exec "$([ "${npm_config_user_agent#bun/}" != "$npm_config_user_agent" ] && command -v bun || command -v node)" "$0" "$@"';
  }
}

// A bin whose source shebang names Bun runs under Bun. Without Bun, it runs
// under node only when the package says node works (engines.node): code
// written for Bun otherwise fails there with an import error nobody can act
// on. Its flags (--smol) are Bun's and are not passed to node. With neither,
// it says what it needs.
function generateBunBanner(name: string, flags: string[], nodeFallback = false): string {
  const run = ["exec", "bun", ...flags, '"$0"', '"$@"'].join(" ");
  if (nodeFallback) {
    return `':' //; command -v bun >/dev/null 2>&1 && ${run}; command -v node >/dev/null 2>&1 && exec node "$0" "$@"; echo "${name} needs Bun (https://bun.sh) or Node.js to run" >&2; exit 1`;
  }
  return `':' //; command -v bun >/dev/null 2>&1 || { echo "${name} needs Bun to run: https://bun.sh" >&2; exit 1; }; ${run}`;
}

// Handle shebang replacement and banner injection for JavaScript executables
async function processJavaScriptExecutable(filePath: string, runtimeBanner: string, nodeFallback = false): Promise<void> {
  try {
    const contents = await FS.readFile(filePath, 'utf8');
    const lines = contents.split('\n');
    let modified = false;
    
    if (lines[0]?.startsWith('#!')) {
      const existingShebang = lines[0];
      
      // Warn about non-JavaScript shebangs on .js/.ts files
      if (existingShebang.includes('python') || 
          existingShebang.includes('bash') || 
          (!existingShebang.includes('node') && 
           !existingShebang.includes('bun') && 
           !existingShebang.includes('sh'))) {
        console.warn(`⚠️  WARNING: ${filePath} has non-JavaScript shebang but is a JS file. Adding dual runtime support.`);
      }
      
      const bunFlags = bunShebangFlags(existingShebang);
      if (bunFlags !== null) {
        const unsafe = unsafeFlag(bunFlags);
        if (unsafe !== null) {
          throw new Error(`the shebang's "${unsafe}" is not a flag libuild will copy into the launcher`);
        }
        const name = Path.basename(filePath, Path.extname(filePath)).replace(/[^A-Za-z0-9._-]/g, "");
        runtimeBanner = generateBunBanner(name, bunFlags, nodeFallback);
      }

      // Replace any shebang with shell, which picks the runtime
      lines[0] = '#!/usr/bin/env sh';
      lines.splice(1, 0, runtimeBanner);
      modified = true;
    } else {
      // No shebang - add shell + dual runtime
      lines.unshift('#!/usr/bin/env sh', runtimeBanner);
      modified = true;
    }
    
    if (modified) {
      const updated = lines.join('\n');
      await FS.writeFile(filePath, updated);
      await shiftSourceMap(filePath, addedLines(contents, updated));
    }
  } catch (error: any) {
    console.warn(`⚠️  WARNING: Could not process executable ${filePath}: ${error.message}`);
  }
}

interface PackageJSON {
  name: string;
  version: string;
  private?: boolean;
  main?: string;
  module?: string;
  types?: string;
  exports?: any;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  [key: string]: any;
}

interface BuildOptions {
  formats: {
    esm: boolean;
    cjs: boolean;
    umd: boolean;
  };
}

/**
 * The single statement of libuild's ESM-only policy, shared by build and test
 * (issue #21). Source entrypoints are ES modules; `.mjs`/`.cjs`/`.mts`/`.cts`
 * entrypoints are not supported and CommonJS exists ONLY as the `main`-field
 * fallback artifact the build emits. A package that explicitly declares
 * `"type": "commonjs"` is refused everywhere with this message - partial
 * support (it happened to run on node/bun and broke on browsers) is still
 * support, and worse, unreliable support. Packages with no `type` field are
 * fine: nothing was declared, and every tool involved classifies files by
 * their own syntax.
 */
export function packageTypeRefusalMessage(): string {
  return (
    `this package declares "type": "commonjs", which libuild does not support - libuild is ESM-only ` +
    `(CJS is produced only as the build's main-field fallback).\n` +
    `Fix: set "type": "module" in package.json.`
  );
}

// A src/<name>.worker.ts is built to dist/<name>.worker.js and left out of
// exports: it is loaded by file path, through new URL(..., import.meta.url),
// never through the exports map, so there is nothing to export. ESM only - a
// worker is started with {type: "module"}, so the CJS build would never load.
function isWorkerEntry(name: string): boolean {
  return name.endsWith(".worker");
}

function isValidEntrypoint(filename: string): boolean {
  if (!filename.endsWith(".ts") && !filename.endsWith(".tsx") && !filename.endsWith(".js")) return false;
  if (filename.endsWith(".d.ts")) return false; // Ignore TypeScript declaration files
  if (filename.startsWith("_")) return false;
  if (filename.startsWith(".")) return false;
  
  // Auto-ignore common test file patterns
  if (filename.includes(".test.")) return false; // Jest/Vitest standard
  if (filename.includes(".spec.")) return false; // Jasmine/Angular standard
  
  return true;
}

async function findEntrypoints(srcDir: string): Promise<string[]> {
  const files = await FS.readdir(srcDir, {withFileTypes: true});
  return files
    .filter(dirent => {
      if (dirent.isDirectory()) {
        // Auto-ignore common test directories
        if (dirent.name === "__tests__" || dirent.name === "test") return false;
        return false; // Only process files, not directories
      }
      return isValidEntrypoint(dirent.name);
    })
    .map(dirent => Path.basename(dirent.name, Path.extname(dirent.name)))
    // Dedupe basenames (e.g. x.ts + x.tsx); entry resolution picks by extension order
    .filter((name, i, names) => names.indexOf(name) === i)
    .sort();
}

async function findBinEntrypoints(binDir: string): Promise<string[]> {
  try {
    const files = await FS.readdir(binDir, {withFileTypes: true});
    return files
      .filter(dirent => {
        if (dirent.isDirectory()) {
          return false; // Only process files, not directories
        }
        return isValidEntrypoint(dirent.name);
      })
      .map(dirent => Path.basename(dirent.name, Path.extname(dirent.name)))
      .sort();
  } catch (error: any) {
    // If bin directory doesn't exist, return empty array
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

function normalizeExports(exports: any): any {
  if (typeof exports === "string") {
    return {".": exports};
  }
  if (
    exports &&
    typeof exports === "object" &&
    !Array.isArray(exports) &&
    Object.keys(exports).length > 0 &&
    !Object.keys(exports).some((key) => key.startsWith("."))
  ) {
    return {".": exports};
  }
  return exports;
}

function detectMainEntry(pkg: PackageJSON, entries: string[]): string | undefined {
  // Helper function to extract entry name from path
  function extractEntryFromPath(path: string): string | undefined {
    const match = path.match(/\.\/src\/([^.]+)/);
    return match ? match[1] : undefined;
  }

  // 1. Check exports["."] first (most specific)
  if (pkg.exports && pkg.exports["."]) {
    const dotExport = pkg.exports["."];
    let importPath: string | undefined;

    if (typeof dotExport === "string") {
      importPath = dotExport;
    } else if (typeof dotExport === "object" && dotExport.import) {
      importPath = dotExport.import;
    }

    if (importPath) {
      const entry = extractEntryFromPath(importPath);
      if (entry && entries.includes(entry)) {
        return entry;
      }
    }
  }

  // 2. Check main field
  if (pkg.main && typeof pkg.main === "string") {
    const mainBase = Path.basename(pkg.main, Path.extname(pkg.main));
    if (entries.includes(mainBase)) {
      return mainBase;
    }
  }

  // 3. Check module field
  if (pkg.module && typeof pkg.module === "string") {
    const moduleBase = Path.basename(pkg.module, Path.extname(pkg.module));
    if (entries.includes(moduleBase)) {
      return moduleBase;
    }
  }

  // 4. If there's an index entry, that's the main
  if (entries.includes("index")) {
    return "index";
  }

  // 5. If there's only one entry, that's the main
  if (entries.length === 1) {
    return entries[0];
  }

  // 6. Try to use the package name
  const pkgNameParts = pkg.name.split("/");
  const pkgName = pkgNameParts[pkgNameParts.length - 1];
  if (!pkgName) {
    throw new Error(`Invalid package name: ${pkg.name}`);
  }
  if (entries.includes(pkgName)) {
    return pkgName;
  }

  // 7. Nothing declared and nothing inferable: NO main entry, and therefore
  // no "." export. Guessing (the old behavior: first entry alphabetically)
  // invented a root API the author never designed - for a CLI-plus-subpaths
  // package like libuild itself, "." would have silently become the cli
  // module. A package with no declared main is a package with no root import.
  return undefined;
}

function checkIfExportIsStale(exportKey: string, exportValue: any, entries: string[]): boolean {
  // System exports like package.json are never stale
  if (exportKey === "./package.json" || typeof exportValue === "string" && (exportValue === "./package.json" || exportValue.endsWith("/package.json"))) {
    return false;
  }

  // Extract entry name from export value first (most reliable), then key
  let entryName: string | undefined;
  let hasInvalidPath = false;

  // Try to extract from value first (most reliable)
  if (typeof exportValue === "string") {
    // Check for nested paths first (these are always invalid)
    if (exportValue.match(/\.\/src\/.*\/.*\.(ts|js)$/)) {
      hasInvalidPath = true;
    } else {
      const match = exportValue.match(/\.\/src\/([^/]+)\.(ts|js)$/);
      if (match) {
        const filename = match[1] + "." + match[2];
        // Check if this would be an invalid entrypoint (invalid entrypoints should throw errors, not be treated as stale)
        if (!isValidEntrypoint(filename)) {
          hasInvalidPath = true;
        } else {
          entryName = match[1];
        }
      } else if (exportValue.startsWith("./") && !exportValue.includes("package.json")) {
        // Path doesn't point to src/ - this is invalid and should be validated
        hasInvalidPath = true;
      }
    }
  } else if (typeof exportValue === "object" && exportValue !== null) {
    // Try import field first, then require
    const importPath = exportValue.import || exportValue.require;
    if (typeof importPath === "string") {
      // Check for nested paths first (these are always invalid)
      if (importPath.match(/\.\/src\/.*\/.*\.(ts|js|cjs)$/)) {
        hasInvalidPath = true;
      } else {
        const match = importPath.match(/\.\/src\/([^/]+)\.(ts|js|cjs)$/);
        if (match) {
          const filename = match[1] + "." + match[2].replace('cjs', 'js'); // normalize cjs to js for validation
          if (!isValidEntrypoint(filename)) {
            hasInvalidPath = true;
          } else {
            entryName = match[1];
          }
        } else if (importPath.startsWith("./") && !importPath.includes("package.json")) {
          // Path doesn't point to src/ - this is invalid and should be validated
          hasInvalidPath = true;
        }
      }
    }
  }

  // If no entry name from value, try to extract from key (e.g., "./utils" -> "utils", "./utils.js" -> "utils")
  if (!entryName && !hasInvalidPath && exportKey.startsWith("./") && exportKey !== ".") {
    const keyName = exportKey.slice(2).replace(/\.js$/, "");
    if (keyName && !keyName.includes("/")) {
      entryName = keyName;
    }
  }

  // If we found an invalid path, don't treat as stale - let the validation logic handle it
  if (hasInvalidPath) {
    return false;
  }

  // Check if the entry still exists
  return entryName ? !entries.includes(entryName) : false;
}

/**
 * The top-level src entries that package.json's bin field names: programs
 * that happen to live in src/ rather than bin/. ("cli" for "./dist/cli.js",
 * "src/cli.ts" or "cli.js"; nothing for "bin/tool.js".)
 */
export function binSrcEntries(bin: unknown): string[] {
  const paths = typeof bin === "string" ? [bin] : bin && typeof bin === "object" ? Object.values(bin) : [];
  const names = new Set<string>();
  for (const path of paths) {
    if (typeof path !== "string") continue;
    const built = transformBinPaths(path);
    const match = typeof built === "string" ? built.match(/^([^/]+)\.js$/) : null;
    if (match) names.add(match[1]);
  }
  return [...names];
}

async function generateExports(entries: string[], mainEntry: string | undefined, options: BuildOptions, existingExports: any = {}, distDir?: string, programs: string[] = []): Promise<{exports: any, staleExports: string[]}> {
  const exports: any = {};
  const staleExports: string[] = [];

  async function createExportEntry(entry: string) {
    // Regular src entries get both ESM and CJS (if enabled)
    const exportEntry: any = {};

    // Only include types if .d.ts file exists (flat layout: dist root)
    if (distDir) {
      const dtsPath = Path.join(distDir, `${entry}.d.ts`);
      const exists = await fileExists(dtsPath);
      if (exists) {
        exportEntry.types = `./src/${entry}.d.ts`;
      }
    }

    exportEntry.import = `./src/${entry}.js`;

    if (options.formats.cjs) {
      exportEntry.require = `./src/${entry}.cjs`;
    }
    return exportEntry;
  }

  // Fabricated types conditions mirror the fileExists guard in
  // createExportEntry: only point at a .d.ts that was actually emitted
  // (UMD and JS-only entries have none)
  async function typesFor(entry: string): Promise<string | undefined> {
    if (distDir && await fileExists(Path.join(distDir, `${entry}.d.ts`))) {
      return `./src/${entry}.d.ts`;
    }
    return undefined;
  }

  // Merge fabricated conditions into a user-authored export object without
  // disturbing the author's relative order - condition order is
  // spec-significant (Node matches top to bottom, first wins), so a custom
  // condition the author placed before import/require (browser, node,
  // development, ...) must stay before it. Fabricated keys slot in around
  // the author's: types first, default last, everything else appended
  // after the author's conditions (before default).
  function mergeConditions(existing: any, fills: Record<string, string | undefined>) {
    const merged: any = {};
    if (fills.types !== undefined && existing.types === undefined) {
      merged.types = fills.types;
    }
    for (const [key, value] of Object.entries(existing)) {
      if (key === "default") continue;
      merged[key] = value;
    }
    for (const [key, value] of Object.entries(fills)) {
      if (value !== undefined && merged[key] === undefined) {
        merged[key] = value;
      }
    }
    if (existing.default !== undefined) {
      merged.default = existing.default;
    }
    return merged;
  }

  async function expandExistingExport(existing: any, entryFromPath?: string) {
    if (typeof existing === "string") {
      // Special case for system exports (package.json, etc.)
      if (existing === "./package.json" || existing.endsWith("/package.json")) {
        return existing;
      }

      // Special case for ambient .d.ts files - they're just copied, not built.
      // Accepted forms: ./x.d.ts, ./dist/x.d.ts (flat layout) and the legacy
      // ./src/x.d.ts, ./dist/src/x.d.ts (round-trips from older saves)
      if (existing.endsWith('.d.ts') && (existing.match(/^\.\/(?:dist\/)?(?:src\/)?[^/]+\.d\.ts$/))) {
        return existing;
      }

      // Extract entry name and validate it's a valid entrypoint
      const match = existing.match(/\.\/src\/([^/]+\.(?:ts|js))$/);
      if (match) {
        const filename = match[1];
        if (!isValidEntrypoint(filename)) {
          throw new Error(`Export path '${existing}' references '${filename}' which is not a valid entrypoint. Valid entrypoints cannot start with '_' or '.' and must be .ts/.js files in src/.`);
        }
        const entry = Path.basename(filename, Path.extname(filename));

        // Convert string export to conditional export
        const expanded: any = {};
        const types = await typesFor(entry);
        if (types) expanded.types = types;
        expanded.import = existing;
        if (options.formats.cjs) {
          expanded.require = `./src/${entry}.cjs`;
        }
        return expanded;
      }

      // If we have entryFromPath, use it (this is for auto-discovered entries)
      if (entryFromPath) {
        const expanded: any = {};
        const types = await typesFor(entryFromPath);
        if (types) expanded.types = types;
        expanded.import = existing;
        if (options.formats.cjs) {
          expanded.require = `./src/${entryFromPath}.cjs`;
        }
        return expanded;
      }

      throw new Error(`Export path '${existing}' must point to a valid entrypoint in src/ (e.g., './src/utils.js'). Nested directories and internal files (starting with '_' or '.') are not allowed.`);
    } else if (typeof existing === "object" && existing !== null) {
      // Existing object - expand if needed
      if (options.formats.cjs && !existing.require && existing.import) {
        // Validate the import path
        const match = existing.import?.match(/\.\/src\/([^/]+\.(?:ts|js))$/);
        if (match) {
          const filename = match[1];
          if (!isValidEntrypoint(filename)) {
            throw new Error(`Export import path '${existing.import}' references '${filename}' which is not a valid entrypoint. Valid entrypoints cannot start with '_' or '.' and must be .ts/.js files in src/.`);
          }
          const entry = Path.basename(filename, Path.extname(filename));

          return mergeConditions(existing, {
            types: await typesFor(entry),
            require: `./src/${entry}.cjs`,
          });
        }

        // If we have entryFromPath, use it
        if (entryFromPath) {
          return mergeConditions(existing, {
            types: await typesFor(entryFromPath),
            require: `./src/${entryFromPath}.cjs`,
          });
        }

        throw new Error(`Export import path '${existing.import}' must point to a valid entrypoint in src/ (e.g., './src/utils.js'). Nested directories and internal files are not allowed.`);
      }
      // Fill in any missing conditions from the entry (#7: a types-only "."
      // export must still get its import - and require when CJS is enabled -
      // or bundlers can't resolve the package at all)
      if (entryFromPath) {
        const fills: Record<string, string | undefined> = {
          types: await typesFor(entryFromPath),
          import: `./src/${entryFromPath}.js`,
        };
        if (options.formats.cjs) {
          fills.require = `./src/${entryFromPath}.cjs`;
        }
        return mergeConditions(existing, fills);
      }
      // No entry to fill from (e.g. a UMD-only subpath like
      // {"require": "./dist/umd.js"}) - pass through untouched rather than
      // fabricating a types path to a .d.ts that doesn't exist
      return existing;
    }
    return existing;
  }

  // Programs: everything in bin/, and a src entry the bin field names -
  // unless that entry is also the package's main module.
  const isProgram = (entry: string): boolean =>
    entry.startsWith("bin/") || (programs.includes(entry) && entry !== mainEntry);
  const binExportKeys = new Set(
    entries.filter(isProgram).flatMap((entry) => [`./${entry}`, `./${entry}.js`])
  );

  // First, expand all existing exports and detect stale ones
  // The expandExistingExport function will handle validation
  for (const [key, value] of Object.entries(existingExports)) {
    // A bin is a program to run, not a module to import, so it has no
    // export - in bin/ or in src/. Earlier versions gave it one, and --save
    // wrote that into the root manifest; it is dropped here rather than
    // carried forward.
    if (binExportKeys.has(key)) continue;
    // Check if this export points to a valid entry
    const isStale = checkIfExportIsStale(key, value, entries);
    if (isStale) {
      staleExports.push(key);
    } else {
      exports[key] = await expandExistingExport(value);
    }
  }

  // Handle main export - respect existing "." export or create new one
  // Only create "." export if we have a mainEntry (skip for bin-only packages)
  if (mainEntry) {
    if (!exports["."]) {
      exports["."] = await createExportEntry(mainEntry);
    } else {
      exports["."] = await expandExistingExport(exports["."], mainEntry);
    }
  }

  // All entries (including duplicating main for clarity)
  for (const entry of entries) {
    if (entry === "umd") continue; // UMD is special
    if (isWorkerEntry(entry)) continue;
    if (isProgram(entry)) continue; // run, never imported

    const key = `./${entry}`;

    // Only add if not already specified by user
    if (!exports[key]) {
      exports[key] = await createExportEntry(entry);
    } else {
      exports[key] = await expandExistingExport(exports[key], entry);
    }

    // Legacy .js extension support (only if not user-specified)
    if (!exports[`${key}.js`]) {
      exports[`${key}.js`] = exports[key];
    }
  }

  // UMD export (CommonJS only)
  if (options.formats.umd && !exports["./umd"]) {
    exports["./umd"] = {
      require: "./src/umd.js",
    };
    if (!exports["./umd.js"]) {
      exports["./umd.js"] = exports["./umd"];
    }
  }

  // Package.json export
  if (!exports["./package.json"]) {
    exports["./package.json"] = "./package.json";
  }

  return {exports, staleExports};
}

export function transformSrcToDist(value: any): any {
  if (typeof value === "string") {
    // Add ./ prefix to src references
    if (value.startsWith("src/") || value === "src") {
      return "./" + value;
    }
    return value;
  } else if (Array.isArray(value)) {
    return value.map(transformSrcToDist);
  } else if (typeof value === "object" && value !== null) {
    const transformed: any = {};
    for (const [key, val] of Object.entries(value)) {
      transformed[key] = transformSrcToDist(val);
    }
    return transformed;
  }
  return value;
}

async function validateBinPaths(value: any, cwd: string, save: boolean, fieldName: string = "bin"): Promise<void> {
  if (typeof value === "string") {
    await validateSingleBinPath(value, fieldName, cwd, save);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, val] of Object.entries(value)) {
      if (typeof val === "string") {
        await validateSingleBinPath(val, `${fieldName}.${key}`, cwd, save);
      }
    }
  }
}

async function validateSingleBinPath(binPath: string, fieldName: string, cwd: string, save: boolean): Promise<void> {
  // If --save is enabled, don't warn because --save will fix the paths
  if (save) {
    return;
  }
  
  // If this points to a dist/src/ or dist/bin/ path (valid libuild output), check if it actually exists
  if (binPath.startsWith("dist/src/") || binPath.startsWith("./dist/src/") || 
      binPath.startsWith("dist/bin/") || binPath.startsWith("./dist/bin/")) {
    const fullPath = Path.join(cwd, binPath);
    const distExists = await fileExists(fullPath);
    
    if (distExists) {
      // This is a valid built file, no warning needed
      return;
    }
    
    // Extract the corresponding src/ or bin/ path to suggest
    let srcPath: string;

    if (binPath.startsWith("./dist/src/")) {
      srcPath = binPath.replace("./dist/src/", "src/");
    } else if (binPath.startsWith("dist/src/")) {
      srcPath = binPath.replace("dist/src/", "src/");
    } else if (binPath.startsWith("./dist/bin/")) {
      srcPath = binPath.replace("./dist/bin/", "bin/");
    } else if (binPath.startsWith("dist/bin/")) {
      srcPath = binPath.replace("dist/bin/", "bin/");
    } else {
      srcPath = binPath;
    }
      
    // Check if source file exists
    const basePath = srcPath.replace(/\.(js|cjs|mjs)$/, "");
    const tsPath = Path.join(cwd, basePath + ".ts");
    const jsPath = Path.join(cwd, basePath + ".js");
    
    const srcExists = await fileExists(tsPath) || await fileExists(jsPath);
    
    if (!srcExists) {
      console.warn(`⚠️  WARNING: ${fieldName} field points to "${binPath}" but neither the dist file nor corresponding src file exists.
   
   Create "${srcPath}" and run 'libuild build --save' to update paths correctly.`);
      return;
    }
    
    // Source exists but dist doesn't - suggest build
    console.warn(`⚠️  WARNING: ${fieldName} field points to "${binPath}" which doesn't exist yet.
   
   Run 'libuild build' to create the dist files, or use 'libuild build --save' to update the path to "${srcPath}".`);
    return;
  }
  
  // Check other dist/ patterns - in the flat layout, ./dist/<entry>.js is
  // valid libuild output, so accept it when the built file exists
  if (binPath.startsWith("dist/") || binPath.startsWith("./dist/")) {
    if (await fileExists(Path.join(cwd, binPath))) {
      return;
    }
    console.warn(`⚠️  WARNING: ${fieldName} field points to "${binPath}" in dist/ directory.

   libuild expects bin entries to point to src/ files. Consider changing to the corresponding src/ path and using --save.`);
    return;
  }
  
  // Check if path points to a valid file that would exist after building
  const fullPath = Path.join(cwd, binPath);
  const pathExists = await fileExists(fullPath);
  
  // If the exact path exists, no warning needed
  if (pathExists) {
    return;
  }
  
  // For src/ or bin/ paths, check if a corresponding .ts or .js file exists
  if (binPath.startsWith("src/") || binPath.startsWith("./src/") || 
      binPath.startsWith("bin/") || binPath.startsWith("./bin/")) {
    
    // Check if this is a non-top-level src/ file (in a subdirectory)
    let normalizedPath = binPath.startsWith("./") ? binPath.slice(2) : binPath;
    if (normalizedPath.startsWith("src/")) {
      const srcRelativePath = normalizedPath.replace("src/", "");
      if (srcRelativePath.includes("/")) {
        console.warn(`⚠️  WARNING: ${fieldName} field points to "${binPath}" which is in a subdirectory of src/.`);
        console.warn(`   libuild only auto-detects top-level src/ files as entrypoints.`);
        console.warn(`   Consider moving the file to the top-level src/ directory or use the bin/ directory for executables.`);
      }
    }
    
    const basePath = fullPath.replace(/\.(js|cjs|mjs)$/, "");
    const tsPath = basePath + ".ts";
    const jsPath = basePath + ".js";
    
    const tsExists = await fileExists(tsPath);
    const jsExists = await fileExists(jsPath);
    
    // If source file exists (either .ts or .js), this is valid
    if (tsExists || jsExists) {
      return;
    }
  }
  
  // Only warn if the path doesn't point to a valid entrypoint
  console.warn(`⚠️  WARNING: ${fieldName} field points to "${binPath}" which doesn't exist
   
   libuild is ZERO-CONFIG - there is no libuild.config.js file!
   Configuration comes from your package.json fields.
   
   Use 'libuild build --save' to update package.json with correct dist/ paths automatically.`);
}

function transformBinPaths(value: any): any {
  if (typeof value === "string") {
    // Normalize to the flat dist layout (paths are relative to the dist
    // package.json, no ./ prefix per npm conventions):
    //   (./)(dist/)*src/bin/x -> bin/x
    //   (./)(dist/)*src/x     -> x
    //   (./)(dist/)*bin/x     -> bin/x
    //   (./)(dist/)*x         -> x
    //   x.ts, x.tsx           -> x.js
    const match = value.match(/^(?:\.\/)?((?:dist\/)+)?(.*)$/);
    if (match && match[2].length > 0) {
      let rest = match[2];
      if (rest.startsWith("src/bin/")) {
        rest = "bin/" + rest.slice("src/bin/".length);
      } else if (rest.startsWith("src/") && rest.length > "src/".length) {
        rest = rest.slice("src/".length);
      }
      // A bin named by its source ("bin/cli.ts", run directly during
      // development) is built to .js like any other.
      return rest.replace(/\.tsx?$/, ".js");
    }
    return value;
  } else if (typeof value === "object" && value !== null) {
    const transformed: any = {};
    for (const [key, val] of Object.entries(value)) {
      transformed[key] = transformBinPaths(val);
    }
    return transformed;
  }
  return value;
}

// Top-level dist subdirectories holding relocated .d.ts files (#11). The
// declaration shadow tree mirrors src/ subdirectories, which the flat
// *.d.ts files pattern can't match, so callers whitelist each directory.
// bin/ and _chunks/ are already covered by their own patterns.
async function dtsSubdirectories(distDir: string): Promise<string[]> {
  async function containsDts(dir: string): Promise<boolean> {
    const entries = await FS.readdir(dir, {withFileTypes: true});
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (await containsDts(Path.join(dir, entry.name))) return true;
      } else if (entry.name.endsWith(".d.ts")) {
        return true;
      }
    }
    return false;
  }

  const found: string[] = [];
  for (const entry of await FS.readdir(distDir, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "bin" || entry.name === "_chunks" || entry.name === "_assets") continue;
    if (await containsDts(Path.join(distDir, entry.name))) {
      found.push(entry.name);
    }
  }
  return found.sort();
}

function fixExportsForDist(obj: any): any {
  if (typeof obj === "string") {
    // Fix package.json path
    if (obj.includes("dist/") && obj.endsWith("/package.json")) {
      return "./package.json";
    }
    // Relocate paths into the flat dist layout:
    //   (./)(dist/)*src/bin/x -> (./)bin/x
    //   (./)(dist/)*src/x     -> (./)x
    //   (./)(dist/)*bin/x     -> (./)bin/x
    //   (./)(dist/)*x         -> (./)x
    // The original "./" prefix (or its absence) is preserved.
    const match = obj.match(/^(\.\/)?((?:dist\/)+)?(.*)$/);
    if (match) {
      const dotSlash = match[1] ?? "";
      const hadDistPrefix = match[2] !== undefined;
      let rest = match[3];
      let changed = hadDistPrefix;
      if (rest.startsWith("src/bin/")) {
        rest = "bin/" + rest.slice("src/bin/".length);
        changed = true;
      } else if (rest.startsWith("src/") && rest.length > "src/".length) {
        rest = rest.slice("src/".length);
        changed = true;
      }
      // A source export names the file as it is on disk, so a package can
      // run from src/ without a build; what ships is the built module.
      if (changed && /\.[cm]?ts$/.test(rest) && !/\.d\.[cm]?ts$/.test(rest)) {
        rest = rest.replace(/ts$/, "js");
      }
      if (changed && rest.length > 0) {
        return dotSlash + rest;
      }
    }
    return obj;
  } else if (Array.isArray(obj)) {
    return obj.map(fixExportsForDist);
  } else if (typeof obj === "object" && obj !== null) {
    const fixed: any = {};
    for (const [key, val] of Object.entries(obj)) {
      // Handle special cases for package.json fields
      if (key === "files" && Array.isArray(val)) {
        // In the flat layout the built modules live at the dist root, which a
        // files whitelist cannot express as a directory. Drop layout entries;
        // the caller removes the field entirely if nothing author-specified remains.
        // Other entries are copied verbatim into dist, so keep them untransformed.
        fixed[key] = val
          .filter((file: string) => !["dist", "dist/", "src", "src/"].includes(file));
      } else if (key === "bin") {
        // Don't transform bin field - it's already been processed by transformBinPaths
        fixed[key] = val;
      } else {
        fixed[key] = fixExportsForDist(val);
      }
    }
    return fixed;
  }
  return obj;
}

async function setExecutablePermissions(filePath: string): Promise<void> {
  try {
    await FS.chmod(filePath, 0o755);
  } catch (error: any) {
    console.warn(`⚠️  WARNING: Could not set executable permissions for ${filePath}: ${error.message}`);
  }
}

async function makeFilesExecutable(pkg: PackageJSON, cwd: string, allBinEntries: Array<{name: string, source: string}>, runtimeBanner: string): Promise<void> {
  const filesToMakeExecutable: string[] = [];
  const filesToProcessForDualRuntime: string[] = [];
  const distDir = Path.join(cwd, "dist");

  // Files referenced in package.json bin field (from dist/package.json)
  // These paths are relative to dist/, so we need to join with distDir
  if (pkg.bin) {
    if (typeof pkg.bin === 'string') {
      const fullPath = Path.join(distDir, pkg.bin);
      filesToMakeExecutable.push(fullPath);
      // Only process .js files (not .cjs) for dual runtime
      if (pkg.bin.endsWith('.js')) {
        filesToProcessForDualRuntime.push(fullPath);
      }
    } else if (typeof pkg.bin === 'object') {
      for (const binPath of Object.values(pkg.bin)) {
        if (typeof binPath === 'string') {
          const fullPath = Path.join(distDir, binPath);
          filesToMakeExecutable.push(fullPath);
          // Only process .js files (not .cjs) for dual runtime
          if (binPath.endsWith('.js')) {
            filesToProcessForDualRuntime.push(fullPath);
          }
        }
      }
    }
  }

  // All files built from bin/ directories
  const binDirFiles = new Set<string>();
  for (const binEntryInfo of allBinEntries) {
    // Flat layout: both src/bin/ and top-level bin/ entries output to dist/bin/
    const baseDir = "dist/bin";
    const jsPath = Path.join(cwd, baseDir, `${binEntryInfo.name}.js`);
    const cjsPath = Path.join(cwd, baseDir, `${binEntryInfo.name}.cjs`);

    binDirFiles.add(jsPath);

    // Add to list if not already included
    if (!filesToMakeExecutable.includes(jsPath)) {
      filesToMakeExecutable.push(jsPath);
    }
    if (!filesToMakeExecutable.includes(cjsPath)) {
      filesToMakeExecutable.push(cjsPath);
    }
  }

  // Process dual runtime shebang for package.json bin entries (excluding bin/ directory files)
  // bin/ directory files are already processed during the build
  for (const filePath of filesToProcessForDualRuntime) {
    if (await fileExists(filePath) && !binDirFiles.has(filePath)) {
      await processJavaScriptExecutable(filePath, runtimeBanner, pkg.engines?.node !== undefined);
    }
  }

  // Set executable permissions
  for (const filePath of filesToMakeExecutable) {
    if (await fileExists(filePath)) {
      await setExecutablePermissions(filePath);
    }
  }
}

async function resolveWorkspaceDependencies(dependencies: Record<string, string> | undefined, cwd: string): Promise<Record<string, string> | undefined> {
  if (!dependencies) return undefined;
  
  const resolved: Record<string, string> = {};
  
  for (const [depName, depVersion] of Object.entries(dependencies)) {
    if (depVersion.startsWith("workspace:")) {
      // Resolve workspace dependency to actual version
      const resolvedVersion = await resolveWorkspaceVersion(depName, depVersion, cwd);
      resolved[depName] = resolvedVersion;
    } else {
      // Keep non-workspace dependencies as-is
      resolved[depName] = depVersion;
    }
  }
  
  return resolved;
}

async function resolveWorkspaceVersion(packageName: string, workspaceSpec: string, cwd: string): Promise<string> {
  try {
    // For workspace:*, find the actual package.json and get its version
    if (workspaceSpec === "workspace:*") {
      // Try to find the package in the workspace
      // Look for package.json files in common workspace locations
      const packageNameParts = packageName.replace('@', '').replace('/', '-');
      const packageBaseName = packageName.split('/').pop() || packageName;
      
      const possiblePaths = [
        `../packages/${packageNameParts}/package.json`,
        `../packages/${packageBaseName}/package.json`,
        `../${packageNameParts}/package.json`,
        `../${packageBaseName}/package.json`,
        `./packages/${packageNameParts}/package.json`,
        `./packages/${packageBaseName}/package.json`,
        `./${packageNameParts}/package.json`,
        `./${packageBaseName}/package.json`,
      ];
      
      for (const pkgPath of possiblePaths) {
        const resolvedPath = Path.resolve(cwd, pkgPath);
        if (await fileExists(resolvedPath)) {
          const pkgContent = await FS.readFile(resolvedPath, 'utf-8');
          const pkgJson = JSON.parse(pkgContent); // Let JSON.parse throw on invalid JSON
          if (pkgJson.name === packageName) {
            console.info(`  Resolved workspace:* dependency "${packageName}" to ^${pkgJson.version}`);
            return `^${pkgJson.version}`;
          }
        }
      }
      
      // If we can't find the package, warn and keep the workspace reference
      console.warn(`⚠️  WARNING: Could not resolve workspace dependency "${packageName}" - keeping as workspace:*`);
      console.warn(`    Searched in: ${possiblePaths.map(p => Path.resolve(cwd, p)).join(', ')}`);
      return workspaceSpec;
    }
    
    // For other workspace specs like workspace:^1.0.0, extract the version part
    const versionPart = workspaceSpec.replace('workspace:', '');
    if (versionPart !== '*') {
      console.info(`  Resolved workspace:${versionPart} dependency "${packageName}" to ${versionPart}`);
      return versionPart;
    }
    
    return workspaceSpec;
  } catch (error: any) {
    console.warn(`⚠️  WARNING: Error resolving workspace dependency "${packageName}": ${error.message}`);
    return workspaceSpec;
  }
}

async function cleanPackageJSON(pkg: PackageJSON, mainEntry: string | undefined, options: BuildOptions, cwd: string, distDir?: string): Promise<PackageJSON> {
  const cleaned: PackageJSON = {
    name: pkg.name,
    version: pkg.version,
  };

  const fieldsToKeep = [
    "description",
    "keywords",
    "author",
    "contributors",
    "maintainers",
    "license",
    "repository",
    "bugs",
    "homepage",
    "funding",
    "bin",
    "scripts",
    "dependencies",
    // Not devDependencies: nothing installs them for a published package,
    // and they say nothing to whoever installs it.
    "peerDependencies",
    "peerDependenciesMeta",
    "optionalDependencies",
    "bundledDependencies",
    "engines",
    "cpu",
    "os",
    "type",
    "types",
    "files",
    "sideEffects",
    "browserslist",
    "private",
  ];

  const pathFields = ["files", "types", "scripts"];

  for (const field of fieldsToKeep) {
    if (pkg[field] !== undefined) {
      if (field === "scripts") {
        // Don't copy scripts to dist - they won't work (can't reference dev scripts/files)
        // Skip this field entirely
        continue;
      } else if (field === "bin") {
        // Apply path transformation to bin field (without ./ prefix for npm convention)
        cleaned[field] = transformBinPaths(pkg[field]);
      } else if (pathFields.includes(field)) {
        cleaned[field] = transformSrcToDist(pkg[field]);
      } else if (field === "dependencies" || field === "peerDependencies" || field === "optionalDependencies") {
        // Resolve workspace:* dependencies to actual version numbers
        cleaned[field] = await resolveWorkspaceDependencies(pkg[field], cwd);
      } else {
        cleaned[field] = pkg[field];
      }
    }
  }

  if (!cleaned.type) {
    cleaned.type = "module";
  }

  // Only set main/module/types for packages with a main entry
  // Bin-only packages don't need these fields
  if (mainEntry) {
    if (options.formats.cjs) {
      cleaned.main = `src/${mainEntry}.cjs`;
    }
    cleaned.module = `src/${mainEntry}.js`;

    // Only include types field if .d.ts file exists (flat layout: dist root)
    if (distDir) {
      const dtsPath = Path.join(distDir, `${mainEntry}.d.ts`);
      const exists = await fileExists(dtsPath);
      if (exists) {
        cleaned.types = `src/${mainEntry}.d.ts`;
      }
    }
  }

  return cleaned;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await FS.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function validatePath(inputPath: string, basePath: string): string {
  // Reject absolute paths
  if (Path.isAbsolute(inputPath)) {
    throw new Error(`Absolute paths are not allowed: ${inputPath}`);
  }
  
  // Reject paths containing path traversal
  if (inputPath.includes("..")) {
    throw new Error(`Path traversal is not allowed: ${inputPath}`);
  }
  
  // Resolve the path and ensure it's within the base directory
  const resolvedPath = Path.resolve(basePath, inputPath);
  const resolvedBase = Path.resolve(basePath);
  
  if (!resolvedPath.startsWith(resolvedBase + Path.sep) && resolvedPath !== resolvedBase) {
    throw new Error(`Path ${inputPath} resolves outside the project directory`);
  }
  
  return resolvedPath;
}


export async function build(cwd: string, save: boolean = false): Promise<{distPkg: PackageJSON, rootPkg: PackageJSON}> {
  console.info("Building with libuild...");
  console.info("  Zero-config library build tool - configuration from package.json");

  const srcDir = Path.join(cwd, "src");
  const distDir = Path.join(cwd, "dist");

  // Check src directory exists
  if (!await fileExists(srcDir)) {
    throw new Error("No src/ directory found");
  }

  // Load package.json
  const pkgPath = Path.join(cwd, "package.json");
  const pkg = JSON.parse(await FS.readFile(pkgPath, "utf-8")) as PackageJSON;
  const authorExports = pkg.exports;
  pkg.exports = normalizeExports(pkg.exports);

  // libuild is ESM-only (see packageTypeRefusalMessage): source entrypoints
  // are ES modules and CJS exists solely as the main-field fallback the BUILD
  // produces. A package declaring itself CommonJS is refused up front.
  if ((pkg as any).type === "commonjs") {
    throw new Error(packageTypeRefusalMessage());
  }

  // Validate bin paths early to provide clear error messages
  if (pkg.bin) {
    await validateBinPaths(pkg.bin, cwd, save, "bin");
  }

  // Check for unsafe publishing conditions
  // Accept either private: true OR prepublishOnly with "exit 1"
  const hasPublishGuard = pkg.private || pkg.scripts?.prepublishOnly?.includes("exit 1");

  // Only warn if we're not about to fix it with --save
  if (!hasPublishGuard && !save) {
    console.warn("⚠️  WARNING: Root package.json lacks publish protection - this could lead to accidental publishing");
    console.warn("   Run 'libuild build --save' to add publish protection, or manually add a prepublishOnly script");
  }

  // dist/package.json carries no scripts: they name files of the project,
  // which the package does not contain. For most scripts nobody notices; an
  // install-time one is something the author expects to run for whoever
  // installs the package, and it will not.
  const installScripts = ["preinstall", "install", "postinstall"].filter((name) => pkg.scripts?.[name]);
  if (installScripts.length > 0) {
    console.warn(`⚠️  WARNING: ${installScripts.map((name) => `"${name}"`).join(", ")} in package.json scripts will not run for people who install this package`);
    console.warn("   The built package.json has no scripts. Do the work at build time, or at runtime on first use");
  }

  // Check if dist directory is gitignored
  const gitignorePath = Path.join(cwd, ".gitignore");
  if (await fileExists(gitignorePath)) {
    const gitignoreContent = await FS.readFile(gitignorePath, "utf-8");
    const isDistIgnored = gitignoreContent.includes("dist/") ||
                         gitignoreContent.includes("/dist") ||
                         gitignoreContent.includes("dist\n") ||
                         gitignoreContent.includes("dist\r\n");

    if (!isDistIgnored) {
      console.warn("⚠️  WARNING: dist/ directory is not in .gitignore - built files should not be committed");
      console.warn("   Add 'dist/' to your .gitignore file");
    }
  }

  // Find entry points in both src/ and bin/ directories
  const binDir = Path.join(cwd, "bin");
  const allSrcFiles = await findEntrypoints(srcDir);
  const binEntries = await findBinEntrypoints(binDir);

  // Determine which src files should be entry points
  // This is crucial for code splitting to work correctly
  let srcEntries: string[];

  if (pkg.exports && typeof pkg.exports === 'object') {
    // Check if exports contains multiple src/ entry points beyond "."
    // (we handle "." separately via hasCustomMain check)
    // Entry references come in two shapes: author paths ("./src/utils.js")
    // and flat saved paths ("./dist/utils.js" or "./utils.js" after --save)
    const referencesEntry = (v: unknown): boolean =>
      typeof v === 'string' &&
      (v.includes('/src/') || /^\.\/(?:dist\/)?[^/]+\.(?:js|cjs|ts|d\.ts)$/.test(v));
    const srcExportKeys = Object.keys(pkg.exports).filter(key => {
      // Skip "." and package.json exports
      if (key === "." || key === "./package.json") return false;
      // Look for exports that reference src/ files (like ./api, ./utils)
      const val = pkg.exports[key];
      if (typeof val === 'string') return referencesEntry(val);
      if (typeof val === 'object' && val !== null) {
        return Object.values(val).some(referencesEntry);
      }
      return false;
    });

    // Check if "." export points to a custom main (not index)
    const dotExport = pkg.exports["."];
    let hasCustomMain = false;
    if (dotExport) {
      const importPath = typeof dotExport === 'string' ? dotExport :
                        (dotExport as any).import || (dotExport as any).default;
      if (importPath && !importPath.includes('/index.')) {
        hasCustomMain = true;
      }
    }

    if (srcExportKeys.length > 0 || hasCustomMain) {
      // Has explicit src exports OR custom main - use all discovered files
      srcEntries = allSrcFiles;
    } else {
      // Only "." export pointing to index, or package.json/bin exports only
      // Use only index for better code splitting
      if (allSrcFiles.includes("index")) {
        srcEntries = ["index"];
      } else if (!dotExport && (binEntries.length > 0 || binSrcEntries(pkg.bin).length > 0)) {
        // A program whose exports names no module - {"./package.json": ...}
        // and nothing else - has no library to publish. Its src/ is bundled
        // into the program, and no file of it becomes a subpath. (Parkour
        // published eleven this way, having exported nothing.)
        srcEntries = [];
      } else {
        srcEntries = allSrcFiles;
      }
    }
  } else {
    // No exports field at all - this is likely a multi-entry library
    // Use all discovered files to maintain backward compatibility
    srcEntries = allSrcFiles;
  }
  for (const worker of allSrcFiles.filter(isWorkerEntry)) {
    if (!srcEntries.includes(worker)) srcEntries.push(worker);
  }
  // A src file the bin field names is built whatever the exports say: it
  // has no export of its own to bring it in.
  for (const program of binSrcEntries(pkg.bin)) {
    if (allSrcFiles.includes(program) && !srcEntries.includes(program)) srcEntries.push(program);
  }
  
  // Combine entries, prefixing bin entries to distinguish them
  const allBinEntries = binEntries.map(entry => ({ name: entry, source: 'top-level' }));
  const entries = [
    ...srcEntries,
    ...allBinEntries.map(entry => `bin/${entry.name}`)
  ];
  
  if (srcEntries.length === 0 && allBinEntries.length === 0) {
    throw new Error("No entry points found in src/ or bin/");
  }
  
  if (allBinEntries.length > 0) {
    console.info(`  Found bin entries: ${allBinEntries.map(entry => entry.name).join(", ")}`);
  }

  const options: BuildOptions = {
    formats: {
      esm: true, // Always build ESM
      cjs: !!pkg.main, // Generate CJS only if main field exists
      umd: entries.includes("umd")
    }
  };

  const mainEntry = detectMainEntry(pkg, srcEntries.filter((entry) => !isWorkerEntry(entry)));
  // Whether anything in src/ can be imported by whoever installs the package.
  const hasLibrary = srcEntries.some((entry) =>
    !isWorkerEntry(entry) && (entry === mainEntry || !binSrcEntries(pkg.bin).includes(entry)));

  console.info("  Found entries:", entries.join(", "));
  console.info("  Main entry:", mainEntry ?? "(none - no root export)");
  // With no exports field every top-level file in src/ is an entry and a
  // public subpath - what a library of several modules wants. A package
  // with a program is more likely an application whose src/ is its own
  // business: dim published 40 subpaths this way without meaning to.
  const modules = srcEntries.filter((entry) => !isWorkerEntry(entry) && !binSrcEntries(pkg.bin).includes(entry));
  if (authorExports === undefined && modules.length > 1 && (allBinEntries.length > 0 || pkg.bin !== undefined)) {
    console.warn(
      `⚠️  WARNING: package.json has no "exports", so all ${modules.length} top-level files in src/ are built as entries and published as subpaths ` +
      `(${modules.slice(0, 3).map((entry) => `./${entry}`).join(", ")}${modules.length > 3 ? ", ..." : ""}).\n` +
      `   If only some are meant to be imported, name them: "exports": {".": "./src/index.ts"} publishes index alone.\n` +
      `   If none are, say so: "exports": {"./package.json": "./package.json"} publishes the program and no module.`
    );
  }
  if (options.formats.cjs) {
    console.info("  Formats: ESM, CJS" + (options.formats.umd ? ", UMD" : ""));
  } else {
    console.info("  Formats: ESM" + (options.formats.umd ? ", UMD" : "") + " (no main field - CJS disabled)");
  }

  // Clean dist directory atomically using a temporary directory
  const tempDistDir = `${distDir}.tmp.${Date.now()}.${Math.random().toString(36).slice(2, 11)}`;
  
  try {
    // Create temporary directory
    await FS.mkdir(tempDistDir, {recursive: true});
    
    // If old dist exists, remove it after we have the temp ready
    if (await fileExists(distDir)) {
      await FS.rm(distDir, {recursive: true});
    }
    
    // Atomically move temp to final location
    await FS.rename(tempDistDir, distDir);
  } catch (error) {
    // Cleanup temp directory if something went wrong
    try {
      if (await fileExists(tempDistDir)) {
        await FS.rm(tempDistDir, {recursive: true});
      }
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }

  // npm deps are external via packages: "external"; Node builtins via
  // platform: "node". JSON is deliberately NOT external: dist is the
  // published package root, so an externalized relative JSON import emits a
  // "../*.json" specifier that resolves above the package - the build and
  // publish both succeed and only consumers break (silently shipped-broken).
  // Bundling relative JSON (esbuild's native json loader, import attributes
  // included) keeps every byte the package needs inside dist.
  const externalDeps = [
    "esbuild",  // Explicit external to suppress require.resolve warning from esbuild's own code
    "bun:*",  // Bun built-ins (bun:test, bun:sqlite, etc.)
  ];

  // Prepare entry points for batch building
  const entryPoints: string[] = [];
  const umdEntries: string[] = [];

  for (const entry of entries) {
    // Resolve the entry source file, trying extensions in order
    const isBin = entry.startsWith("bin/");
    const baseName = entry.replace("bin/", "");
    const baseDir = isBin ? binDir : srcDir;
    const sourceDir = isBin ? "bin/" : "src/";

    let actualPath: string | undefined;
    for (const ext of [".ts", ".tsx", ".js"]) {
      const candidate = Path.join(baseDir, `${baseName}${ext}`);
      if (await fileExists(candidate)) {
        actualPath = candidate;
        break;
      }
    }

    if (!actualPath) {
      throw new Error(`Entry point file not found for "${entry}". Expected ${baseName}.ts, ${baseName}.tsx, or ${baseName}.js in ${sourceDir} directory.`);
    }

    if (entry === "umd") {
      umdEntries.push(actualPath);
    } else {
      entryPoints.push(actualPath);
    }
  }

  // Separate src and bin entries for different output directories
  // srcEntryPoints includes regular src/ entries and src/bin/ entries
  const srcEntryPoints = entryPoints.filter(path => path.includes(srcDir));
  // binEntryPoints includes only top-level bin/ entries
  const binEntryPoints = entryPoints.filter(path => path.includes(binDir));
  
  // Create dist/bin directory if needed
  const distBinDir = Path.join(distDir, "bin");
  if (binEntryPoints.length > 0) {
    await FS.mkdir(distBinDir, {recursive: true});
  }

  // Flat output layout:
  //   src/<entry>     -> dist/<entry>       (tarball root)
  //   src/bin/<entry> -> dist/bin/<entry>
  //   bin/<entry>     -> dist/bin/<entry>
  // Explicit {in, out} entry points replace outbase-based structure preservation.
  const flatOut = (entryPath: string): string => {
    const name = Path.basename(entryPath, Path.extname(entryPath));
    if (entryPath.startsWith(Path.join(srcDir, "bin") + Path.sep)) {
      return Path.join("bin", name);
    }
    if (entryPath.startsWith(binDir + Path.sep)) {
      return Path.join("bin", name);
    }
    return name;
  };

  // Every file a `with {type: "file"}` import copied into dist.
  const assets = new Map<string, AssetRecord>();

  // Build all regular entries with smart dependency resolution
  if (entryPoints.length > 0) {

    // ESM build - build src and bin entries separately to different output directories
    console.info(`  Building ${entryPoints.length} entries (ESM)...`);

    const binEntryNames = binEntryPoints.map(path => {
      const name = Path.basename(path, Path.extname(path));
      return name;
    });

    // Build all ESM entries (src + bin) in a single batch
    const allESMEntryPoints = [...srcEntryPoints, ...binEntryPoints];

    if (allESMEntryPoints.length > 0) {
      const esm = await esbuildBuild({
        entryPoints: allESMEntryPoints.map(p => ({in: p, out: flatOut(p)})),
        outdir: distDir,
        chunkNames: "_chunks/[name]-[hash]", // Put chunks in a subdirectory
        format: "esm",
        outExtension: {".js": ".js"},
        bundle: true,
        // The dts plugin reads the inputs from here: it lists every file the
        // build pulled in, whichever plugin loaded it.
        metafile: true,
        splitting: true, // Enable code splitting for dynamic imports
        sourcemap: true,
        sourcesContent: false,
        external: externalDeps,
        platform: "node",
        target: "node20",
        packages: "external",
        supported: { "import-attributes": true },
        plugins: [
          assetImportsPlugin({root: cwd, mode: "copy", assets, checkJSON: true}),
          litestStripPlugin(),
          externalEntrypointsPlugin({
            entries: allESMEntryPoints.map(p => ({source: p, out: flatOut(p)})),
            outputExtension: ".js"
          }),
          // Generate TypeScript declarations for src entries
          // rootDir: srcDir + outDir: distDir means src/x.ts -> dist/x.d.ts
          // and src/bin/x.ts -> dist/bin/x.d.ts (flat layout)
          // Only checked, not written, when the package has no library:
          // its src entries are all workers, loaded by path, and nothing
          // could import a declaration.
          ...(srcEntryPoints.length > 0 ? [dtsPlugin({
            outDir: distDir,
            rootDir: srcDir,
            entryPoints: srcEntryPoints,
            checkOnly: !hasLibrary
          })] : []),
          // Type-check the bin entries. No declarations: a bin is run, not
          // imported, and has no export for a declaration to describe.
          // When src/ has entries their own step checks src/; when it has
          // none, src/ is part of the program and is checked with it.
          ...(binEntryPoints.length > 0 ? [dtsPlugin({
            outDir: distBinDir,
            rootDir: srcEntryPoints.length > 0 ? binDir : cwd,
            entryPoints: binEntryPoints,
            checkOnly: true
          })] : [])
        ],
      });
      // Messages a plugin adds in onEnd come back in the result; esbuild
      // neither logs them nor fails the build on the errors. The dts plugin
      // reports there, so without this a failed declaration step was silent.
      for (const text of await formatMessages(esm.warnings, { kind: "warning", color: true })) {
        console.warn(text);
      }
      if (esm.errors.length > 0) {
        for (const text of await formatMessages(esm.errors, { kind: "error", color: true })) {
          console.error(text);
        }
        throw new Error(`Build failed with ${esm.errors.length} error(s)`);
      }

      // Check if code splitting created chunks and warn about CJS incompatibility
      if (options.formats.cjs) {
        // Look for chunk files in the _chunks subdirectory
        const chunksDir = Path.join(distDir, "_chunks");
        const chunksExist = await FS.stat(chunksDir).then(() => true, () => false);
        if (chunksExist) {
          const chunkFiles = await FS.readdir(chunksDir);
          const jsChunks = chunkFiles.filter(f => f.endsWith('.js'));

          if (jsChunks.length > 0) {
            console.info(`\n⚠️  Code splitting detected - CommonJS build will bundle dynamic imports inline`);
            console.info(`   ESM build: ${jsChunks.length} chunk file(s) created for lazy loading`);
            console.info(`   CJS build: Dynamic imports bundled inline (no chunks)`);
            console.info(`   To get code splitting benefits, use ESM imports or remove "main" field\n`);
          }
        }
      }

      // Process bin executables for dual runtime support
      if (binEntryPoints.length > 0) {
        const runtimeBanner = generateRuntimeBanner(pkg);
        for (const binEntryName of binEntryNames) {
          const outputPath = Path.join(distBinDir, `${binEntryName}.js`);
          await processJavaScriptExecutable(outputPath, runtimeBanner, pkg.engines?.node !== undefined);
        }
      }
    }

    // CJS build (only if main field exists)
    if (options.formats.cjs) {
      console.info(`  Building ${entryPoints.length} entries (CJS)...`);

      // Build src entries (CJS)
      if (srcEntryPoints.length > 0) {
        try {
          await esbuildBuild({
            entryPoints: srcEntryPoints
              .filter(p => !isWorkerEntry(Path.basename(p, Path.extname(p))))
              .map(p => ({in: p, out: flatOut(p)})),
            outdir: distDir,
            format: "cjs",
            outExtension: {".js": ".cjs"},
            bundle: true,
            sourcemap: true,
            sourcesContent: false,
            external: externalDeps,
            platform: "node",
            target: "node20",
            packages: "external",
            supported: { "import-attributes": true },
            plugins: [
              assetImportsPlugin({root: cwd, mode: "copy", assets, checkJSON: true}),
              litestStripPlugin(),
              externalEntrypointsPlugin({
                entries: srcEntryPoints.map(p => ({source: p, out: flatOut(p)})),
                outputExtension: ".cjs"
              })
            ],
          });
        } catch (error: any) {
          // Check if error is due to top-level await
          // ESBuild errors can be in error.message or in error.errors array
          const errorMessage = error.message || '';
          const hasErrorsArray = error.errors && Array.isArray(error.errors);
          const isTLAError = errorMessage.includes('Top-level await is currently not supported with the "cjs" output format') ||
                            (hasErrorsArray && error.errors.some((e: any) =>
                              e.text && e.text.includes('Top-level await is currently not supported with the "cjs" output format')));

          if (isTLAError) {
            console.info(`\n⚠️  Top-level await detected - CommonJS generation disabled`);
            console.info(`   Top-level await is incompatible with CommonJS format`);
            console.info(`   Building ESM-only (Node.js 14+ and modern bundlers supported)`);
            console.info(`   To permanently disable CJS: remove "main" field from package.json\n`);

            // Disable CJS generation for package.json creation
            options.formats.cjs = false;
          } else {
            // Re-throw non-TLA errors
            throw error;
          }
        }
      }

      // Skip CJS build for bin entries - executables only need ESM
    }
  }

  // Build UMD entries separately (they need special plugin handling)
  for (const umdPath of umdEntries) {
    const entry = Path.basename(umdPath, Path.extname(umdPath));
    console.info(`  Building ${entry} (UMD)...`);
    const globalName = pkg.name.includes("/")
      ? pkg.name.split("/").pop()!.replace(/-/g, "").charAt(0).toUpperCase() + pkg.name.split("/").pop()!.replace(/-/g, "").slice(1)
      : pkg.name.replace(/-/g, "").charAt(0).toUpperCase() + pkg.name.replace(/-/g, "").slice(1);

    await esbuildBuild({
      entryPoints: [umdPath],
      outfile: Path.join(distDir, "umd.js"),
      format: "cjs",
      bundle: true,
      sourcemap: true,
      sourcesContent: false,
      external: externalDeps,
      platform: "node",
      target: "node20",
      supported: { "import-attributes": true },
      plugins: [litestStripPlugin(), umdPlugin({globalName})],
    });
  }

  // TypeScript declarations and triple-slash references are now generated by the TypeScript plugin during ESM build

  // What a package carries besides its code should be readable from the
  // build's own output, not found later by unpacking it.
  if (assets.size > 0) {
    console.info(`  Embedded ${assets.size} file(s) from file imports:`);
    for (const asset of [...assets.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      const shown = Path.relative(await FS.realpath(cwd), asset.path).split(Path.sep).join("/");
      console.info(`    ${shown}  ${asset.size} bytes  sha256:${asset.sha256}`);
    }
  }

  await rootSourcesInDist(distDir);
  await checkBuiltImports(distDir);

  // Initialize auto-discovered files tracking
  const autoDiscoveredFiles: string[] = [];

  // Discover ambient .d.ts files early so we can add them to exports
  const ambientDtsFiles: string[] = [];
  if (await fileExists(srcDir)) {
    const srcFiles = await FS.readdir(srcDir);
    ambientDtsFiles.push(...srcFiles.filter(f => f.endsWith('.d.ts')));
  }

  // Generate package.json
  console.info("  Generating package.json...");
  const cleanedPkg = await cleanPackageJSON(pkg, mainEntry, options, cwd, distDir);
  const exportsResult = await generateExports(entries, mainEntry, options, pkg.exports, distDir, binSrcEntries(pkg.bin));

  // Add ambient .d.ts files to exports BEFORE fixExportsForDist
  for (const dtsFile of ambientDtsFiles) {
    const baseName = Path.basename(dtsFile, '.d.ts');
    const exportKey = `./${baseName}.d.ts`;
    // Only add if not already in exports
    if (!exportsResult.exports[exportKey]) {
      exportsResult.exports[exportKey] = `./src/${dtsFile}`;
    }
  }

  cleanedPkg.exports = fixExportsForDist(exportsResult.exports);

  // Handle stale exports
  if (exportsResult.staleExports.length > 0) {
    console.warn(`⚠️  WARNING: Found ${exportsResult.staleExports.length} stale export(s) pointing to missing src/ files:`);
    for (const staleExport of exportsResult.staleExports) {
      console.warn(`   - ${staleExport}`);
    }
    if (save) {
      console.info("   Removing stale exports from root package.json (--save mode)");
    } else {
      console.warn("   libuild is ZERO-CONFIG - no libuild.config.js file needed!");
      console.warn("   Use 'libuild build --save' to clean up package.json automatically");
    }
  }

  // Add auto-discovered files to dist package.json files field
  if (cleanedPkg.files && Array.isArray(cleanedPkg.files)) {
    for (const autoFile of autoDiscoveredFiles) {
      if (!cleanedPkg.files.includes(autoFile)) {
        cleanedPkg.files.push(autoFile);
      }
    }
  }

  // Apply path fixes to the dist package.json
  const fixedDistPkg = fixExportsForDist(cleanedPkg);

  // In the flat layout the built modules live at the dist root, which a files
  // whitelist cannot express as a single directory. If nothing author-specified
  // remains, drop the field (npm then packs the whole directory - which is
  // exactly the built output). If author extras remain, append patterns
  // covering the built modules so the whitelist doesn't exclude them.
  if (fixedDistPkg.files && Array.isArray(fixedDistPkg.files)) {
    if (fixedDistPkg.files.length === 0) {
      delete fixedDistPkg.files;
    } else {
      // Relocated declaration trees (dist/<subdir>/*.d.ts) aren't matched by
      // the flat *.d.ts pattern, so each subdirectory that received
      // declarations must be whitelisted too - otherwise npm pack excludes
      // them while index.d.ts still imports them (#11)
      const patterns = ["*.js", "*.cjs", "*.map", "*.d.ts", "bin/", "_chunks/", ...(assets.size > 0 ? ["_assets/"] : [])];
      for (const dir of await dtsSubdirectories(distDir)) {
        patterns.push(`${dir}/`);
      }
      for (const pattern of patterns) {
        if (!fixedDistPkg.files.includes(pattern)) {
          fixedDistPkg.files.push(pattern);
        }
      }
    }
  }

  // An application ships the dependency tree its lockfile tested, so that
  // npm installs exactly that tree (see shrinkwrap.ts).
  if (isApplication(fixedDistPkg)) {
    const found = await shrinkwrapFor(cwd, fixedDistPkg);
    if (found === null) {
      if (Object.keys(fixedDistPkg.dependencies ?? {}).length > 0) {
        console.warn("⚠️  WARNING: no lockfile, so npm will resolve this application's dependencies afresh on each install (no npm-shrinkwrap.json)");
      }
    } else {
      console.info(`  Writing npm-shrinkwrap.json from ${Path.relative(cwd, found.lockfile)}...`);
      await FS.writeFile(Path.join(distDir, "npm-shrinkwrap.json"), JSON.stringify(found.shrinkwrap, null, 2) + "\n");
      if (Array.isArray(fixedDistPkg.files) && !fixedDistPkg.files.includes("npm-shrinkwrap.json")) {
        fixedDistPkg.files.push("npm-shrinkwrap.json");
      }
    }
  }

  await FS.writeFile(
    Path.join(distDir, "package.json"),
    JSON.stringify(fixedDistPkg, null, 2) + "\n"
  );

  // Copy additional files
  const defaultFilesToCopy = ["README.md", "LICENSE", "CHANGELOG.md"];

  // Copy default files
  for (const file of defaultFilesToCopy) {
    const srcPath = Path.join(cwd, file);
    if (await fileExists(srcPath)) {
      console.info(`  Copying ${file}...`);
      await FS.copyFile(srcPath, Path.join(distDir, file));
    }
  }

  // Copy ambient .d.ts files from src/ to the dist root (flat layout).
  // These are hand-written type declaration files, not generated by tsc.
  if (ambientDtsFiles.length > 0) {
    console.info(`  Copying ${ambientDtsFiles.length} ambient .d.ts file(s)...`);
    for (const dtsFile of ambientDtsFiles) {
      const srcPath = Path.join(srcDir, dtsFile);
      await FS.copyFile(srcPath, Path.join(distDir, dtsFile));
    }
  }

  // Auto-discover and add common files to files field if files field exists
  const commonFiles = ["README.md", "LICENSE", "CHANGELOG.md", "COPYING", "AUTHORS"];
  if (pkg.files && Array.isArray(pkg.files)) {
    for (const commonFile of commonFiles) {
      const commonPath = Path.join(cwd, commonFile);
      if (await fileExists(commonPath) && !pkg.files.includes(commonFile)) {
        console.info(`  Auto-discovered ${commonFile}, adding to files field...`);
        pkg.files.push(commonFile);
        autoDiscoveredFiles.push(commonFile);
      }
    }
  }

  // Copy files specified in package.json files field
  if (pkg.files && Array.isArray(pkg.files)) {
    console.info("  Copying files from package.json files field...");

    for (const pattern of pkg.files) {
      if (typeof pattern === "string" && (pattern.includes("src") || pattern.includes("dist"))) {
        // Skip src/dist patterns as they're handled by the build process
        continue;
      }

      if (typeof pattern === "string") {
        // Validate the path for security
        const validatedSrcPath = validatePath(pattern, cwd);
        const validatedDestPath = validatePath(pattern, distDir);

        if (await fileExists(validatedSrcPath)) {
          const stat = await FS.stat(validatedSrcPath);
          
          // Check for symlinks and reject them for security
          if (stat.isSymbolicLink()) {
            throw new Error(`Symbolic links are not allowed in files field: ${pattern}`);
          }
          
          if (stat.isDirectory()) {
            console.info(`  Copying directory ${pattern}/...`);
            await FS.mkdir(Path.dirname(validatedDestPath), {recursive: true});
            await FS.cp(validatedSrcPath, validatedDestPath, {recursive: true});
          } else if (stat.isFile()) {
            console.info(`  Copying ${pattern}...`);
            await FS.mkdir(Path.dirname(validatedDestPath), {recursive: true});
            await FS.copyFile(validatedSrcPath, validatedDestPath);
          } else {
            throw new Error(`Unsupported file type for ${pattern}. Only regular files and directories are allowed.`);
          }
        } else if (pattern.includes("*")) {
          const baseDir = pattern.split("*")[0].replace(/\/$/, "");
          if (baseDir) {
            // Validate the base directory path
            const validatedBaseSrcPath = validatePath(baseDir, cwd);
            const validatedBaseDestPath = validatePath(baseDir, distDir);
            
            if (await fileExists(validatedBaseSrcPath)) {
              console.info(`  Copying pattern ${pattern}...`);
              await FS.mkdir(Path.dirname(validatedBaseDestPath), {recursive: true});
              await FS.cp(validatedBaseSrcPath, validatedBaseDestPath, {recursive: true});
            } else {
              throw new Error(`Pattern base directory not found for "${pattern}". Expected directory: ${validatedBaseSrcPath}`);
            }
          } else {
            throw new Error(`Invalid pattern "${pattern}". Pattern must have a base directory before the wildcard.`);
          }
        } else {
          throw new Error(`File specified in files field not found: ${validatedSrcPath}. Remove "${pattern}" from package.json files field or create the file.`);
        }
      } else {
        throw new Error(`Invalid files field entry: ${JSON.stringify(pattern)}. Files field entries must be strings.`);
      }
    }
  }

  if (save) {
    console.info("  Updating root package.json...");
    const rootPkg = {...pkg};

    // A root export naming a file under src/ means the package resolves its
    // own name to source, so a checkout runs without a build. Rewriting those
    // paths into dist/ takes that away, and there is no dist/package.json in a
    // checkout at all. The file has to exist: a stale export left pointing into
    // src/ is what --save is there to clean up, not a declaration of intent.
    const runsFromSource = (
      await Promise.all(
        Object.values(pkg.exports ?? {}).map(async (value) =>
          typeof value === "string" &&
          value.startsWith("./src/") &&
          await fileExists(Path.join(cwd, value))
        )
      )
    ).some(Boolean);

    // Add prepublishOnly guard to prevent accidental publishing from root
    if (!rootPkg.scripts) {
      rootPkg.scripts = {};
    }
    rootPkg.scripts.prepublishOnly = "echo 'ERROR: Cannot publish from root directory. Use libuild to publish or stage the package.' && exit 1";

    // Update main/module/types to point to dist (flat layout). Bin-only
    // packages have no main entry - interpolating one that isn't there wrote
    // a `./dist/undefined.js` into the manifest, pointing at nothing. A
    // package running from source keeps these as written, like its exports:
    // a checkout has no dist/ for them to point at.
    if (mainEntry && !runsFromSource) {
      if (options.formats.cjs) {
        rootPkg.main = `./dist/${mainEntry}.cjs`;
      }
      rootPkg.module = `./dist/${mainEntry}.js`;

      // Only include types field if .d.ts file exists. A package running from
      // source has no types condition on its "." export, so a top-level types
      // is what TypeScript falls back to - pointing it into dist/ sends the
      // checker to a build that goes stale on every edit to src/.
      const dtsPath = Path.join(distDir, `${mainEntry}.d.ts`);
      if (!runsFromSource && await fileExists(dtsPath)) {
        rootPkg.types = `./dist/${mainEntry}.d.ts`;
      }
    }

    if (rootPkg.typings && typeof rootPkg.typings === "string") {
      rootPkg.typings = rootPkg.typings.startsWith("./dist/") ? rootPkg.typings : "./" + Path.posix.join("dist", rootPkg.typings);
    }

    // Clean up and regenerate exports based on actual built files.
    // Conditions nest arbitrarily (browser: {import: ...}) and author-added
    // conditions must survive the --save round-trip, so recurse - flattening
    // only one level of strings silently dropped nested condition objects.
    async function toRootExport(value: any): Promise<any> {
      if (typeof value === "string") {
        const distPath = value.startsWith("./dist/") ? value : `./dist${value.startsWith('.') ? value.slice(1) : value}`;
        // Only include if the file actually exists
        return (await fileExists(Path.join(cwd, distPath))) ? distPath : undefined;
      }
      if (Array.isArray(value)) {
        const cleaned: any[] = [];
        for (const item of value) {
          const cleanedItem = await toRootExport(item);
          if (cleanedItem !== undefined) {
            cleaned.push(cleanedItem);
          }
        }
        return cleaned.length > 0 ? cleaned : undefined;
      }
      if (typeof value === "object" && value !== null) {
        const cleaned: any = {};
        let hasValidPaths = false;
        for (const [subKey, subValue] of Object.entries(value)) {
          const cleanedSub = await toRootExport(subValue);
          if (cleanedSub !== undefined) {
            cleaned[subKey] = cleanedSub;
            hasValidPaths = true;
          }
        }
        // Only include the export if it has at least one valid path
        return hasValidPaths ? cleaned : undefined;
      }
      return undefined;
    }

    const rootExports: any = {};
    for (const [key, value] of Object.entries(cleanedPkg.exports)) {
      if (runsFromSource) {
        // Keep what the author wrote, and add nothing: a generated dist path
        // beside a source export points at a build the source export exists to
        // avoid. Stale keys are already gone from cleanedPkg.exports.
        if (pkg.exports && key in pkg.exports) {
          rootExports[key] = pkg.exports[key];
        }
        continue;
      }
      const cleanedValue = await toRootExport(value);
      if (cleanedValue !== undefined) {
        rootExports[key] = cleanedValue;
      }
    }
    rootPkg.exports = runsFromSource && typeof authorExports === "string" ? authorExports : rootExports;

    // Generate bin entries from discovered bin files. Not for a package
    // running from source: `bun link` in a checkout installs whatever bin
    // names, and a checkout has no dist/bin/ until it is built.
    if (allBinEntries.length > 0 && !runsFromSource) {
      const generatedBin: any = {};
      for (const binEntryInfo of allBinEntries) {
        // Flat layout: both src/bin/ and top-level bin/ entries output to dist/bin/
        const binPath = `./dist/bin/${binEntryInfo.name}.js`;
        const fullPath = Path.join(cwd, binPath);
        // Only add if the file actually exists
        if (await fileExists(fullPath)) {
          generatedBin[binEntryInfo.name] = binPath;
        }
      }
      
      // Merge with existing bin entries or create new bin field
      if (Object.keys(generatedBin).length > 0) {
        if (rootPkg.bin) {
          // Merge with existing bin entries
          if (typeof rootPkg.bin === "string") {
            // Convert single bin entry to object first
            const existingName = pkg.name?.split('/').pop() || 'cli';
            rootPkg.bin = { [existingName]: rootPkg.bin };
          }
          rootPkg.bin = { ...rootPkg.bin, ...generatedBin };
        } else {
          rootPkg.bin = generatedBin;
        }
      }
    }

    // Clean up and validate bin paths based on actual built files.
    // transformBinPaths flattens any src/-shaped path (author "src/cli.js" or
    // previously saved "./dist/src/cli.js") to its flat dist location first -
    // the nested path no longer exists in the flat layout.
    if (rootPkg.bin && !runsFromSource) {
      if (typeof rootPkg.bin === "string") {
        const distPath = "./" + Path.posix.join("dist", transformBinPaths(rootPkg.bin));
        const fullPath = Path.join(cwd, distPath);
        // Only keep if the file actually exists
        if (await fileExists(fullPath)) {
          rootPkg.bin = distPath;
        } else {
          delete rootPkg.bin;
        }
      } else {
        const cleanedBin: any = {};
        for (const [name, binPath] of Object.entries(rootPkg.bin)) {
          if (typeof binPath === "string") {
            const distPath = "./" + Path.posix.join("dist", transformBinPaths(binPath));
            const fullPath = Path.join(cwd, distPath);
            // Only include if the file actually exists
            if (await fileExists(fullPath)) {
              cleanedBin[name] = distPath;
            }
          }
        }
        // Update bin field or remove if no valid entries
        if (Object.keys(cleanedBin).length > 0) {
          rootPkg.bin = cleanedBin;
        } else {
          delete rootPkg.bin;
        }
      }
    }

    // Only modify files field if it existed in the original package.json
    if (pkg.files !== undefined) {
      if (!rootPkg.files) {
        rootPkg.files = [];
      } else if (!Array.isArray(rootPkg.files)) {
        rootPkg.files = [rootPkg.files];
      }

      // Add any auto-discovered files that aren't already in root files
      for (const autoFile of autoDiscoveredFiles) {
        if (!rootPkg.files.includes(autoFile)) {
          rootPkg.files.push(autoFile);
        }
      }

      // Ensure dist/ is included in files
      if (!rootPkg.files.includes("dist/") && !rootPkg.files.includes("dist")) {
        rootPkg.files.push("dist/");
      }
    }

    await FS.writeFile(pkgPath, JSON.stringify(rootPkg, null, 2) + "\n");
  } else {
    console.info("  Skipping root package.json update (use --save to enable)");
  }

  // A package whose TypeScript entry has no declaration, or whose types field
  // names a file that is not there, cannot be typed by its consumers - and
  // nothing downstream notices until someone installs it. termdom 0.2.1 went
  // to npm without index.d.ts and the build said nothing. Fail here instead.
  const missingDeclarations: string[] = [];
  if (await typeScriptAvailable(cwd)) {
    for (const entry of srcEntryPoints) {
      if (!/\.tsx?$/.test(entry)) continue;
      const out = flatOut(entry);
      if (out.startsWith(`bin${Path.sep}`) || isWorkerEntry(Path.basename(out))) continue;
      if (!await fileExists(Path.join(distDir, `${out}.d.ts`))) {
        missingDeclarations.push(`${Path.relative(cwd, entry)} has no ${out}.d.ts`);
      }
    }
  }
  const builtPkg = JSON.parse(await FS.readFile(Path.join(distDir, "package.json"), "utf-8"));
  const typesPaths: string[] = [];
  const collectTypes = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [key, sub] of Object.entries(value)) {
      if (key === "types" && typeof sub === "string") typesPaths.push(sub);
      else collectTypes(sub);
    }
  };
  collectTypes(builtPkg.exports);
  for (const field of [builtPkg.types, builtPkg.typings]) {
    if (typeof field === "string") typesPaths.push(field);
  }
  for (const typesPath of new Set(typesPaths)) {
    if (!await fileExists(Path.resolve(distDir, typesPath))) {
      missingDeclarations.push(`package.json names ${typesPath}, which was not built`);
    }
  }
  if (missingDeclarations.length > 0) {
    throw new Error(
      `Declarations are missing, so this package could not be typed by anyone who installs it:\n` +
      missingDeclarations.map((line) => `  ${line}`).join("\n")
    );
  }

  console.info("\nBuild complete!");

  // Show summary
  console.info(`\n  Output: ${distDir}`);
  console.info(`\n  Entries: ${entries.length}`);
  if (options.formats.cjs) {
    console.info(`\n  Formats: ESM, CJS${options.formats.umd ? ", UMD" : ""}`);
  } else {
    console.info(`\n  Formats: ESM${options.formats.umd ? ", UMD" : ""}`);
  }

  // Create rootPkg based on whether --save was used
  let rootPkg = pkg;
  if (save) {
    // rootPkg was already created and saved above
    rootPkg = JSON.parse(await FS.readFile(pkgPath, "utf-8")) as PackageJSON;
  }

  // Set executable permissions and dual runtime shebang for bin files
  if (allBinEntries.length > 0 || fixedDistPkg.bin) {
    const runtimeBanner = generateRuntimeBanner(pkg);
    await makeFilesExecutable(fixedDistPkg, cwd, allBinEntries, runtimeBanner);
  }

  return {distPkg: fixedDistPkg, rootPkg};
}

/**
 * Build, then hand the dist to npm. Shared by `publish` (live) and `stage`
 * (uploaded but not installable until a human runs `npm stage approve`, which
 * always prompts for 2FA - that unautomatable approval is the point).
 */
async function releaseToNpm(
  cwd: string,
  save: boolean,
  extraArgs: string[],
  mode: "publish" | "stage"
): Promise<void> {
  await build(cwd, save);

  console.info(mode === "stage" ? "\nStaging on npm..." : "\nPublishing to npm...");

  const distDir = Path.join(cwd, "dist");
  const distPkgPath = Path.join(distDir, "package.json");

  if (!await fileExists(distPkgPath)) {
    throw new Error("No dist/package.json found. Run 'libuild build' first.");
  }

  // Read the package.json to check if it's a scoped package
  const distPkg = JSON.parse(await FS.readFile(distPkgPath, "utf-8")) as PackageJSON;

  // "private" is copied into dist/package.json, so a package never meant
  // for npm stays off it. npm refuses one with EPRIVATE - but only on a real
  // publish: a dry run passes. Say so here, the same with or without
  // --dry-run, rather than let CI find out at the end.
  if (distPkg.private) {
    throw new Error(
      `${distPkg.name} is marked "private": true in package.json, which is copied into dist/package.json, so npm will refuse to ${mode} it.\n` +
      `To publish it, remove "private" from package.json. The prepublishOnly script that 'libuild build --save' adds keeps the project root itself from being published.`
    );
  }

  // Run npm in the dist directory. Staging is npm's own subcommand
  // (`npm stage publish`), taking the same flags publish does.
  const publishArgs = mode === "stage" ? ["stage", "publish"] : ["publish"];
  if (distPkg.name.startsWith("@")) {
    publishArgs.push("--access", "public");
  }

  // A version with a suffix (1.0.0-rc.1) is a prerelease. npm would make it
  // "latest" like any other, and everyone installing the package would get
  // it; "next" is where npm's own convention puts it. A --tag given by hand
  // wins.
  const tagged = extraArgs.some((arg) => arg === "--tag" || arg.startsWith("--tag="));
  if (isPrerelease(distPkg.version) && !tagged) {
    console.info(`  ${distPkg.version} is a prerelease: publishing under the "next" tag, not "latest"`);
    publishArgs.push("--tag", "next");
  }

  // Add any extra arguments passed from CLI
  publishArgs.push(...extraArgs);

  const proc = spawn("npm", publishArgs, {
    cwd: distDir,
    stdio: "inherit",
    shell: NPM_NEEDS_SHELL,
  });

  const exitCode = await new Promise((resolve) => {
    proc.on("close", resolve);
  });

  if (exitCode !== 0) {
    throw new Error(`npm ${publishArgs[0] === "stage" ? "stage publish" : "publish"} failed`);
  }
  const finalPkg = JSON.parse(await FS.readFile(distPkgPath, "utf-8")) as PackageJSON;
  if (mode === "stage") {
    // Staged is not published: say so, and say what makes it live.
    console.info(`\nStaged ${finalPkg.name}@${finalPkg.version} (not installable until approved).`);
    console.info(`Review with 'npm stage list', then 'npm stage approve <stage-id>' (prompts for 2FA).`);
  } else {
    console.info(`\nPublished ${finalPkg.name}@${finalPkg.version}!`);
  }
}

/** 1.0.0-rc.1 is a prerelease; 1.0.0 and 1.0.0+build.5 are not. */
export function isPrerelease(version: string): boolean {
  return version.split("+")[0].includes("-");
}

/** owner/repo parsed from a manifest's repository field, or null. Exported
 * for unit tests. */
export function repoSlugFrom(pkg: PackageJSON): string | null {
  const url = typeof (pkg as any).repository === "string"
    ? (pkg as any).repository
    : (pkg as any).repository?.url;
  if (typeof url !== "string") return null;
  const m = url.match(/github\.com[/:]([^/]+\/[^/.]+)/);
  return m ? m[1] : null;
}

export async function publish(cwd: string, save: boolean = true, extraArgs: string[] = []) {
  // Detect a FIRST publish (non-blocking - offline just skips the hint): the
  // first publish is the unique moment the CI-staging bootstrap becomes
  // possible, because BOTH later steps - `npm trust` and `npm stage publish` -
  // require the package to already exist on the registry. Nobody discovers
  // the stage-only grant on their own; say it exactly once, exactly when it
  // first can work.
  let firstPublish = false;
  let pkgName: string | undefined;
  let slug: string | null = null;
  try {
    const rootPkg = JSON.parse(await FS.readFile(Path.join(cwd, "package.json"), "utf-8")) as PackageJSON;
    pkgName = rootPkg.name;
    const view = await npmCapture(["view", rootPkg.name, "version"], cwd);
    firstPublish = view.code !== 0 && /E404|404 Not Found/i.test(view.output);
    if (firstPublish) slug = repoSlugFrom(rootPkg);
  } catch {
    // No hint is fine; never block a publish on hint plumbing.
  }

  await releaseToNpm(cwd, save, extraArgs, "publish");

  if (firstPublish && pkgName) {
    const repo = slug ?? "<owner>/<repo>";
    const workflow = await stagingWorkflow(cwd);
    console.info(`\nFirst publish! To enable staged releases from CI, grant the trusted publisher BEFORE tagging:`);
    console.info(`  npm trust github ${pkgName} --repo ${repo} --file ${workflow ?? "<workflow>.yml"} --allow-stage-publish`);
    if (!workflow) {
      console.info(`  (--file names the workflow in .github/workflows that runs 'libuild stage')`);
    }
  }
}

/**
 * The workflow file npm should trust: the one in .github/workflows that runs
 * `libuild stage`. Null when there is none, or more than one.
 */
export async function stagingWorkflow(cwd: string): Promise<string | null> {
  const dir = Path.join(cwd, ".github", "workflows");
  let names: string[];
  try {
    names = await FS.readdir(dir);
  } catch {
    return null;
  }
  const found: string[] = [];
  for (const name of names.sort()) {
    if (!/\.ya?ml$/.test(name)) continue;
    const text = await FS.readFile(Path.join(dir, name), "utf-8").catch(() => "");
    if (/\blibuild\s+stage\b/.test(text)) found.push(name);
  }
  return found.length === 1 ? found[0] : null;
}

/** Minimum npm for `npm stage` (staged publishing shipped in 11.15.0). */
export function npmSupportsStaging(version: string): boolean {
  const parts = version.trim().split(".").map((n) => parseInt(n, 10));
  if (parts.length < 3 || parts.some(Number.isNaN)) return false;
  const [major, minor] = parts;
  return major > 11 || (major === 11 && minor >= 15);
}

/**
 * On Windows npm is npm.cmd, a batch file, which only a shell can start;
 * without one the spawn fails with ENOENT and nothing could be published
 * from Windows at all.
 */
const NPM_NEEDS_SHELL = process.platform === "win32";

/** Run `npm <args>` capturing output; resolves {code, output}. */
function npmCapture(args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const proc = spawn("npm", args, { cwd, stdio: ["ignore", "pipe", "pipe"], shell: NPM_NEEDS_SHELL });
    let output = "";
    proc.stdout?.on("data", (d) => { output += d.toString(); });
    proc.stderr?.on("data", (d) => { output += d.toString(); });
    proc.on("close", (code) => resolve({ code: code ?? 1, output }));
    proc.on("error", (err) => resolve({ code: 1, output: String(err) }));
  });
}

export async function stage(cwd: string, save: boolean = true, extraArgs: string[] = []) {
  // Preflights run BEFORE the build - both produce clearer errors than the
  // npm failures they preempt, and neither needs a dist to answer.

  // 1. npm >= 11.15.0, checked against the same `npm` we will spawn.
  const versionResult = await npmCapture(["--version"], cwd);
  const npmVersion = versionResult.output.trim();
  if (versionResult.code !== 0 || !npmSupportsStaging(npmVersion)) {
    throw new Error(
      `staged publishing needs npm 11.15.0 or later (found ${npmVersion || "no npm"}).\n` +
      `Upgrade with: npm install -g npm@latest`
    );
  }

  // 2. Staging only works for a package that already exists on the registry -
  // a FIRST release must be a normal publish. Honor a forwarded --registry so
  // this check and the stage can't disagree about where "exists" is decided.
  const rootPkg = JSON.parse(await FS.readFile(Path.join(cwd, "package.json"), "utf-8")) as PackageJSON;
  const registryFlag: string[] = [];
  const registryIndex = extraArgs.findIndex((a) => a === "--registry" || a.startsWith("--registry="));
  if (registryIndex !== -1) {
    registryFlag.push(extraArgs[registryIndex]);
    if (extraArgs[registryIndex] === "--registry" && extraArgs[registryIndex + 1]) {
      registryFlag.push(extraArgs[registryIndex + 1]);
    }
  }
  const viewResult = await npmCapture(["view", rootPkg.name, "version", ...registryFlag], cwd);
  if (viewResult.code !== 0) {
    if (/E404|404 Not Found/i.test(viewResult.output)) {
      throw new Error(
        `${rootPkg.name} has never been published, and staging requires an existing package.\n` +
        `Make the first release a normal 'libuild publish'; stage from the second release on.`
      );
    }
    // Network or auth trouble: warn and let `npm stage publish` be the one to
    // fail (or succeed) - the preflight must not turn an offline registry
    // check into a false refusal.
    console.warn(`Warning: could not verify ${rootPkg.name} exists on the registry; continuing.`);
  }

  return releaseToNpm(cwd, save, extraArgs, "stage");
}
