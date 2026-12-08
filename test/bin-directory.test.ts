import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {spawnSync} from "child_process";

// Windows keeps no executable bit for a file to have.
const HAS_MODE_BITS = process.platform !== "win32";
import {build} from "../src/internal/libuild.ts";
import {createTempDir, removeTempDir, readJSON, fileExists} from "./test-utils.ts";

// =============================================================================
// BIN DIRECTORY FUNCTIONALITY
// =============================================================================

test("bin directory detection and build", async () => {
  const testDir = await createTempDir("bin-directory");

  // Create package.json with main field to enable CJS builds
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-bin-project",
      version: "1.0.0",
      type: "module",
      private: true,
      main: "dist/src/index.cjs"
    }, null, 2)
  );

  // Create src directory with library code
  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});
  await FS.writeFile(
    Path.join(srcDir, "index.ts"),
    'export function greet(name: string) { return `Hello, ${name}!`; }'
  );

  // Create bin directory with executable
  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(binDir, {recursive: true});
  await FS.writeFile(
    Path.join(binDir, "cli.ts"),
    '#!/usr/bin/env node\nimport {greet} from "../src/index.js";\nconsole.log(greet("World"));'
  );

  // Build
  await build(testDir, false);

  // Check that both src and bin outputs exist
  const distDir = Path.join(testDir, "dist");
  const distBinDir = Path.join(distDir, "bin");

  // Src outputs land flat at the dist root (both ESM and CJS)
  expect(await fileExists(Path.join(distDir, "index.js"))).toBe(true);
  expect(await fileExists(Path.join(distDir, "index.cjs"))).toBe(true);

  // TypeScript declarations might not be available in test environment
  const hasSrcDts = await fileExists(Path.join(distDir, "index.d.ts"));
  if (hasSrcDts) {
    console.log("✓ TypeScript declarations generated for src");
  } else {
    console.log("⚠ TypeScript declarations not available for src (tsc not found)");
  }

  // Bin outputs (ESM only)
  expect(await fileExists(Path.join(distBinDir, "cli.js"))).toBe(true);
  expect(await fileExists(Path.join(distBinDir, "cli.cjs"))).toBe(false); // No CJS for bin
  
  // A bin is run, not imported: no declaration is written for it.
  expect(await fileExists(Path.join(distBinDir, "cli.d.ts"))).toBe(false);

  // Check executable permissions
  const binStat = await FS.stat(Path.join(distBinDir, "cli.js"));
  const isExecutable = !HAS_MODE_BITS || (binStat.mode & 0o111) !== 0;
  expect(isExecutable).toBe(true);

  // Verify that bin entry externalizes src imports (rewritten to flat dist root)
  const binContent = await FS.readFile(Path.join(distBinDir, "cli.js"), "utf-8");
  expect(binContent).toContain('from "../index.js"'); // Should be external, not bundled
  expect(binContent).not.toContain('function greet'); // Should NOT contain the actual greet function

  // Check package.json was generated correctly
  const distPkg = await readJSON(Path.join(distDir, "package.json"));

  // The src entry has an export; the bin, which is run and not imported, has none.
  expect(distPkg.exports["."]).toEqual({
    types: "./index.d.ts",
    import: "./index.js",
    require: "./index.cjs"
  });

  expect(distPkg.exports["./bin/cli"]).toBeUndefined();
  expect(distPkg.exports["./bin/cli.js"]).toBeUndefined();

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin directory --save updates package.json correctly", async () => {
  const testDir = await createTempDir("bin-save");

  // Create package.json with no bin field but with main for CJS
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "test-bin-save",
      version: "1.0.0",
      type: "module", 
      private: true,
      main: "dist/src/utils.cjs"
    }, null, 2)
  );

  // Create src and bin directories
  const srcDir = Path.join(testDir, "src");
  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(srcDir, {recursive: true});
  await FS.mkdir(binDir, {recursive: true});

  await FS.writeFile(
    Path.join(srcDir, "utils.ts"),
    'export function helper() { return "helper"; }'
  );

  await FS.writeFile(
    Path.join(binDir, "tool.ts"),
    '#!/usr/bin/env node\nconsole.log("Tool running");'
  );

  // Build with --save
  await build(testDir, true);

  // Check that root package.json was updated with bin entry
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.bin).toEqual({
    tool: "./dist/bin/tool.js"
  });

  // Check main/module/types fields for src entries (flat layout)
  expect(rootPkg.main).toBe("./dist/utils.cjs");
  expect(rootPkg.module).toBe("./dist/utils.js");
  expect(rootPkg.types).toBe("./dist/utils.d.ts");

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("mixed src and bin entries with exports", async () => {
  const testDir = await createTempDir("mixed-entries");

  // Create package.json with main for CJS builds
  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "mixed-test",
      version: "1.0.0",
      type: "module",
      private: true,
      main: "dist/src/index.cjs"
    }, null, 2)
  );

  // Create multiple src entries
  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});
  
  await FS.writeFile(
    Path.join(srcDir, "index.ts"),
    'export * from "./utils.js";\nexport * from "./api.js";'
  );
  
  await FS.writeFile(
    Path.join(srcDir, "utils.ts"),
    'export function util() { return "utility"; }'
  );
  
  await FS.writeFile(
    Path.join(srcDir, "api.ts"),
    'export function api() { return "api"; }'
  );

  // Create multiple bin entries
  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(binDir, {recursive: true});
  
  await FS.writeFile(
    Path.join(binDir, "cli.ts"),
    '#!/usr/bin/env node\nconsole.log("CLI tool");'
  );
  
  await FS.writeFile(
    Path.join(binDir, "helper.ts"),
    '#!/usr/bin/env node\nconsole.log("Helper tool");'
  );

  // Build
  await build(testDir, false);

  const distDir = Path.join(testDir, "dist");
  const distPkg = await readJSON(Path.join(distDir, "package.json"));

  // Should have exports for all src entries (with CJS), flat at dist root
  expect(distPkg.exports["./utils"]).toEqual({
    types: "./utils.d.ts",
    import: "./utils.js",
    require: "./utils.cjs"
  });

  expect(distPkg.exports["./api"]).toEqual({
    types: "./api.d.ts",
    import: "./api.js",
    require: "./api.cjs"
  });

  // A bin is run, not imported: it has no export.
  expect(distPkg.exports["./bin/cli"]).toBeUndefined();
  expect(distPkg.exports["./bin/cli.js"]).toBeUndefined();

  expect(distPkg.exports["./bin/helper"]).toBeUndefined();
  expect(distPkg.exports["./bin/helper.js"]).toBeUndefined();

  // Check actual files exist and have correct permissions
  const distBinDir = Path.join(distDir, "bin");
  
  // ESM files exist and are executable
  expect(await fileExists(Path.join(distBinDir, "cli.js"))).toBe(true);
  expect(await fileExists(Path.join(distBinDir, "helper.js"))).toBe(true);
  
  // No CJS files for bin
  expect(await fileExists(Path.join(distBinDir, "cli.cjs"))).toBe(false);
  expect(await fileExists(Path.join(distBinDir, "helper.cjs"))).toBe(false);

  // Check executable permissions
  const cliStat = await FS.stat(Path.join(distBinDir, "cli.js"));
  const helperStat = await FS.stat(Path.join(distBinDir, "helper.js"));
  
  expect(!HAS_MODE_BITS || (cliStat.mode & 0o111) !== 0).toBe(true);
  expect(!HAS_MODE_BITS || (helperStat.mode & 0o111) !== 0).toBe(true);

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin entry externalizes entry point imports but bundles non-entries", async () => {
  const testDir = await createTempDir("bin-externalization");

  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "externalization-test",
      version: "1.0.0",
      type: "module",
      private: true,
      main: "dist/src/index.cjs"
    }, null, 2)
  );

  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});
  await FS.mkdir(Path.join(srcDir, "utils"), {recursive: true});

  // Entry point file
  await FS.writeFile(
    Path.join(srcDir, "index.ts"),
    'export function greet(name: string) { return `Hello, ${name}!`; }'
  );

  // Non-entry nested file
  await FS.writeFile(
    Path.join(srcDir, "utils", "helper.ts"),
    'export function helper() { return "help"; }'
  );

  // Bin entry importing both
  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(binDir, {recursive: true});
  await FS.writeFile(
    Path.join(binDir, "cli.ts"),
    `#!/usr/bin/env node
import {greet} from "../src/index.js";
import {helper} from "../src/utils/helper.js";
console.log(greet("World"));
console.log(helper());`
  );

  await build(testDir, false);

  const binContent = await FS.readFile(
    Path.join(testDir, "dist/bin/cli.js"),
    "utf-8"
  );

  // Entry point import should be externalized (rewritten to flat dist root)
  expect(binContent).toContain('from "../index.js"');
  expect(binContent).not.toContain('from "../src/index.js"'); // Old nested path should be gone
  expect(binContent).not.toContain('function greet'); // Should NOT be bundled

  // Non-entry import should be bundled
  expect(binContent).not.toContain('from "../src/utils/helper.js"'); // Should NOT be external
  expect(binContent).toContain('function helper'); // Should BE bundled

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("src file referenced in package.json bin gets dual runtime shebang", async () => {
  const testDir = await createTempDir("src-bin-shebang");

  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "src-bin-test",
      version: "1.0.0",
      type: "module",
      private: true,
      main: "dist/src/index.cjs",
      bin: {
        "mycli": "./dist/src/cli.js"
      }
    }, null, 2)
  );

  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});

  await FS.writeFile(
    Path.join(srcDir, "index.ts"),
    'export function greet(name: string) { return `Hello, ${name}!`; }'
  );

  await FS.writeFile(
    Path.join(srcDir, "cli.ts"),
    '#!/usr/bin/env node\nimport {greet} from "./index.js";\nconsole.log(greet("CLI"));'
  );

  await build(testDir, false);

  // Flat layout: the (shebang'd) CLI output lives at dist/cli.js
  const cliContent = await FS.readFile(
    Path.join(testDir, "dist/cli.js"),
    "utf-8"
  );

  // Should have dual runtime shebang
  expect(cliContent).toContain("#!/usr/bin/env sh");
  expect(cliContent).toContain("':' //;");
  expect(cliContent).toContain("npm_config_user_agent");

  // Should be executable
  const cliStat = await FS.stat(Path.join(testDir, "dist/cli.js"));
  expect(!HAS_MODE_BITS || (cliStat.mode & 0o111) !== 0).toBe(true);

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin-only package without src files", async () => {
  const testDir = await createTempDir("bin-only");

  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "bin-only-test",
      version: "1.0.0",
      type: "module",
      private: true,
      bin: {
        "mycli": "./dist/bin/cli.js",
        "create": "./dist/bin/create.js"
      },
      exports: {
        "./package.json": "./package.json"
      }
    }, null, 2)
  );

  // Create src directory (required) but with NO files
  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});

  // Create bin directory with executables
  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(binDir, {recursive: true});

  await FS.writeFile(
    Path.join(binDir, "cli.ts"),
    '#!/usr/bin/env node\nconsole.log("CLI tool");'
  );

  await FS.writeFile(
    Path.join(binDir, "create.ts"),
    '#!/usr/bin/env node\nconsole.log("Create tool");'
  );

  await build(testDir, false);

  const distDir = Path.join(testDir, "dist");
  const distBinDir = Path.join(distDir, "bin");

  // Bin files should exist
  expect(await fileExists(Path.join(distBinDir, "cli.js"))).toBe(true);
  expect(await fileExists(Path.join(distBinDir, "create.js"))).toBe(true);

  // Check package.json was generated correctly
  const distPkg = await readJSON(Path.join(distDir, "package.json"));

  // Should NOT have main/module/types fields (bin-only package)
  expect(distPkg.main).toBeUndefined();
  expect(distPkg.module).toBeUndefined();
  expect(distPkg.types).toBeUndefined();

  // A bin is run, not imported: it has no export.
  expect(distPkg.exports["./bin/cli"]).toBeUndefined();
  expect(distPkg.exports["./bin/cli.js"]).toBeUndefined();

  expect(distPkg.exports["./bin/create"]).toBeUndefined();
  expect(distPkg.exports["./bin/create.js"]).toBeUndefined();

  // Should preserve package.json export
  expect(distPkg.exports["./package.json"]).toBe("./package.json");

  // Should NOT have "." export (no main entry)
  expect(distPkg.exports["."]).toBeUndefined();

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// TODO: Support bin-only projects (without src directory)
// Currently libuild requires src/ directory to exist
// =============================================================================
// DUAL RUNTIME SUPPORT TESTS
// =============================================================================

