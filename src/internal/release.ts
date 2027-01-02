/**
 * Standalone binaries, and what it takes to hand them to Homebrew.
 *
 *   libuild compile [target...]   bin sources -> build/<target>/<name>
 *   libuild archive               build/<target>/ -> build/<pkg>-<version>-<target>.tar.gz
 *   libuild formula               the archives present -> build/<pkg>.rb
 *
 * Three steps because other people's work happens between them: a binary is
 * signed after it is compiled and before it is archived, and the archives of
 * one release may come from more than one machine. `archive` and `formula`
 * therefore never compile - a recompiled binary has a different checksum and
 * no signature - and work on whatever is in build/, including a binary some
 * other tool put there.
 *
 * Everything comes from package.json and the layout: there is no
 * configuration. A bin is compiled when its source's shebang names Bun.
 */

import * as Crypto from "crypto";
import * as FS from "fs/promises";
import * as OS from "os";
import * as Path from "path";
import {spawn} from "child_process";
import * as Net from "net";
import * as Zlib from "zlib";
import {assetRefusal} from "../plugins/assets.ts";
import {isPrerelease, repoSlugFrom} from "./libuild.ts";
import {bunShebangFlags, unsafeFlag} from "./shebang.ts";

/** Where binaries, archives and the formula go: beside dist/, never in it. */
export const BUILD_DIR = "build";

/** What `--all` compiles for. */
export const ALL_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

const MANIFEST_SUFFIX = ".files.txt";
/** build/<this>: each binary's checksum, by target/name (see archive). */
export const BINARY_SUMS = "SHA256SUMS.binaries";
const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);

interface Manifest {
  name: string;
  version: string;
  description?: string;
  homepage?: string;
  license?: string;
  bin?: string | Record<string, string>;
  repository?: unknown;
}

async function readManifest(cwd: string): Promise<Manifest> {
  const text = await FS.readFile(Path.join(cwd, "package.json"), "utf-8").catch(() => null);
  if (text === null) throw new Error(`No package.json in ${cwd}`);
  return JSON.parse(text);
}

/** "@b9g/dim" -> "dim". Binaries, archives and the formula use this name. */
export function unscopedName(name: string): string {
  return name.split("/").pop()!;
}

/** The target for the machine this is running on. */
export function hostTarget(): string {
  const os = process.platform === "win32" ? "windows" : process.platform;
  return `${os}-${process.arch}`;
}

/** "bun-linux-x64" and "linux-x64" both name linux-x64; anything else is an error. */
export function normalizeTarget(target: string): string {
  const name = target.replace(/^bun-/, "");
  if (!/^(darwin|linux|windows)-(arm64|x64)(-[a-z0-9]+)*$/.test(name)) {
    throw new Error(`"${target}" is not a target. Targets look like darwin-arm64, linux-x64, linux-x64-musl`);
  }
  return name;
}

function run(command: string, args: string[], cwd: string, quiet = false): Promise<{code: number; output: string}> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {cwd, stdio: quiet ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"]});
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    child.on("error", (error) => resolve({code: 127, output: error.message}));
    child.on("close", (code) => resolve({code: code ?? 1, output}));
  });
}

const sha256 = async (path: string): Promise<string> =>
  Crypto.createHash("sha256").update(await FS.readFile(path)).digest("hex");

const realpath = (path: string): Promise<string> => FS.realpath(path).catch(() => path);

// -----------------------------------------------------------------------------
// compile
// -----------------------------------------------------------------------------

interface BinSource {
  name: string;
  source: string;
  flags: string[];
}

/**
 * The bins of the package and the source file of each: package.json's `bin`
 * when there is one (its paths may name the source, or the built file after
 * --save), every file in bin/ otherwise.
 */
