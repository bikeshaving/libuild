/**
 * @b9g/libuild test runner
 *
 * Cross-platform test execution for Bun, Node, and browsers.
 */

import * as FS from "fs/promises";
import { rmSync } from "fs";
import * as FSSync from "fs";
import * as Path from "path";
import * as OS from "os";
import { createServer, type Server } from "http";
import * as ESBuild from "esbuild";
// All builds go through this wrapper so a dead esbuild service recovers instead
// of cascading into every later build (see internal/esbuild.ts).
import { build as esbuildBuild } from "./esbuild.ts";
import { packageTypeRefusalMessage } from "./libuild.ts";
import { LITEST_GUARD, LITEST_MARKER } from "../plugins/litest.ts";
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import { assetImportsPlugin } from "../plugins/assets.ts";
import { TEST_NAME_PATTERN_ENV } from "./name-filter.ts";

// ---------------------------------------------------------------------------
// Color output. Zero-config, following the de-facto conventions: honor NO_COLOR
// (disable) and FORCE_COLOR (enable), otherwise color only when our stdout is a
// TTY - so an interactive run is colored and a piped/CI run stays clean. When
// color is on we ALSO set FORCE_COLOR on the child runners, so their own output
// (e.g. bun's assertion diffs) stays colored through the pipe we capture it on;
// their summaries are ANSI-stripped before parsing so the codes never corrupt
// the pass/fail counts.
// ---------------------------------------------------------------------------
const USE_COLOR: boolean = (() => {
  const { NO_COLOR, FORCE_COLOR } = process.env;
  if (NO_COLOR) return false;
  if (FORCE_COLOR != null && FORCE_COLOR !== "") return FORCE_COLOR !== "0";
  return Boolean(process.stdout.isTTY);
})();

const paint = (code: string, s: string): string => (USE_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = (s: string) => paint("32", s);
const red = (s: string) => paint("31", s);
const yellow = (s: string) => paint("33", s);
const dim = (s: string) => paint("2", s);

// Env for spawned runners: inherit, plus FORCE_COLOR when we've chosen color -
// minus node:test's context markers. When THIS process runs inside a
// `node --test` (a consumer invoking libuild test from another harness, or
// libuild's own self-hosted suite), the spawned `node --test` child would
// inherit NODE_TEST_CONTEXT, decide it's being called recursively, and exit 0
// having run NOTHING - "skipping running files", no summary, false-empty runs.
const CHILD_ENV: NodeJS.ProcessEnv = (() => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  if (USE_COLOR) env.FORCE_COLOR = "1";
  // Bun keeps a compiled copy of every large file it runs, keyed by content
  // and never evicted. A test bundle is a few megabytes and changes with any
  // edit to the project, so every run after an edit left a new set behind:
  // 35 GB in 8 days on one machine. Bundles are throwaway; nothing reruns them.
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
  return env;
})();

const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;
const stripAnsi = (s: string): string => s.replace(ANSI_PATTERN, "");

// ---------------------------------------------------------------------------
// Registration total. `internal/snapshot.ts` counts the tests a file registers and
// prints this marker on the child's stdout (see its REGISTERED_MARKER); we read
// it back here so a timeout can say "12 of 47 finished" rather than just "12
// finished". Wire format shared across the process boundary - keep in sync.
//
// The child may print several (top-level await, tests registering tests), each
// carrying a running total, so the LAST one is authoritative. node's TAP
// reporter re-emits child stdout as "# ..." comments, hence no anchoring.
// ---------------------------------------------------------------------------
const REGISTERED_MARKER = "__LIBUILD_REGISTERED__";
// Anchored to the whole line (node's TAP reporter re-emits child stdout as a
// "# " comment, hence the optional prefix; trailing \s* tolerates \r). The
// anchoring is load-bearing: an unanchored scan let a test's OWN output - a
// console.log mentioning the marker, a bun code frame quoting the bundle -
// hijack the count, and an `includes`-based strip deleted such lines from the
// failure dump, eating exactly the output that explained the failure.
const REGISTERED_LINE = new RegExp(`^\\s*(?:#\\s*)?${REGISTERED_MARKER}\\s+(\\d+)(?:\\s+(\\d+))?(?:\\s+(\\d+))?(?:\\s+(\\d+))?\\s*$`);

/** Last registration total the child reported, or null if it reported none. */
export function parseRegistered(output: string): number | null {
  let last: number | null = null;
  for (const line of stripAnsi(output).split("\n")) {
    const m = line.match(REGISTERED_LINE);
    if (m) last = parseInt(m[1], 10);
  }
  return last;
}

/**
 * Last todo count the child reported. The marker's second number: how many of
 * the registered tests were registered as todo. Deno reports todo and skip
 * alike, so this is what tells them apart there.
 */
export function parseRegisteredTodo(output: string): number | null {
  let last: number | null = null;
  for (const line of stripAnsi(output).split("\n")) {
    const m = line.match(REGISTERED_LINE);
    if (m) last = m[2] !== undefined ? parseInt(m[2], 10) : null;
  }
  return last;
}

/**
 * Last filtered-out count the child reported: the marker's third number, how
 * many tests `-t` kept from registering. 0 when the child reported none.
 */
export function parseRegisteredFiltered(output: string): number {
  let last = 0;
  for (const line of stripAnsi(output).split("\n")) {
    const m = line.match(REGISTERED_LINE);
    if (m) last = m[3] !== undefined ? parseInt(m[3], 10) : 0;
  }
  return last;
}

/**
 * Whether the child's test API applied -t: its marker carries the filtered
 * count. A file whose tests come from an older @b9g/libuild/test, or straight
 * from node:test or bun:test, registers every test whatever the pattern.
 */
export function reportsFiltering(output: string): boolean {
  let last = false;
  for (const line of stripAnsi(output).split("\n")) {
    const m = line.match(REGISTERED_LINE);
    if (m) last = m[3] !== undefined;
  }
  return last;
}

const UNFILTERED_ERROR = {
  name: "-t was not applied",
  error: "these tests ran unfiltered: -t is applied by @b9g/libuild/test 0.2.40 or later, " +
    "and they come from an older copy of it, or from node:test or bun:test directly. " +
    "Upgrade @b9g/libuild, or import test and describe from @b9g/libuild/test.",
};

/**
 * With -t, a shard whose tests ran unfiltered is a failure, not a pass: the
 * run would look filtered and be the whole file.
 */
function requireFiltering(result: TestResult, output: string): TestResult {
  if (!CHILD_ENV[TEST_NAME_PATTERN_ENV] || reportsFiltering(output)) return result;
  if (result.passed + result.failed + (result.skipped ?? 0) + (result.todo ?? 0) === 0) return result;
  return { ...result, failed: result.failed + 1, errors: [...result.errors, UNFILTERED_ERROR] };
}

/**
 * Last count of empty describe blocks the child reported: the marker's
 * fourth number. Deno reports each as a passing test (see runDenoTests).
 */
export function parseEmptySuites(output: string): number {
  let last = 0;
  for (const line of stripAnsi(output).split("\n")) {
    const m = line.match(REGISTERED_LINE);
    if (m) last = m[4] !== undefined ? parseInt(m[4], 10) : 0;
  }
  return last;
}

/** Drop the marker lines so they never surface in a failure dump. */
export function stripRegistered(output: string): string {
  return output
    .split("\n")
    .filter((line) => !REGISTERED_LINE.test(stripAnsi(line)))
    .join("\n");
}

export type Platform = "bun" | "node" | "deno" | "chromium" | "firefox" | "webkit";

export interface TestRunnerOptions {
  /** Working directory */
  cwd: string;
  /**
   * Glob patterns selecting test files. Defaults to DEFAULT_PATTERNS, EXCEPT
   * when `files` is non-empty and no patterns are given - naming files
   * explicitly means "run exactly these" (issue #19).
   */
  patterns?: string[];
  /** Explicit test files to run, in addition to whatever `patterns` matches */
  files?: string[];
  /** Platforms to run on (bun, node, chromium, firefox, webkit) */
  platforms: Platform[];
  /** Enable debug mode (keeps browser open) */
  debug: boolean;
  /** Per-file test timeout in ms (each file runs in its own process) */
  timeout: number;
  /**
   * Max test files running at once per platform (default: cpus - 1). The
   * default suits suites whose tests are compute-light; a suite whose every
   * test spawns its own processes (builds, servers) multiplies at full
   * parallelism and starves itself - libuild's own suite needs 4.
   */
  concurrency?: number;
  /** Write/overwrite snapshots instead of comparing (toMatchSnapshot) */
  updateSnapshots: boolean;
  /**
   * Collect coverage on the node shards and report it after the run. Lines
   * are mapped back to source files through the bundles' source maps.
   * `reporters` are c8's (text, lcov, html, ...); `dir` is where file
   * reports go, relative to cwd.
   */
  coverage?: { reporters?: string[]; dir?: string };
  /**
   * Run only the tests whose full name (describe names included) matches
   * this regular expression; the rest are counted as filtered out. A run in
   * which a platform matches no test at all fails.
   */
  testNamePattern?: string;
}

export interface TestResult {
  platform: string;
  passed: number;
  failed: number;
  errors: Array<{ name: string; error: string }>;
  skipped?: number;
  todo?: number;
  /** Tests not run because their name did not match the -t pattern. */
  filtered?: number;
}

// One per-file shard's result plus its captured output (dumped on failure).
interface ShardRun {
  result: TestResult;
  output: string;
  /** The child's stdout with its registration markers, for requireFiltering. */
  markers?: string;
}

const DEFAULT_PATTERNS = [
  "**/*.test.ts",
  "**/*.test.tsx",
  "**/*.test.js",
  "**/*.test.jsx",
  "**/*.spec.ts",
  "**/*.spec.tsx",
  "**/*.spec.js",
  "**/*.spec.jsx",
  "**/test/**/*.ts",
  "**/test/**/*.tsx",
  "**/test/**/*.js",
  "**/test/**/*.jsx",
];

