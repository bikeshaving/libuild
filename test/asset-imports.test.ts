import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as OS from "os";
import * as Path from "path";
import {spawnSync} from "child_process";
import {pathToFileURL} from "url";
import {build} from "../src/internal/libuild.ts";
import {bundleTests} from "../src/internal/test-runner.ts";
import {assetRefusal} from "../src/plugins/assets.ts";
import {createTempDir, removeTempDir} from "./test-utils.ts";

// =============================================================================
// FILE IMPORTS: import path from "./x" with {type: "file"}
// =============================================================================

async function writeProject(dir: string, pkg: object, files: Record<string, string>): Promise<void> {
  await FS.writeFile(Path.join(dir, "package.json"), JSON.stringify({
    name: "asset-imports-test",
    version: "1.0.0",
    type: "module",
    private: true,
    ...pkg,
  }, null, 2));
  for (const [name, content] of Object.entries(files)) {
    await FS.mkdir(Path.dirname(Path.join(dir, name)), {recursive: true});
    await FS.writeFile(Path.join(dir, name), content);
  }
}

const load = (file: string): Promise<any> => import(pathToFileURL(file).href);

async function captureInfo<T>(run: () => Promise<T>): Promise<{result: T; lines: string[]}> {
  const original = console.info;
  const lines: string[] = [];
  console.info = (...args) => lines.push(args.join(" "));
  try {
    return {result: await run(), lines};
  } finally {
    console.info = original;
  }
}

const READ = `import {readFileSync} from "node:fs";\n`;

test("a file import is copied into dist and read from the root, bin/ and a shared chunk", async () => {
  const testDir = await createTempDir("asset-build");
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
    "grammars/c.wasm": "wasm bytes",
    "README.md": "# readme\n",
    // Not an entry, used by two entries: lands in _chunks/.
    "src/shared/grammar.ts": `import grammar from "../../grammars/c.wasm" with {type: "file"};\n${READ}export const read = (): string => readFileSync(grammar, "utf8");\nexport const path = grammar;\n`,
    "src/one.ts": `export {read, path} from "./shared/grammar.ts";\n`,
    "src/two.ts": `export {read} from "./shared/grammar.ts";\nimport readme from "../README.md" with {type: "file"};\n${READ}export const help = (): string => readFileSync(readme, "utf8");\n`,
    "bin/tool.ts": `import grammar from "../grammars/c.wasm" with {type: "file"};\n${READ}console.log(readFileSync(grammar, "utf8"));\n`,
  });

  const {lines} = await captureInfo(() => build(testDir, false));
  const distDir = Path.join(testDir, "dist");

  const one = await load(Path.join(distDir, "one.js"));
  const two = await load(Path.join(distDir, "two.js"));
  expect(one.read()).toBe("wasm bytes");
  expect(two.read()).toBe("wasm bytes");
  expect(two.help()).toBe("# readme\n");
  // The path is inside the package, not back in the project.
  expect(Path.relative(await FS.realpath(distDir), await FS.realpath(one.path)).startsWith("_assets" + Path.sep)).toBe(true);

  const bin = spawnSync("node", [Path.join(distDir, "bin", "tool.js")], {encoding: "utf-8"});
  expect(bin.stdout.trim()).toBe("wasm bytes");

  // One copy of the file, however many modules import it.
  const copied = await FS.readdir(Path.join(distDir, "_assets"));
  expect(copied.filter((name) => name.endsWith(".wasm")).length).toBe(1);

  // The build says what it embedded.
  const listed = lines.filter((line) => line.includes("sha256:"));
  expect(listed.length).toBe(2);
  expect(listed.some((line) => line.includes("grammars/c.wasm") && line.includes("10 bytes"))).toBe(true);
  expect(listed.some((line) => line.includes("README.md"))).toBe(true);

  await removeTempDir(testDir);
}, 60000);

test("the CommonJS build reads a file import too, and files keeps _assets/", async () => {
  const testDir = await createTempDir("asset-cjs");
  await writeProject(testDir, {main: "src/index.js", exports: {".": "./src/index.js"}, files: ["extra.txt"]}, {
    "extra.txt": "extra",
    "data/a.txt": "hello",
    "src/index.ts": `import a from "../data/a.txt" with {type: "file"};\n${READ}export const read = (): string => readFileSync(a, "utf8");\n`,
  });

  await build(testDir, false);
  const distDir = Path.join(testDir, "dist");

  expect((await load(Path.join(distDir, "index.cjs"))).read()).toBe("hello");
  expect((await load(Path.join(distDir, "index.js"))).read()).toBe("hello");
  const distPkg = JSON.parse(await FS.readFile(Path.join(distDir, "package.json"), "utf-8"));
  expect(distPkg.files).toContain("_assets/");

  await removeTempDir(testDir);
}, 60000);