test("dual runtime shell script injection for bin entries", async () => {
  const testDir = await createTempDir("dual-runtime");

  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "dual-runtime-test",
      version: "1.0.0",
      type: "module",
      private: true
    }, null, 2)
  );

  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});
  await FS.writeFile(Path.join(srcDir, "index.ts"), 'export const msg = "hello";');

  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(binDir, {recursive: true});
  await FS.writeFile(
    Path.join(binDir, "tool.ts"),
    '#!/usr/bin/env node\nconsole.log("tool");'
  );

  await build(testDir, false);

  // Check that dual runtime shell script was injected
  const toolContent = await FS.readFile(Path.join(testDir, "dist/bin/tool.js"), "utf-8");
  const lines = toolContent.split("\n");
  
  expect(lines[0]).toBe("#!/usr/bin/env sh");
  expect(lines[1]).toContain("':' //;");
  expect(lines[1]).toContain("npm_config_user_agent");
  expect(lines[1]).toContain("command -v bun");
  expect(lines[1]).toContain("command -v node");

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("dual runtime respects engines.bun field", async () => {
  const testDir = await createTempDir("engines-bun");

  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "engines-bun-test",
      version: "1.0.0",
      type: "module",
      private: true,
      engines: {
        bun: ">=1.0.0"
      }
    }, null, 2)
  );

  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});
  await FS.writeFile(Path.join(srcDir, "index.ts"), 'export const msg = "hello";');

  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(binDir, {recursive: true});
  await FS.writeFile(
    Path.join(binDir, "tool.ts"),
    'console.log("tool");'
  );

  await build(testDir, false);

  // Check that shell script includes "|| true" for bun preference
  const toolContent = await FS.readFile(Path.join(testDir, "dist/bin/tool.js"), "utf-8");
  expect(toolContent).toContain("|| true");

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("shebang replacement for bin entries", async () => {
  const testDir = await createTempDir("shebang-replace");

  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "shebang-test",
      version: "1.0.0",
      type: "module",
      private: true
    }, null, 2)
  );

  const srcDir = Path.join(testDir, "src");
  await FS.mkdir(srcDir, {recursive: true});
  await FS.writeFile(Path.join(srcDir, "index.ts"), 'export const msg = "hello";');

  const binDir = Path.join(testDir, "bin");
  await FS.mkdir(binDir, {recursive: true});
  
  // Test with different shebangs
  await FS.writeFile(
    Path.join(binDir, "node-shebang.ts"),
    '#!/usr/bin/env node\nconsole.log("node");'
  );
  await FS.writeFile(
    Path.join(binDir, "bun-shebang.ts"),
    '#!/usr/bin/env bun\nconsole.log("bun");'
  );
  await FS.writeFile(
    Path.join(binDir, "no-shebang.ts"),
    'console.log("none");'
  );

  await build(testDir, false);

  // All should have shell shebang + dual runtime
  for (const file of ["node-shebang.js", "bun-shebang.js", "no-shebang.js"]) {
    const content = await FS.readFile(Path.join(testDir, `dist/bin/${file}`), "utf-8");
    const lines = content.split("\n");
    expect(lines[0]).toBe("#!/usr/bin/env sh");
    expect(lines[1]).toContain("':' //;");
  }

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load