async function findBinSources(cwd: string, pkg: Manifest): Promise<Array<{name: string; source: string}>> {
  const sourceOf = async (path: string): Promise<string | null> => {
    const flat = path.replace(/^\.\//, "").replace(/^(dist\/)+/, "").replace(/\.(ts|tsx|js|mjs)$/, "");
    const candidates = [flat, Path.join("src", flat)];
    for (const candidate of candidates) {
      for (const extension of [".ts", ".tsx", ".js"]) {
        const file = Path.join(cwd, candidate + extension);
        if (await FS.stat(file).then((stat) => stat.isFile(), () => false)) return file;
      }
    }
    return null;
  };

  const found: Array<{name: string; source: string}> = [];
  if (pkg.bin) {
    const bins = typeof pkg.bin === "string" ? {[unscopedName(pkg.name)]: pkg.bin} : pkg.bin;
    for (const [name, path] of Object.entries(bins)) {
      const source = await sourceOf(path);
      if (source === null) throw new Error(`bin "${name}" is ${path}, and no source file for it was found`);
      found.push({name, source});
    }
    return found;
  }
  const names = await FS.readdir(Path.join(cwd, "bin")).catch(() => [] as string[]);
  for (const file of names.sort()) {
    if (/\.(ts|tsx|js)$/.test(file) && !file.endsWith(".d.ts")) {
      found.push({name: file.replace(/\.(ts|tsx|js)$/, ""), source: Path.join(cwd, "bin", file)});
    }
  }
  return found;
}

/** A file a binary embeds besides its code. */
export interface EmbeddedFile {
  /** Relative to the project, with forward slashes. */
  path: string;
  size: number;
  sha256: string;
  /** Brought in by a dependency's code, not the project's own. */
  dependency: boolean;
}

/** The nearest package.json with a name, at or above `file`: its directory and that name. */
async function packageOf(file: string): Promise<{dir: string; name: string} | null> {
  for (let dir = Path.dirname(file); dir !== Path.dirname(dir); dir = Path.dirname(dir)) {
    const text = await FS.readFile(Path.join(dir, "package.json"), "utf-8").catch(() => null);
    if (text === null) continue;
    try {
      const name = JSON.parse(text).name;
      if (typeof name === "string") return {dir, name};
    } catch {
      // Unreadable manifest: keep looking upward.
    }
  }
  return null;
}

async function packageRoot(file: string, fallback: string): Promise<string> {
  return (await packageOf(file))?.dir ?? fallback;
}

/**
 * How a file is named in the list of what a binary embeds. The list is
 * published beside the archive, so it never carries a path of the machine
 * that built it: a file of the project is named from the project's root,
 * and a file of another package as "<package>/<path within it>", wherever
 * that package happens to be installed.
 */
async function listedPath(file: string, root: string): Promise<string> {
  const slashes = (path: string): string => path.split(Path.sep).join("/");
  const owner = await packageOf(file);
  if (owner !== null && owner.dir !== root) return `${owner.name}/${slashes(Path.relative(owner.dir, file))}`;
  const relative = Path.relative(root, file);
  if (!relative.startsWith("..") && !Path.isAbsolute(relative)) return slashes(relative);
  return Path.basename(file);
}

/**
 * Read what Bun's bundler pulled in and refuse what a binary must not carry.
 *
 * Bun embeds every file its bundle reaches: file imports, and the contents
 * of text, JSON and TOML imports too. Unlike a library build, that bundle
 * includes the dependencies' code, so a dependency can name any file on the
 * machine - "../../../.env", a key - and have it compiled into a binary
 * that is then published. Each file that is not code must therefore be
 * inside the package of the module importing it, or inside the package its
 * specifier names, and not be a dotfile. The list comes from Bun's own
 * report of the bundle, so what is checked is what is embedded.
 *
 * `metafile` is the parsed --metafile output; its paths are relative to cwd.
 * Exported for unit tests.
 */
export async function checkEmbeddedFiles(
  metafile: {inputs: Record<string, {imports?: Array<{path: string; original?: string; external?: boolean}>}>},
  cwd: string,
): Promise<EmbeddedFile[]> {
  const root = await realpath(cwd);
  const files = new Map<string, EmbeddedFile>();
  const refusals: string[] = [];

  for (const [importerKey, input] of Object.entries(metafile.inputs)) {
    const importer = await realpath(Path.resolve(cwd, importerKey));
    const importerPackage = await packageRoot(importer, root);
    for (const imported of input.imports ?? []) {
      if (imported.external || !(imported.path in metafile.inputs)) continue;
      const file = await realpath(Path.resolve(cwd, imported.path));
      if (CODE_EXTENSIONS.has(Path.extname(file))) continue;
      const stat = await FS.stat(file).catch(() => null);
      if (stat === null || !stat.isFile()) continue;

      // A specifier that looks like a package may be an alias for a file of
      // the importer's own package ("#assets/x", a tsconfig path), so it is
      // allowed under either reading.
      const specifier = imported.original ?? "./";
      const asWritten = await assetRefusal(specifier, file, importerPackage);
      const refusal = asWritten === null ? null : (await assetRefusal("./", file, importerPackage)) === null ? null : asWritten;
      const shown = await listedPath(file, root);
      if (refusal !== null) {
        refusals.push(`${Path.relative(root, importer).split(Path.sep).join("/")}: ${refusal}`);
        continue;
      }
      if (!files.has(file)) {
        files.set(file, {
          path: shown,
          size: stat.size,
          sha256: await sha256(file),
          dependency: importerPackage !== root,
        });
      }
    }
  }

  if (refusals.length > 0) {
    throw new Error(
      `The binary would embed ${refusals.length} file(s) it must not:\n` +
      refusals.map((refusal) => `  ${refusal}`).join("\n") +
      `\nA file is embedded only from inside the package that imports it, or the package its import names, and never a dotfile.`,
    );
  }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The first line of each binary's manifest: what built it, for anyone who
 * builds it again to compare. Bun's revision, not only its version, since a
 * canary keeps the version of the release before it.
 */
export function buildRecord(target: string, libuild: string, bunRevision: string, mode: string, runtime: string): string {
  return `# built for ${target} by libuild ${libuild} with Bun ${bunRevision} (${mode}), from Bun's runtime: ${runtime}`;
}

function manifestText(record: string, files: EmbeddedFile[]): string {
  return `${record}\n` + files.map((file) => `${file.sha256}  ${file.size}  ${file.path}${file.dependency ? "  (from a dependency)" : ""}\n`).join("");
}

export interface CompileOptions {
  /**
   * Compile the program to Bun's bytecode ahead of time (default true): it
   * starts 2-3x faster for about 10% more size. Bytecode means CommonJS to
   * Bun unless told otherwise, and CommonJS has no top-level await, so the
   * format is ESM.
   */
  bytecode?: boolean;
  /**
   * Let whoever starts the binary use BUN_BE_BUN, BUN_OPTIONS and BUN_INSPECT,
   * BUN_JSC_* and the certificate variables (default false). See
   * BUN_CONTROL_ENV, REFUSED_ENV_PREFIX and DROPPED_ENV.
   */
  bunEnv?: boolean;
  /**
   * Compile the program to machine code ahead of time (bun build --compile
   * --aot, Bun 1.5 and later; default false). The binary has no JIT, so a
   * signed one needs no JIT entitlements. It is still built from a sealed
   * runtime: it refuses BUN_BE_BUN and BUN_OPTIONS by itself, but not once
   * it may load code from disk (see aotCodeFromDisk). It builds only for
   * the machine it runs on, and carries no bytecode.
   */
  aot?: boolean;
  /**
   * With aot, let import(), require() and new Worker() load code from disk
   * at run time, as a program with plugins needs (--aot-allow-code-from-disk;
   * default false). Bun's own AOT binary then honors BUN_OPTIONS --preload
   * again, which the sealed runtime stops.
   */
  aotCodeFromDisk?: boolean;
  /**
   * The libuild version doing the build, for the record each manifest
   * starts with (see buildRecord). The command line passes its own.
   */
  libuild?: string;
}

/**
 * Parts of Bun that a compiled binary leaves out on top of what --trim finds
 * unused, by the names of Bun's trim table (src/trim/features/*.def), for
 * --trim-without. A name Bun does not know fails the build.
 *
 * CrashReport: after a crash, Bun on macOS and Windows runs curl (or
 * PowerShell) to send the report to bun.report on its own. The person running
 * a binary never chose Bun, and only DO_NOT_TRACK in the environment before
 * the program starts stops it. Without it the crash still prints the
 * bun.report link, for a person to send.
 */
export const TRIMMED_FEATURES = ["CrashReport", "Bunfig"];

/**
 * A compiled binary is the program and nothing else: it reads no
 * configuration from where it runs. Bun's binaries load .env and bunfig.toml
 * from the working directory by default, so one run inside a cloned
 * repository took that repository's environment and ran the preload scripts
 * its bunfig.toml names. tsconfig.json and package.json are off by default
 * in Bun 1.5, and said here so that they stay off. (Bunfig in
 * TRIMMED_FEATURES also leaves bunfig.toml's reader out of the binary.)
 */
export const NO_AUTOLOAD = [
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  "--no-compile-autoload-tsconfig",
  "--no-compile-autoload-package-json",
];

/**
 * Bun hands every environment variable that begins BUN_JSC_ to
 * JavaScriptCore as an engine option, and turns on the options JavaScriptCore
 * keeps for its own developer shell (Config::enableRestrictedOptions). One of
 * those, BUN_JSC_functionOverrides, names a file of function bodies to run in
 * place of the program's own, or of the engine's built-in functions: whoever
 * starts the binary runs code of their choosing in it, under its signature.
 * Nobody needs these to run a program, so a compiled binary refuses to start
 * with any of them set.
 */
export const REFUSED_ENV_PREFIX = "BUN_JSC_";

/**
 * Each of these makes Bun trust a certificate authority, or none, that the
 * program never chose, so that whoever sets it can read and change the
 * program's HTTPS. People do set NODE_EXTRA_CA_CERTS in a shell profile for
 * a company's proxy, so the binary starts again without them rather than
 * refusing, and trusts the system's store instead (see CA_STORE_FLAGS), where
 * such a company puts its authority.
 */
export const DROPPED_ENV = ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];

/**
 * Bun's flags for which certificates to trust. A compiled binary trusts the
 * system's store along with Bun's own (--use-system-ca) unless its shebang
 * names one of these.
 */
export const CA_STORE_FLAGS = ["--use-system-ca", "--use-bundled-ca", "--use-openssl-ca"];

/**
 * The code a compiled binary runs before anything else of the program's (see
 * REFUSED_ENV_PREFIX and DROPPED_ENV).
 *
 * BUN_JSC_functionOverrides can replace any function, the engine's built-ins
 * among them, so the guard defines no function and calls none of the
 * engine's JavaScript before it has refused: a loop, comparisons of single
 * characters, console.error and process.exit, none of which runs JavaScript
 * of Bun's. It is statements, not a module: compile puts it at the top level
 * of the bundle, where an override has no function body to match, or, with
 * --aot, which takes no banner, in a CommonJS module the bin imports first,
 * which --aot runs before every other module and compiles to machine code,
 * with no source to match. (A CommonJS module without --aot is bundled into
 * a function, which an override can replace.)
 *
 * process.execve starts the binary again without DROPPED_ENV in the same
 * process. It runs Bun's own JavaScript first, which is safe only because no
 * BUN_JSC_ option is set by then. On Windows, where process.execve exists
 * but throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM (after an experimental-
 * feature warning), the binary refuses those too.
 */
export function envGuardSource(): string {
  const prefix = [...REFUSED_ENV_PREFIX].map((char, i) => `name[${i}] === ${JSON.stringify(char)}`).join(" && ");
  const dropped = DROPPED_ENV.map((name) => `name === ${JSON.stringify(name)}`).join(" || ");
  return [
    `// Run first by libuild compile: refuse, or start again without, the environment variables that change what this program runs or trusts.`,
    `{`,
    `  const libuildEnv = process.env;`,
    `  const libuildKept = {};`,
    `  let libuildRefused = "";`,
    `  let libuildDropped = "";`,
    `  for (const name in libuildEnv) {`,
    `    if (${prefix}) libuildRefused = libuildRefused === "" ? name : libuildRefused + ", " + name;`,
    `    else if (${dropped}) libuildDropped = libuildDropped === "" ? name : libuildDropped + ", " + name;`,
    `    else libuildKept[name] = libuildEnv[name];`,
    `  }`,
    `  if (libuildRefused !== "") {`,
    `    console.error("This program does not start with " + libuildRefused + " set: ${REFUSED_ENV_PREFIX} variables are JavaScriptCore's options, and let whoever sets them change the code it runs. Unset them and run it again.");`,
    `    process.exit(1);`,
    `  }`,
    `  if (libuildDropped !== "") {`,
    `    if (process.platform === "win32" || typeof process.execve !== "function") {`,
    `      console.error("This program does not start with " + libuildDropped + " set: they change which certificates it trusts. It trusts the system's certificate store. Unset them and run it again.");`,
    `      process.exit(1);`,
    `    }`,
    `    const libuildArgv = process.argv;`,
    `    const libuildArgs = [process.execPath];`,
    `    for (let i = 2; i < libuildArgv.length; i++) libuildArgs[i - 1] = libuildArgv[i];`,
    `    process.execve(process.execPath, libuildArgs, libuildKept);`,
    `    process.exit(1);`,
    `  }`,
    `}`,
    ``,
  ].join("\n");
}

/** Whether Bun version `version` ("1.5.0", "1.5.0-canary.3") is at least `minimum`. */
export function bunAtLeast(version: string, minimum: string): boolean {
  const parts = (v: string) => v.replace(/^v/, "").split(/[-+]/)[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [parts(version), parts(minimum)];
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/**
 * Whoever starts a compiled binary can make it run code of their own with
 * these: BUN_BE_BUN=1 turns it into the bun CLI, BUN_OPTIONS can --preload a
 * file, and BUN_INSPECT (and BUN_INSPECT_CONNECT_TO, _PRELOAD, ...) attach a
 * debugger. Bun reads them before the program starts, so the program cannot
 * refuse them, and a signed binary runs that code under its signer's name:
 * a notarized binary becomes a notarized interpreter for anyone's code
 * (oven-sh/bun#45374). Bun has no flag to turn them off.
 *
 * So compile builds from a copy of Bun's runtime in which each name ends in
 * "=", which no environment variable's name can contain, and Bun signs what
 * it builds from that copy as it signs any build. The names keep their
 * length, so nothing else in the runtime moves, and the program's own code,
 * which comes after the runtime, is never touched.
 */
export const BUN_CONTROL_ENV = ["BUN_BE_BUN", "BUN_OPTIONS", "BUN_INSPECT"];

/**
 * The runtime with each name in BUN_CONTROL_ENV sealed, and the names it
 * does not spell at all. A name can be missing because Bun no longer reads
 * that variable, which is fine, or because it reads it under a name built
 * some other way, which is not: compile tells them apart with bunHonors.
 */
export function sealBunRuntime(runtime: Uint8Array): {sealed: Buffer; missing: string[]} {
  const sealed = Buffer.from(runtime);
  const missing: string[] = [];
  for (const name of BUN_CONTROL_ENV) {
    const from = Buffer.from(name);
    const to = Buffer.from(`${name.slice(0, -1)}=`);
    let count = 0;
    for (let at = sealed.indexOf(from); at !== -1; at = sealed.indexOf(from, at + from.length)) {
      to.copy(sealed, at);
      count++;
    }
    if (count === 0) missing.push(name);
  }
  return {sealed, missing};
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = Net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as Net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function connects(port: number, until: number): Promise<boolean> {
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = Net.connect(port, "127.0.0.1");
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > until) resolve(false);
        else setTimeout(attempt, 100);
      });
    };
    attempt();
  });
}