test("a file of a dependency, named by package path, is found where the dependency is installed", async () => {
  const testDir = await createTempDir("asset-package");
  await writeProject(testDir, {dependencies: {dep: "1.0.0"}}, {
    "node_modules/dep/package.json": JSON.stringify({name: "dep", version: "1.0.0", exports: {"./runtime.wasm": "./runtime.wasm"}}),
    "node_modules/dep/runtime.wasm": "runtime",
    "src/index.ts": `import runtime from "dep/runtime.wasm" with {type: "file"};\n${READ}export const read = (): string => readFileSync(runtime, "utf8");\nexport const path = runtime;\n`,
  });

  await build(testDir, false);
  const distDir = Path.join(testDir, "dist");

  // dep stays a dependency: nothing of it is copied, and dist/ finds it
  // through the node_modules above it.
  expect(await FS.readdir(distDir).then((names) => names.includes("_assets"))).toBe(false);
  const index = await load(Path.join(distDir, "index.js"));
  expect(index.read()).toBe("runtime");
  expect(await FS.realpath(index.path)).toBe(await FS.realpath(Path.join(testDir, "node_modules", "dep", "runtime.wasm")));

  await removeTempDir(testDir);
}, 60000);

test("a file import outside the project, or of a dotfile, fails the build", async () => {
  const testDir = await createTempDir("asset-refused");
  const projDir = Path.join(testDir, "proj");
  await FS.mkdir(projDir, {recursive: true});
  await FS.writeFile(Path.join(testDir, "outside.txt"), "outside");
  await FS.writeFile(Path.join(testDir, "outside.json"), `{"secret": 1}`);

  const cases: Array<[string, RegExp]> = [
    [`import x from "../../outside.txt" with {type: "file"};\nexport default x;\n`, /outside the project/],
    [`import x from "../.env" with {type: "file"};\nexport default x;\n`, /dotfile/],
    [`import x from "../.config/key.pem" with {type: "file"};\nexport default x;\n`, /dotfile/],
    [`import x from "../link.txt" with {type: "file"};\nexport default x;\n`, /outside the project/],
    // JSON is bundled, contents and all, so it is held to the same rule.
    [`import x from "../../outside.json";\nexport default x;\n`, /outside the project/],
  ];
  for (const [source, expected] of cases) {
    await writeProject(projDir, {}, {
      ".env": "TOKEN=1",
      ".config/key.pem": "key",
      "src/index.ts": source,
    });
    // A link inside the project to a file outside it is judged by where it leads.
    await FS.symlink(Path.join(testDir, "outside.txt"), Path.join(projDir, "link.txt")).catch(() => {});
    let message = "";
    const originalError = console.error;
    console.error = () => {};
    try {
      await build(projDir, false);
    } catch (error: any) {
      message = String(error?.message ?? error);
    } finally {
      console.error = originalError;
    }
    expect(message).toMatch(expected);
  }

  // JSON inside the project is bundled as before.
  await writeProject(projDir, {}, {
    "src/index.ts": `import pkg from "../package.json" with {type: "json"};\nexport const version = pkg.version;\n`,
  });
  await build(projDir, false);
  expect((await load(Path.join(projDir, "dist", "index.js"))).version).toBe("1.0.0");

  await removeTempDir(testDir);
}, 120000);

test("assetRefusal: inside the project or the named package, and no dot segments", async () => {
  const root = Path.join(OS.tmpdir(), "no-such-project");
  expect(await assetRefusal("./a.txt", Path.join(root, "data", "a.txt"), root)).toBe(null);
  expect(await assetRefusal("../x", Path.join(Path.dirname(root), "x"), root)).toMatch(/outside the project/);
  expect(await assetRefusal("./a", Path.join(root, ".git", "config"), root)).toMatch(/dotfile/);
  // A package specifier must land in a package of that name.
  expect(await assetRefusal("dep/x.wasm", Path.join(root, "x.wasm"), root)).toMatch(/not inside the package "dep"/);
});

test("in a test bundle a file import is the path of the original", async () => {
  const testDir = await createTempDir("asset-test-bundle");
  const projDir = Path.join(testDir, "proj");
  const outDir = Path.join(testDir, "out");
  await FS.mkdir(outDir, {recursive: true});
  await FS.mkdir(projDir, {recursive: true});
  await writeProject(projDir, {}, {
    "data/a.txt": "hello",
    "src/read.ts": `import a from "../data/a.txt" with {type: "file"};\n${READ}export const path = a;\nexport const read = (): string => readFileSync(a, "utf8");\n`,
    "test/a.test.ts": [
      'import assert from "node:assert/strict";',
      'import {test} from "node:test";',
      'import {path, read} from "../src/read.ts";',
      'test("reads", () => {',
      '  assert.equal(read(), "hello");',
      '  assert.ok(/data[\\\\/]a\\.txt$/.test(path));',
      '});',
      '',
    ].join("\n"),
  });

  const testFile = Path.join(projDir, "test", "a.test.ts");
  for (const [platform, command, args] of [
    ["node", "node", ["--test"]],
    ["bun", "bun", ["test"]],
  ] as const) {
    const bundle = await bundleTests([testFile], platform, outDir, projDir);
    const run = spawnSync(command, [...args, bundle], {cwd: outDir, encoding: "utf-8", timeout: 20000});
    expect(run.status).toBe(0);
  }

  // A browser has no disk to give a path on.
  let message = "";
  try {
    await bundleTests([testFile], "chromium", outDir, projDir);
  } catch (error: any) {
    message = String(error?.message ?? error);
  }
  expect(message).toMatch(/none in a browser/);

  await removeTempDir(testDir);
}, 60000);
