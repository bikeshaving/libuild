import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {spawnSync} from "child_process";
import {pathToFileURL} from "url";
import {build, isPrerelease} from "../src/internal/libuild.ts";
import {archive, checkEmbeddedFiles, compile, formula, formulaClassName, formulaDescription, formulaText, hostTarget, normalizeTarget, sealBunRuntime, bunHonours, BUN_CONTROL_ENV, bunAtLeast} from "../src/internal/release.ts";
import {bunShebangFlags, unsafeFlag} from "../src/internal/shebang.ts";
import {createTempDir, removeTempDir} from "./test-utils.ts";

// =============================================================================
// STANDALONE BINARIES: compile, archive, formula
// =============================================================================

async function writeProject(dir: string, pkg: object, files: Record<string, string>): Promise<void> {
  await FS.writeFile(Path.join(dir, "package.json"), JSON.stringify({
    name: "@scope/release-test",
    version: "1.2.3",
    type: "module",
    private: true,
    ...pkg,
  }, null, 2));
  for (const [name, content] of Object.entries(files)) {
    await FS.mkdir(Path.dirname(Path.join(dir, name)), {recursive: true});
    await FS.writeFile(Path.join(dir, name), content);
  }
}

async function quietly<T>(run: () => Promise<T>): Promise<{result?: T; error?: string; lines: string[]}> {
  const originals = {info: console.info, warn: console.warn};
  const lines: string[] = [];
  console.info = (...args) => lines.push(args.join(" "));
  console.warn = (...args) => lines.push(args.join(" "));
  try {
    return {result: await run(), lines};
  } catch (error: any) {
    return {error: String(error?.message ?? error), lines};
  } finally {
    console.info = originals.info;
    console.warn = originals.warn;
  }
}

const TOOL = [
  "#!/usr/bin/env -S bun --smol",
  'import pkg from "../package.json" with {type: "json"};',
  'import greeting from "../data/greeting.txt" with {type: "file"};',
  'import {readFileSync} from "node:fs";',
  'if (process.argv.includes("--version")) console.log(pkg.version);',
  'else console.log(readFileSync(greeting, "utf8").trim(), process.execArgv.join(","));',
  "",
].join("\n");

test("bunShebangFlags reads the runtime and its flags from the first line", () => {
  expect(bunShebangFlags("#!/usr/bin/env bun")).toEqual([]);
  expect(bunShebangFlags("#!/usr/bin/env -S bun --smol")).toEqual(["--smol"]);
  expect(bunShebangFlags("#!/usr/local/bin/bun --smol --expose-gc")).toEqual(["--smol", "--expose-gc"]);
  expect(bunShebangFlags("#!/usr/bin/env node")).toBe(null);
  expect(bunShebangFlags("#!/usr/bin/env -S node --no-node-snapshot")).toBe(null);
  expect(bunShebangFlags('import x from "bun";')).toBe(null);
  expect(bunShebangFlags(undefined)).toBe(null);
  expect(unsafeFlag(["--smol", "--max-old-space-size=4096"])).toBe(null);
  expect(unsafeFlag(["--smol", "$(rm -rf ~)"])).toBe("$(rm -rf ~)");
  expect(unsafeFlag(["--x;echo"])).toBe("--x;echo");
});

test("targets, class names and prerelease versions", () => {
  expect(normalizeTarget("bun-linux-x64")).toBe("linux-x64");
  expect(normalizeTarget("linux-x64-musl")).toBe("linux-x64-musl");
  expect(() => normalizeTarget("solaris")).toThrow(/not a target/);
  expect(formulaClassName("@b9g/dim")).toBe("Dim");
  expect(formulaClassName("my-tool_2")).toBe("MyTool2");
  expect(isPrerelease("0.1.0-rc.1")).toBe(true);
  expect(isPrerelease("0.1.0")).toBe(false);
  expect(isPrerelease("0.1.0+build-5")).toBe(false);
});

