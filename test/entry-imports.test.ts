import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {pathToFileURL} from "url";
import {build} from "../src/internal/libuild.ts";
import {createTempDir, removeTempDir} from "./test-utils.ts";

// =============================================================================
// IMPORTS OF ONE ENTRY FROM ANOTHER
// =============================================================================
// An entry imported by other code stays an import of its built file. The
// specifier has to be right for the file the importer is written to: the dist
// root, bin/, or a shared chunk under _chunks/.

async function writeProject(dir: string, pkg: object, files: Record<string, string>): Promise<void> {
  await FS.writeFile(Path.join(dir, "package.json"), JSON.stringify({
    name: "entry-imports-test",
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

const chunkFiles = async (distDir: string): Promise<string[]> =>
  (await FS.readdir(Path.join(distDir, "_chunks")).catch(() => [] as string[]))
    .filter((file) => file.endsWith(".js"));

test("a shared chunk imports an entry by its path from _chunks/", async () => {
  const testDir = await createTempDir("entry-imports-chunk");
  await writeProject(testDir, {}, {
    "src/address.ts": `export const instance = {};\nexport const address = (name: string): string => "addr:" + name;\n`,
    // Not an entry, used by two entries: hoisted into a chunk.
    "src/shared/network.ts": `import {address, instance} from "../address.ts";\nexport const fetchFrom = (name: string): string => "fetch " + address(name);\nexport {instance};\n`,
    "src/host.ts": `import {fetchFrom, instance} from "./shared/network.ts";\nexport const host = fetchFrom("host");\nexport {instance};\n`,
    "src/relay.ts": `import {fetchFrom, instance} from "./shared/network.ts";\nexport const relay = fetchFrom("relay");\nexport {instance};\n`,
  });

  await build(testDir, false);
  const distDir = Path.join(testDir, "dist");

  const chunks = await chunkFiles(distDir);
  expect(chunks.length).toBe(1);
  const chunk = await FS.readFile(Path.join(distDir, "_chunks", chunks[0]), "utf-8");
  expect(chunk).toContain(`from "../address.js"`);
  expect(chunk).not.toContain("libuild-entry:");

  const host = await load(Path.join(distDir, "host.js"));
  const relay = await load(Path.join(distDir, "relay.js"));
  const address = await load(Path.join(distDir, "address.js"));
  expect(host.host).toBe("fetch addr:host");
  expect(relay.relay).toBe("fetch addr:relay");
  // One copy of the entry, whoever reaches it.
  expect(host.instance).toBe(address.instance);
  expect(relay.instance).toBe(address.instance);

  await removeTempDir(testDir);
}, 60000);

test("an entry imported from a subdirectory is not bundled a second time", async () => {
  // The Parkour layout: src/renderer/tab.ts imports "../network.ts", an entry
  // that itself imports the entry "./address.ts".
  const testDir = await createTempDir("entry-imports-nested");
  await writeProject(testDir, {}, {
    "src/address.ts": `export const address = (name: string): string => "addr:" + name;\n`,
    "src/network.ts": `import {address} from "./address.ts";\nexport const instance = {};\nexport const decode = (name: string): string => "decoded " + address(name);\n`,
    "src/renderer/tab.ts": `import {decode, instance} from "../network.ts";\nexport const tab = decode("tab");\nexport {instance};\n`,
    "src/browser.ts": `import {tab, instance} from "./renderer/tab.ts";\nexport {tab, instance};\n`,
    "bin/run.ts": `import {tab} from "../src/browser.ts";\nimport {decode} from "../src/network.ts";\nconsole.log(tab, decode("bin"));\n`,
  });

  await build(testDir, false);
  const distDir = Path.join(testDir, "dist");

  expect(await chunkFiles(distDir)).toEqual([]);
  const browserText = await FS.readFile(Path.join(distDir, "browser.js"), "utf-8");
  expect(browserText).toContain(`from "./network.js"`);
  const binText = await FS.readFile(Path.join(distDir, "bin", "run.js"), "utf-8");
  expect(binText).toContain(`from "../browser.js"`);
  expect(binText).toContain(`from "../network.js"`);

  const browser = await load(Path.join(distDir, "browser.js"));
  const network = await load(Path.join(distDir, "network.js"));
  expect(browser.tab).toBe("decoded addr:tab");
  expect(browser.instance).toBe(network.instance);

  await removeTempDir(testDir);
}, 60000);

test("a file in a subdirectory named like an entry is bundled, not taken for the entry", async () => {
  const testDir = await createTempDir("entry-imports-samename");
  await writeProject(testDir, {}, {
    "src/network.ts": `export const which = "top-level";\n`,
    "src/isolate/network.ts": `export const which = "isolate";\n`,
    "src/isolate/main.ts": `export {which} from "./network.ts";\n`,
    "src/sandbox.ts": `export {which} from "./isolate/main.ts";\n`,
  });

  await build(testDir, false);
  const distDir = Path.join(testDir, "dist");

  const sandbox = await load(Path.join(distDir, "sandbox.js"));
  expect(sandbox.which).toBe("isolate");

  await removeTempDir(testDir);
}, 60000);

test("the CommonJS build imports entries by path too", async () => {
  const testDir = await createTempDir("entry-imports-cjs");
  await writeProject(testDir, {main: "src/index.js", exports: {".": "./src/index.js", "./network": "./src/network.js"}}, {
    "src/network.ts": `export const instance = {};\n`,
    "src/nested/tab.ts": `export {instance} from "../network.ts";\n`,
    "src/index.ts": `export {instance} from "./nested/tab.ts";\n`,
  });

  await build(testDir, false);
  const distDir = Path.join(testDir, "dist");

  const text = await FS.readFile(Path.join(distDir, "index.cjs"), "utf-8");
  expect(text).toContain(`require("./network.cjs")`);
  expect(text).not.toContain("libuild-entry:");
  const index = await load(Path.join(distDir, "index.cjs"));
  const network = await load(Path.join(distDir, "network.cjs"));
  expect(index.instance).toBe(network.instance);

  await removeTempDir(testDir);
}, 60000);

test("the source map still points at the code after a rewritten import", async () => {
  const testDir = await createTempDir("entry-imports-map");
  await writeProject(testDir, {}, {
    "src/address.ts": `export const address = "addr";\n`,
    "src/lazy.ts": `export const lazy = (): Promise<string> => import("./address.ts").then((mod) => mod.address);\n`,
  });

  await build(testDir, false);
  const distDir = Path.join(testDir, "dist");

  const lines = (await FS.readFile(Path.join(distDir, "lazy.js"), "utf-8")).split("\n");
  const line = lines.findIndex((text) => text.includes(`import("./address.js")`));
  expect(line).not.toBe(-1);
  const map = JSON.parse(await FS.readFile(Path.join(distDir, "lazy.js.map"), "utf-8"));

  // Every mapped column on the line starts a token of the built line, and
  // the ones after the import are there: `mod` is mapped at its own column.
  const digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const columns: number[] = [];
  let column = 0;
  for (const segment of map.mappings.split(";")[line].split(",")) {
    let value = 0;
    let shift = 0;
    for (const char of segment) {
      const digit = digits.indexOf(char);
      value += (digit & 31) << shift;
      shift += 5;
      if (!(digit & 32)) break;
    }
    column += value & 1 ? -(value >> 1) : value >> 1;
    columns.push(column);
  }
  const after = lines[line].indexOf(`.then(`);
  const mapped = columns.filter((at) => at > after).map((at) => lines[line].slice(at).match(/^\w+|^./)![0]);
  expect(mapped).toContain("then");
  expect(mapped).toContain("mod");
  expect(Math.max(...columns)).toBeLessThan(lines[line].length);

  await removeTempDir(testDir);
}, 60000);