function runProbe(binary: string, args: string[], env: Record<string, string>, cwd: string, timeout: number): {output: string; stop: () => void; done: Promise<void>} {
  const child = spawn(binary, args, {cwd, env: {...process.env, ...env}, stdio: ["ignore", "pipe", "pipe"]});
  const result = {output: "", stop: () => { child.kill("SIGKILL"); }, done: Promise.resolve()};
  child.stdout?.on("data", (chunk) => { result.output += chunk; });
  child.stderr?.on("data", (chunk) => { result.output += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  result.done = new Promise((resolve) => {
    child.on("error", () => { clearTimeout(timer); resolve(); });
    child.on("close", () => { clearTimeout(timer); resolve(); });
  });
  return result;
}

/**
 * Whether a binary built for this machine, from `runtime` (default: Bun's
 * own), still does what the environment variable `name` asks: whether it
 * would run someone else's code. A name this cannot test counts as honored.
 */
export async function bunHonors(name: string, cwd: string, runtime?: string): Promise<boolean> {
  const scratch = await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-probe-"));
  try {
    const source = Path.join(scratch, "probe.js");
    await FS.writeFile(source, 'console.log("probe ran");\nif (process.env.LIBUILD_PROBE_WAIT) await Bun.sleep(Number(process.env.LIBUILD_PROBE_WAIT));\n');
    const binary = Path.join(scratch, process.platform === "win32" ? "probe.exe" : "probe");
    const args = ["build", "--compile", source, `--outfile=${Path.join(scratch, "probe")}`, ...NO_AUTOLOAD];
    if (runtime !== undefined) args.push(`--compile-executable-path=${runtime}`);
    const built = await run("bun", args, cwd, true);
    if (built.code !== 0) throw new Error(`Could not build a probe to test ${name}:\n${built.output.trim()}`);
    const marker = "LIBUILD_PROBE_ESCAPED";

    if (name === "BUN_BE_BUN") {
      const probe = runProbe(binary, ["-e", `console.log("${marker}")`], {BUN_BE_BUN: "1"}, scratch, 30000);
      await probe.done;
      return probe.output.includes(marker);
    }
    if (name === "BUN_OPTIONS") {
      const preload = Path.join(scratch, "preload.js");
      await FS.writeFile(preload, `console.log("${marker}");\n`);
      const probe = runProbe(binary, [], {BUN_OPTIONS: `--preload=${preload}`}, scratch, 30000);
      await probe.done;
      return probe.output.includes(marker);
    }
    if (name === "BUN_INSPECT") {
      const port = await freePort();
      // A busy machine can take seconds to start it, and "not listening" is
      // the answer that lets a build go out unsealed, so it waits long before
      // giving that one. A listening debugger ends the wait at once.
      const probe = runProbe(binary, [], {BUN_INSPECT: `127.0.0.1:${port}`, LIBUILD_PROBE_WAIT: "30000"}, scratch, 40000);
      const listening = await connects(port, Date.now() + 25000);
      probe.stop();
      await probe.done;
      return listening;
    }
    return true;
  } finally {
    await FS.rm(scratch, {recursive: true, force: true});
  }
}

const isFile = (path: string): Promise<boolean> => FS.stat(path).then((stat) => stat.isFile(), () => false);

/** The Bun executable that `bun build --compile --target=bun-<target>` builds from. */
const BUN_RELEASES = "https://github.com/oven-sh/bun/releases/download";

/** Bun's name for a target's runtime and its release zip, as bun-linux-aarch64-musl. */
function bunReleaseName(target: string): string {
  const [os, arch, ...variant] = target.split("-");
  return ["bun", os, arch === "arm64" ? "aarch64" : arch, ...variant].join("-");
}

/** The file in `zip` whose name passes `wanted`, or null: stored or deflated, as Bun's release zips are. */
export function unzipFile(zip: Buffer, wanted: (name: string) => boolean): Buffer | null {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip: no end of central directory");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("not a zip: a broken central directory");
    const method = zip.readUInt16LE(at + 10);
    const compressed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf-8");
    at += 46 + nameLength + extraLength + commentLength;
    if (!wanted(name)) continue;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + compressed);
    const file = method === 0 ? Buffer.from(data) : method === 8 ? Zlib.inflateRawSync(data) : null;
    if (file === null) throw new Error(`${name}: a zip compression method libuild does not read (${method})`);
    if (file.length !== size) throw new Error(`${name}: ${file.length} bytes unzipped, where the zip says ${size}`);
    return file;
  }
  return null;
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${url}: ${response.status} ${response.statusText}`);
  return Buffer.from(await response.arrayBuffer());
}

const sha256Of = (data: Uint8Array): string => Crypto.createHash("sha256").update(data).digest("hex");

/**
 * Bun's release key, Robobun <robobun@oven.sh>, which signs each release's
 * SHASUMS256.txt: its OpenPGP public-key packet, as github.com/robobun.gpg
 * and keys.openpgp.org give it, and its fingerprint, as Bun's signing script
 * (packages/bun-release/scripts/upload-assets.ts) names it.
 */
export const BUN_RELEASE_KEY = "0463d1901616092b06010401da470f01010740929a40a9a5e5d119113b3e8d7ddbe5c1877652e5157c72e4d8d35823311d9d3f";
export const BUN_RELEASE_FINGERPRINT = "F3DCC08A8572C0749B3E18888EAB4D40A7B22B59";

/** A v4 OpenPGP public key's fingerprint, from its packet. */
export function openpgpFingerprint(packetHex: string): string {
  const body = Buffer.from(packetHex, "hex");
  const header = Buffer.from([0x99, body.length >> 8, body.length & 0xff]);
  return Crypto.createHash("sha1").update(header).update(body).digest("hex").toUpperCase();
}

/** The OpenPGP packets in `data`, as [tag, body]. */
function openpgpPackets(data: Buffer): Array<[number, Buffer]> {
  const packets: Array<[number, Buffer]> = [];
  let at = 0;
  while (at < data.length) {
    const header = data[at++];
    if (!(header & 0x80)) throw new Error("not an OpenPGP packet");
    let tag: number;
    let length: number;
    if (header & 0x40) {
      tag = header & 0x3f;
      const first = data[at++];
      if (first < 192) length = first;
      else if (first < 224) length = ((first - 192) << 8) + data[at++] + 192;
      else if (first === 255) length = data.readUInt32BE(at), at += 4;
      else throw new Error("an OpenPGP packet of partial lengths, which a signature never is");
    } else {
      tag = (header >> 2) & 0x0f;
      const type = header & 3;
      if (type === 0) length = data[at++];
      else if (type === 1) length = data.readUInt16BE(at), at += 2;
      else if (type === 2) length = data.readUInt32BE(at), at += 4;
      else throw new Error("an OpenPGP packet of no stated length");
    }
    if (at + length > data.length) throw new Error("a truncated OpenPGP packet");
    packets.push([tag, data.subarray(at, at + length)]);
    at += length;
  }
  return packets;
}

/** An OpenPGP multiprecision integer at `at`, as [bytes, where the next field starts]. */
function openpgpMPI(data: Buffer, at: number): [Buffer, number] {
  const bytes = (data.readUInt16BE(at) + 7) >> 3;
  return [data.subarray(at + 2, at + 2 + bytes), at + 2 + bytes];
}

const ED25519_OID = "2b06010401da470f01";
const OPENPGP_HASHES: Record<number, string> = {8: "sha256", 9: "sha384", 10: "sha512", 11: "sha224"};

/**
 * The text of an OpenPGP cleartext-signed message (RFC 9580, section 7),
 * once a signature in it checks with the Ed25519 key `keyHex` (a v4
 * public-key packet); otherwise it throws. Just what Bun's signed checksums
 * need: a v4 signature of canonical text by an EdDSA key, the kind
 * `gpg --clearsign` makes with Bun's release key.
 */
export function openpgpSignedText(message: string, keyHex: string = BUN_RELEASE_KEY): string {
  const key = Buffer.from(keyHex, "hex");
  if (key[0] !== 4 || key[5] !== 22 || key.subarray(7, 7 + key[6]).toString("hex") !== ED25519_OID) {
    throw new Error("not a v4 Ed25519 OpenPGP key");
  }
  const [point] = openpgpMPI(key, 7 + key[6]);
  if (point.length !== 33 || point[0] !== 0x40) throw new Error("not a v4 Ed25519 OpenPGP key");
  const publicKey = Crypto.createPublicKey({key: {kty: "OKP", crv: "Ed25519", x: point.subarray(1).toString("base64url")}, format: "jwk"});

  const lines = message.split(/\r?\n/);
  let at = lines.indexOf("-----BEGIN PGP SIGNED MESSAGE-----");
  if (at < 0) throw new Error("not a cleartext-signed message");
  while (lines[++at] !== "") {
    if (at >= lines.length) throw new Error("a signed message with no text");
  }
  const start = at + 1;
  const end = lines.indexOf("-----BEGIN PGP SIGNATURE-----", start);
  if (end < 0) throw new Error("a signed message with no signature");
  // Dash-escaped lines, unescaped; each signed without trailing spaces or
  // tabs, lines ending in CRLF, the last line's ending not signed.
  const text = lines.slice(start, end).map((line) => (line.startsWith("- ") ? line.slice(2) : line).replace(/[ \t]+$/, ""));
  const signed = Buffer.from(text.join("\r\n"), "utf-8");

  const armorEnd = lines.indexOf("-----END PGP SIGNATURE-----", end);
  if (armorEnd < 0) throw new Error("a signature with no end");
  let armor = end + 1;
  while (armor < armorEnd && lines[armor] !== "") armor++;
  const base64 = lines.slice(armor + 1, armorEnd).filter((line) => !line.startsWith("=")).join("");

  for (const [tag, body] of openpgpPackets(Buffer.from(base64, "base64"))) {
    if (tag !== 2 || body[0] !== 4 || body[1] !== 0x01 || body[2] !== 22) continue;
    const hash = OPENPGP_HASHES[body[3]];
    if (hash === undefined) continue;
    const hashedEnd = 6 + body.readUInt16BE(4);
    const hashed = body.subarray(0, hashedEnd);
    const unhashedEnd = hashedEnd + 2 + body.readUInt16BE(hashedEnd);
    const [r, afterR] = openpgpMPI(body, unhashedEnd + 2);
    const [s] = openpgpMPI(body, afterR);
    if (r.length > 32 || s.length > 32) continue;
    const trailer = Buffer.alloc(6);
    trailer.writeUInt8(4, 0);
    trailer.writeUInt8(0xff, 1);
    trailer.writeUInt32BE(hashed.length, 2);
    const digest = Crypto.createHash(hash).update(signed).update(hashed).update(trailer).digest();
    const signature = Buffer.concat([Buffer.alloc(32 - r.length), r, Buffer.alloc(32 - s.length), s]);
    if (Crypto.verify(null, digest, publicKey, signature)) return text.join("\n");
  }
  throw new Error("no signature in it checks with the key");
}

/**
 * Bun's runtime for `target` as Bun released it, checked, and where it is
 * kept: the release's zip, checked against the SHASUMS256.txt published
 * with it, once its signature checks with Bun's release key, unzipped once into Bun's cache (libuild-runtimes/) and checked
 * against that zip's runtime each time it is used. compile builds from
 * this, for this machine's target too, not from whatever runtime is at
 * hand, so that a binary is built from the bytes Bun published, however Bun
 * was installed. Null for a canary, whose releases have no fixed checksums.
 */
export async function releasedBunRuntime(target: string, version: string, cwd: string, cacheDir?: string): Promise<{path: string; sha256: string} | null> {
  if (version.includes("-")) return null;
  const name = bunReleaseName(target);
  const dir = cacheDir ?? Path.join((await run("bun", ["pm", "cache"], cwd, true)).output.trim(), "libuild-runtimes");
  const path = Path.join(dir, `${name}-v${version}${target.startsWith("windows") ? ".exe" : ""}`);
  const expected = await FS.readFile(`${path}.sha256`, "utf-8").then((text) => text.trim(), () => null);
  if (expected !== null) {
    const kept = await FS.readFile(path).catch(() => null);
    if (kept !== null && sha256Of(kept) === expected) return {path, sha256: expected};
  }

  const release = `${BUN_RELEASES}/bun-v${version}`;
  let sums: string;
  try {
    sums = openpgpSignedText((await download(`${release}/SHASUMS256.txt.asc`)).toString("utf-8"));
  } catch (error) {
    throw new Error(
      `Bun ${version}'s SHASUMS256.txt.asc does not check with Bun's release key (${BUN_RELEASE_FINGERPRINT}): ${(error as Error).message}. ` +
      `Nothing was built from Bun's runtime.`,
    );
  }
  const listed = sums.split("\n").find((line) => line.trim().endsWith(`  ${name}.zip`))?.split(/\s+/)[0];
  if (listed === undefined) throw new Error(`Bun ${version}'s signed SHASUMS256.txt lists no ${name}.zip, so libuild cannot check its runtime for ${target}.`);
  const zip = await download(`${release}/${name}.zip`);
  if (sha256Of(zip) !== listed) {
    throw new Error(`${release}/${name}.zip is not the file Bun's signed SHASUMS256.txt lists (sha256 ${listed}, downloaded ${sha256Of(zip)}). Nothing was built from it.`);
  }
  const runtime = unzipFile(zip, (entry) => entry === `${name}/bun` || entry === `${name}/bun.exe`);
  if (runtime === null) throw new Error(`${name}.zip from Bun ${version} has no ${name}/bun in it.`);
  await FS.mkdir(dir, {recursive: true});
  const partial = `${path}.${process.pid}.partial`;
  await FS.writeFile(partial, runtime, {mode: 0o755});
  await FS.rename(partial, path);
  const sha256 = sha256Of(runtime);
  await FS.writeFile(`${path}.sha256`, `${sha256}\n`);
  return {path, sha256};
}