test("--save writes no main/module/types when there is no main entry", async () => {
  // libuild's own shape: several src entries, none named `index` and none
  // matching the package name, so detectMainEntry returns undefined and the
  // package gets no root export (0.2.20 made that deliberate). Interpolating
  // that absent entry wrote `"module": "./dist/undefined.js"` into the root
  // manifest - a field pointing at a file that never exists, which anything
  // resolving through it (a bundler, `npm link` against the repo) then fails
  // on. The published manifest guarded this; the --save path did not.
  const testDir = await createTempDir("no-main-entry-save");
  try {
    await FS.writeFile(
      Path.join(testDir, "package.json"),
      JSON.stringify({name: "no-main-entry", version: "0.0.1", type: "module"}, null, 2)
    );
    const srcDir = Path.join(testDir, "src");
    await FS.mkdir(srcDir, {recursive: true});
    await FS.writeFile(Path.join(srcDir, "alpha.ts"), "export const alpha = 1;\n");
    await FS.writeFile(Path.join(srcDir, "beta.ts"), "export const beta = 2;\n");

    await build(testDir, true);

    const rootPkg = JSON.parse(
      await FS.readFile(Path.join(testDir, "package.json"), "utf-8")
    );
    expect(rootPkg.module).toBeUndefined();
    expect(rootPkg.main).toBeUndefined();
    expect(rootPkg.types).toBeUndefined();
    // Belt and braces: no field anywhere may carry a stringified undefined.
    expect(JSON.stringify(rootPkg)).not.toContain("undefined");
  } finally {
    await removeTempDir(testDir);
  }
});

