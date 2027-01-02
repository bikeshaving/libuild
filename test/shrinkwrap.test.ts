import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {build} from "../src/internal/libuild.ts";
import {isApplication, parseJSONC, shrinkwrapFor} from "../src/internal/shrinkwrap.ts";
import {createTempDir, removeTempDir, readJSON, fileExists} from "./test-utils.ts";

const integrity = (c: string) => `sha512-${c.repeat(86)}==`;

// A bun.lock as Bun writes it, trailing commas and all: a dependency nested
// under the one that needs another version, a scoped one, an optional one
// for another platform, a required and an optional peer, a dev dependency
// and a workspace.
const BUN_LOCK = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "app",
      "dependencies": {
        "a": "^1.0.0",
        "@s/b": "^2.0.0",
      },
      "optionalDependencies": {
        "native": "^1.0.0",
      },
      "devDependencies": {
        "dev-only": "^1.0.0",
        "tool": "workspace:*",
      },
    },
    "packages/tool": {
      "name": "tool",
    },
  },
  "packages": {
    "a": ["a@1.2.3", "", { "dependencies": { "c": "^2.0.0" }, "peerDependencies": { "p": "^1.0.0", "q": "^1.0.0" }, "optionalPeers": ["q"], "bin": "cli.js" }, "${integrity("a")}"],
    "@s/b": ["@s/b@2.0.1", "", { "dependencies": { "c": "^1.0.0", "comma,\\"quoted": "^1.0.0" } }, "${integrity("b")}"],
    "c": ["c@1.5.0", "", {}, "${integrity("c")}"],
    "a/c": ["c@2.1.0", "", {}, "${integrity("d")}"],
    "comma,\\"quoted": ["comma,\\"quoted@1.0.0", "", {}, "${integrity("e")}"],
    "native": ["native@1.0.0", "", { "os": "darwin", "cpu": ["arm64"] }, "${integrity("f")}"],
    "p": ["p@1.0.0", "https://npm.example.com/", {}, "${integrity("g")}"],
    "q": ["q@1.0.0", "", {}, "${integrity("h")}"],
    "dev-only": ["dev-only@1.0.0", "", { "dependencies": { "c": "^1.0.0" } }, "${integrity("i")}"],
    "tool": ["tool@workspace:packages/tool"],
  }
}
`;

const APP = {
  name: "app",
  version: "1.0.0",
  bin: {app: "bin/app.js"},
  exports: {"./package.json": "./package.json"},
  dependencies: {"a": "^1.0.0", "@s/b": "^2.0.0"},
  optionalDependencies: {"native": "^1.0.0"},
};

test("isApplication: a bin and nothing to import", () => {
  expect(isApplication(APP)).toBe(true);
  expect(isApplication({...APP, exports: {"./package.json": "./package.json", "./types.d.ts": "./types.d.ts"}})).toBe(true);
  expect(isApplication({...APP, exports: undefined})).toBe(true);
  expect(isApplication({...APP, exports: {".": {types: "./index.d.ts", import: "./index.js"}}})).toBe(false);
  expect(isApplication({...APP, exports: {"./test": "./test.js"}})).toBe(false);
  expect(isApplication({...APP, main: "index.cjs"})).toBe(false);
  expect(isApplication({...APP, bin: undefined})).toBe(false);
  expect(isApplication({...APP, bin: {}})).toBe(false);
});

test("parseJSONC reads trailing commas, and leaves commas in strings alone", () => {
  expect(parseJSONC(`{"a": [1, 2,], "b,": "c,}", "d": {"e": "\\"],",},}`)).toEqual({"a": [1, 2], "b,": "c,}", "d": {"e": "\"],"}});
});