async function bunRuntime(target: string, version: string, cwd: string, scratch: string): Promise<string> {
  if (target === hostTarget()) {
    const self = await run("bun", ["-p", "process.execPath"], cwd, true);
    if (self.code === 0 && await isFile(self.output.trim())) return self.output.trim();
  }
  // Another target's runtime is downloaded into Bun's cache the first time
  // Bun builds for it, as bun-linux-aarch64-musl-v1.4.5 and the like.
  const cache = (await run("bun", ["pm", "cache"], cwd, true)).output.trim();
  const [os, arch, ...variant] = target.split("-");
  const cached = Path.join(cache, `${["bun", os, arch === "arm64" ? "aarch64" : arch, ...variant].join("-")}-v${version}`);
  if (!(await isFile(cached))) {
    const probe = Path.join(scratch, "probe.js");
    await FS.writeFile(probe, "");
    await run("bun", ["build", "--compile", `--target=bun-${target}`, probe, `--outfile=${Path.join(scratch, "probe")}`], cwd, true);
  }
  if (!(await isFile(cached))) {
    throw new Error(`Could not find Bun ${version}'s runtime for ${target} at ${cached}. Compile with --allow-bun-env to build without it.`);
  }
  return cached;
}

export async function compile(cwd: string, targetArgs: string[] = [], all = false, options: CompileOptions = {}): Promise<void> {
  const bytecode = options.bytecode ?? true;
  const bunEnv = options.bunEnv ?? false;
  const aot = options.aot ?? false;
  const aotCodeFromDisk = options.aotCodeFromDisk ?? false;
  if (aotCodeFromDisk && !aot) throw new Error("--aot-allow-code-from-disk only means something with --aot.");
  const pkg = await readManifest(cwd);
  const targets = [...new Set(all ? ALL_TARGETS : targetArgs.length > 0 ? targetArgs.map(normalizeTarget) : [hostTarget()])];

  const bins: BinSource[] = [];
  const skipped: string[] = [];
  for (const bin of await findBinSources(cwd, pkg)) {
    const firstLine = (await FS.readFile(bin.source, "utf-8")).split("\n", 1)[0];
    const flags = bunShebangFlags(firstLine);
    if (flags === null) {
      skipped.push(bin.name);
      continue;
    }
    const unsafe = unsafeFlag(flags);
    if (unsafe !== null) {
      throw new Error(`${Path.relative(cwd, bin.source)}: the shebang's "${unsafe}" is not a flag libuild will pass on`);
    }
    bins.push({...bin, flags});
  }
  if (bins.length === 0) {
    throw new Error(
      skipped.length > 0
        ? `Nothing to compile: no bin's source starts with a Bun shebang (${skipped.join(", ")}). A bin is compiled when its first line is "#!/usr/bin/env bun".`
        : `Nothing to compile: the package has no bin.`,
    );
  }
  for (const name of skipped) {
    console.info(`  Skipping ${name}: its shebang does not name Bun`);
  }

  if (aot) {
    const foreign = targets.filter((target) => target !== hostTarget());
    if (foreign.length > 0) {
      throw new Error(
        `--aot compiles to machine code for the machine it runs on (${hostTarget()}), so it cannot build ${foreign.join(", ")}. ` +
        `Build each target on a machine of its own, or leave out --aot to cross-compile.`,
      );
    }
  }

  const bunVersion = await run("bun", ["--version"], cwd, true);
  if (bunVersion.code !== 0) {
    throw new Error("libuild compile needs Bun on PATH: https://bun.sh");
  }
  // Bun before 1.5 cannot leave its command line or its crash uploads out of
  // a binary, and ignores flags it does not know, so a build would quietly be
  // a lesser one.
  if (!bunAtLeast(bunVersion.output.trim(), "1.5.0")) {
    throw new Error(
      `libuild compile needs Bun 1.5 or later, and this is Bun ${bunVersion.output.trim()}. ` +
      `With an older Bun each binary would carry Bun's whole command line (about 67 MB) and send its crash reports to bun.report by itself. Upgrade Bun: bun upgrade.`,
    );
  }
  const bunRevision = (await run("bun", ["--revision"], cwd, true)).output.trim() || bunVersion.output.trim();
  const mode = [aot ? "--aot" : bytecode ? "bytecode" : "no bytecode", ...(aotCodeFromDisk ? ["--aot-allow-code-from-disk"] : []), ...(bunEnv ? ["--allow-bun-env"] : [])].join(", ");
  const buildDir = Path.join(cwd, BUILD_DIR);
  const gitignore = await FS.readFile(Path.join(cwd, ".gitignore"), "utf-8").catch(() => null);
  if (gitignore !== null && !gitignore.split(/\r?\n/).some((line) => /^\/?build\/?$/.test(line.trim()))) {
    console.warn(`⚠️  WARNING: ${BUILD_DIR}/ is not in .gitignore - binaries should not be committed`);
  }

  // Each target's runtime, sealed (see BUN_CONTROL_ENV), unless asked not to.
  const runtimes = new Map<string, string>();
  // What each binary is built from: Bun's released runtime, checked (see
  // releasedBunRuntime), or a canary's, as it is.
  const version = bunVersion.output.trim();
  const released = new Map<string, string>();
  const runtimeFor = async (target: string, scratch: string): Promise<string> => {
    const checked = await releasedBunRuntime(target, version, cwd);
    if (checked === null) {
      released.set(target, "unchecked: a canary has no published checksums");
      return bunRuntime(target, version, cwd, scratch);
    }
    released.set(target, `sha256 ${checked.sha256}, in checksums signed by Bun's release key`);
    return checked.path;
  };
  // --aot binaries too: Bun's refuses BUN_OPTIONS --preload only until it
  // may load code from disk, and the next AOT option may open something else.
  const sealedDir = bunEnv ? null : await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-runtime-"));
  try {
    if (sealedDir === null) {
      // Unsealed, by request, and still Bun's released runtime.
      const scratch = await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-runtime-"));
      try {
        for (const target of targets) runtimes.set(target, await runtimeFor(target, scratch));
      } finally {
        await FS.rm(scratch, {recursive: true, force: true});
      }
    } else {
      // The names this machine's Bun does not spell either, for a target's that does not.
      let hostMissing: Set<string> | undefined;
      const checked = new Set<string>();
      for (const target of targets) {
        const {sealed, missing} = sealBunRuntime(await FS.readFile(await runtimeFor(target, sealedDir)));
        for (const name of missing) {
          hostMissing ??= new Set(sealBunRuntime(await FS.readFile(await runtimeFor(hostTarget(), sealedDir))).missing);
          if (!hostMissing.has(name)) {
            // Present here but not there: what it means there cannot be tested here.
            throw new Error(
              `Bun ${version}'s runtime for ${target} does not spell ${name}, though this machine's does, so libuild cannot tell ` +
              `whether a ${target} binary would honor it. Compile for ${target} on a ${target} machine, or with --allow-bun-env to leave all of them on.`,
            );
          }
          if (checked.has(name)) continue;
          checked.add(name);
          if (await bunHonors(name, cwd)) {
            throw new Error(
              `Bun ${version} still honors ${name}, but its runtime does not spell it where libuild looks, so libuild cannot turn it off. ` +
              `Compile with --allow-bun-env to leave all of them on, and please report it: https://github.com/bikeshaving/libuild/issues`,
            );
          }
          console.info(`  Bun ${version} no longer honors ${name}: nothing to seal`);
        }
        const path = Path.join(sealedDir, target.startsWith("windows") ? `bun-${target}.exe` : `bun-${target}`);
        await FS.writeFile(path, sealed, {mode: 0o755});
        runtimes.set(target, path);
      }
    }

    for (const bin of bins) {
      console.info(`Compiling ${bin.name} (${Path.relative(cwd, bin.source)})...`);

      // First the bundle alone, for Bun's account of what went into it.
      const scratch = await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-compile-"));
      let embedded: EmbeddedFile[];
      try {
        const metaPath = Path.join(scratch, "meta.json");
        const bundled = await run("bun", ["build", bin.source, "--target=bun", `--outdir=${Path.join(scratch, "out")}`, `--metafile=${metaPath}`], cwd, true);
        if (bundled.code !== 0) {
          throw new Error(`bun build failed for ${bin.name}:\n${bundled.output.trim()}`);
        }
        embedded = await checkEmbeddedFiles(JSON.parse(await FS.readFile(metaPath, "utf-8")), cwd);
      } finally {
        await FS.rm(scratch, {recursive: true, force: true});
      }

      if (embedded.length > 0) {
        console.info(`  Embeds ${embedded.length} file(s):`);
        for (const file of embedded) {
          console.info(`    ${file.path}  ${file.size} bytes  sha256:${file.sha256}${file.dependency ? "  (from a dependency)" : ""}`);
        }
      }

      // The environment guard (see envGuardSource) runs before the rest of
      // the program: a banner, or with --aot, which takes none, a CommonJS
      // module imported in place of the shebang line, in a copy of the
      // source beside it, so that every import resolves as before and every
      // line keeps its number. Not with --allow-bun-env, whose binaries take
      // Bun's controls from the environment by request.
      let entry = bin.source;
      const guardFiles: string[] = [];
      if (!bunEnv && aot) {
        const {dir, name, ext} = Path.parse(bin.source);
        const guardFile = Path.join(dir, `.${name}.libuild-guard.cjs`);
        const copy = Path.join(dir, `.${name}.libuild${ext}`);
        const source = await FS.readFile(bin.source, "utf-8");
        const firstLine = source.split("\n", 1)[0];
        const guarded = `import ${JSON.stringify(guardFile)};${firstLine.endsWith("\r") ? "\r" : ""}${source.slice(firstLine.length)}`;
        for (const [path, text] of [[guardFile, envGuardSource()], [copy, guarded]]) {
          await FS.writeFile(path, text, {flag: "wx"}).catch((error) => {
            if (error?.code !== "EEXIST") throw error;
            throw new Error(`${Path.relative(cwd, path)} is in the way: libuild compile writes it while it builds, and deletes it after. Delete it, if a build that was stopped left it there, and build again.`);
          });
          guardFiles.push(path);
        }
        entry = copy;
      }
      // Which certificates to trust: the system's store too, where a company
      // that inspects its HTTPS puts its authority (see DROPPED_ENV).
      const execArgv = bin.flags.some((flag) => CA_STORE_FLAGS.includes(flag.split("=")[0]))
        ? bin.flags
        : [...bin.flags, "--use-system-ca"];

      try {
        for (const target of targets) {
          const outDir = Path.join(buildDir, target);
          await FS.mkdir(outDir, {recursive: true});
          const outFile = Path.join(outDir, bin.name);
          const args = ["build", "--compile", `--target=bun-${target}`, entry, `--outfile=${outFile}`];
          if (!bunEnv && !aot) args.push(`--banner=${envGuardSource()}`);
          if (aot) args.push("--aot");
          else if (bytecode) args.push("--bytecode", "--format=esm");
          if (aotCodeFromDisk) args.push("--aot-allow-code-from-disk");
          // Bun writes each module's path on the building machine into the
          // binary as __filename and __dirname (/Users/you/project/...): a
          // path no other machine has, which made the binary depend on where
          // it was built. They are what import.meta.filename and .dirname are
          // at run time instead: the program's path in Bun's embedded files.
          const windows = target.startsWith("windows");
          const root = windows ? "B:\\~BUN\\root" : "/$bunfs/root";
          // Without ".exe" on Windows too, as import.meta.filename is there.
          const self = aot ? Path.basename(entry) : bin.name;
          args.push(`--define=__filename=${JSON.stringify(`${root}${windows ? "\\" : "/"}${self}`)}`, `--define=__dirname=${JSON.stringify(root)}`);
          // Whatever the program cannot reach: without --aot, Bun's command
          // line and tools; with it, also the APIs the program never names.
          // Not with --allow-bun-env, whose BUN_BE_BUN is that command line.
          if (!bunEnv) args.push("--trim");
          args.push(`--trim-without=${TRIMMED_FEATURES.join(",")}`);
          args.push(...NO_AUTOLOAD);
          if (execArgv.length > 0) args.push(`--compile-exec-argv=${execArgv.join(" ")}`);
          const runtime = runtimes.get(target);
          if (runtime !== undefined) args.push(`--compile-executable-path=${runtime}`);
          const compiled = await run("bun", args, cwd, true);
          if (compiled.code !== 0) {
            throw new Error(`bun build --compile failed for ${bin.name} (${target}):\n${compiled.output.trim()}`);
          }
          // What it carries is written beside it, so a release can say so.
          await FS.writeFile(`${outFile}${MANIFEST_SUFFIX}`, manifestText(buildRecord(target, options.libuild ?? "(version unknown)", bunRevision, mode, released.get(target) ?? "unknown"), embedded));
          const built = target.startsWith("windows") ? `${outFile}.exe` : outFile;
          const size = await FS.stat(built).then((stat) => stat.size, () => 0);
          console.info(`  ${Path.relative(cwd, built)}  ${(size / 1024 / 1024).toFixed(1)} MB`);
        }
      } finally {
        for (const path of guardFiles) await FS.rm(path, {force: true});
      }
    }
  } finally {
    if (sealedDir !== null) await FS.rm(sealedDir, {recursive: true, force: true});
  }
}