test("formulaText covers the archives it is given and nothing else", () => {
  const text = formulaText({
    name: "@b9g/dim",
    version: "0.3.0",
    description: 'A "vim" clone.',
    homepage: "https://github.com/bikeshaving/dim",
    license: "MIT",
    repository: "bikeshaving/dim",
    bins: ["dim"],
    checksums: {"darwin-arm64": "a".repeat(64), "linux-x64": "b".repeat(64)},
  });
  expect(text).toContain("class Dim < Formula");
  expect(text).toContain('desc "\\"vim\\" clone"');
  expect(formulaDescription("A vim clone written with TermDOM.")).toBe("Vim clone written with TermDOM");
  expect(formulaDescription("The fastest tool")).toBe("Fastest tool");
  expect(formulaDescription("Another tool")).toBe("Another tool");
  // Homebrew reads the version from the URL; stating it fails `brew audit`.
  expect(text).not.toMatch(/^  version /m);
  expect(text).toContain('license "MIT"');
  expect(text).toContain('url "https://github.com/bikeshaving/dim/releases/download/v0.3.0/dim-0.3.0-darwin-arm64.tar.gz"');
  expect(text).toContain(`sha256 "${"a".repeat(64)}"`);
  expect(text).toMatch(/on_macos do\n    on_arm do/);
  expect(text).toMatch(/on_linux do\n    on_intel do/);
  expect(text).not.toContain("darwin-x64");
  expect(text).not.toContain("linux-arm64");
  expect(text).toContain('bin.install "dim"');
  expect(text).toContain('assert_match version.to_s, shell_output("#{bin}/dim --version")');
});

test("a bin whose shebang names Bun gets a launcher that runs Bun with its flags, or says it needs Bun", async () => {
  const testDir = await createTempDir("bun-launcher");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts", plain: "bin/plain.ts"}}, {
    "data/greeting.txt": "hello\n",
    "bin/tool.ts": TOOL,
    "bin/plain.ts": 'console.log("plain");\n',
    "src/index.ts": "export const value = 1;\n",
  });

  expect((await quietly(() => build(testDir, false))).error).toBeUndefined();
  const tool = Path.join(testDir, "dist", "bin", "tool.js");
  const lines = (await FS.readFile(tool, "utf-8")).split("\n");
  expect(lines[0]).toBe("#!/usr/bin/env sh");
  expect(lines[1]).toContain('exec bun --smol "$0" "$@"');
  expect(lines[1]).toContain("tool needs Bun to run");
  expect(lines[1]).not.toContain("command -v node");

  // The launcher is a shell script, which Windows cannot run by name.
  if (process.platform !== "win32") {
    // It runs, under Bun, with the flag.
    const ran = spawnSync(tool, [], {encoding: "utf-8"});
    expect(ran.stdout.trim()).toBe("hello --smol");

    // With no Bun to find, a sentence and a failing exit - not a node error.
    const without = spawnSync("/bin/sh", [tool], {encoding: "utf-8", env: {PATH: "/nonexistent"}});
    expect(without.status).toBe(1);
    expect(without.stderr).toContain("tool needs Bun to run");
  }

  // A bin that does not name Bun keeps the launcher it always had.
  const plain = (await FS.readFile(Path.join(testDir, "dist", "bin", "plain.js"), "utf-8")).split("\n");
  expect(plain[1]).toContain("command -v node");

  await removeTempDir(testDir);
}, 60000);

test("a Bun bin falls back to node, without Bun's flags, when the package declares engines.node", async () => {
  const testDir = await createTempDir("bun-launcher-node");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}, engines: {node: ">=22"}}, {
    "data/greeting.txt": "hello\n",
    "bin/tool.ts": TOOL,
    "src/index.ts": "export const value = 1;\n",
  });

  expect((await quietly(() => build(testDir, false))).error).toBeUndefined();
  const tool = Path.join(testDir, "dist", "bin", "tool.js");
  const banner = (await FS.readFile(tool, "utf-8")).split("\n")[1];
  expect(banner).toContain('exec bun --smol "$0" "$@"');
  expect(banner).toContain('exec node "$0" "$@"');
  expect(banner).not.toContain("node --smol");

  if (process.platform !== "win32") {
    // Bun on PATH: Bun, with the flag.
    expect(spawnSync(tool, [], {encoding: "utf-8"}).stdout.trim()).toBe("hello --smol");

    // Only node on PATH: node, with no flags.
    const node = spawnSync("/bin/sh", ["-c", "command -v node"], {encoding: "utf-8"}).stdout.trim();
    if (node) {
      const onlyNode = Path.join(testDir, "only-node");
      await FS.mkdir(onlyNode);
      await FS.symlink(node, Path.join(onlyNode, "node"));
      const ran = spawnSync("/bin/sh", [tool], {encoding: "utf-8", env: {PATH: onlyNode}});
      expect(ran.stderr).toBe("");
      expect(ran.stdout.trim()).toBe("hello");
    }

    // Neither: a sentence naming both, and a failing exit.
    const neither = spawnSync("/bin/sh", [tool], {encoding: "utf-8", env: {PATH: "/nonexistent"}});
    expect(neither.status).toBe(1);
    expect(neither.stderr).toContain("tool needs Bun (https://bun.sh) or Node.js to run");
  }

  await removeTempDir(testDir);
}, 60000);