test("a shrinkwrap from bun.lock pins the runtime tree as Node resolves it", async () => {
  const dir = await createTempDir("shrinkwrap-bun");
  await FS.writeFile(Path.join(dir, "bun.lock"), BUN_LOCK);
  const found = await shrinkwrapFor(dir, APP);
  expect(found!.lockfile).toBe(Path.join(dir, "bun.lock"));
  const {packages, lockfileVersion, name, version} = found!.shrinkwrap as any;
  expect([name, version, lockfileVersion]).toEqual(["app", "1.0.0", 3]);
  expect(packages[""]).toEqual({name: "app", version: "1.0.0", dependencies: APP.dependencies, optionalDependencies: APP.optionalDependencies, bin: APP.bin});
  // Nothing of the dev dependencies, the optional peer nobody installed, or the workspace.
  expect(Object.keys(packages).sort()).toEqual([
    "",
    "node_modules/@s/b",
    "node_modules/a",
    "node_modules/a/node_modules/c",
    "node_modules/c",
    "node_modules/comma,\"quoted",
    "node_modules/native",
    "node_modules/p",
  ]);
  // a's own c is the one nested under it; @s/b's is the top one.
  expect(packages["node_modules/a/node_modules/c"]).toEqual({version: "2.1.0", resolved: "https://registry.npmjs.org/c/-/c-2.1.0.tgz", integrity: integrity("d")});
  expect(packages["node_modules/c"].version).toBe("1.5.0");
  expect(packages["node_modules/@s/b"].resolved).toBe("https://registry.npmjs.org/@s/b/-/b-2.0.1.tgz");
  expect(packages["node_modules/a"]).toEqual({
    version: "1.2.3",
    resolved: "https://registry.npmjs.org/a/-/a-1.2.3.tgz",
    integrity: integrity("a"),
    dependencies: {c: "^2.0.0"},
    peerDependencies: {p: "^1.0.0", q: "^1.0.0"},
    peerDependenciesMeta: {q: {optional: true}},
    bin: {a: "cli.js"},
  });
  // From its own registry; optional, for the platform it names.
  expect(packages["node_modules/p"].resolved).toBe("https://npm.example.com/p/-/p-1.0.0.tgz");
  expect(packages["node_modules/native"]).toEqual({version: "1.0.0", resolved: "https://registry.npmjs.org/native/-/native-1.0.0.tgz", integrity: integrity("f"), optional: true, os: ["darwin"], cpu: ["arm64"]});

  // A workspace resolves from its own name first.
  await FS.mkdir(Path.join(dir, "packages", "tool"), {recursive: true});
  const tool = await shrinkwrapFor(Path.join(dir, "packages", "tool"), {name: "tool", version: "1.0.0", bin: "t.js", dependencies: {c: "*"}});
  expect(Object.keys((tool!.shrinkwrap as any).packages)).toEqual(["", "node_modules/c"]);

  // A dependency missing from the lockfile, or not from a registry, is an error.
  await expect(shrinkwrapFor(dir, {...APP, dependencies: {...APP.dependencies, missing: "^1.0.0"}})).rejects.toThrow("bun.lock has no missing, which app needs");
  await expect(shrinkwrapFor(dir, {...APP, dependencies: {tool: "workspace:*"}})).rejects.toThrow("is not from a registry");
  await removeTempDir(dir);
});

test("a shrinkwrap from package-lock.json leaves out what only development needs", async () => {
  const dir = await createTempDir("shrinkwrap-npm");
  await FS.writeFile(Path.join(dir, "package-lock.json"), JSON.stringify({
    name: "app",
    lockfileVersion: 3,
    packages: {
      "": {name: "app", dependencies: {a: "^1.0.0"}, devDependencies: {d: "^1.0.0"}},
      "node_modules/a": {version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity: integrity("a"), dependencies: {"@s/c": "^1.0.0"}, license: "MIT"},
      "node_modules/a/node_modules/@s/c": {version: "1.1.0", resolved: "https://registry.npmjs.org/@s/c/-/c-1.1.0.tgz", integrity: integrity("c")},
      "node_modules/@s/c": {version: "2.0.0", resolved: "https://registry.npmjs.org/@s/c/-/c-2.0.0.tgz", integrity: integrity("e"), dev: true},
      "node_modules/d": {version: "1.0.0", resolved: "https://registry.npmjs.org/d/-/d-1.0.0.tgz", integrity: integrity("d"), dev: true, dependencies: {"@s/c": "^2.0.0"}},
    },
  }));
  const found = await shrinkwrapFor(dir, {name: "app", version: "1.0.0", bin: "app.js", dependencies: {a: "^1.0.0"}});
  const {packages} = found!.shrinkwrap as any;
  expect(Object.keys(packages)).toEqual(["", "node_modules/a", "node_modules/a/node_modules/@s/c"]);
  expect(packages[""].bin).toEqual({app: "app.js"});
  expect(packages["node_modules/a"].license).toBe("MIT");
  expect(packages["node_modules/a/node_modules/@s/c"].version).toBe("1.1.0");
  await removeTempDir(dir);
});

test("build ships npm-shrinkwrap.json for an application, and not for a library", async () => {
  const dir = await createTempDir("shrinkwrap-build");
  await FS.mkdir(Path.join(dir, "src"));
  await FS.mkdir(Path.join(dir, "bin"));
  await FS.writeFile(Path.join(dir, "src", "main.ts"), "export const main = () => 'hi';\n");
  await FS.writeFile(Path.join(dir, "bin", "app.ts"), "#!/usr/bin/env node\nimport {main} from '../src/main.js';\nconsole.log(main());\n");
  await FS.writeFile(Path.join(dir, "bun.lock"), BUN_LOCK);
  const pkg = {name: "app", version: "1.0.0", type: "module", bin: {app: "bin/app.ts"}, exports: {"./package.json": "./package.json"}, files: ["extra.txt"], dependencies: APP.dependencies, optionalDependencies: APP.optionalDependencies};
  await FS.writeFile(Path.join(dir, "extra.txt"), "extra\n");
  await FS.writeFile(Path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  await build(dir, false);
  const shrinkwrap = await readJSON(Path.join(dir, "dist", "npm-shrinkwrap.json"));
  expect(shrinkwrap.packages[""].dependencies).toEqual(APP.dependencies);
  expect(shrinkwrap.packages["node_modules/a/node_modules/c"].version).toBe("2.1.0");
  expect((await readJSON(Path.join(dir, "dist", "package.json"))).files).toContain("npm-shrinkwrap.json");

  // The same package with something to import is a library: no shrinkwrap.
  await FS.writeFile(Path.join(dir, "package.json"), JSON.stringify({...pkg, exports: undefined}, null, 2));
  await build(dir, false);
  expect(await fileExists(Path.join(dir, "dist", "npm-shrinkwrap.json"))).toBe(false);
  await removeTempDir(dir);
});