// -----------------------------------------------------------------------------
// archive
// -----------------------------------------------------------------------------

/**
 * A binary's bytes as they were before anyone signed it, so that a macOS
 * binary signed with a Developer ID, which changes its bytes, can be checked
 * against the same binary built anywhere else. For a 64-bit Mach-O with a
 * code signature: every byte before the signature, with the fields signing
 * rewrites set to zero (LC_CODE_SIGNATURE's offset and size, and
 * __LINKEDIT's sizes). Bun's own ad-hoc signature, codesign's, and a
 * Developer ID signature with a timestamp, the hardened runtime and
 * entitlements all give the same bytes. A Windows executable (PE): without
 * its Authenticode signature (the certificate table and what it points to),
 * and with the header's checksum, which covers every byte, set to zero.
 * Anything else is returned as it is.
 */
export function unsignedBytes(binary: Buffer): Buffer {
  if (binary.length >= 64 && binary.readUInt16LE(0) === 0x5a4d) return unsignedPE(binary);
  if (binary.length < 32 || binary.readUInt32LE(0) !== 0xfeedfacf) return binary;
  const copy = Buffer.from(binary);
  const commands = copy.readUInt32LE(16);
  let at = 32;
  let end = copy.length;
  for (let i = 0; i < commands && at + 8 <= copy.length; i++) {
    const command = copy.readUInt32LE(at);
    const size = copy.readUInt32LE(at + 4);
    if (size < 8) break;
    // LC_CODE_SIGNATURE: the signature, from dataoff to the end.
    if (command === 0x1d) {
      end = copy.readUInt32LE(at + 8);
      copy.fill(0, at + 8, at + 16);
    }
    // LC_SEGMENT_64 __LINKEDIT, which holds the signature: its vmsize and filesize.
    if (command === 0x19 && copy.subarray(at + 8, at + 24).toString("latin1").replace(/\0+$/, "") === "__LINKEDIT") {
      copy.fill(0, at + 32, at + 40);
      copy.fill(0, at + 48, at + 56);
    }
    at += size;
  }
  return end < copy.length ? copy.subarray(0, end) : copy;
}