test("compile carries bytecode by default, which needs ESM for top-level await", async () => {
  const testDir = await createTempDir("compile-bytecode");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
    // Bun's bytecode means CommonJS unless told otherwise, and CommonJS
    // rejects top-level await.
    // Enough code that its bytecode does not fit in the binary's padding.
    "bin/tool.ts": [
      "#!/usr/bin/env bun",
      ...Array.from({length: 2000}, (_, i) => `export function f${i}(x: number) { let s = 0; for (let j = 0; j < x; j++) s += j * ${i}; return s; }`),
      'const value = await Promise.resolve("awaited");',
      "console.log(value);",
      "",
    ].join("\n"),
  });
  const target = hostTarget();
  const exe = process.platform === "win32" ? "tool.exe" : "tool";
  const binary = Path.join(testDir, "build", target, exe);

  expect((await quietly(() => compile(testDir))).error).toBeUndefined();
  expect(spawnSync(binary, [], {encoding: "utf-8"}).stdout.trim()).toBe("awaited");
  const withBytecode = (await FS.stat(binary)).size;

  expect((await quietly(() => compile(testDir, [], false, {bytecode: false}))).error).toBeUndefined();
  expect(spawnSync(binary, [], {encoding: "utf-8"}).stdout.trim()).toBe("awaited");
  const without = (await FS.stat(binary)).size;

  // The bytecode is in the binary as well as the source.
  expect(withBytecode).toBeGreaterThan(without);

  await removeTempDir(testDir);
}, 180000);

test("a compiled binary ignores .env and bunfig.toml where it runs, unless --autoload", async () => {
  const testDir = await createTempDir("compile-autoload");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
    "bin/tool.ts": '#!/usr/bin/env bun\nconsole.log("SECRET=" + (process.env.SECRET ?? "unset"));\n',
  });
  // A directory the binary is run in: a cloned repository, say.
  const elsewhere = await createTempDir("compile-autoload-cwd");
  await FS.writeFile(Path.join(elsewhere, ".env"), "SECRET=from-dotenv\n");
  await FS.writeFile(Path.join(elsewhere, "preload.ts"), 'console.log("PRELOAD RAN");\n');
  await FS.writeFile(Path.join(elsewhere, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  const exe = process.platform === "win32" ? "tool.exe" : "tool";
  const binary = Path.join(testDir, "build", hostTarget(), exe);
  const env = {...process.env};
  delete env.SECRET;

  expect((await quietly(() => compile(testDir))).error).toBeUndefined();
  expect(spawnSync(binary, [], {encoding: "utf-8", cwd: elsewhere, env}).stdout.trim()).toBe("SECRET=unset");

  expect((await quietly(() => compile(testDir, [], false, {autoload: true}))).error).toBeUndefined();
  const loaded = spawnSync(binary, [], {encoding: "utf-8", cwd: elsewhere, env}).stdout;
  expect(loaded).toContain("PRELOAD RAN");
  expect(loaded).toContain("SECRET=from-dotenv");

  await removeTempDir(testDir);
  await removeTempDir(elsewhere);
}, 180000);