const IGNORE_PATTERNS = [
  "**/node_modules/**",
  "**/dist/**",
  "**/.git/**",
  "**/coverage/**",
];

const TEST_DIR_NAMES = new Set(["test", "tests", "__tests__"]);

/**
 * Default patterns, adjusted for the root they run from. `**\/test/**` means
 * "any file under a directory named test" - but evaluated from INSIDE that
 * directory it demands a nested test/test/, so `libuild test test/` (or
 * running from within test/) discovered nothing unless files carried the
 * `.test.` infix. When the root itself is a test directory, everything under
 * it is a test file, same as the parent-rooted glob would have said.
 */
export function defaultPatternsFor(cwd: string): string[] {
  return TEST_DIR_NAMES.has(Path.basename(cwd).toLowerCase())
    ? [...DEFAULT_PATTERNS, "**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx"]
    : DEFAULT_PATTERNS;
}

/**
 * Find test files matching patterns
 */
async function findTestFiles(cwd: string, patterns: string[]): Promise<string[]> {
  const { glob } = await import("glob");

  const files: string[] = [];
  for (const pattern of patterns) {
    const matches = await glob(pattern, {
      cwd,
      ignore: IGNORE_PATTERNS,
      absolute: true,
    });
    files.push(...matches);
  }

  // Deduplicate
  return [...new Set(files)];
}

/**
 * Locate the optional setup file: `test-setup.test.{ts,tsx,js,jsx}`. A single
 * global preload imported before all tests on every platform (register
 * beforeEach/afterEach, install polyfills, etc.); switch behavior per-runtime
 * inside it (`if (typeof Bun !== "undefined")`).
 *
 * The `.test.`/`.spec.` infix is deliberate: the file is a `*.test.*`/`*.spec.*`
 * match, so it's discovered by the SAME test globs as everything else - found
 * wherever your tests live, matching whichever suffix convention your suite
 * uses, with no separate discovery mechanism. It is then recognized by name,
 * pulled out of the run (see collectTests), and imported first instead of
 * executed as a test. The `test-` prefix keeps it from colliding with a real
 * test named setup.*. One global setup is the model, so more than one is an
 * error rather than a silent guess.
 */
export function isSetupFile(file: string): boolean {
  return /(?:^|[\\/])test-setup\.(?:test|spec)\.(?:ts|tsx|js|jsx)$/.test(file);
}

/**
 * Discover the test files and the optional setup file, excluding the setup
 * file from the test set (it's caught by the test-directory glob but is a
 * preload, not a test). Exported so discovery/exclusion is testable without
 * spawning.
 *
 * `files` are explicit paths (a single-file run, see issue #19); they're unioned
 * with whatever `patterns` matches. The setup file is always looked up with the
 * FULL default globs rather than `patterns`, so narrowing the selection - to one
 * file, or via --filter - still preloads the same setup the whole-suite run uses.
 * That parity is the point of the single-file loop: same loader, same setup.
 */
