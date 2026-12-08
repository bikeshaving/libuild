import {test, expect, beforeEach, afterEach} from "../src/test.ts";
import * as FS from "fs/promises";
import * as OS from "os";
import * as Path from "path";
import {build} from "../src/internal/libuild.ts";

let testDir: string;

beforeEach(async () => {
  testDir = await FS.mkdtemp(Path.join(OS.tmpdir(), "libuild-test-"));
});

afterEach(async () => {
  await FS.rm(testDir, {recursive: true, force: true});
});

test("copies ambient .d.ts files from src to dist root", async () => {
  // Create package.json
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-ambient-dts",
      version: "0.0.1",
      type: "module",
    })
  );

  // Create src directory with TypeScript file and ambient .d.ts
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(
    Path.join(testDir, "src", "index.ts"),
    'export function hello() { return "Hello!"; }'
  );
  await FS.writeFile(
    Path.join(testDir, "src", "global.d.ts"),
    `// Ambient declarations
declare module "*.svg" {
  const url: string;
  export default url;
}

export {};
`
  );

  // Build the project
  await build(testDir, false);

  // Verify ambient .d.ts was copied to dist root
  const distDtsPath = Path.join(testDir, "dist", "global.d.ts");
  const distDtsExists = await FS.stat(distDtsPath).then(() => true, () => false);
  expect(distDtsExists).toBe(true);

  // Verify content is identical
  const originalContent = await FS.readFile(Path.join(testDir, "src", "global.d.ts"), "utf-8");
  const copiedContent = await FS.readFile(distDtsPath, "utf-8");
  expect(copiedContent).toBe(originalContent);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("copies multiple ambient .d.ts files", async () => {
  // Create package.json
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-multiple-ambient",
      version: "0.0.1",
      type: "module",
    })
  );

  // Create src directory with multiple ambient .d.ts files
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(
    Path.join(testDir, "src", "index.ts"),
    'export function hello() { return "Hello!"; }'
  );
  await FS.writeFile(
    Path.join(testDir, "src", "assets.d.ts"),
    'declare module "*.png" { const url: string; export default url; }'
  );
  await FS.writeFile(
    Path.join(testDir, "src", "env.d.ts"),
    'declare namespace NodeJS { interface ProcessEnv { CUSTOM_VAR: string; } }'
  );

  // Build the project
  await build(testDir, false);

  // Verify both ambient .d.ts files were copied
  const assetsDtsPath = Path.join(testDir, "dist", "assets.d.ts");
  const envDtsPath = Path.join(testDir, "dist", "env.d.ts");

  const assetsExists = await FS.stat(assetsDtsPath).then(() => true, () => false);
  const envExists = await FS.stat(envDtsPath).then(() => true, () => false);

  expect(assetsExists).toBe(true);
  expect(envExists).toBe(true);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("works correctly when no ambient .d.ts files exist", async () => {
  // Create package.json
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-no-ambient",
      version: "0.0.1",
      type: "module",
      private: true,
    })
  );

  // Create src directory with only TypeScript file (no .d.ts)
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(
    Path.join(testDir, "src", "index.ts"),
    'export function hello() { return "Hello!"; }'
  );

  // Build should succeed
  await build(testDir, false);

  // Verify dist was created and has the generated .d.ts (not ambient)
  const distIndexDts = Path.join(testDir, "dist", "index.d.ts");
  const exists = await FS.stat(distIndexDts).then(() => true, () => false);
  expect(exists).toBe(true);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("works with bin-only package (empty src directory)", async () => {
  // Create package.json - bin-only packages need proper bin path
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-bin-only",
      version: "0.0.1",
      type: "module",
      private: true,
      bin: {
        "test-cli": "./dist/bin/cli.js"
      }
    })
  );

  // Create empty src directory (required) and bin directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.mkdir(Path.join(testDir, "bin"), {recursive: true});
  await FS.writeFile(
    Path.join(testDir, "bin", "cli.ts"),
    '#!/usr/bin/env node\nconsole.log("Hello from CLI");'
  );

  // Build should succeed
  await build(testDir, false);

  // Verify bin was built
  const distBinCli = Path.join(testDir, "dist", "bin", "cli.js");
  const exists = await FS.stat(distBinCli).then(() => true, () => false);
  expect(exists).toBe(true);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("preserves ambient .d.ts with complex module declarations", async () => {
  // Create package.json
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-complex-ambient",
      version: "0.0.1",
      type: "module",
    })
  );

  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(
    Path.join(testDir, "src", "index.ts"),
    'export function process() { return "Processing..."; }'
  );

  // Create complex ambient declaration similar to shovel's assets package
  const complexAmbient = `/**
 * TypeScript declarations for asset imports
 */

export {};

declare module "*.svg" {
  const url: string;
  export default url;
}

declare module "*.png" {
  const url: string;
  export default url;
}

declare module "*.css" {
  const url: string;
  export default url;
}

declare global {
  interface Window {
    customAPI: {
      version: string;
    };
  }
}
`;

  await FS.writeFile(
    Path.join(testDir, "src", "types.d.ts"),
    complexAmbient
  );

  // Build the project
  await build(testDir, false);

  // Verify ambient .d.ts was copied with exact content
  const distDtsPath = Path.join(testDir, "dist", "types.d.ts");
  const copiedContent = await FS.readFile(distDtsPath, "utf-8");
  expect(copiedContent).toBe(complexAmbient);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("adds ambient .d.ts files to exports map with --save", async () => {
  // Create package.json
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-ambient-exports",
      version: "0.0.1",
      type: "module",
    })
  );

  // Create src directory with TypeScript file and ambient .d.ts
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(
    Path.join(testDir, "src", "index.ts"),
    'export function hello() { return "Hello!"; }'
  );
  await FS.writeFile(
    Path.join(testDir, "src", "globals.d.ts"),
    'declare module "*.svg" { const url: string; export default url; }'
  );

  // Build with --save
  await build(testDir, true);

  // Read root package.json
  const rootPkgContent = await FS.readFile(Path.join(testDir, "package.json"), "utf-8");
  const rootPkg = JSON.parse(rootPkgContent);

  // Read dist package.json
  const distPkgContent = await FS.readFile(Path.join(testDir, "dist", "package.json"), "utf-8");
  const distPkg = JSON.parse(distPkgContent);

  // Verify exports in root package.json point to dist
  expect(rootPkg.exports["./globals.d.ts"]).toBe("./dist/globals.d.ts");

  // Verify exports in dist package.json point to dist root (relative to dist/)
  expect(distPkg.exports["./globals.d.ts"]).toBe("./globals.d.ts");

  // Verify the file actually exists
  const globalsDtsPath = Path.join(testDir, "dist", "globals.d.ts");
  const exists = await FS.stat(globalsDtsPath).then(() => true, () => false);
  expect(exists).toBe(true);

  // Build again to verify validation passes with the new exports
  await build(testDir, true);
}, 60000);  // builds a fixture - beyond bun's 5s default under load