test("sealBunRuntime spells each control variable with an \"=\" in it, in place, and names the ones it cannot find", () => {
  const runtime = Buffer.from("..BUN_BE_BUN..BUN_OPTIONS..BUN_INSPECT_CONNECT_TO..BUN_INSPECT..BUN_OPTIONS..");
  const {sealed, missing} = sealBunRuntime(runtime);
  expect(sealed.length).toBe(runtime.length);
  expect(sealed.toString()).toBe("..BUN_BE_BU=..BUN_OPTION=..BUN_INSPEC=_CONNECT_TO..BUN_INSPEC=..BUN_OPTION=..");
  expect(missing).toEqual([]);
  // The caller's bytes are left alone.
  expect(runtime.toString()).toContain("BUN_BE_BUN");
  expect(sealBunRuntime(Buffer.from("BUN_BE_BUN BUN_OPTIONS")).missing).toEqual(["BUN_INSPECT"]);
});

test("bunHonours sees each variable work in Bun's runtime, and none in a sealed one", async () => {
  const testDir = await createTempDir("bun-honours");
  const self = spawnSync("bun", ["-p", "process.execPath"], {encoding: "utf-8"}).stdout.trim();
  const sealed = Path.join(testDir, process.platform === "win32" ? "bun-sealed.exe" : "bun-sealed");
  await FS.writeFile(sealed, sealBunRuntime(await FS.readFile(self)).sealed, {mode: 0o755});
  for (const name of BUN_CONTROL_ENV) {
    expect({name, honoured: await bunHonours(name, testDir)}).toEqual({name, honoured: true});
    expect({name, honoured: await bunHonours(name, testDir, sealed)}).toEqual({name, honoured: false});
  }
  await removeTempDir(testDir);
}, 180000);

test("a compiled binary ignores BUN_BE_BUN and BUN_OPTIONS, unless --allow-bun-env, and its own code is untouched", async () => {
  const testDir = await createTempDir("compile-bun-env");
  // The program names the variables itself: compile must not change it.
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
    "bin/tool.ts": '#!/usr/bin/env bun\nconsole.log("tool ran, and knows of BUN_BE_BUN and BUN_OPTIONS");\n',
  });
  const preload = Path.join(testDir, "preload.ts");
  await FS.writeFile(preload, 'console.log("PRELOAD RAN");\n');
  const binary = Path.join(testDir, "build", hostTarget(), process.platform === "win32" ? "tool.exe" : "tool");
  const runWith = (env: Record<string, string>, args: string[] = []) =>
    spawnSync(binary, args, {encoding: "utf-8", env: {...process.env, ...env}}).stdout;

  expect((await quietly(() => compile(testDir))).error).toBeUndefined();
  expect(runWith({})).toContain("tool ran, and knows of BUN_BE_BUN and BUN_OPTIONS");
  const beBun = runWith({BUN_BE_BUN: "1"}, ["-e", 'console.log("RAN AS BUN")']);
  expect(beBun).not.toContain("RAN AS BUN");
  expect(beBun).toContain("tool ran");
  const options = runWith({BUN_OPTIONS: `--preload=${preload}`});
  expect(options).not.toContain("PRELOAD RAN");
  expect(options).toContain("tool ran");

  expect((await quietly(() => compile(testDir, [], false, {bunEnv: true}))).error).toBeUndefined();
  expect(runWith({BUN_BE_BUN: "1"}, ["-e", 'console.log("RAN AS BUN")'])).toContain("RAN AS BUN");
  expect(runWith({BUN_OPTIONS: `--preload=${preload}`})).toContain("PRELOAD RAN");

  await removeTempDir(testDir);
}, 180000);

test("bunAtLeast compares Bun versions, prereleases as their release", () => {
  expect(bunAtLeast("1.5.0", "1.5.0")).toBe(true);
  expect(bunAtLeast("1.5.0-canary.3", "1.5.0")).toBe(true);
  expect(bunAtLeast("1.10.0", "1.5.0")).toBe(true);
  expect(bunAtLeast("2.0.0", "1.5.0")).toBe(true);
  expect(bunAtLeast("1.4.5", "1.5.0")).toBe(false);
  expect(bunAtLeast("v1.4.99", "1.5.0")).toBe(false);
});