function unsignedPE(binary: Buffer): Buffer {
  const pe = binary.readUInt32LE(0x3c);
  if (pe + 24 + 152 > binary.length || binary.readUInt32LE(pe) !== 0x00004550) return binary;
  const optional = pe + 24;
  const magic = binary.readUInt16LE(optional);
  // Data directories start at 96 in a PE32 optional header, 112 in PE32+; the certificate table is the fifth.
  const directories = magic === 0x20b ? optional + 112 : magic === 0x10b ? optional + 96 : -1;
  if (directories < 0 || directories + 40 > binary.length) return binary;
  const copy = Buffer.from(binary);
  copy.writeUInt32LE(0, optional + 64);
  const certificates = copy.readUInt32LE(directories + 32);
  const certificatesSize = copy.readUInt32LE(directories + 36);
  copy.fill(0, directories + 32, directories + 40);
  return certificatesSize > 0 && certificates > 0 && certificates < copy.length ? copy.subarray(0, certificates) : copy;
}

/** The end of the module graph Bun puts in each compiled binary; its flags are the 4 bytes before it. */
const BUN_GRAPH_TRAILER = Buffer.from("\n---- Bun! ----\n");
/** Bun's flag for bytecode built on another platform (StandaloneModuleGraph's CROSS_COMPILED_BYTECODE). */
const CROSS_COMPILED_BYTECODE = 1 << 10;