test("a bin field naming the TypeScript source points at the built file", async () => {
  const testDir = await createTempDir("bin-ts-extension");

  await FS.writeFile(
    Path.join(testDir, "package.json"),
    JSON.stringify({
      name: "bin-ts-extension-test",
      version: "1.0.0",
      type: "module",
      private: true,
      bin: {tool: "bin/tool.ts"},
    }, null, 2)
  );
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.mkdir(Path.join(testDir, "bin"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), `export const value = 1;\n`);
  await FS.writeFile(Path.join(testDir, "bin", "tool.ts"), `console.log("tool");\n`);

  await build(testDir, false);

  const distPkg = JSON.parse(await FS.readFile(Path.join(testDir, "dist", "package.json"), "utf-8"));
  expect(distPkg.bin).toEqual({tool: "bin/tool.js"});
  await FS.access(Path.join(testDir, "dist", distPkg.bin.tool));

  await removeTempDir(testDir);
}, 60000);

test("a bin export saved by an earlier version is dropped, not carried forward", async () => {
  const testDir = await createTempDir("bin-export-dropped");
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.mkdir(Path.join(testDir, "bin"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-export-dropped",
    version: "1.0.0",
    type: "module",
    bin: {tool: "./dist/bin/tool.js"},
    exports: {
      ".": {types: "./dist/index.d.ts", import: "./dist/index.js"},
      "./bin/tool": {types: "./dist/bin/tool.d.ts", import: "./dist/bin/tool.js"},
      "./bin/tool.js": {types: "./dist/bin/tool.d.ts", import: "./dist/bin/tool.js"},
      "./package.json": "./package.json",
    },
  }, null, 2));
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const value = 1;\n");
  await FS.writeFile(Path.join(testDir, "bin", "tool.ts"), 'console.log("tool");\n');

  await build(testDir, true);

  for (const manifest of [Path.join(testDir, "dist", "package.json"), Path.join(testDir, "package.json")]) {
    const pkg = await readJSON(manifest);
    expect(Object.keys(pkg.exports).filter((key) => key.startsWith("./bin"))).toEqual([]);
    expect(pkg.exports["."]).toBeDefined();
    // Still a program to run.
    expect(pkg.bin.tool).toMatch(/bin\/tool\.js$/);
  }
  expect(await fileExists(Path.join(testDir, "dist", "bin", "tool.js"))).toBe(true);

  await removeTempDir(testDir);
});