export async function collectTests(
  cwd: string,
  patterns: string[],
  files: string[] = []
): Promise<{ testFiles: string[]; setupFile: string | null }> {
  // Naming files explicitly means "run exactly these", so in-source discovery
  // joins the glob-driven path only - the same condition that gates `patterns`.
  const selected = [
    ...files.map((f) => Path.resolve(cwd, f)),
    ...(patterns.length ? await findTestFiles(cwd, patterns) : []),
    ...(patterns.length ? await findInSourceTestFiles(cwd) : []),
  ];

  // The setup file is itself a *.test.* match (see isSetupFile), so it's found
  // by the default globs - recognize it, keep it out of the run, and hand it
  // back to be imported first. One global setup is the model; error on more.
  const setupMatches = (await findTestFiles(cwd, DEFAULT_PATTERNS)).filter(isSetupFile);
  if (setupMatches.length > 1) {
    throw new Error(
      `Multiple test-setup.{test,spec}.* files found; libuild supports one global setup file:\n` +
      setupMatches.map((f) => `  ${Path.relative(cwd, f)}`).join("\n")
    );
  }
  const setupFile = setupMatches[0] ?? null;
  const testFiles = [...new Set(selected)].filter((f) => !isSetupFile(f));

  return { testFiles, setupFile };
}

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * Turn the `test` command's positional arguments into a working directory plus
 * an explicit file list / glob patterns (issue #19).
 *
 * - no targets, or a single directory: discover under that directory (the
 *   original behavior)
 * - one or more existing files: run exactly those, relative to the CURRENT
 *   directory - so setup-file discovery and the printed paths match a full run
 * - an unexpanded glob (quoted, or no shell match): kept as a pattern
 */
export async function resolveTestTargets(
  baseCwd: string,
  targets: string[]
): Promise<{ cwd: string; files: string[]; patterns: string[] }> {
  const empty = { cwd: baseCwd, files: [] as string[], patterns: [] as string[] };
  if (targets.length === 0) return empty;

  const stats = await Promise.all(
    targets.map(async (t) => {
      try {
        return await FS.stat(Path.resolve(baseCwd, t));
      } catch {
        return null;
      }
    })
  );

  // A lone directory argument keeps the original meaning: it IS the root.
  if (targets.length === 1 && stats[0]?.isDirectory()) {
    return { ...empty, cwd: Path.resolve(baseCwd, targets[0]) };
  }

  const files: string[] = [];
  const patterns: string[] = [];
  for (const [i, target] of targets.entries()) {
    const stat = stats[i];
    if (stat?.isFile()) {
      files.push(Path.resolve(baseCwd, target));
    } else if (stat?.isDirectory()) {
      throw new Error(
        `Cannot mix a directory with other test targets: ${target}\n` +
        `Pass a single directory, or a list of test files.`
      );
    } else if (GLOB_CHARS.test(target)) {
      patterns.push(target);
    } else {
      throw new Error(`No such test file or directory: ${target}`);
    }
  }

  return { cwd: baseCwd, files, patterns };
}

/**
 * Generate entry point that imports the setup file (if any) then all test files.
 * Also injects the two snapshot globals the portable toMatchSnapshot reads (see
 * `internal/snapshot`): the source file identifies the `.snap` file, and the update flag
 * switches compare vs write. Both are read lazily at test-run time, so ESM
 * import hoisting placing them "after" the imports doesn't matter.
 */
function generateTestEntry(
  testFiles: string[],
  platform: string,
  setupFile: string | null,
  updateSnapshots: boolean
): string {
  const toImport = (file: string) => `import "${file.replace(/\\/g, "/")}";`;
  const lines: string[] = [];

  // Per-file isolation means a bun/node shard bundles exactly one source file,
  // so its path is the snapshot-file identity. (Browser bundles many files and
  // its toMatchSnapshot throws, so the file global is only set when unambiguous.)
  if (testFiles.length === 1) {
    lines.push(`globalThis.__LIBUILD_SNAPSHOT_FILE__ = ${JSON.stringify(testFiles[0].replace(/\\/g, "/"))};`);
  }
  lines.push(`globalThis.__LIBUILD_UPDATE_SNAPSHOTS__ = ${updateSnapshots ? "true" : "false"};`);

  if (setupFile) {
    lines.push("// Setup file - runs before all tests");
    lines.push(toImport(setupFile));
  }
  lines.push(...testFiles.map(toImport));

  // The ready flag is the browser runner's start signal. ESM guarantees this
  // statement runs only after EVERY imported module has fully evaluated -
  // including top-level-await continuations, however many macrotasks they
  // span. Scheduler-based starts (queueMicrotask, setTimeout) all lose some
  // race with TLA; this is the only ordering the module system actually
  // promises. Node/bun ignore the flag.
  lines.push("globalThis.__LIBUILD_TEST_READY__ = true;");

  return `// Auto-generated test entry for ${platform}
${lines.join("\n")}
`;
}

/**
 * Check if platform is a browser
 */
function isBrowserPlatform(platform: Platform): platform is "chromium" | "firefox" | "webkit" {
  return platform === "chromium" || platform === "firefox" || platform === "webkit";
}

// Specifiers reachable from `@b9g/libuild/test`'s never-run node/bun branches,
// which browser bundles must not leave as live imports (see the comment at the
// `plugins` option below). Two tiers:
//
// - GLOBAL: node builtins and the runtimes' test modules. These can never
//   meaningfully resolve in a browser bundle from ANY importer, and stubbing
//   them (throw at evaluation, not at bundle time) is what lets consumer code
//   keep runtime-guarded dynamic imports (`if (!isBrowser) await import("fs")`)
//   that never execute in the browser.
// - SCOPED to libuild's own modules: real npm packages a consumer's browser
//   test may legitimately import for itself. Only libuild's internal imports
//   are stubbed; a consumer's own `import {format} from "pretty-format"`
//   resolves normally (bundling the real package, or failing with esbuild's
//   ordinary resolution error - either way, correctly attributed).
const GLOBAL_BROWSER_STUBS = ["bun:test", "node:test", "fs", "node:fs", "module", "node:module", "async_hooks", "node:async_hooks"];
const SCOPED_BROWSER_STUBS = ["expect", "pretty-format"];

/**
 * `libuildDir` is the real (symlink-resolved) directory of the consumer's
 * `@b9g/libuild/test` module - matching esbuild's importer paths, which are
 * also realpaths, so scoping survives linked/vendored installs. When it can't
 * be resolved (a bundle graph that never imports the dispatcher), scoped stubs
 * fall back to global, preserving the old behavior for graphs that can't
 * contain consumer imports of these packages anyway.
 */
function makeBrowserStubPlugin(libuildDir: string | null): ESBuild.Plugin {
  const scoped = new Set(SCOPED_BROWSER_STUBS);
  const all = [...GLOBAL_BROWSER_STUBS, ...SCOPED_BROWSER_STUBS];
  const filter = new RegExp(`^(${all.map((s) => s.replace(/[:.-]/g, "\\$&")).join("|")})$`);

  return {
    name: "libuild-browser-stubs",
    setup(build) {
      build.onResolve({ filter }, (args) => {
        if (scoped.has(args.path) && libuildDir != null && !args.importer.startsWith(libuildDir)) {
          return undefined; // consumer's own import - resolve normally
        }
        return { path: args.path, namespace: "libuild-browser-stub" };
      });
      build.onLoad({ filter: /.*/, namespace: "libuild-browser-stub" }, (args) => ({
        // A throwing module BODY (not throwing exports): anything importing
        // this statically links fine at bundle time, and the throw only fires
        // if the module is initialized at runtime - which only a bug can cause.
        contents: `throw new Error(${JSON.stringify(
          `libuild: "${args.path}" is not available in the browser test bundle`
        )});`,
        loader: "js",
      }));
    },
  };
}

/**
 * libuild's ESM-only policy, applied to the test runner: a package that
 * explicitly declares `"type": "commonjs"` is refused for the WHOLE run, on
 * every platform (issue #21; the policy statement and rationale live with
 * `packageTypeRefusalMessage` in libuild.ts, and `build` enforces the same).
 *
 * Returns the refusal message, or null. Exported for direct unit testing.
 */
export async function packageTypeRefusal(cwd: string): Promise<string | null> {
  // Walk UP to the nearest package.json, exactly as node and esbuild resolve
  // the governing manifest - `libuild test test/` roots discovery inside a
  // subdirectory, but the declaration that poisons classification lives at
  // the package root above it.
  for (let dir = Path.resolve(cwd); ; dir = Path.dirname(dir)) {
    try {
      const packageType = JSON.parse(await FS.readFile(Path.join(dir, "package.json"), "utf-8")).type;
      return packageType === "commonjs" ? packageTypeRefusalMessage() : null;
    } catch {
      // keep walking
    }
    if (dir === Path.dirname(dir)) return null; // filesystem root, nothing declared
  }
}

/** Where the consumer's `@b9g/libuild` build actually lives (realpath), for
 * stub scoping. Resolved via the `./package.json` export because it carries no
 * conditions - `./test` is import-only, which a require-based resolve can't
 * see. Node's resolver follows symlinks like esbuild does, so the two agree on
 * linked installs. Null when unresolvable. */
function resolveLibuildDir(cwd: string): string | null {
  try {
    const req = createRequire(Path.join(cwd, "package.json"));
    return Path.dirname(req.resolve("@b9g/libuild/package.json"));
  } catch {
    return null;
  }
}

// Loader by extension, for plugins that read source files themselves.
function loaderFor(path: string): ESBuild.Loader {
  const ext = Path.extname(path).toLowerCase();
  return ext === ".ts" || ext === ".mts" ? "ts"
    : ext === ".tsx" ? "tsx"
    : ext === ".jsx" ? "jsx"
    : "js";
}

/**
 * Keep `import.meta.url` / `.dirname` / `.filename` pointing at each SOURCE
 * file instead of the bundle. Bundling collapses every module's location to
 * the temp bundle dir, which silently breaks the
 * fixtures-next-to-the-test pattern (`new URL("./fixtures/x.json",
 * import.meta.url)`, `import.meta.dirname`) with failures that read as bugs
 * in the code under test - fold lost 3 of 20 files to this and the symptoms
 * looked like formatter defects.
 *
 * esbuild has no per-file define, so the standard sidestep: `define` maps the
 * three member expressions to bare identifiers, and this plugin prepends a
 * one-line `var` declaration binding them to the source file's real location
 * in every in-bundle file that mentions `import.meta`. One line, appended
 * BEFORE the original first line without a newline, so line numbers in stack
 * traces don't shift. esbuild renames the vars per module, so each file keeps
 * its own values. Only `import.meta` files pay; everything else loads
 * natively. (`import.meta` used bare, or other properties, still see the
 * bundle - only the three path-shaped members are redirected.)
 */
const IMPORT_META_DEFINE = {
  "import.meta.url": "__libuild_import_meta_url",
  "import.meta.dirname": "__libuild_import_meta_dirname",
  "import.meta.filename": "__libuild_import_meta_filename",
  // The CJS globals too: raw bun provides them even in transpiled TS, so
  // jest-heritage suites are full of them - and an ESM bundle has neither.
  // Same per-file identity, same rewrite.
  "__dirname": "__libuild_import_meta_dirname",
  "__filename": "__libuild_import_meta_filename",
};


const IN_SOURCE_PATTERNS = ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx"];

/**
 * In-source tests live in ordinary source files, so the `*.test.*` globs never
 * see them. Find them by scanning for the canonical guard (see LITEST_GUARD):
 * cheap, no parsing, and narrow enough that a file merely mentioning the
 * property in prose is not mistaken for a suite.
 *
 * Rooted at `src/` when it exists - that is the only tree libuild builds, so it
 * bounds the scan instead of reading every file in the repository.
 */
export async function findInSourceTestFiles(cwd: string): Promise<string[]> {
  const srcDir = Path.join(cwd, "src");
  const root = await FS.stat(srcDir).then((st) => st.isDirectory(), () => false)
    ? srcDir
    : cwd;
  const candidates = await findTestFiles(root, IN_SOURCE_PATTERNS);
  const hits = await Promise.all(
    candidates.map(async (file) => {
      if (file.endsWith(".d.ts")) return null;
      const contents = await FS.readFile(file, "utf-8").catch(() => "");
      return LITEST_GUARD.test(contents) ? file : null;
    })
  );
  return hits.filter((file): file is string => file !== null);
}

/** The identifier `import.meta.litest` becomes. */
const LITEST_API_BINDING = "__libuild_litest_api";

/**
 * What the inject shim imports to get the test API.
 *
 * Consumers get the package specifier, which `packages: "external"` keeps
 * external on node/bun exactly as it keeps the test files' own imports - the
 * externalization reasoned about at the `plugins` option below applies
 * unchanged. libuild's own repository has no self-link (nothing installs a
 * package into itself), so there the shim falls back to this module's sibling
 * `test` source, letting libuild run in-source tests on itself.
 */
async function litestApiSpecifier(cwd: string): Promise<string> {
  // Ask the question the RUNTIME will ask, not the one `createRequire` answers:
  // the bundle resolves this specifier from the temp dir, which mirrors cwd's
  // node_modules chain (see runTests). A build-time resolve is not the same
  // question - it finds bun's global install cache, which that mirror does not
  // reproduce, and the bundle then fails to load.
  for (let dir = Path.resolve(cwd); ; dir = Path.dirname(dir)) {
    const installed = Path.join(dir, "node_modules", "@b9g", "libuild");
    if (await FS.stat(installed).then((st) => st.isDirectory(), () => false)) {
      return "@b9g/libuild/test";
    }
    if (dir === Path.dirname(dir)) break;
  }
  // Not installed anywhere above cwd: libuild running on its own repository.
  for (const relative of ["../test.ts", "./test.js"]) {
    const candidate = fileURLToPath(new URL(relative, import.meta.url));
    if (await FS.stat(candidate).then(() => true, () => false)) return candidate;
  }
  return "@b9g/libuild/test"; // let esbuild report the resolution failure
}

/**
 * The import that hands a file the test API, for a file that references
 * `import.meta.litest`. Added per file at load time rather than injected into
 * the whole bundle: the test module has side effects and cannot be tree-shaken
 * back out, so a bundle whose graph never uses the marker must not import it.
 */
function litestImport(specifier: string): string {
  return `import * as ${LITEST_API_BINDING} from ${JSON.stringify(specifier)};\n`;
}

/**
 * Loads source files for a test bundle: adds the litest import to files that
 * reference the marker and, on node/bun, the per-file import.meta bindings.
 * One onLoad for both, since only one plugin's onLoad may claim a path.
 */
function makeSourcePlugin(litestSpecifier: string, nodeImportMeta: boolean): ESBuild.Plugin {
  return {
    name: "libuild-test-source",
    setup(build) {
      build.onLoad({ filter: /\.(ts|tsx|mts|js|jsx|mjs)$/ }, async (args) => {
        const contents = await FS.readFile(args.path, "utf-8");
        const litest = contents.includes(LITEST_MARKER);
        const meta = nodeImportMeta &&
          (contents.includes("import.meta") || contents.includes("__dirname") || contents.includes("__filename"));
        if (!litest && !meta) {
          return undefined; // load natively
        }
        let prefix = "";
        if (litest) prefix += litestImport(litestSpecifier);
        if (meta) {
          const url = pathToFileURL(args.path).href;
          prefix +=
            `var __libuild_import_meta_url = ${JSON.stringify(url)}, ` +
            `__libuild_import_meta_dirname = ${JSON.stringify(Path.dirname(args.path))}, ` +
            `__libuild_import_meta_filename = ${JSON.stringify(args.path)}; `;
        }
        return {
          contents: prefix + contents,
          loader: loaderFor(args.path),
          resolveDir: Path.dirname(args.path),
        };
      });
    },
  };
}

/**
 * Bundle tests for a specific platform.
 * Exported for tests that assert externalization behavior.
 */
export async function bundleTests(
  testFiles: string[],
  platform: Platform,
  outDir: string,
  cwd: string,
  id: string = "",
  setupFile: string | null = null,
  updateSnapshots: boolean = false,
  sourcemap: boolean = false
): Promise<string> {
  const entryContent = generateTestEntry(testFiles, platform, setupFile, updateSnapshots);
  // A per-shard id keeps concurrent per-file bundles from clobbering each other.
  const suffix = id ? `-${id}` : "";
  const entryPath = Path.join(outDir, `entry-${platform}${suffix}.ts`);
  const isBrowser = isBrowserPlatform(platform);
  const outPath = Path.join(outDir, `bundle-${platform}${suffix}.js`);

  // The temp dir declares itself an ES module package. This is what makes the
  // `.js` bundles load as ESM under node in consumers WITHOUT a
  // `"type": "module"` of their own, and what keeps the generated entry
  // classified as ESM by esbuild. libuild is ESM-only, so this is stated once
  // here rather than encoded per-file with .mjs extensions. "wx" so a caller
  // pointing outDir at a real project directory never clobbers its manifest.
  await FS.writeFile(Path.join(outDir, "package.json"), '{"type":"module"}\n', { flag: "wx" })
    .catch(() => {});

  await FS.writeFile(entryPath, entryContent);

  // `import.meta.litest` is the test API in every test bundle, for every file
  // in it - the same expression a library build defines as undefined and
  // strips. A source file can gate test-only checks on it and have them run
  // under test and vanish from the build. The API import is added per file,
  // only to files that reference the marker (see makeSourcePlugin).
  const litestSpecifier = await litestApiSpecifier(cwd);

  // For Node/Bun, inject a require shim for CJS interop of external deps.
  // Namespaced import: a plain \`import { createRequire }\` collides with any
  // consumer file that imports createRequire itself (found self-hosting our
  // own suite - its test file imports this very module). \`require\` stays
  // \`require\`: that name IS the shim's purpose, and esbuild scope-renames
  // consumer declarations away from bundle top level.
  const requireShim = `
import * as __libuild_node_module from "module";
const require = __libuild_node_module.createRequire(import.meta.url);
`;

  const buildOptions: ESBuild.BuildOptions = {
    entryPoints: [entryPath],
    // Paths in the output are recorded relative to this, so the bundle's
    // content does not carry the run's random temp directory name.
    absWorkingDir: outDir,
    bundle: true,
    format: "esm",
    // On node, bun and deno a dynamic import becomes a file of its own. In a
    // single file esbuild turns every module behind an `import()` into a
    // function that is awaited by its importers; when those modules import
    // each other in a circle and one of them has a top-level await, each
    // waits on the other and the `import()` never settles - the test hangs
    // until the timeout. As separate files the runtime links them as the
    // ES modules they are. A file without `import()` still builds to one
    // file. A browser bundle is served as a single script, so it stays one.
    ...(isBrowser
      ? { outfile: outPath }
      : {
        outdir: outDir,
        entryNames: `bundle-${platform}${suffix}`,
        // Per shard: shards share outDir and build at the same time.
        chunkNames: `bundle-${platform}${suffix}-chunks/[name]-[hash]`,
        splitting: true,
        metafile: true,
      }),
    // Coverage is recorded against the bundle; the map is what carries it
    // back to the source lines.
    sourcemap,
    platform: isBrowser ? "browser" : "node",
    // es2022, not es2020: the `@b9g/libuild/test` dispatcher selects its backend
    // with top-level await, which es2020 can't emit (esbuild errors). TLA in ES
    // modules is supported by every browser Playwright drives.
    target: isBrowser ? "es2022" : "node20",
    // `@b9g/libuild/test` is the single platform-aware entry; it resolves
    // normally (no aliasing) and picks its backend at runtime. On node/bun it
    // stays external (packages: "external") and resolves from the consumer's
    // node_modules. Externalizing node_modules is also how the *built* package
    // runs and avoids bundling bundle-hostile deps like jsdom. On browser the
    // dispatcher is bundled, and its never-run node/bun branches reference
    // `bun:test`/`node:test`/`expect` and the snapshot chunk's `node:fs`/
    // `pretty-format`. Those used to be marked `external` - which left them as
    // LIVE dynamic imports, forcing esbuild to give the dispatcher a lazy async
    // wrapper; importers then needed `await init_test()` at their own top
    // level, and (depending on the esbuild version's wrapper choice) that
    // `await` could land inside a non-async wrapper, making the whole bundle a
    // syntax error before a single test ran. Stubbing resolves them INSIDE the
    // bundle instead: the dispatcher stays plain ESM with its top-level await
    // at genuine top level. The stubs throw if ever actually evaluated - which
    // the browser branch never does.
    ...(isBrowser
      ? { plugins: [assetImportsPlugin({root: cwd, mode: "source"}), makeBrowserStubPlugin(resolveLibuildDir(cwd)), makeSourcePlugin(litestSpecifier, false)] }
      : { packages: "external" as const, plugins: [assetImportsPlugin({root: cwd, mode: "source"}), makeSourcePlugin(litestSpecifier, true)] }),
    // Inject require shim for node/bun to handle CJS deps like expect/chalk
    ...(isBrowser ? {} : { banner: { js: requireShim } }),
    // Define for dead code elimination; on node/bun also redirect the three
    // path-shaped import.meta members to per-file bindings (see
    // makeSourcePlugin). Browser bundles keep the bundle-relative
    // meaning - there is no source filesystem in a page.
    define: {
      "process.env.NODE_ENV": '"test"',
      // In-source tests: the guard that strips the block from a library build
      // is the same expression that hands it the test API here. Computed, so
      // this file does not contain the marker it scans other files for.
      [LITEST_MARKER]: LITEST_API_BINDING,
      ...(isBrowser ? {} : IMPORT_META_DEFINE),
    },
    logLevel: "warning",
  };

  const built = await esbuildBuild(buildOptions);
  if (sourcemap) {
    // esbuild writes sources relative to the built file, which sits in a
    // temp dir far from the project; a coverage writer given
    // "../../../../src/x.ts" mangles the relative path it prints. Absolute
    // sources leave every tool downstream to compute its own.
    const mapPaths = built.metafile
      ? Object.keys(built.metafile.outputs).filter((output) => output.endsWith(".map")).map((output) => Path.resolve(outDir, output))
      : [`${outPath}.map`];
    for (const mapPath of mapPaths) {
      const map = JSON.parse(await FS.readFile(mapPath, "utf-8"));
      map.sources = map.sources.map((source: string) => Path.resolve(Path.dirname(mapPath), source));
      await FS.writeFile(mapPath, JSON.stringify(map));
    }
  }

  return outPath;
}

// A trailing TAP directive marks a test as todo or skipped, e.g.
// "not ok 5 - name # TODO" or "ok 3 - name # SKIP". These are NOT failures.
// The lookbehind ignores an escaped "\#", which node uses for a literal "#"
// inside a test description (so a test literally named "... # TODO" isn't
// mistaken for a directive).
const TAP_DIRECTIVE = /(?<!\\)#\s*(TODO|SKIP)\b/i;

/**
 * Parse TAP output to extract test results.
 * Node TAP output uses "type: 'test'" for actual tests vs "type: 'suite'" for
 * describe blocks, and marks todo/skip tests with a trailing directive. Prefer
 * node's authoritative summary lines (# pass / # fail / # todo / # skipped) for
 * the counts; fall back to a directive-aware per-test tally if they're absent.
 * Exported for unit testing.
 */
export function parseTapOutput(output: string, syntheticName?: string): { passed: number; failed: number; errors: Array<{ name: string; error: string }>; skipped: number; todo: number; completed: boolean } {
  output = stripAnsi(output); // forced color must not corrupt the TAP tokens
  const errors: Array<{ name: string; error: string }> = [];

  let tallyPassed = 0;
  let tallyFailed = 0;
  let tallySkipped = 0;
  let tallyTodo = 0;
  // Suites that failed of their OWN error - a throw in a describe() callback
  // body during registration. Node reports these as `not ok` with
  // `failureType: 'testCodeFailure'`, but counts them under `# suites`, NOT
  // `# fail`, and still exits 0 - so a runner trusting the summary (or the
  // exit code) reports green while every test registered after the throw
  // silently never runs (issue #23). Suites that are `not ok` merely because
  // a CHILD failed carry `failureType: 'subtestsFailed'` and must NOT count,
  // or every ordinary failure would be double-counted through its parents.
  let suiteFailed = 0;

  // Per-entry state machine: each `ok`/`not ok` line opens an entry, its YAML
  // block (type / failureType / error) accumulates onto it, and the next
  // entry (or EOF) finalizes it. The tally can't happen at the `type:` line
  // as it used to - `failureType` and `error` come after it in the block.
  let current: { name: string; notOk: boolean; type?: string; failureType?: string; error?: string } | null = null;

  // When a file registers NO tests, node fabricates one passing test entry
  // named with the file's path and reports "# pass 1" - so a shared helper
  // picked up by the test glob shows as "1 passed" (fold's tests/helpers.js).
  // Files with real tests never get the synthetic entry (or every file would
  // inflate its count by one). The caller passes the bundle's basename;
  // a passing test whose name ends with it is the fabrication, not a test.
  let syntheticSeen = 0;

  const finalize = () => {
    if (!current) return;
    if (current.type === "test") {
      if (syntheticName && !current.notOk && current.name.endsWith(syntheticName)) {
        syntheticSeen++;
        current = null;
        return;
      }
      const directive = current.name.match(TAP_DIRECTIVE);
      const kind = directive ? directive[1].toUpperCase() : null;
      if (kind === "SKIP") {
        tallySkipped++;
      } else if (kind === "TODO") {
        tallyTodo++;
      } else if (current.notOk) {
        tallyFailed++;
        errors.push({ name: current.name, error: current.error ?? "Test failed" });
      } else {
        tallyPassed++;
      }
    } else if (current.type === "suite" && current.notOk && current.failureType !== "subtestsFailed") {
      suiteFailed++;
      errors.push({
        name: `suite "${current.name}" threw during registration`,
        error: (current.error ?? "error during suite registration") +
          " - tests declared after the throw never registered",
      });
    }
    current = null;
  };

  for (const line of output.split("\n")) {
    // TAP format: "ok 1 - test name" or "not ok 1 - test name"
    const okMatch = line.match(/^\s*ok \d+ - (.+)/);
    const notOkMatch = line.match(/^\s*not ok \d+ - (.+)/);
    if (okMatch || notOkMatch) {
      finalize();
      current = { name: (okMatch ?? notOkMatch)![1], notOk: notOkMatch != null };
      continue;
    }
    if (!current) continue;
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\s*type: ['"]?(\w+)/))) {
      current.type = m[1];
    } else if ((m = line.match(/^\s*failureType: ['"]?(\w+)/))) {
      current.failureType = m[1];
    } else if ((m = line.match(/^\s*error: '(.*)'\s*$/))) {
      current.error = m[1];
    }
  }
  finalize();

  // Node's TAP reporter emits an authoritative summary; trust it for the counts
  // when present (the hand tally above still supplies failing-test names).
  // Registration-failed suites are ADDED on top: node's `# fail` deliberately
  // excludes them (they count under `# suites`), which is exactly the blind
  // spot being closed.
  const summary = (label: string): number | null => {
    const m = output.match(new RegExp(`^#\\s*${label}\\s+(\\d+)`, "m"));
    return m ? parseInt(m[1], 10) : null;
  };

  // "completed" means the child actually ran to a result summary. A run that
  // was killed or crashed before finishing produces neither a `# tests` line
  // nor any `type: 'test'` line - it must not be mistaken for a clean 0/0 pass.
  const completed = summary("tests") !== null
    || (tallyPassed + tallyFailed + tallySkipped + tallyTodo + suiteFailed) > 0;

  return {
    // The synthetic file-entry (if seen) is inside node's own "# pass" count
    // too, so it is subtracted from the summary path as well as the tally.
    passed: Math.max(0, (summary("pass") ?? tallyPassed + syntheticSeen) - syntheticSeen),
    failed: (summary("fail") ?? tallyFailed) + suiteFailed,
    skipped: summary("skipped") ?? tallySkipped,
    todo: summary("todo") ?? tallyTodo,
    errors,
    completed,
  };
}

// How long a timed-out child gets to die politely before we SIGKILL it.
const KILL_GRACE_MS = 5000;

interface SpawnResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** We killed it for exceeding the per-file timeout (authoritative, not inferred) */
  timedOut: boolean;
  /** The process could not be spawned at all */
  error: Error | null;
}

/**
 * Spawn one test shard and capture its output.
 *
 * The timeout is enforced here rather than via spawn's own `timeout` option so
 * that "we killed this for running too long" is a fact we RECORD instead of one
 * we try to reconstruct from the exit status afterwards. Reconstruction is
 * exactly what failed in issue #18: node traps our SIGTERM and exits (1, null),
 * which is indistinguishable from an ordinary failing run by exit status alone.
 */
async function spawnShard(command: string, args: string[], timeout: number, env: NodeJS.ProcessEnv = {}): Promise<SpawnResult> {
  const { spawn } = await import("child_process");

  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...CHILD_ENV, ...env },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // Capture only - the per-file orchestrator prints a grouped line and dumps
    // this output on failure (streaming live would interleave across shards).
    child.stdout?.on("data", (data) => { stdout += data.toString(); });
    child.stderr?.on("data", (data) => { stderr += data.toString(); });

    let graceTimer: NodeJS.Timeout | undefined;
    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      // A wedged runner (or one trapping SIGTERM) must not hang the suite.
      graceTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, timeout);

    const done = (result: Omit<SpawnResult, "stdout" | "stderr" | "timedOut">) => {
      clearTimeout(killTimer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve({ stdout, stderr, timedOut, ...result });
    };

    child.on("close", (code, signal) => done({ code, signal, error: null }));
    child.on("error", (error) => done({ code: null, signal: null, error }));
  });
}