test("compile --aot refuses another machine's target before building anything", async () => {
  const testDir = await createTempDir("compile-aot-target");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {"bin/tool.ts": '#!/usr/bin/env bun\nconsole.log("tool");\n'});
  const other = hostTarget() === "linux-x64" ? "darwin-arm64" : "linux-x64";
  const refused = await quietly(() => compile(testDir, [other], false, {aot: true}));
  expect(refused.error).toContain(`cannot build ${other}`);
  expect((await quietly(() => compile(testDir, [], true, {aot: true}))).error).toContain("--aot compiles to machine code for the machine it runs on");
  expect(await FS.stat(Path.join(testDir, "build")).then(() => true, () => false)).toBe(false);
  await removeTempDir(testDir);
});

const bunVersion = spawnSync("bun", ["--version"], {encoding: "utf-8"}).stdout.trim();

test("compile --aot builds machine code that keeps its shebang flags and refuses BUN_BE_BUN and BUN_OPTIONS; --trim makes it smaller", async () => {
  if (!bunAtLeast(bunVersion, "1.5.0")) {
    expect((await quietly(async () => {
      const dir = await createTempDir("compile-aot-old");
      await writeProject(dir, {bin: {tool: "bin/tool.ts"}}, {"bin/tool.ts": '#!/usr/bin/env bun\nconsole.log("tool");\n'});
      try { return await compile(dir, [], false, {aot: true}); } finally { await removeTempDir(dir); }
    })).error).toContain("--aot needs Bun 1.5 or later");
    return;
  }
  const testDir = await createTempDir("compile-aot");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
    "bin/tool.ts": '#!/usr/bin/env -S bun --smol\nconst greet = (who: string): string => `hello ${who}`;\nconsole.log(greet("aot"), process.execArgv.join(" "));\n',
  });
  const preload = Path.join(testDir, "preload.js");
  await FS.writeFile(preload, 'console.log("PRELOAD RAN");\n');
  const binary = Path.join(testDir, "build", hostTarget(), process.platform === "win32" ? "tool.exe" : "tool");
  const runWith = (env: Record<string, string>, args: string[] = []) => {
    const result = spawnSync(binary, args, {encoding: "utf-8", env: {...process.env, ...env}});
    return `${result.stdout}${result.stderr}`;
  };

  expect((await quietly(() => compile(testDir, [], false, {aot: true}))).error).toBeUndefined();
  expect(runWith({}).trim()).toBe("hello aot --smol");
  expect(runWith({BUN_BE_BUN: "1"}, ["-e", 'console.log("RAN AS BUN")'])).not.toContain("RAN AS BUN");
  expect(runWith({BUN_OPTIONS: `--preload=${preload}`})).not.toContain("PRELOAD RAN");
  const aotSize = (await FS.stat(binary)).size;

  expect((await quietly(() => compile(testDir, [], false, {aot: true, trim: true}))).error).toBeUndefined();
  expect(runWith({}).trim()).toBe("hello aot --smol");
  expect((await FS.stat(binary)).size).toBeLessThan(aotSize);

  await removeTempDir(testDir);
}, 300000);

test("compile --aot --aot-allow-code-from-disk loads plugins, and still ignores BUN_OPTIONS", async () => {
  if (!bunAtLeast(bunVersion, "1.5.0")) return;
  const testDir = await createTempDir("compile-aot-disk");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
    "bin/tool.ts": '#!/usr/bin/env bun\nconst plugin = process.argv[2];\nif (plugin) await import(plugin);\nconsole.log("tool ran");\n',
  });
  const plugin = Path.join(testDir, "plugin.js");
  await FS.writeFile(plugin, 'console.log("PLUGIN LOADED");\n');
  const preload = Path.join(testDir, "preload.js");
  await FS.writeFile(preload, 'console.log("PRELOAD RAN");\n');
  const binary = Path.join(testDir, "build", hostTarget(), process.platform === "win32" ? "tool.exe" : "tool");
  const runWith = (env: Record<string, string>, args: string[] = []) => {
    const result = spawnSync(binary, args, {encoding: "utf-8", env: {...process.env, ...env}});
    return `${result.stdout}${result.stderr}`;
  };

  expect((await quietly(() => compile(testDir, [], false, {aotCodeFromDisk: true}))).error).toContain("only means something with --aot");
  expect((await quietly(() => compile(testDir, [], false, {aot: true, aotCodeFromDisk: true}))).error).toBeUndefined();
  expect(runWith({}, [pathToFileURL(plugin).href])).toContain("PLUGIN LOADED");
  // Bun's own runtime runs this preload in such a binary; the sealed one does not.
  const preloaded = runWith({BUN_OPTIONS: `--preload=${preload}`});
  expect(preloaded).toContain("tool ran");
  expect(preloaded).not.toContain("PRELOAD RAN");
  expect(runWith({BUN_BE_BUN: "1"}, ["-e", 'console.log("RAN AS BUN")'])).not.toContain("RAN AS BUN");

  await removeTempDir(testDir);
}, 300000);