test("a bin gets no declaration, and its type errors are still reported", async () => {
  const testDir = await createTempDir("bin-no-dts");
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.mkdir(Path.join(testDir, "bin"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-no-dts", version: "1.0.0", type: "module", bin: {tool: "bin/tool.ts"},
  }));
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const value: number = 1;\n");
  await FS.writeFile(Path.join(testDir, "bin", "tool.ts"),
    'import {value} from "../src/index.ts";\nconst wrong: string = value;\nconsole.log(wrong);\n');

  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: any[]) => { warned.push(args.map(String).join(" ")); };
  try {
    await build(testDir, false);
  } finally {
    console.warn = realWarn;
  }

  const binFiles = await FS.readdir(Path.join(testDir, "dist", "bin"));
  expect(binFiles.filter((name) => name.endsWith(".d.ts"))).toEqual([]);
  expect(binFiles).toContain("tool.js");
  // The library's declaration is untouched.
  expect(await fileExists(Path.join(testDir, "dist", "index.d.ts"))).toBe(true);
  // The bin is still type-checked.
  const report = warned.join("\n");
  expect(report).toContain("TS2322");
  expect(report).toContain("tool.ts");
  expect(report).not.toContain("declarations were still written");

  await removeTempDir(testDir);
}, 60000);

async function programProject(name: string, manifest: Record<string, unknown>, files: Record<string, string>): Promise<string> {
  const dir = await createTempDir(name);
  await FS.writeFile(Path.join(dir, "package.json"), JSON.stringify({name, version: "1.0.0", type: "module", ...manifest}, null, 2));
  for (const [file, contents] of Object.entries(files)) {
    await FS.mkdir(Path.dirname(Path.join(dir, file)), {recursive: true});
    await FS.writeFile(Path.join(dir, file), contents);
  }
  return dir;
}