/**
 * Decide whether a finished shard counts as a successful run, and if not, why.
 * Returns null when the run is trustworthy, otherwise a human-readable reason.
 *
 * A shard is only green when it ran to a result summary, wasn't killed, AND
 * exited cleanly. That last clause is issue #18: on timeout node prints the TAP
 * lines for the tests it managed to finish, then exits (1, null). The old check
 * looked only at "did we see test lines" and "was there a signal", so a timeout
 * read as a clean partial pass - the file's remaining tests silently evaporated
 * from the totals and the suite stayed green.
 */
export function shardFailure(run: {
  completed: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  failed: number;
  timeout: number;
  /** Tests that produced a result before the process died */
  finished: number;
  /** Tests the file registered, when the child got far enough to report it */
  registered?: number | null;
}): string | null {
  // A child that finished cleanly inside the kill-grace window is NOT a
  // timeout failure: the timer fires unconditionally, but if the run produced
  // a complete summary and exited 0 before dying, nothing was lost. Without
  // this, a file finishing at the buzzer reports the nonsense "N of N
  // test(s) finished, the rest never ran".
  const finishedCleanly = run.completed && run.signal == null && run.code === 0;
  if (run.timedOut && !finishedCleanly) {
    // The denominator is what turns "some tests were lost" into "how many".
    // Suppress it when it's inconsistent (finished > registered): the count
    // misses registration paths we don't wrap, and a denominator smaller
    // than the numerator is worse than none.
    const of = run.registered != null && run.registered >= run.finished
      ? `${run.finished} of ${run.registered}`
      : `${run.finished}`;
    return `timed out after ${run.timeout}ms - ${of} test(s) finished, the rest never ran ` +
      `(raise --timeout, or split the file)`;
  }
  if (run.signal != null) return `killed by ${run.signal} (out of memory?)`;
  if (!run.completed) return `exited ${run.code ?? "?"} without producing a test summary`;
  // Completed, but the runner still reported failure while naming no failing
  // test: the file aborted somewhere we can't see (unhandled rejection, a
  // runner-level error). Tests went missing, so this is red, not green.
  if (run.code !== 0 && run.failed === 0) {
    return `exited ${run.code} but reported no failing tests - tests may not have run`;
  }
  return null;
}