/**
 * A binary's bytes as any machine builds them: unsignedBytes, without the
 * mark Bun sets in the module graph's flags when the bytecode was written on
 * another platform (CROSS_COMPILED_BYTECODE), which only analytics and crash
 * reports read. A binary built on its own platform and one built anywhere
 * else differ in that bit and nothing more (CI found one byte between a
 * linux-x64 binary built on Linux and one built on macOS).
 */
export function comparableBytes(binary: Buffer): Buffer {
  const bytes = unsignedBytes(binary);
  const at = bytes.lastIndexOf(BUN_GRAPH_TRAILER);
  if (at < 4) return bytes;
  const flags = bytes.readUInt32LE(at - 4);
  if ((flags & CROSS_COMPILED_BYTECODE) === 0) return bytes;
  const copy = bytes === binary ? Buffer.from(bytes) : bytes;
  copy.writeUInt32LE(flags & ~CROSS_COMPILED_BYTECODE, at - 4);
  return copy;
}

/** The checksum SHA256SUMS.binaries gives a binary: of its comparableBytes. */
export const binarySha256 = (binary: Buffer): string => Crypto.createHash("sha256").update(comparableBytes(binary)).digest("hex");

/**
 * Checks each binary, signed or not, against a release: against the
 * checksums in `sums` (a SHA256SUMS.binaries), or with `repo`, against what
 * that repository's workflows attested (gh attestation verify, on the
 * binary's comparableBytes). Throws for the first that does not match.
 */
export interface VerifyOptions {
  repo?: string;
  sums?: string;
  /** With repo: only the attestations this workflow made, as owner/name/.github/workflows/release.yml. */
  signerWorkflow?: string;
  /** With repo: only the attestations made for this ref, as refs/tags/v1.0.0. */
  sourceRef?: string;
  /** With repo: not the attestations made on self-hosted runners. */
  denySelfHostedRunners?: boolean;
}

export async function verify(files: string[], options: VerifyOptions): Promise<void> {
  if (files.length === 0) throw new Error("Name the binaries to check.");
  if ((options.repo === undefined) === (options.sums === undefined)) {
    throw new Error("Check against a repository's attestations (--repo owner/name) or a SHA256SUMS.binaries (--sums path), one of them.");
  }
  const strict = [
    ...(options.signerWorkflow ? ["--signer-workflow", options.signerWorkflow] : []),
    ...(options.sourceRef ? ["--source-ref", options.sourceRef] : []),
    ...(options.denySelfHostedRunners ? ["--deny-self-hosted-runners"] : []),
  ];
  if (strict.length > 0 && options.repo === undefined) {
    throw new Error("--signer-workflow, --source-ref and --deny-self-hosted-runners check attestations: use them with --repo.");
  }
  const listed = options.sums === undefined ? null : new Map(
    (await FS.readFile(options.sums, "utf-8")).split(/\r?\n/).filter(Boolean).map((line) => {
      const [sum, ...name] = line.split("  ");
      return [sum, name.join("  ")] as const;
    }),
  );
  for (const file of files) {
    const bytes = comparableBytes(await FS.readFile(file));
    const sum = Crypto.createHash("sha256").update(bytes).digest("hex");
    if (listed !== null) {
      const name = listed.get(sum);
      if (name === undefined) throw new Error(`${file} (sha256 ${sum} as compared) is not any binary ${options.sums} lists.`);
      console.info(`  ${file}: ${name}, sha256 ${sum}`);
      continue;
    }
    const scratch = await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-verify-"));
    try {
      const unsigned = Path.join(scratch, Path.basename(file));
      await FS.writeFile(unsigned, bytes);
      const checked = await run("gh", ["attestation", "verify", unsigned, "--repo", options.repo!, ...strict], process.cwd(), true);
      if (checked.code !== 0) {
        throw new Error(`${file} (sha256 ${sum} as compared) is not attested by ${options.repo}:\n${checked.output.trim()}`);
      }
      console.info(`  ${file}: attested by ${options.repo}, sha256 ${sum}`);
    } finally {
      await FS.rm(scratch, {recursive: true, force: true});
    }
  }
}

/**
 * The time each archive gives its files: SOURCE_DATE_EPOCH if set
 * (reproducible-builds.org), else the commit being built, else 1970. Never
 * the time of the build, so that two builds of a commit pack the same.
 */
async function archiveTime(cwd: string): Promise<number> {
  const epoch = process.env.SOURCE_DATE_EPOCH;
  if (epoch !== undefined && /^\d+$/.test(epoch)) return Number(epoch);
  const committed = await run("git", ["log", "-1", "--format=%ct"], cwd, true).catch(() => ({code: 1, output: ""}));
  return committed.code === 0 && /^\d+$/.test(committed.output.trim()) ? Number(committed.output.trim()) : 0;
}

/**
 * A tar (ustar) of `files`, all executable, owned by 0:0 with no owner names,
 * dated `mtime`, in the order given: the same files always make the same
 * bytes, wherever they are packed. libuild writes it itself because each
 * tar records the packer's own owner, times and format (and GNU tar, the
 * one Git puts on a Windows PATH, reads "C:\..." as a host called C).
 */
export function tarball(files: Array<{name: string; data: Uint8Array}>, mtime: number): Buffer {
  const octal = (value: number, width: number) => value.toString(8).padStart(width - 1, "0") + "\0";
  const blocks: Buffer[] = [];
  for (const file of files) {
    if (Buffer.byteLength(file.name) > 100) throw new Error(`${file.name}: a name in a tar has at most 100 bytes`);
    const header = Buffer.alloc(512);
    header.write(file.name, 0);
    header.write(octal(0o755, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(file.data.length, 12), 124);
    header.write(octal(mtime, 12), 136);
    header.write(" ".repeat(8), 148);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(octal(sum, 7) + " ", 148);
    blocks.push(header, Buffer.from(file.data), Buffer.alloc((512 - (file.data.length % 512)) % 512));
  }
  // Two empty blocks end it, and tar's usual 10 KiB records round it out.
  blocks.push(Buffer.alloc(1024));
  const length = blocks.reduce((total, block) => total + block.length, 0);
  blocks.push(Buffer.alloc((10240 - (length % 10240)) % 10240));
  return Buffer.concat(blocks);
}

/**
 * `data` gzipped with no time or name in its header. The compressed bytes
 * still depend on the zlib that makes them (Node's and Bun's differ), which
 * is why the binaries' own checksums are written too (see archive).
 */
export function gzip(data: Uint8Array): Buffer {
  const compressed = Zlib.gzipSync(data, {level: 9});
  compressed.writeUInt32LE(0, 4);
  compressed[9] = 255;
  return compressed;
}

async function writeChecksums(buildDir: string): Promise<string[]> {
  const archives = (await FS.readdir(buildDir)).filter((name) => name.endsWith(".tar.gz")).sort();
  const lines: string[] = [];
  for (const name of archives) {
    lines.push(`${await sha256(Path.join(buildDir, name))}  ${name}`);
  }
  await FS.writeFile(Path.join(buildDir, "SHA256SUMS"), lines.map((line) => `${line}\n`).join(""));
  return archives;
}

export async function archive(cwd: string): Promise<void> {
  const pkg = await readManifest(cwd);
  const buildDir = Path.join(cwd, BUILD_DIR);
  const entries = await FS.readdir(buildDir, {withFileTypes: true}).catch(() => []);
  const targetDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();

  const mtime = await archiveTime(cwd);
  const binarySums: string[] = [];
  let made = 0;
  for (const target of targetDirs) {
    const dir = Path.join(buildDir, target);
    const names = (await FS.readdir(dir, {withFileTypes: true}))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    const binaries = names.filter((name) => !name.endsWith(MANIFEST_SUFFIX));
    if (binaries.length === 0) continue;

    const base = `${unscopedName(pkg.name)}-${pkg.version}-${target}`;
    const files = [];
    for (const name of binaries) {
      const data = await FS.readFile(Path.join(dir, name));
      files.push({name, data});
      binarySums.push(`${binarySha256(data)}  ${target}/${name}`);
    }
    await FS.writeFile(Path.join(buildDir, `${base}.tar.gz`), gzip(tarball(files, mtime)));
    let manifest = "";
    for (const name of names.filter((name) => name.endsWith(MANIFEST_SUFFIX))) {
      manifest += await FS.readFile(Path.join(dir, name), "utf-8");
    }
    if (manifest !== "") {
      await FS.writeFile(Path.join(buildDir, `${base}${MANIFEST_SUFFIX}`), [...new Set(manifest.split("\n").filter(Boolean))].sort().map((line) => `${line}\n`).join(""));
    }
    console.info(`  ${BUILD_DIR}/${base}.tar.gz  (${binaries.join(", ")})`);
    made++;
  }
  if (made === 0) {
    throw new Error(`Nothing to archive: no binaries under ${BUILD_DIR}/<target>/. Run 'libuild compile' first.`);
  }
  await writeChecksums(buildDir);
  console.info(`  ${BUILD_DIR}/SHA256SUMS`);
  // The binaries themselves, which a build of the same commit with the same
  // Bun and libuild makes again byte for byte on any machine; the archives'
  // compression need not. Each as comparableBytes: a macOS binary as if
  // unsigned, so that the one signed for release checks against these too,
  // and without Bun's mark of where the bytecode was written.
  await FS.writeFile(Path.join(buildDir, BINARY_SUMS), binarySums.map((line) => `${line}\n`).join(""));
  console.info(`  ${BUILD_DIR}/${BINARY_SUMS}`);
}

// -----------------------------------------------------------------------------
// formula
// -----------------------------------------------------------------------------

/** "dim" -> "Dim", "my-tool" -> "MyTool": the formula's Ruby class. */
export function formulaClassName(name: string): string {
  return unscopedName(name).split(/[^A-Za-z0-9]+/).filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1)).join("");
}

