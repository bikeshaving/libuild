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
import {assetRefusal} from "../plugins/assets.ts";
import {isPrerelease, repoSlugFrom} from "./libuild.ts";
import {bunShebangFlags, unsafeFlag} from "./shebang.ts";

/** Where binaries, archives and the formula go: beside dist/, never in it. */
export const BUILD_DIR = "build";

/** What `--all` compiles for. */
export const ALL_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

const MANIFEST_SUFFIX = ".files.txt";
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

function manifestText(files: EmbeddedFile[]): string {
  return files.map((file) => `${file.sha256}  ${file.size}  ${file.path}${file.dependency ? "  (from a dependency)" : ""}\n`).join("");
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
   * Let the binary load .env and bunfig.toml from the directory it is run in
   * (default false). Bun does by default, so a binary run inside a cloned
   * repository would take that repository's environment and run the
   * preload scripts its bunfig.toml names.
   */
  autoload?: boolean;
  /**
   * Let whoever starts the binary use BUN_BE_BUN, BUN_OPTIONS and BUN_INSPECT
   * (default false). See BUN_CONTROL_ENV.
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
   * default false). Bun's own AOT binary then honours BUN_OPTIONS --preload
   * again, which the sealed runtime stops.
   */
  aotCodeFromDisk?: boolean;
  /**
   * Leave out the Bun and Node.js APIs the program never calls (--trim, Bun
   * 1.5 and later; default false). A removed API throws when it is called,
   * not when the binary is built, so run the trimmed binary before
   * shipping it.
   */
  trim?: boolean;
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
 * some other way, which is not: compile tells them apart with bunHonours.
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
 * would run someone else's code. A name this cannot test counts as honoured.
 */
export async function bunHonours(name: string, cwd: string, runtime?: string): Promise<boolean> {
  const scratch = await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-probe-"));
  try {
    const source = Path.join(scratch, "probe.js");
    await FS.writeFile(source, 'console.log("probe ran");\nif (process.env.LIBUILD_PROBE_WAIT) await Bun.sleep(Number(process.env.LIBUILD_PROBE_WAIT));\n');
    const binary = Path.join(scratch, process.platform === "win32" ? "probe.exe" : "probe");
    const args = ["build", "--compile", source, `--outfile=${Path.join(scratch, "probe")}`, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"];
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
      const probe = runProbe(binary, [], {BUN_INSPECT: `127.0.0.1:${port}`, LIBUILD_PROBE_WAIT: "4000"}, scratch, 10000);
      const listening = await connects(port, Date.now() + 3000);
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
  const autoload = options.autoload ?? false;
  const bunEnv = options.bunEnv ?? false;
  const aot = options.aot ?? false;
  const trim = options.trim ?? false;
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
  // Bun before 1.5 ignores flags it does not know, so an --aot build would
  // quietly be an ordinary one.
  for (const [wanted, flag] of [[aot, "--aot"], [trim, "--trim"]] as const) {
    if (wanted && !bunAtLeast(bunVersion.output.trim(), "1.5.0")) {
      throw new Error(`${flag} needs Bun 1.5 or later, and this is Bun ${bunVersion.output.trim()}, which would ignore it. Upgrade Bun, or leave out ${flag}.`);
    }
  }
  const buildDir = Path.join(cwd, BUILD_DIR);
  const gitignore = await FS.readFile(Path.join(cwd, ".gitignore"), "utf-8").catch(() => null);
  if (gitignore !== null && !gitignore.split(/\r?\n/).some((line) => /^\/?build\/?$/.test(line.trim()))) {
    console.warn(`⚠️  WARNING: ${BUILD_DIR}/ is not in .gitignore - binaries should not be committed`);
  }

  // Each target's runtime, sealed (see BUN_CONTROL_ENV), unless asked not to.
  const runtimes = new Map<string, string>();
  // --aot binaries too: Bun's refuses BUN_OPTIONS --preload only until it
  // may load code from disk, and the next AOT option may open something else.
  const sealedDir = bunEnv ? null : await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-runtime-"));
  try {
    if (sealedDir !== null) {
      const version = bunVersion.output.trim();
      // The names this machine's Bun does not spell either, for a target's that does not.
      let hostMissing: Set<string> | undefined;
      const checked = new Set<string>();
      for (const target of targets) {
        const {sealed, missing} = sealBunRuntime(await FS.readFile(await bunRuntime(target, version, cwd, sealedDir)));
        for (const name of missing) {
          hostMissing ??= new Set(sealBunRuntime(await FS.readFile(await bunRuntime(hostTarget(), version, cwd, sealedDir))).missing);
          if (!hostMissing.has(name)) {
            // Present here but not there: what it means there cannot be tested here.
            throw new Error(
              `Bun ${version}'s runtime for ${target} does not spell ${name}, though this machine's does, so libuild cannot tell ` +
              `whether a ${target} binary would honour it. Compile for ${target} on a ${target} machine, or with --allow-bun-env to leave all of them on.`,
            );
          }
          if (checked.has(name)) continue;
          checked.add(name);
          if (await bunHonours(name, cwd)) {
            throw new Error(
              `Bun ${version} still honours ${name}, but its runtime does not spell it where libuild looks, so libuild cannot turn it off. ` +
              `Compile with --allow-bun-env to leave all of them on, and please report it: https://github.com/bikeshaving/libuild/issues`,
            );
          }
          console.info(`  Bun ${version} no longer honours ${name}: nothing to seal`);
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

      for (const target of targets) {
        const outDir = Path.join(buildDir, target);
        await FS.mkdir(outDir, {recursive: true});
        const outFile = Path.join(outDir, bin.name);
        const args = ["build", "--compile", `--target=bun-${target}`, bin.source, `--outfile=${outFile}`];
        if (aot) args.push("--aot");
        else if (bytecode) args.push("--bytecode", "--format=esm");
        if (aotCodeFromDisk) args.push("--aot-allow-code-from-disk");
        if (trim) args.push("--trim");
        if (!autoload) args.push("--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig");
        if (bin.flags.length > 0) args.push(`--compile-exec-argv=${bin.flags.join(" ")}`);
        const runtime = runtimes.get(target);
        if (runtime !== undefined) args.push(`--compile-executable-path=${runtime}`);
        const compiled = await run("bun", args, cwd, true);
        if (compiled.code !== 0) {
          throw new Error(`bun build --compile failed for ${bin.name} (${target}):\n${compiled.output.trim()}`);
        }
        // What it carries is written beside it, so a release can say so.
        await FS.writeFile(`${outFile}${MANIFEST_SUFFIX}`, manifestText(embedded));
        const built = target.startsWith("windows") ? `${outFile}.exe` : outFile;
        const size = await FS.stat(built).then((stat) => stat.size, () => 0);
        console.info(`  ${Path.relative(cwd, built)}  ${(size / 1024 / 1024).toFixed(1)} MB`);
      }
    }
  } finally {
    if (sealedDir !== null) await FS.rm(sealedDir, {recursive: true, force: true});
  }
}

// -----------------------------------------------------------------------------
// archive
// -----------------------------------------------------------------------------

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
    // Named relative to build/: GNU tar, the one Git puts on a Windows PATH,
    // reads "C:\..." as a file on a host called C.
    const tarred = await run("tar", ["-czf", `${base}.tar.gz`, "-C", target, ...binaries], buildDir, true);
    if (tarred.code !== 0) {
      throw new Error(`tar failed for ${target}:\n${tarred.output.trim()}`);
    }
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