/**
 * Run tests in Node.js using node:test
 */
async function runNodeTests(bundlePath: string, timeout: number, env: NodeJS.ProcessEnv = {}): Promise<ShardRun> {
  // The file runs in this one process, not under `--test`: that is an
  // orchestrator which spawns a second node per file, about half the cost of
  // a shard. Without it, a test's own output is no longer set apart from the
  // results on stdout - a test printing "not ok 1 - x" would be counted - so
  // the results go to a file of their own.
  const reportPath = `${bundlePath}.tap`;
  const { stdout, stderr, code, signal, timedOut, error } =
    await spawnShard("node", ["--test-reporter=tap", `--test-reporter-destination=${reportPath}`, bundlePath], timeout, env);

  if (error) {
    return {
      result: { platform: "node", passed: 0, failed: 1, errors: [{ name: "spawn error", error: error.message }], skipped: 0, todo: 0 },
      output: error.message,
    };
  }

  const report = await FS.readFile(reportPath, "utf-8").catch(() => "");
  const { passed, failed, errors, skipped, todo, completed: summarized } = parseTapOutput(report, Path.basename(bundlePath));
  // A file that registers no tests leaves node:test unstarted, and it writes
  // no report at all. A clean exit with nothing reported is a run of zero.
  const completed = summarized || (report.trim() === "" && code === 0 && signal == null && !timedOut);
  const reason = shardFailure({
    completed, code, signal, timedOut, failed, timeout,
    finished: passed + failed + skipped + todo,
    registered: parseRegistered(stdout),
  });

  return {
    result: {
      platform: "node",
      passed,
      failed: reason ? Math.max(failed, 1) : failed,
      errors: reason ? [...errors, { name: "node test process did not complete", error: reason }] : errors,
      skipped,
      todo,
      filtered: parseRegisteredFiltered(stdout),
    },
    output: stripRegistered(report + stdout + stderr),
    markers: stdout,
  };
}

/**
 * Run tests in Deno.
 *
 * Deno bridges `node:test` into its own runner, so the bundle and the
 * `@b9g/libuild/test` backend are the node ones - `deno run` would register the
 * tests and never run them, which is why this is `deno test`.
 *
 * Counts come from a JUnit report rather than the summary line, which counts a
 * `describe` as one test and its children as steps. The report keeps the
 * default reporter on stdout, where a test's own output (and the registration
 * marker) still is; `--reporter=junit` and `--reporter=tap` both swallow it.
 */
async function runDenoTests(bundlePath: string, timeout: number): Promise<ShardRun> {
  const reportPath = `${bundlePath}.junit.xml`;
  const { stdout, stderr, code, signal, timedOut, error } =
    await spawnShard("deno", ["test", "--allow-all", "--no-check", `--junit-path=${reportPath}`, bundlePath], timeout);

  if (error) {
    return {
      result: { platform: "deno", passed: 0, failed: 1, errors: [{ name: "spawn error", error: error.message }], skipped: 0, todo: 0 },
      output: error.message,
    };
  }

  const report = await FS.readFile(reportPath, "utf-8").catch(() => "");
  const parsed = parseDenoReport(report);
  const { failed, errors, completed } = parsed;
  // Deno lists a describe block with nothing in it as a passing test, which
  // -t makes common: a block whose every test was filtered out. The file
  // counted its empty blocks, so that many of the passes are not tests.
  const passed = Math.max(0, parsed.passed - parseEmptySuites(stdout));
  // Deno reports a todo test as skipped. The file itself counted how many it
  // registered as todo, so that many of the skipped are todo.
  const todo = Math.min(parseRegisteredTodo(stdout) ?? 0, parsed.skipped);
  const skipped = parsed.skipped - todo;
  const reason = shardFailure({
    completed, code, signal, timedOut, failed, timeout,
    finished: passed + failed + skipped + todo,
    registered: parseRegistered(stdout),
  });

  return {
    result: {
      platform: "deno",
      passed,
      failed: reason ? Math.max(failed, 1) : failed,
      errors: reason ? [...errors, { name: "deno test process did not complete", error: reason }] : errors,
      skipped,
      todo,
      filtered: parseRegisteredFiltered(stdout),
    },
    output: stripRegistered(stdout + stderr),
    markers: stdout,
  };
}