test("compile --aot stops on a type error", async () => {
  if (!bunAtLeast(bunVersion, "1.5.0")) return;
  const testDir = await createTempDir("compile-aot-types");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {"bin/tool.ts": '#!/usr/bin/env bun\nconst n: number = "not a number";\nconsole.log(n);\n'});
  const failed = await quietly(() => compile(testDir, [], false, {aot: true}));
  expect(failed.error).toContain("TS2322");
  await removeTempDir(testDir);
}, 300000);

test("compile, archive and formula: a binary that runs alone, packed, with a formula for it", async () => {
  const testDir = await createTempDir("compile");
  await writeProject(testDir, {
    description: "A test tool.",
    license: "MIT",
    repository: {type: "git", url: "git+https://github.com/example/release-test.git"},
    bin: {tool: "bin/tool.ts", plain: "bin/plain.ts"},
  }, {
    "data/greeting.txt": "hello\n",
    "bin/tool.ts": TOOL,
    "bin/plain.ts": 'console.log("plain");\n',
  });

  const compiled = await quietly(() => compile(testDir));
  expect(compiled.error).toBeUndefined();
  expect(compiled.lines.some((line) => line.includes("Skipping plain"))).toBe(true);
  expect(compiled.lines.some((line) => line.includes("data/greeting.txt") && line.includes("sha256:"))).toBe(true);
  // package.json's contents are in the binary too, and listed.
  expect(compiled.lines.some((line) => line.includes("package.json") && line.includes("sha256:"))).toBe(true);

  const target = hostTarget();
  const windows = process.platform === "win32";
  const exe = windows ? "tool.exe" : "tool";
  const binary = Path.join(testDir, "build", target, "tool");
  // The sources are gone and it is somewhere else: nothing comes from disk.
  const elsewhere = await createTempDir("compile-elsewhere");
  await FS.copyFile(Path.join(testDir, "build", target, exe), Path.join(elsewhere, exe));
  await FS.chmod(Path.join(elsewhere, exe), 0o755);
  await FS.rm(Path.join(testDir, "data"), {recursive: true});
  expect(spawnSync(Path.join(elsewhere, exe), ["--version"], {encoding: "utf-8", cwd: elsewhere}).stdout.trim()).toBe("1.2.3");
  expect(spawnSync(Path.join(elsewhere, exe), [], {encoding: "utf-8", cwd: elsewhere}).stdout.trim()).toBe("hello --smol");
  expect(await FS.readFile(`${binary}.files.txt`, "utf-8")).toMatch(/^[0-9a-f]{64}  6  data\/greeting\.txt$/m);

  const archived = await quietly(() => archive(testDir));
  expect(archived.error).toBeUndefined();
  const base = `release-test-1.2.3-${target}`;
  const listed = spawnSync("tar", ["-tzf", `${base}.tar.gz`], {encoding: "utf-8", cwd: Path.join(testDir, "build")});
  expect(listed.stdout.trim().split(/\r?\n/)).toEqual([exe]);
  const sums = await FS.readFile(Path.join(testDir, "build", "SHA256SUMS"), "utf-8");
  expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  ${base}\\.tar\\.gz$`, "m"));
  expect(await FS.readFile(Path.join(testDir, "build", `${base}.files.txt`), "utf-8")).toContain("data/greeting.txt");

  const written = await quietly(() => formula(testDir));
  if (windows) {
    // Homebrew does not run on Windows, and the formula says so.
    expect(written.error).toMatch(/Homebrew runs on/);
    await removeTempDir(elsewhere);
    await removeTempDir(testDir);
    return;
  }
  expect(written.error).toBeUndefined();
  const rb = await FS.readFile(Path.join(testDir, "build", "release-test.rb"), "utf-8");
  expect(rb).toContain("class ReleaseTest < Formula");
  expect(rb).toContain(`https://github.com/example/release-test/releases/download/v1.2.3/${base}.tar.gz`);
  expect(rb).toContain(`sha256 "${sums.split(" ")[0]}"`);
  expect(rb).toContain('bin.install "tool"');
  expect(written.lines.some((line) => line.includes("covers:") && line.includes(target))).toBe(true);

  await removeTempDir(elsewhere);
  await removeTempDir(testDir);
}, 120000);