async function buildWarnings(dir: string, save = false): Promise<string> {
  const warned: string[] = [];
  const realWarn = console.warn;
  console.warn = (...args: any[]) => { warned.push(args.map(String).join(" ")); };
  try {
    await build(dir, save);
  } finally {
    console.warn = realWarn;
  }
  return warned.join("\n");
}

test("a src file the bin field names is built, with no export, whatever the exports say", async () => {
  const dir = await programProject("src-program", {
    bin: {tool: "./dist/cli.js"},
    // What an earlier --save left behind: the program exported beside the library.
    exports: {
      ".": {types: "./dist/index.d.ts", import: "./dist/index.js"},
      "./cli": {types: "./dist/cli.d.ts", import: "./dist/cli.js"},
      "./cli.js": {types: "./dist/cli.d.ts", import: "./dist/cli.js"},
    },
  }, {
    "src/index.ts": "export const value = 1;\n",
    "src/cli.ts": 'import {value} from "./index.ts";\nconsole.log(value);\n',
  });

  // Twice: the first --save takes "./cli" out of the root exports, leaving
  // only "." - and the program must still be built on the second.
  for (let i = 0; i < 2; i++) {
    await build(dir, true);
    for (const manifest of [Path.join(dir, "dist", "package.json"), Path.join(dir, "package.json")]) {
      const pkg = await readJSON(manifest);
      expect(Object.keys(pkg.exports).filter((key) => key.includes("cli"))).toEqual([]);
      expect(pkg.exports["."]).toBeDefined();
      expect(pkg.bin.tool).toMatch(/cli\.js$/);
    }
    expect((await FS.readFile(Path.join(dir, "dist", "cli.js"), "utf-8")).startsWith("#!")).toBe(true);
    await FS.rm(Path.join(dir, "dist"), {recursive: true});
  }

  await removeTempDir(dir);
}, 60000);

test("a program that is also the package's main module keeps its export", async () => {
  const dir = await programProject("main-program", {bin: {tool: "src/index.ts"}}, {
    "src/index.ts": "export const value = 1;\nconsole.log(value);\n",
  });
  await build(dir, false);
  const pkg = await readJSON(Path.join(dir, "dist", "package.json"));
  expect(pkg.exports["."]).toBeDefined();
  await removeTempDir(dir);
}, 60000);

test("the built manifest has no devDependencies", async () => {
  const dir = await programProject("no-dev-deps", {
    dependencies: {commander: "^15.0.0"},
    devDependencies: {typescript: "^5.0.0"},
    peerDependencies: {esbuild: "*"},
  }, {"src/index.ts": "export const value = 1;\n"});
  await build(dir, false);
  const pkg = await readJSON(Path.join(dir, "dist", "package.json"));
  expect(pkg.devDependencies).toBeUndefined();
  expect(pkg.dependencies).toEqual({commander: "^15.0.0"});
  expect(pkg.peerDependencies).toEqual({esbuild: "*"});
  // The root manifest is the developer's; it keeps them.
  expect((await readJSON(Path.join(dir, "package.json"))).devDependencies).toEqual({typescript: "^5.0.0"});
  await removeTempDir(dir);
}, 60000);