const XML_ENTITIES: Record<string, string> = {
  "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&",
};

function decodeXml(text: string): string {
  return text.replace(/&(?:lt|gt|quot|apos|amp);/g, (entity) => XML_ENTITIES[entity]);
}

/**
 * Parse Deno's JUnit report into the same shape the other runtimes report.
 *
 * A `describe` produces a testcase of its own that stands for the block, and
 * its children appear as separate testcases named "block > test". Counting the
 * block would report a suite as a test and, when a child fails, report the
 * failure twice - so any name that some other testcase extends with " > " is a
 * block, not a test.
 *
 * Deno maps node:test's skip AND todo to <skipped/>, so todo is 0 here; the
 * caller tells them apart from the count the file reported (see
 * parseRegisteredTodo).
 */
export function parseDenoReport(xml: string): { passed: number; failed: number; errors: Array<{ name: string; error: string }>; skipped: number; todo: number; completed: boolean } {
  const cases: Array<{ name: string; failure: string | null; skipped: boolean }> = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = decodeXml(m[1].match(/\bname="([^"]*)"/)?.[1] ?? "");
    const body = m[3] ?? "";
    const failure = body.includes("<failure")
      ? decodeXml(body.match(/<failure\b[^>]*\bmessage="([^"]*)"/)?.[1] ?? "Test failed")
      : null;
    cases.push({ name, failure, skipped: body.includes("<skipped") });
  }

  const blocks = new Set<string>();
  for (const { name } of cases) {
    const parts = name.split(" > ");
    for (let i = 1; i < parts.length; i++) blocks.add(parts.slice(0, i).join(" > "));
  }

  let passed = 0, failed = 0, skipped = 0;
  const errors: Array<{ name: string; error: string }> = [];
  for (const entry of cases) {
    if (blocks.has(entry.name)) continue;
    if (entry.skipped) {
      skipped++;
    } else if (entry.failure !== null) {
      failed++;
      errors.push({ name: entry.name, error: entry.failure });
    } else {
      passed++;
    }
  }

  return { passed, failed, skipped, todo: 0, errors, completed: /<testsuites\b/.test(xml) };
}

/**
 * Parse Bun test output to extract test results
 * Format: "N pass", "N fail"
 */
export function parseBunOutput(output: string): { passed: number; failed: number; errors: Array<{ name: string; error: string }>; skipped: number; todo: number; completed: boolean } {
  output = stripAnsi(output); // forced color must not corrupt the summary tokens
  const errors: Array<{ name: string; error: string }> = [];

  // Match "N pass" / "N fail" / "N skip" / "N todo" summary lines. skip/todo
  // matter beyond display: the registration count (see parseRegistered)
  // includes .skip/.todo registrations, so the "x of y" numerator must too,
  // or a skip-heavy file reads as having lost tests it never intended to run.
  const count = (label: string): number | null => {
    const matches = [...output.matchAll(new RegExp(`^\\s*(\\d+)\\s+${label}`, "gm"))];
    const last = matches.at(-1);
    return last ? parseInt(last[1], 10) : null;
  };
  const passMatch = count("pass");
  const failMatch = count("fail");

  // Bun always prints a "N pass"/"N fail" summary on a completed run; its
  // absence means the child was killed or crashed before finishing.
  const completed = passMatch !== null || failMatch !== null;

  return {
    passed: passMatch ?? 0,
    failed: failMatch ?? 0,
    skipped: count("skip") ?? 0,
    todo: count("todo") ?? 0,
    errors,
    completed,
  };
}

/**
 * Run tests in Bun
 */
async function runBunTests(bundlePath: string, timeout: number): Promise<ShardRun> {
  const { stdout, stderr, code, signal, timedOut, error } =
    // Pass the budget through as bun's PER-TEST timeout too: bun defaults to
    // 5s per test, so without this a legitimately slow test dies inside the
    // shard long before the per-file budget matters - "--timeout 60000"
    // silently didn't apply to the failures users actually saw (fold's
    // corpus tests). A single test can never legitimately exceed its file's
    // budget, so one number serves both. (node has no default per-test cap,
    // and its --test-timeout flag postdates our supported floor, so node is
    // governed by the file budget alone.)
    await spawnShard("bun", ["test", "--timeout", String(timeout), bundlePath], timeout);

  if (error) {
    return {
      result: { platform: "bun", passed: 0, failed: 1, errors: [{ name: "spawn error", error: error.message }] },
      output: error.message,
    };
  }

  const output = stdout + stderr;
  const { passed, failed, errors, skipped, todo, completed } = parseBunOutput(output);
  const reason = shardFailure({
    completed, code, signal, timedOut, failed, timeout,
    finished: passed + failed + skipped + todo,
    registered: parseRegistered(output),
  });

  return {
    result: {
      platform: "bun",
      passed,
      failed: reason ? Math.max(failed, 1) : failed,
      errors: reason ? [...errors, { name: "bun test process did not complete", error: reason }] : errors,
      skipped,
      todo,
      filtered: parseRegisteredFiltered(output),
    },
    output: stripRegistered(output),
    markers: output,
  };
}

// ---------------------------------------------------------------------------
// How long each file took last time, so the slowest start first. Files run a
// few at a time, and a run lasts until its last file ends: termdom's slowest
// file takes a minute, and started late it kept six of seven workers idle
// for most of that minute. Kept per platform in the project's own
// node_modules/.cache (a real directory of the project's, not a shared,
// symlinked one), the same rule as the declaration cache.
// ---------------------------------------------------------------------------
type Durations = Record<string, Record<string, number>>;

// The run's root may be a test directory inside the package (libuild test
// tests/), so the package is the nearest directory above it with a
// package.json, and files are recorded relative to that, whatever the root.
function packageRoot(cwd: string): string | null {
  let root = Path.resolve(cwd);
  while (!FSSync.existsSync(Path.join(root, "package.json"))) {
    if (Path.dirname(root) === root) return null;
    root = Path.dirname(root);
  }
  return root;
}

const durationKey = (root: string, file: string): string =>
  Path.relative(root, file).split(Path.sep).join("/");

function durationsPath(cwd: string): string | null {
  if (process.env.LIBUILD_NO_CACHE) return null;
  const root = packageRoot(cwd);
  if (!root) return null;
  const modules = Path.join(root, "node_modules");
  try {
    if (!FSSync.lstatSync(modules).isDirectory()) return null;
  } catch {
    return null;
  }
  return Path.join(modules, ".cache", "libuild", "test-durations.json");
}

