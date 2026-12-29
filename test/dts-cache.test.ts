import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {build} from "../src/internal/libuild.ts";
import {createTempDir, removeTempDir} from "./test-utils.ts";

// The type-check behind the declarations is kept between builds in the
// project's node_modules/.cache, so a rebuild checks and emits only what
// changed: termdom's declaration step went from about 10s to well under 1s
// on a rebuild with nothing changed.

async function project(name: string, files: Record<string, string>, modules: "dir" | "link" | "none" = "dir") {
  const dir = await createTempDir(name);
  await FS.writeFile(Path.join(dir, "package.json"), JSON.stringify({name, version: "1.0.0", type: "module"}));
  for (const [file, text] of Object.entries(files)) {
    await FS.mkdir(Path.dirname(Path.join(dir, file)), {recursive: true});
    await FS.writeFile(Path.join(dir, file), text);
  }
  if (modules === "dir") await FS.mkdir(Path.join(dir, "node_modules"));
  if (modules === "link") {
    const target = await createTempDir(`${name}-shared-modules`);
    await FS.symlink(target, Path.join(dir, "node_modules"));
    return {dir, shared: target};
  }
  return {dir, shared: null};
}

const exists = (path: string) => FS.stat(path).then(() => true, () => false);

async function quietBuild(dir: string): Promise<string[]> {
  const warnings: string[] = [];
  const {info, warn} = console;
  console.info = () => {};
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    await build(dir);
  } finally {
    console.info = info;
    console.warn = warn;
  }
  return warnings;
}

async function cacheEntry(dir: string): Promise<string> {
  const root = Path.join(dir, "node_modules", ".cache", "libuild", "dts");
  const entries = await FS.readdir(root);
  expect(entries.length).toBe(1);
  return Path.join(root, entries[0]);
}

test("a rebuild reuses the cached declarations, and an edit replaces only its own", async () => {
  const {dir} = await project("dts-cache", {
    "src/index.ts": 'export {helper} from "./impl/utils.js";\nexport {other} from "./impl/other.js";\n',
    "src/impl/utils.ts": "export function helper(n: number) { return n * 2; }\n",
    "src/impl/other.ts": 'export const other = "other";\n',
  });
  await quietBuild(dir);
  const entry = await cacheEntry(dir);
  expect(await exists(Path.join(entry, "build.tsbuildinfo"))).toBe(true);
  const dist = Path.join(dir, "dist");
  const first = await FS.readFile(Path.join(dist, "impl", "utils.d.ts"), "utf-8");
  expect(first).toContain("helper(n: number): number");
  const cached = (file: string) => Path.join(entry, "out", file);
  const mtimes = async () => Promise.all(["index.d.ts", "impl/utils.d.ts", "impl/other.d.ts"].map(async (f) => (await FS.stat(cached(f))).mtimeMs));
  const before = await mtimes();

  // Nothing changed: nothing is emitted again, and dist is the same.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await quietBuild(dir);
  expect(await mtimes()).toEqual(before);
  expect(await FS.readFile(Path.join(dist, "impl", "utils.d.ts"), "utf-8")).toBe(first);

  // A changed return type: that file's declaration is written again; the
  // file nothing changed in is not.
  await new Promise((resolve) => setTimeout(resolve, 20));
  await FS.writeFile(Path.join(dir, "src", "impl", "utils.ts"), "export function helper(n: number) { return String(n); }\n");
  await quietBuild(dir);
  expect(await FS.readFile(Path.join(dist, "impl", "utils.d.ts"), "utf-8")).toContain("helper(n: number): string");
  const after = await mtimes();
  expect(after[1]).not.toBe(before[1]);
  expect(after[2]).toBe(before[2]);

  // A declaration missing from the cache is written again.
  await FS.rm(cached("impl/other.d.ts"));
  await quietBuild(dir);
  expect(await FS.readFile(Path.join(dist, "impl", "other.d.ts"), "utf-8")).toContain('other = "other"');

  await removeTempDir(dir);
}, 120000);

test("a type error found once is still reported by a rebuild that reads it from the cache", async () => {
  const {dir} = await project("dts-cache-errors", {
    "src/index.ts": 'export const n: number = "not a number";\n',
  });
  for (let i = 0; i < 2; i++) {
    const warnings = await quietBuild(dir);
    expect(warnings.join("\n")).toContain("TS2322");
  }
  await FS.writeFile(Path.join(dir, "src", "index.ts"), "export const n: number = 1;\n");
  expect((await quietBuild(dir)).join("\n")).not.toContain("TS2322");
  await removeTempDir(dir);
}, 120000);

test("a cached declaration map is the same as one built without the cache", async () => {
  const files = {
    "tsconfig.json": JSON.stringify({compilerOptions: {declarationMap: true}}),
    "src/index.ts": "export function f(): number { return 1; }\n",
  };
  const cached = await project("dts-cache-map", files);
  const plain = await project("dts-cache-map-plain", files, "none");
  await quietBuild(plain.dir);
  const expected = await FS.readFile(Path.join(plain.dir, "dist", "index.d.ts.map"), "utf-8");
  for (let i = 0; i < 2; i++) {
    await quietBuild(cached.dir);
    expect(await FS.readFile(Path.join(cached.dir, "dist", "index.d.ts.map"), "utf-8")).toBe(expected);
  }
  await removeTempDir(cached.dir);
  await removeTempDir(plain.dir);
}, 120000);

test("no cache is kept in a shared (symlinked) node_modules, or where there is none", async () => {
  const linked = await project("dts-cache-link", {"src/index.ts": "export const a = 1;\n"}, "link");
  await quietBuild(linked.dir);
  expect(await FS.readFile(Path.join(linked.dir, "dist", "index.d.ts"), "utf-8")).toContain("a = 1");
  expect(await exists(Path.join(linked.shared!, ".cache"))).toBe(false);

  const bare = await project("dts-cache-none", {"src/index.ts": "export const b = 2;\n"}, "none");
  await quietBuild(bare.dir);
  expect(await FS.readFile(Path.join(bare.dir, "dist", "index.d.ts"), "utf-8")).toContain("b = 2");
  expect(await exists(Path.join(bare.dir, "node_modules"))).toBe(false);

  await removeTempDir(linked.dir);
  await removeTempDir(linked.shared!);
  await removeTempDir(bare.dir);
}, 120000);