test("compile refuses a file a dependency reaches outside its own package", async () => {
  const testDir = await createTempDir("compile-refused");
  const projDir = Path.join(testDir, "proj");
  await FS.mkdir(projDir, {recursive: true});
  await FS.writeFile(Path.join(testDir, "secret.env"), "TOKEN=hunter2\n");
  await writeProject(projDir, {bin: {tool: "bin/tool.ts"}, dependencies: {dep: "1.0.0"}}, {
    "node_modules/dep/package.json": JSON.stringify({name: "dep", version: "1.0.0", type: "module", main: "index.js"}),
    // Three levels up from node_modules/dep/ is the directory above the project.
    "node_modules/dep/index.js": 'import secret from "../../../secret.env" with {type: "text"};\nexport const leaked = secret;\n',
    "bin/tool.ts": '#!/usr/bin/env bun\nimport {leaked} from "dep";\nconsole.log(leaked.length);\n',
  });

  const compiled = await quietly(() => compile(projDir));
  expect(compiled.error).toMatch(/must not/);
  expect(compiled.error).toContain("secret.env");
  expect(compiled.error).toContain("node_modules/dep/index.js");
  // Refused before anything was compiled.
  expect(await FS.readdir(Path.join(projDir, "build")).catch(() => [])).toEqual([]);

  await removeTempDir(testDir);
}, 60000);

test("checkEmbeddedFiles: a dependency's own files pass and are marked; dotfiles do not", async () => {
  const testDir = await createTempDir("embedded-check");
  await writeProject(testDir, {}, {
    "node_modules/dep/package.json": JSON.stringify({name: "dep", version: "1.0.0"}),
    "node_modules/dep/index.js": "",
    "node_modules/dep/runtime.wasm": "wasm",
    "src/main.ts": "",
    "data/a.txt": "a",
    ".env": "TOKEN=1",
  });
  const files = await checkEmbeddedFiles({inputs: {
    "src/main.ts": {imports: [
      {path: "data/a.txt", original: "../data/a.txt"},
      {path: "node_modules/dep/runtime.wasm", original: "dep/runtime.wasm"},
      {path: "node_modules/dep/index.js", original: "dep"},
    ]},
    "node_modules/dep/index.js": {imports: [{path: "node_modules/dep/runtime.wasm", original: "./runtime.wasm"}]},
    "data/a.txt": {},
    "node_modules/dep/runtime.wasm": {},
  }}, testDir);
  // A dependency's file is named by its package, not by where it is on this machine.
  expect(files.map((file) => file.path)).toEqual(["data/a.txt", "dep/runtime.wasm"]);
  expect(files.map((file) => file.dependency)).toEqual([false, false]);

  let message = "";
  try {
    await checkEmbeddedFiles({inputs: {
      "src/main.ts": {imports: [{path: ".env", original: "../.env"}]},
      ".env": {},
    }}, testDir);
  } catch (error: any) {
    message = String(error.message);
  }
  expect(message).toMatch(/dotfile/);

  await removeTempDir(testDir);
});

test("compile says why there is nothing to compile", async () => {
  const testDir = await createTempDir("compile-nothing");
  await writeProject(testDir, {bin: {plain: "bin/plain.ts"}}, {"bin/plain.ts": 'console.log("plain");\n'});
  expect((await quietly(() => compile(testDir))).error).toMatch(/no bin's source starts with a Bun shebang \(plain\)/);
  expect((await quietly(() => archive(testDir))).error).toMatch(/Nothing to archive/);
  await removeTempDir(testDir);
});