async function readDurations(cwd: string): Promise<Durations> {
  const path = durationsPath(cwd);
  if (!path) return {};
  try {
    const parsed = JSON.parse(await FS.readFile(path, "utf-8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function writeDurations(cwd: string, platform: string, durations: Record<string, number>): Promise<void> {
  const path = durationsPath(cwd);
  if (!path) return;
  const all = await readDurations(cwd);
  all[platform] = {...all[platform], ...durations};
  // Files that no longer exist are dropped, so the record stays the size of the suite.
  for (const table of Object.values(all)) {
    for (const rel of Object.keys(table)) {
      if (!FSSync.existsSync(Path.join(packageRoot(cwd) ?? cwd, rel))) delete table[rel];
    }
  }
  try {
    await FS.mkdir(Path.dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    await FS.writeFile(temp, JSON.stringify(all));
    await FS.rename(temp, path);
  } catch {
    // A record that can't be written only costs the ordering next time.
  }
}

/**
 * The files in the order to start them: slowest last time first, and files
 * with no time recorded before all of those, since a new file may be slow.
 * The sort is stable, so files with no times keep their discovery order.
 */
export function orderBySlowest(files: string[], cwd: string, durations: Record<string, number> = {}): string[] {
  const root = packageRoot(cwd) ?? cwd;
  const time = (file: string) => durations[durationKey(root, file)];
  return [...files].sort((a, b) => {
    const ta = time(a), tb = time(b);
    if (ta === undefined || tb === undefined) return (ta === undefined ? 0 : 1) - (tb === undefined ? 0 : 1);
    return tb - ta;
  });
}

/**
 * Run every test file in its OWN process (per-file isolation is the default),
 * with bounded concurrency, and aggregate the shard results. Isolation frees
 * each file's native/off-heap memory at process exit - which bun/JSC never
 * returns within a single long-lived process, so a large jsdom-backed suite
 * would otherwise thrash and never finish - and lets independent files run in
 * parallel. A killed/crashed/timed-out shard counts as a failure (see shardFailure).
 */
async function runShardedPlatform(
  platform: Platform,
  files: string[],
  tempDir: string,
  cwd: string,
  timeout: number,
  setupFile: string | null,
  updateSnapshots: boolean,
  maxConcurrency?: number,
  coverageDir: string | null = null
): Promise<TestResult> {
  const runShard = platform === "bun" ? runBunTests : platform === "deno" ? runDenoTests : runNodeTests;
  // V8 writes one coverage file per process into this directory; node is the
  // only runtime that honors the variable, so only node shards collect.
  const shardEnv: NodeJS.ProcessEnv = coverageDir && platform === "node" ? { NODE_V8_COVERAGE: coverageDir } : {};
  const concurrency = Math.max(1, Math.min(maxConcurrency ?? ((OS.cpus().length || 2) - 1), files.length));

  const agg: TestResult = { platform, passed: 0, failed: 0, errors: [], skipped: 0, todo: 0, filtered: 0 };
  const durations: Record<string, number> = {};
  files = orderBySlowest(files, cwd, (await readDurations(cwd))[platform]);
  let next = 0;

  async function worker() {
    while (true) {
      const i = next++;
      if (i >= files.length) return;
      const file = files[i];
      const rel = Path.relative(cwd, file);

      let shard: ShardRun;
      try {
        const bundle = await bundleTests([file], platform, tempDir, cwd, String(i), setupFile, updateSnapshots, coverageDir !== null);
        const started = performance.now();
        shard = await runShard(bundle, timeout, shardEnv);
        durations[durationKey(packageRoot(cwd) ?? cwd, file)] = Math.round(performance.now() - started);
        shard.result = requireFiltering(shard.result, shard.markers ?? "");
      } catch (error: any) {
        shard = {
          result: { platform, passed: 0, failed: 1, errors: [{ name: rel, error: error?.message ?? String(error) }], skipped: 0, todo: 0 },
          output: "",
        };
      }

      const r = shard.result;
      const failed = r.failed > 0;
      // Build the whole per-file report as one string so concurrent shards
      // don't interleave (a single console.log call is atomic).
      let line = `${failed ? red("✗") : green("✓")} ${rel}: ${green(`${r.passed} passed`)}, ${failed ? red(`${r.failed} failed`) : "0 failed"}`;
      if (r.todo) line += `, ${yellow(`${r.todo} todo`)}`;
      if (r.skipped) line += `, ${dim(`${r.skipped} skipped`)}`;
      if (r.filtered) line += `, ${dim(`${r.filtered} filtered out`)}`;
      if (failed && shard.output.trim()) line += "\n" + shard.output.trimEnd();
      console.log(line);

      agg.passed += r.passed;
      agg.failed += r.failed;
      agg.skipped = (agg.skipped ?? 0) + (r.skipped ?? 0);
      agg.todo = (agg.todo ?? 0) + (r.todo ?? 0);
      agg.filtered = (agg.filtered ?? 0) + (r.filtered ?? 0);
      for (const e of r.errors) agg.errors.push({ name: `${rel} > ${e.name}`, error: e.error });
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  await writeDurations(cwd, platform, durations);
  return agg;
}

/**
 * Run tests in browser using Playwright
 */
async function runBrowserTests(
  bundlePath: string,
  browser: "chromium" | "firefox" | "webkit",
  timeout: number,
  debug: boolean,
  cwd: string,
  testNamePattern?: string
): Promise<TestResult> {
  // Try to import playwright from the test project's node_modules
  let playwright: typeof import("playwright");
  try {
    // Create a require function that resolves from the test project
    const require = createRequire(Path.join(cwd, "package.json"));
    playwright = require("playwright");
  } catch {
    console.error("Playwright is required for browser tests.");
    console.error("Install it with: npm install -D playwright");
    return {
      platform: `browser (${browser})`,
      passed: 0,
      failed: 1,
      errors: [{ name: "setup", error: "Playwright not installed" }],
    };
  }

  const bundleContent = await FS.readFile(bundlePath, "utf-8");

  // Create a simple HTTP server to serve the test
  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>libuild tests</title>
</head>
<body>${testNamePattern ? `
  <script>globalThis.__LIBUILD_TEST_NAME_PATTERN__ = ${JSON.stringify(testNamePattern).replace(/</g, "\\u003c")};</script>` : ""}
  <script type="module" src="/bundle.js"></script>
</body>
</html>`;

  let server: Server;
  let port: number;

  await new Promise<void>((resolve) => {
    server = createServer((req, res) => {
      if (req.url === "/bundle.js") {
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        res.end(bundleContent);
      } else if (req.url === "/") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(html);
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    server.listen(0, () => {
      const addr = server.address();
      port = typeof addr === "object" && addr ? addr.port : 3000;
      resolve();
    });
  });

  const platformName = `browser (${browser})`;
  let browserInstance: import("playwright").Browser | undefined;
  // Uncaught page errors are the ground truth for "the bundle broke": a test
  // file that throws during load produces one here and may register nothing
  // (or only its predecessors). They must reach the RESULT, not just the log.
  const pageErrors: string[] = [];

  try {
    browserInstance = await playwright[browser].launch({
      headless: !debug,
    });

    const context = await browserInstance.newContext();
    const page = await context.newPage();

    // Capture console output
    page.on("console", (msg) => {
      const type = msg.type();
      const text = msg.text();
      if (type === "error") {
        console.error(text);
      } else {
        console.log(text);
      }
    });

    // Capture page errors
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
      console.error("Page error:", err.message);
    });

    await page.goto(`http://localhost:${port}/`);

    // Wait for the run to END, with a STALL timeout rather than a total
    // budget. `timeout` means "per file" on node/bun, but the browser runs
    // the whole suite as one bundle - a single absolute deadline meant a
    // 30-file suite had to finish everything (browser launch included) in
    // one file's allowance, so big suites "timed out" at the default while
    // making steady progress (crank's 602 tests on firefox). Progress -
    // the ready flag, the runner starting, each completed test - resets the
    // clock; `timeout` ms with NO progress is a genuine hang.
    let stalled: string | null = null;
    {
      let lastProgress = "";
      let stallAt = Date.now() + timeout;
      while (true) {
        const state = await page
          .evaluate(() => {
            const t = (globalThis as any).__LIBUILD_TEST__;
            return {
              loaded: t != null,
              ready: (globalThis as any).__LIBUILD_TEST_READY__ === true,
              started: t?.started === true,
              ended: t?.ended === true,
              done: t ? t.passed + t.failed + (t.skipped ?? 0) : 0,
              loadErrors: t ? t.loadErrors.length : 0,
            };
          })
          .catch(() => null); // navigation/crash mid-poll: treated as no progress
        if (state?.ended) break;
        // A load error before the ready flag is unrecoverable - a module body
        // threw, so the entry (and the runner) can never start. Fail NOW with
        // the error, not after a full stall timeout of silence.
        if (state && !state.ready && state.loadErrors > 0) {
          stalled = "a test file threw while loading - the runner can never start";
          break;
        }
        const progress = JSON.stringify(state);
        if (state && progress !== lastProgress) {
          lastProgress = progress;
          stallAt = Date.now() + timeout;
        }
        if (Date.now() > stallAt) {
          stalled = !state?.loaded
            ? "the bundle never evaluated (crashed at load?)"
            : !state.started
              ? "the runner never started - a test file's top-level await may be hung"
              : `stalled after ${state.done} test(s) completed`;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    if (stalled) {
      // Best effort: the page-side capture usually has the precise error even
      // when Playwright's pageerror missed or mangled it.
      const inPage: string[] = await page
        .evaluate(() => (globalThis as any).__LIBUILD_TEST__?.loadErrors ?? [])
        .catch(() => []);
      const detail = [...new Set([...inPage, ...pageErrors])];
      return {
        platform: platformName,
        passed: 0,
        failed: 1,
        errors: [{
          name: "test run never completed",
          error: `${stalled}` +
            (detail.length
              ? `\nerror(s):\n${detail.map((e) => `  ${e}`).join("\n")}`
              : ` (no progress for ${timeout}ms)`),
        }],
      };
    }

    // Get results
    const results = await page.evaluate(() => (globalThis as any).__LIBUILD_TEST__);

    if (debug) {
      console.log("\nDebug mode: browser left open. Press Ctrl+C to exit.");
      await new Promise(() => {}); // Wait forever
    }

    const errors: Array<{ name: string; error: string }> = [...results.errors];
    let failed = results.failed;

    // Phase-aware uncaught errors, recorded IN the page (see noteUncaught in
    // internal/test-browser.ts). Before the runner started: a test file's body
    // aborted mid-registration, everything after it silently never
    // registered - fail. During the run: registration was already complete
    // (the runner starts on the entry's ready flag), so nothing was lost -
    // surface as warnings. Suites that deliberately float unhandled
    // rejections (error-propagation tests) stay green, and behavior no
    // longer depends on which browser routes rejections to `pageerror`.
    for (const e of results.loadErrors ?? []) {
      failed++;
      errors.push({
        name: "uncaught error during load",
        error: `${e} - tests registered after this error never ran`,
      });
    }
    for (const e of results.runtimeErrors ?? []) {
      console.warn(yellow(`⚠ uncaught during run (not a failure): ${e}`));
    }

    // Zero tests out of discovered test files fails: the registration-loss
    // class of bug (see the ready-flag comment in internal/test-browser.ts) produced
    // exactly this shape - files found, nothing registered, exit 0 - which
    // would merge as "suite silently disabled, CI green". A run that was
    // going to be empty never gets here (runTests returns early when no
    // files are found). All-skipped files land in `skipped`, not here.
    // Everything filtered out by -t is not this; runTests reports it.
    if (results.passed + failed + (results.skipped ?? 0) + (results.filtered ?? 0) === 0) {
      failed = 1;
      errors.push({
        name: "no tests ran",
        error: "test files were bundled and loaded, but zero tests registered - " +
          "usually a file that crashed during load (see page errors above) or " +
          "registered its tests too late",
      });
    }

    return {
      platform: platformName,
      passed: results.passed,
      failed,
      errors,
      // An older copy of the browser runner has no filtered count, and
      // ignores -t (see requireFiltering).
      ...(testNamePattern && results.filtered === undefined && results.passed + failed + (results.skipped ?? 0) > 0
        ? { failed: failed + 1, errors: [...errors, UNFILTERED_ERROR] }
        : {}),
      skipped: results.skipped,
      filtered: results.filtered ?? 0,
    };
  } finally {
    server!.close();
    if (browserInstance && !debug) {
      await browserInstance.close().catch(() => {});
    }
  }
}

/**
 * Print test results summary
 */
function printResults(results: TestResult[]): boolean {
  console.log("\n" + "=".repeat(60));
  console.log("Test Results Summary");
  console.log("=".repeat(60));

  let allPassed = true;

  for (const result of results) {
    const ok = result.failed === 0;
    const status = ok ? green("✓") : red("✗");

    let summaryLine = `${status} ${result.platform}: ${green(`${result.passed} passed`)}, ${ok ? "0 failed" : red(`${result.failed} failed`)}`;
    if (result.todo) summaryLine += `, ${yellow(`${result.todo} todo`)}`;
    if (result.skipped) summaryLine += `, ${dim(`${result.skipped} skipped`)}`;
    if (result.filtered) summaryLine += `, ${dim(`${result.filtered} filtered out`)}`;
    console.log(summaryLine);

    if (result.failed > 0) {
      allPassed = false;
      for (const error of result.errors) {
        console.log(`    ${red("✗")} ${error.name}`);
        console.log(`      ${dim(error.error)}`);
      }
    }
  }

  console.log("=".repeat(60));

  return allPassed;
}

/**
 * Turn the shards' V8 coverage files into a report, mapped back to source
 * through the bundles' source maps. c8 does the merging and the remapping;
 * its own default excludes drop test files, and the run's generated entry
 * and shim are dropped by name.
 */
async function reportCoverage(cwd: string, coverageDir: string, coverage: { reporters?: string[]; dir?: string }): Promise<void> {
  const { spawn } = await import("child_process");
  const require = createRequire(import.meta.url);
  const c8 = Path.join(Path.dirname(require.resolve("c8/package.json")), "bin", "c8.js");
  const args = [
    c8, "report",
    `--temp-directory=${coverageDir}`,
    `--reports-dir=${Path.resolve(cwd, coverage.dir ?? "coverage")}`,
    // The bundles live in the run's temp dir, outside the project; without
    // this c8 drops them before their maps can point back inside it.
    "--allow-external",
    "--exclude-after-remap",
    // Passing any --exclude replaces c8's defaults, so the test files it
    // would have dropped are listed here too.
    "--exclude=**/entry-*.ts",
    "--exclude=**/litest-shim.ts",
    "--exclude=**/bundle-*.js",
    "--exclude=**/bundle-*-chunks/**",
    "--exclude=**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
    "--exclude=**/{test,tests,__tests__}/**",
    "--exclude=**/*.d.ts",
    "--exclude=**/coverage/**",
    "--exclude=**/node_modules/**",
    ...(coverage.reporters?.length ? coverage.reporters : ["text"]).map((r) => `--reporter=${r}`),
  ];
  await new Promise<void>((resolve) => {
    const child = spawn("node", args, { cwd, stdio: "inherit", env: CHILD_ENV });
    child.on("close", () => resolve());
    child.on("error", (error) => { console.error(red(`coverage report failed: ${error.message}`)); resolve(); });
  });
}

/**
 * Main test runner
 */
export async function runTests(options: Partial<TestRunnerOptions> = {}): Promise<boolean> {
  const files = options.files ?? [];
  const opts: Required<TestRunnerOptions> = {
    cwd: options.cwd || process.cwd(),
    // Naming files explicitly means "run exactly these" - don't also glob the
    // tree back in (issue #19).
    patterns: options.patterns ?? (files.length ? [] : defaultPatternsFor(options.cwd || process.cwd())),
    files,
    platforms: options.platforms || ["bun"],
    debug: options.debug || false,
    timeout: options.timeout || 60000,
    updateSnapshots: options.updateSnapshots || false,
    concurrency: options.concurrency ?? Math.max(1, (OS.cpus().length || 2) - 1),
    coverage: options.coverage ?? {},
    testNamePattern: options.testNamePattern ?? "",
  };

  if (opts.testNamePattern) {
    try {
      new RegExp(opts.testNamePattern);
    } catch (error: any) {
      console.error(red(`libuild test: -t ${JSON.stringify(opts.testNamePattern)} is not a regular expression: ${error.message}`));
      return false;
    }
    CHILD_ENV[TEST_NAME_PATTERN_ENV] = opts.testNamePattern;
  } else {
    delete CHILD_ENV[TEST_NAME_PATTERN_ENV];
  }

  // ESM-only, enforced for the whole run: a "type": "commonjs" package is
  // refused on every platform, not just where it happens to break.
  const refusal = await packageTypeRefusal(opts.cwd);
  if (refusal) {
    console.error(red(`libuild test: ${refusal}`));
    return false;
  }

  console.log("Finding test files...");
  const { testFiles, setupFile } = await collectTests(opts.cwd, opts.patterns, opts.files);

  if (testFiles.length === 0) {
    // An explicit selection that matches nothing is a mistake worth failing on:
    // silently "passing" is how a typo'd path or stale --filter becomes a green
    // run. Plain discovery finding nothing stays a no-op success.
    const explicit = opts.files.length > 0 || options.patterns != null;
    console.log(explicit ? red("No test files matched the given files/patterns.") : "No test files found.");
    return !explicit;
  }

  console.log(`Found ${testFiles.length} test file(s)`);
  if (setupFile) {
    console.log(`Using setup file: ${Path.relative(opts.cwd, setupFile)}`);
  }

  // Bundles live in the OS temp directory, NOT in the project - a cwd-local
  // dir was annoying (gitignore noise, litter after a crashed run) and had a
  // real collision: two simultaneous runs in one project shared it and each
  // run's cleanup deleted the other's bundles. mkdtemp gives every run its
  // own directory.
  //
  // The catch: bundles resolve their EXTERNALIZED packages by walking up from
  // their own location, which is why the dir was under cwd in the first
  // place. The up-walk is reproduced inside the temp dir instead: one nested
  // level per ancestor of cwd that has a node_modules (outermost first), each
  // level symlinking to the real thing - so a hoisted workspace member finds
  // the root's node_modules exactly as it would from cwd, and everything in
  // between is preserved in order.
  const tempRoot = await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-test-"));
  let tempDir = tempRoot;
  {
    const ancestors: string[] = [];
    for (let dir = Path.resolve(opts.cwd); ; dir = Path.dirname(dir)) {
      if (await FS.stat(Path.join(dir, "node_modules")).then((s) => s.isDirectory()).catch(() => false)) {
        ancestors.unshift(Path.join(dir, "node_modules"));
      }
      if (dir === Path.dirname(dir)) break;
    }
    for (const nodeModules of ancestors) {
      tempDir = Path.join(tempDir, "n");
      await FS.mkdir(tempDir, { recursive: true });
      // "junction" so Windows works without privileges; ignored elsewhere.
      await FS.symlink(nodeModules, Path.join(tempDir, "node_modules"), "junction");
    }
  }

  const results: TestResult[] = [];

  // `finally` below covers a thrown error, but a signal is not an error: Ctrl-C
  // tears the process down with the whole temp tree still on disk, and these
  // trees hold megabyte-scale bundles per run. Clean up from a handler too -
  // synchronously, because an awaited unlink would not finish before the
  // process goes away - then re-raise so the exit status stays conventional.
  const removeTempRoot = () => {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Best-effort: a failed cleanup must never mask the signal.
    }
  };
  const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const detachSignalHandlers = () => {
    for (const signal of SIGNALS) process.removeListener(signal, onSignal);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    detachSignalHandlers();
    if (!opts.debug) removeTempRoot();
    process.kill(process.pid, signal); // default behavior, now that we're off
  };
  // Handlers are detached in `finally`: runTests is called repeatedly in one
  // process by libuild's own suite, and leaving them attached would pile up
  // listeners on every call.
  for (const signal of SIGNALS) process.on(signal, onSignal);

  try {
    let coverageDir: string | null = null;
    if (options.coverage) {
      if (!opts.platforms.includes("node")) {
        console.warn(yellow("Coverage is collected on node only; add -p node to collect it."));
      } else {
        coverageDir = Path.join(tempRoot, "v8-coverage");
        await FS.mkdir(coverageDir, { recursive: true });
      }
    }
    for (const platform of opts.platforms) {
      let result: TestResult;
      if (!isBrowserPlatform(platform)) {
        // Per-file process isolation is the default: each file runs in its own
        // process (frees native memory between files, runs them in parallel).
        console.log(`\nRunning ${testFiles.length} file(s) on ${platform} (per-file isolation)...`);
        result = await runShardedPlatform(platform, testFiles, tempDir, opts.cwd, opts.timeout, setupFile, opts.updateSnapshots, opts.concurrency, coverageDir);
      } else {
        // Browser runs the combined bundle in a Playwright page (its own
        // isolation model - a separate browser process).
        console.log(`\nBuilding tests for ${platform}...`);
        const bundlePath = await bundleTests(testFiles, platform, tempDir, opts.cwd, "", setupFile, opts.updateSnapshots);
        console.log(`Running tests on ${platform}...`);
        result = await runBrowserTests(bundlePath, platform, opts.timeout, opts.debug, opts.cwd, opts.testNamePattern || undefined);
      }

      // A pattern that matches nothing must not look like a pass: a typo in
      // -t would otherwise "succeed" by running zero tests.
      if (opts.testNamePattern && result.passed + result.failed + (result.skipped ?? 0) + (result.todo ?? 0) === 0) {
        result.failed += 1;
        result.errors.push({
          name: "no test matched",
          error: `no test name on ${platform} matched -t ${JSON.stringify(opts.testNamePattern)} (${result.filtered ?? 0} filtered out)`,
        });
      }
      results.push(result);
    }

    const allPassed = printResults(results);
    if (coverageDir) {
      await reportCoverage(opts.cwd, coverageDir, options.coverage!);
    }
    return allPassed;
  } finally {
    detachSignalHandlers();
    // Clean up (unless in debug mode, where the bundles stay inspectable)
    if (!opts.debug) {
      await FS.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    } else {
      console.log(`Debug: bundles kept at ${tempDir}`);
    }
  }
}