test("a package with a program and no exports is warned that every src file is published", async () => {
  const files = {
    "src/index.ts": "export const value = 1;\n",
    "src/editor.ts": "export const editor = 2;\n",
    "src/buffer.ts": "export const buffer = 3;\n",
    "bin/tool.ts": 'console.log("tool");\n',
  };
  const app = await programProject("app-no-exports", {bin: {tool: "bin/tool.ts"}}, files);
  const warned = await buildWarnings(app);
  expect(warned).toContain('has no "exports"');
  expect(warned).toContain("all 3 top-level files");
  expect(Object.keys((await readJSON(Path.join(app, "dist", "package.json"))).exports)).toContain("./editor");
  await removeTempDir(app);

  // Naming the export is the answer, and quiets it.
  const named = await programProject("app-exports", {bin: {tool: "bin/tool.ts"}, exports: {".": "./src/index.ts"}}, files);
  expect(await buildWarnings(named)).not.toContain('has no "exports"');
  expect(Object.keys((await readJSON(Path.join(named, "dist", "package.json"))).exports)).not.toContain("./editor");
  await removeTempDir(named);

  // A library of several modules, with no program, is what the default is for.
  const {"bin/tool.ts": _tool, ...modules} = files;
  const library = await programProject("lib-no-exports", {}, modules);
  expect(await buildWarnings(library)).not.toContain('has no "exports"');
  await removeTempDir(library);
}, 120000);

test("a program whose exports names no module publishes none: src is bundled into the bin", async () => {
  const dir = await programProject("program-only", {
    bin: {tool: "bin/tool.ts"},
    exports: {"./package.json": "./package.json"},
  }, {
    "src/cli.ts": 'import {greeting} from "./words.ts";\nexport const main = (): void => { console.log(greeting); };\n',
    "src/words.ts": 'export const greeting: string = "hello";\n',
    "src/relay.worker.ts": 'export const relayed = true;\n',
    "bin/tool.ts": 'import {main} from "../src/cli.ts";\nmain();\n',
  });

  const warned = await buildWarnings(dir);
  expect(warned).not.toContain('has no "exports"');
  const pkg = await readJSON(Path.join(dir, "dist", "package.json"));
  expect(Object.keys(pkg.exports)).toEqual(["./package.json"]);
  expect(pkg.bin).toEqual({tool: "bin/tool.js"});
  expect(pkg.main).toBeUndefined();
  // No module of src/ is a file of its own, bar the worker, which is loaded by path.
  expect(await fileExists(Path.join(dir, "dist", "cli.js"))).toBe(false);
  expect(await fileExists(Path.join(dir, "dist", "words.js"))).toBe(false);
  expect(await fileExists(Path.join(dir, "dist", "relay.worker.js"))).toBe(true);
  // Nothing can be imported, so no declaration is written - for the worker,
  // or for the src modules that went into the program.
  const built = await FS.readdir(Path.join(dir, "dist"), {recursive: true});
  expect(built.filter((name) => name.endsWith(".d.ts"))).toEqual([]);
  // And the program still runs: its src/ went into it.
  const ran = spawnSync("node", [Path.join(dir, "dist", "bin", "tool.js")], {encoding: "utf-8"});
  expect(ran.stdout.trim()).toBe("hello");

  await removeTempDir(dir);
}, 60000);

test("a program with no library still has its src type-checked", async () => {
  const dir = await programProject("program-only-typed", {
    bin: {tool: "bin/tool.ts"},
    exports: {"./package.json": "./package.json"},
  }, {
    "src/cli.ts": 'export const count: number = "three";\n',
    "bin/tool.ts": 'import {count} from "../src/cli.ts";\nconsole.log(count);\n',
  });
  const warned = await buildWarnings(dir);
  expect(warned).toContain("TS2322");
  expect(warned).toContain("cli.ts");
  await removeTempDir(dir);
}, 60000);

test("exports naming only the manifest still means index, for a library that has one", async () => {
  const dir = await programProject("index-library", {
    bin: {tool: "bin/tool.ts"},
    exports: {"./package.json": "./package.json"},
  }, {
    "src/index.ts": "export const value = 1;\n",
    "src/other.ts": "export const other = 2;\n",
    "bin/tool.ts": 'console.log("tool");\n',
  });
  await build(dir, false);
  const pkg = await readJSON(Path.join(dir, "dist", "package.json"));
  expect(pkg.exports["."]).toBeDefined();
  expect(pkg.exports["./other"]).toBeUndefined();
  await removeTempDir(dir);
}, 60000);