const ruby = (text: string): string => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/#\{/g, "\\#{")}"`;

export interface FormulaInput {
  name: string;
  version: string;
  description?: string;
  homepage: string;
  license?: string;
  /** owner/repo on GitHub. */
  repository: string;
  /** Every file an archive holds; each is installed as a command. */
  bins: string[];
  /** sha256 of the archive for each target present. */
  checksums: Record<string, string>;
}

/**
 * Homebrew's audit rejects a desc that starts with an article or ends with
 * a period; a package.json description usually has both.
 */
export function formulaDescription(description: string): string {
  const text = description.trim().replace(/\.$/, "").replace(/^(an?|the)\s+/i, "");
  return text === "" ? text : text[0].toUpperCase() + text.slice(1);
}

/** The text of the Homebrew formula. Exported for unit tests. */
export function formulaText(input: FormulaInput): string {
  const name = unscopedName(input.name);
  const url = (target: string): string =>
    `https://github.com/${input.repository}/releases/download/v${input.version}/${name}-${input.version}-${target}.tar.gz`;
  const cpu = (target: string, block: string): string =>
    input.checksums[target] === undefined ? "" :
      `    ${block} do\n      url ${ruby(url(target))}\n      sha256 ${ruby(input.checksums[target])}\n    end\n`;
  const os = (block: string, prefix: string): string => {
    const body = cpu(`${prefix}-arm64`, "on_arm") + cpu(`${prefix}-x64`, "on_intel");
    return body === "" ? "" : `  ${block} do\n${body}  end\n\n`;
  };
  // The command people know the package by, when there is a choice.
  const main = input.bins.includes(name) ? name : input.bins[0];

  let text = `class ${formulaClassName(name)} < Formula\n`;
  if (input.description) text += `  desc ${ruby(formulaDescription(input.description))}\n`;
  text += `  homepage ${ruby(input.homepage)}\n`;
  // No `version` line: Homebrew reads it from the URL, and `brew audit`
  // reports a stated one as redundant.
  if (input.license) text += `  license ${ruby(input.license)}\n`;
  text += "\n";
  text += os("on_macos", "darwin");
  text += os("on_linux", "linux");
  text += `  def install\n    bin.install ${input.bins.map(ruby).join(", ")}\n  end\n\n`;
  text += `  test do\n    assert_match version.to_s, shell_output("#{bin}/${main} --version")\n  end\nend\n`;
  return text;
}

export async function formula(cwd: string): Promise<void> {
  const pkg = await readManifest(cwd);
  const name = unscopedName(pkg.name);
  const repository = repoSlugFrom(pkg as any);
  if (repository === null) {
    throw new Error(`package.json has no GitHub "repository": the formula downloads from its releases, under the tag v${pkg.version}`);
  }

  const buildDir = Path.join(cwd, BUILD_DIR);
  const prefix = `${name}-${pkg.version}-`;
  const archives = (await FS.readdir(buildDir).catch(() => [] as string[]))
    .filter((file) => file.startsWith(prefix) && file.endsWith(".tar.gz"))
    .sort();
  if (archives.length === 0) {
    throw new Error(`No ${prefix}<target>.tar.gz in ${BUILD_DIR}/. Run 'libuild archive' first, or put the release's archives there.`);
  }

  const checksums: Record<string, string> = {};
  const ignored: string[] = [];
  let bins: string[] | null = null;
  for (const file of archives) {
    const target = file.slice(prefix.length, -".tar.gz".length);
    if (!ALL_TARGETS.includes(target)) {
      ignored.push(target);
      continue;
    }
    checksums[target] = await sha256(Path.join(buildDir, file));
    const listed = await run("tar", ["-tzf", Path.join(buildDir, file)], cwd, true);
    if (listed.code !== 0) throw new Error(`Could not read ${file}:\n${listed.output.trim()}`);
    const inside = listed.output.split("\n").map((line) => line.trim().replace(/^\.\//, "")).filter((line) => line && !line.endsWith("/")).sort();
    if (bins !== null && bins.join("\n") !== inside.join("\n")) {
      throw new Error(`${file} holds ${inside.join(", ")}, where another archive of this release holds ${bins.join(", ")}. A formula installs the same commands everywhere.`);
    }
    bins = inside;
  }
  if (bins === null || bins.length === 0) {
    throw new Error(`None of the archives in ${BUILD_DIR}/ is for a platform Homebrew runs on (${ALL_TARGETS.join(", ")}).`);
  }

  const text = formulaText({
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    homepage: pkg.homepage ?? `https://github.com/${repository}`,
    license: pkg.license,
    repository,
    bins,
    checksums,
  });
  // Things Homebrew or a tap's maintainer will object to, said here first.
  if (isPrerelease(pkg.version)) {
    console.warn(`⚠️  WARNING: ${pkg.version} is a prerelease. A tap's formula is what 'brew install' gives everyone; keep this one out of it unless that is meant`);
  }
  const desc = pkg.description ? formulaDescription(pkg.description) : "";
  if (desc === "") {
    console.warn(`⚠️  WARNING: package.json has no description, so the formula has no desc; 'brew audit' requires one`);
  } else if (desc.length > 80) {
    console.warn(`⚠️  WARNING: the formula's desc is ${desc.length} characters; 'brew audit' allows 80. Shorten package.json's description`);
  }

  await FS.writeFile(Path.join(buildDir, `${name}.rb`), text);
  await writeChecksums(buildDir);

  // Which platforms a release must have is the release's business; the
  // formula covers what it was given and says what that is.
  console.info(`  ${BUILD_DIR}/${name}.rb covers: ${Object.keys(checksums).sort().join(", ")}`);
  const missing = ALL_TARGETS.filter((target) => !(target in checksums));
  if (missing.length > 0) console.info(`  Not covered (no archive): ${missing.join(", ")}`);
  if (ignored.length > 0) console.info(`  Left out (not a Homebrew platform): ${ignored.join(", ")}`);
  console.info(`  Downloads from https://github.com/${repository}/releases/tag/v${pkg.version}`);
}
