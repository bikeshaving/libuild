import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {build} from "../src/internal/libuild.ts";
import {createTempDir, removeTempDir, copyFixture, readJSON} from "./test-utils.ts";

// =============================================================================
// EXPORT FIELD GENERATION TESTS
// =============================================================================
test("exports field generation for multi-entry library", async () => {
  const testDir = await createTempDir("exports-test");

  // Copy fixture
  await copyFixture("multi-entry", testDir);

  // Build
  await build(testDir);

  const distDir = Path.join(testDir, "dist");

  // Check dist package.json exports
  const distPkg = await readJSON(Path.join(distDir, "package.json"));

  // Should have main export
  expect(distPkg.exports["."]).toEqual({
    types: "./index.d.ts",
    import: "./index.js",
    require: "./index.cjs"
  });

  // Should have individual entry exports
  expect(distPkg.exports["./api"]).toEqual({
    types: "./api.d.ts",
    import: "./api.js",
    require: "./api.cjs"
  });

  expect(distPkg.exports["./utils"]).toEqual({
    types: "./utils.d.ts",
    import: "./utils.js",
    require: "./utils.cjs"
  });

  // Should have .js extension variants
  expect(distPkg.exports["./api.js"]).toEqual(distPkg.exports["./api"]);
  expect(distPkg.exports["./utils.js"]).toEqual(distPkg.exports["./utils"]);

  // Should have package.json export
  expect(distPkg.exports["./package.json"]).toBe("./package.json");

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("exports field generation with --save mode", async () => {
  const testDir = await createTempDir("exports-save-test");

  // Copy fixture
  await copyFixture("multi-entry", testDir);

  // Build with --save
  await build(testDir, true);

  const distDir = Path.join(testDir, "dist");

  // Check root package.json exports (should point to dist)
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));

  expect(rootPkg.exports["."]).toEqual({
    types: "./dist/index.d.ts",
    import: "./dist/index.js",
    require: "./dist/index.cjs"
  });

  expect(rootPkg.exports["./api"]).toEqual({
    types: "./dist/api.d.ts",
    import: "./dist/api.js",
    require: "./dist/api.cjs"
  });

  // Check dist package.json exports (should be relative)
  const distPkg = await readJSON(Path.join(distDir, "package.json"));

  expect(distPkg.exports["."]).toEqual({
    types: "./index.d.ts",
    import: "./index.js",
    require: "./index.cjs"
  });

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load


// Export validation tests
test("export expansion: invalid string export path", async () => {
  const testDir = await createTempDir("invalid-string-export");

  // Create package.json with invalid string export
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "invalid-string-export",
    version: "1.0.0",
    main: "dist/index.cjs",
    type: "module",
    private: true,
    exports: {
      "./custom": "./lib/custom.js" // doesn't match src pattern
    }
  }));

  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "custom.ts"), 'export const custom = "test";');

  await expect(build(testDir, false)).rejects.toThrow("Export path './lib/custom.js' must point to a valid entrypoint in src/");

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("export expansion: object with invalid import path", async () => {
  const testDir = await createTempDir("invalid-object-export");

  // Create package.json with object export having invalid import
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "invalid-object-export",
    version: "1.0.0",
    main: "dist/index.cjs",
    type: "module",
    private: true,
    exports: {
      "./custom": {
        import: "./lib/custom.js" // doesn't match src pattern
      }
    }
  }));

  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "custom.ts"), 'export const custom = "test";');

  await expect(build(testDir, false)).rejects.toThrow("Export import path './lib/custom.js' must point to a valid entrypoint in src/");

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// Export cleanup tests
test("export cleanup warns about stale exports and removes them", async () => {
  const testDir = await createTempDir("export-cleanup-warning");

  // Create fixture with some valid files and some stale exports
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src/index.ts"), 'export const hello = "world";');
  await FS.writeFile(Path.join(testDir, "src/utils.ts"), 'export const utils = true;');

  // Package.json has exports pointing to files that don't exist
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "stale-exports-test",
    version: "1.0.0",
    type: "module",
    main: "dist/index.cjs",
    exports: {
      "./utils": "./src/utils.js",        // Valid - utils.ts exists
      "./missing": "./src/missing.js",    // Stale - missing.ts doesn't exist
      "./another": "./src/another.js",    // Stale - another.ts doesn't exist
      "./alias": "./src/utils.js"         // Valid - points to existing utils.ts
    }
  }, null, 2));

  // Capture console output
  const originalWarn = console.warn;
  const originalInfo = console.info;
  const warnings: string[] = [];
  console.warn = (...args: any[]) => {
    warnings.push(args.join(" "));
  };

  try {
    // Build without --save (should warn but not remove from root)
    await build(testDir, false);

    const distDir = Path.join(testDir, "dist");
    const distPkg = await readJSON(Path.join(distDir, "package.json"));

    // Check that warnings were issued
    expect(warnings.some(w => w.includes("Found 2 stale export(s)"))).toBe(true);
    expect(warnings.some(w => w.includes("./missing"))).toBe(true);
    expect(warnings.some(w => w.includes("./another"))).toBe(true);
    expect(warnings.some(w => w.includes("Use 'libuild build --save' to clean up package.json automatically"))).toBe(true);

    // Check that dist package.json has stale exports removed
    expect(distPkg.exports["./utils"]).toBeDefined();   // Valid export preserved
    expect(distPkg.exports["./alias"]).toBeDefined();   // Valid alias preserved
    expect(distPkg.exports["./missing"]).toBeUndefined(); // Stale export removed
    expect(distPkg.exports["./another"]).toBeUndefined(); // Stale export removed

    // Check that root package.json still has stale exports (no --save)
    const rootPkg = await readJSON(Path.join(testDir, "package.json"));
    expect(rootPkg.exports["./missing"]).toBeDefined();  // Still there in root
    expect(rootPkg.exports["./another"]).toBeDefined();  // Still there in root

  } finally {
    console.warn = originalWarn;
    console.info = originalInfo;
  }

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("export cleanup with --save removes stale exports from root package.json", async () => {
  const testDir = await createTempDir("export-cleanup-save");

  // Create fixture with some valid files and some stale exports
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src/index.ts"), 'export const hello = "world";');
  await FS.writeFile(Path.join(testDir, "src/utils.ts"), 'export const utils = true;');

  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "stale-exports-save-test",
    version: "1.0.0",
    type: "module",
    main: "dist/index.cjs",
    private: true, // Prevent warnings
    exports: {
      "./utils": "./src/utils.js",      // Valid - utils.ts exists
      "./stale": "./src/stale.js"       // Stale - stale.ts doesn't exist
    }
  }, null, 2));

  // Capture console output
  const originalWarn = console.warn;
  const originalInfo = console.info;
  const warnings: string[] = [];
  const logs: string[] = [];
  console.warn = (...args: any[]) => {
    warnings.push(args.join(" "));
  };
  console.info = (...args: any[]) => {
    logs.push(args.join(" "));
  };

  try {
    // Build with --save (should remove from root)
    await build(testDir, true);

    // Check that warnings and removal message were issued
    expect(warnings.some(w => w.includes("Found 1 stale export(s)"))).toBe(true);
    expect(warnings.some(w => w.includes("./stale"))).toBe(true);
    expect(logs.some(l => l.includes("Removing stale exports from root package.json (--save mode)"))).toBe(true);

    // Check that root package.json has stale exports removed
    const rootPkg = await readJSON(Path.join(testDir, "package.json"));
    expect(rootPkg.exports["./utils"]).toBeDefined();   // Valid export preserved
    expect(rootPkg.exports["./stale"]).toBeUndefined(); // Stale export removed from root too

    // Check that dist package.json also has stale exports removed
    const distDir = Path.join(testDir, "dist");
    const distPkg = await readJSON(Path.join(distDir, "package.json"));
    expect(distPkg.exports["./utils"]).toBeDefined();   // Valid export preserved
    expect(distPkg.exports["./stale"]).toBeUndefined(); // Stale export removed

  } finally {
    console.warn = originalWarn;
    console.info = originalInfo;
  }

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("export cleanup preserves system exports like package.json", async () => {
  const testDir = await createTempDir("export-cleanup-system");

  // Create fixture
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src/index.ts"), 'export const hello = "world";');

  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "system-exports-test",
    version: "1.0.0",
    type: "module",
    main: "dist/index.cjs",
    private: true,
    exports: {
      "./package.json": "./package.json",  // System export - should be preserved
      "./missing": "./src/missing.js"      // Stale export - should be removed
    }
  }, null, 2));

  // Build
  await build(testDir, true);

  // Check that system exports are preserved while stale exports are removed
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports["./package.json"]).toBe("./dist/package.json"); // System export preserved (points to dist in --save mode)
  expect(rootPkg.exports["./missing"]).toBeUndefined(); // Stale export removed

  const distDir = Path.join(testDir, "dist");
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  expect(distPkg.exports["./package.json"]).toBe("./package.json"); // System export preserved
  expect(distPkg.exports["./missing"]).toBeUndefined(); // Stale export removed

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("export cleanup handles alias exports correctly", async () => {
  const testDir = await createTempDir("export-cleanup-aliases");

  // Create fixture
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src/index.ts"), 'export const hello = "world";');
  await FS.writeFile(Path.join(testDir, "src/utils.ts"), 'export const utils = true;');

  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "alias-exports-test",
    version: "1.0.0",
    type: "module",
    main: "dist/index.cjs",
    private: true,
    exports: {
      "./my-utils": "./src/utils.js",     // Valid alias - utils.ts exists
      "./bad-alias": "./src/missing.js",  // Stale alias - missing.ts doesn't exist
      "./my-missing": {                   // Stale object export
        "import": "./src/missing.js",
        "types": "./src/missing.d.ts"
      },
      "./my-valid": {                     // Valid object export
        "import": "./src/utils.js",
        "types": "./src/utils.d.ts"
      }
    }
  }, null, 2));

  // Build
  await build(testDir, true);

  // Check results
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports["./my-utils"]).toBeDefined();   // Valid alias preserved
  expect(rootPkg.exports["./my-valid"]).toBeDefined();   // Valid object export preserved
  expect(rootPkg.exports["./bad-alias"]).toBeUndefined(); // Stale alias removed
  expect(rootPkg.exports["./my-missing"]).toBeUndefined(); // Stale object export removed

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// Save behavior tests
test("files field behavior with --save", async () => {
  const testDir = await createTempDir("files-save-test");

  // Copy fixture and create a package.json with existing files field
  await copyFixture("simple-lib", testDir);

  // Create README.md file that's referenced in files field
  await FS.writeFile(Path.join(testDir, "README.md"), "# Test Library\nA test library");

  const pkg = await readJSON(Path.join(testDir, "package.json"));
  pkg.files = ["README.md", "src/**/*"];
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify(pkg, null, 2));

  // Build with --save
  await build(testDir, true);

  // Check root package.json
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));

  // Should contain original files plus dist/
  expect(rootPkg.files).toContain("README.md");
  expect(rootPkg.files).toContain("src/**/*");
  expect(rootPkg.files).toContain("dist/");

  // Should set private to true
  expect(rootPkg.private).toBe(true);

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("private field behavior with --save", async () => {
  const testDir = await createTempDir("private-test");

  // Copy fixture and make it non-private
  await copyFixture("simple-lib", testDir);

  const pkg = await readJSON(Path.join(testDir, "package.json"));
  pkg.private = false;
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify(pkg, null, 2));

  // Build with --save
  await build(testDir, true);

  // Check that prepublishOnly guard is added
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.scripts?.prepublishOnly).toContain("exit 1");

  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load
// =============================================================================
// PATH MAPPING TESTS
// =============================================================================

test("path mapping fixes for dist package.json exports", async () => {
  const testDir = await createTempDir("path-mapping-fix");

  await copyFixture("multi-entry", testDir);
  await build(testDir);

  const distDir = Path.join(testDir, "dist");
  const distPkg = await readJSON(Path.join(distDir, "package.json"));

  // All exports should use flat dist-root paths, never ./dist/ or ./src/ prefixes
  for (const [key, value] of Object.entries(distPkg.exports)) {
    if (typeof value === "string") {
      expect(value).not.toContain("./dist/");
      expect(value).not.toContain("./src/");
    } else if (typeof value === "object" && value !== null) {
      for (const [subKey, subValue] of Object.entries(value)) {
        if (typeof subValue === "string") {
          expect(subValue).not.toContain("./dist/");
          expect(subValue).not.toContain("./src/");
        }
      }
    }
  }

  // Specific exports should be correct
  expect(distPkg.exports["."]).toEqual({
    types: "./index.d.ts",
    import: "./index.js",
    require: "./index.cjs"
  });

  // src/cli is the package's bin: a program, so it is built but not exported.
  expect(distPkg.exports["./cli"]).toBeUndefined();
  expect(distPkg.exports["./cli.js"]).toBeUndefined();

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("no path mapping regressions in dist package.json", async () => {
  const testDir = await createTempDir("no-regressions");

  await copyFixture("multi-entry", testDir);
  await build(testDir);

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));

  // Should never contain ./dist/src/ paths in dist package.json
  const jsonString = JSON.stringify(distPkg);
  expect(jsonString).not.toContain("./dist/src/");
  expect(jsonString).not.toContain("dist/src/");

  // Flat layout: no ./src/ paths in dist package.json either
  expect(jsonString).not.toContain("./src/");

  // Verify specific problematic patterns are fixed
  expect(distPkg.main).toBe("index.cjs");
  expect(distPkg.module).toBe("index.js");
  expect(distPkg.types).toBe("index.d.ts");

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("root package.json path mapping with --save", async () => {
  const testDir = await createTempDir("root-path-mapping");

  await copyFixture("simple-lib", testDir);
  await build(testDir, true); // Save mode

  // Check root package.json has proper dist paths
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));

  // Main fields should point to dist (flat layout)
  expect(rootPkg.main).toBe("./dist/index.cjs");
  expect(rootPkg.module).toBe("./dist/index.js");
  expect(rootPkg.types).toBe("./dist/index.d.ts");

  // Exports should point to dist
  expect(rootPkg.exports["."]).toEqual({
    types: "./dist/index.d.ts",
    import: "./dist/index.js",
    require: "./dist/index.cjs"
  });

  // Should be marked as private
  expect(rootPkg.private).toBe(true);

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("'.' export gets import field even when author declared types-only (#7)", async () => {
  const testDir = await createTempDir("dot-import-field");

  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "crank-editable.ts"), "export function editable() { return 1; }");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "crank-editable",
    version: "0.1.0",
    type: "module",
    module: "./dist/crank-editable.js",
    private: true,
    // types-only "." export - previously passed through without import,
    // breaking bundler resolution of symlinked packages
    exports: {
      ".": {types: "./dist/crank-editable.d.ts"}
    }
  }, null, 2));

  await build(testDir, true); // --save

  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports["."].import).toBe("./dist/crank-editable.js");
  expect(rootPkg.exports["."].types).toBe("./dist/crank-editable.d.ts");

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.exports["."].import).toBe("./crank-editable.js");

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("UMD-only subpath export never fabricates a types path (0.2.1 hotfix)", async () => {
  const testDir = await createTempDir("umd-subpath-types");

  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const x = 1;");
  await FS.writeFile(Path.join(testDir, "src", "umd.ts"), "export const x = 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "umd-subpath",
    version: "0.1.0",
    type: "module",
    module: "./dist/index.js",
    private: true,
    // UMD emits no .d.ts, so this export legitimately has no types
    // condition - it must NOT come out as {types: "./undefined.d.ts", ...}
    exports: {
      "./umd": {require: "./dist/umd.js"},
      "./umd.js": {require: "./dist/umd.js"}
    }
  }, null, 2));

  await build(testDir);

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.exports["./umd"]).toEqual({require: "./umd.js"});
  expect(distPkg.exports["./umd.js"]).toEqual({require: "./umd.js"});
  expect(JSON.stringify(distPkg)).not.toContain("undefined");

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("author-specified condition order is preserved - browser stays before import (0.2.3)", async () => {
  const testDir = await createTempDir("condition-order");

  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "crank.ts"), "export const core = () => 1;");
  await FS.writeFile(Path.join(testDir, "src", "standalone.ts"), "export const jsx = () => 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "crank-order",
    version: "0.1.0",
    type: "module",
    main: "./dist/crank.cjs",
    module: "./dist/crank.js",
    private: true,
    // Condition order is spec-significant: browser BEFORE import means
    // browser bundlers get standalone. Reordering it after import makes
    // the browser condition dead code
    exports: {
      ".": {
        types: "./dist/crank.d.ts",
        browser: {
          types: "./dist/standalone.d.ts",
          import: "./dist/standalone.js",
          require: "./dist/standalone.cjs"
        },
        import: "./dist/crank.js",
        require: "./dist/crank.cjs"
      }
    }
  }, null, 2));

  await build(testDir);

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  const dot = distPkg.exports["."];
  const keys = Object.keys(dot);
  expect(keys.indexOf("browser")).toBeGreaterThan(-1);
  expect(keys.indexOf("browser")).toBeLessThan(keys.indexOf("import"));
  expect(keys.indexOf("types")).toBe(0);

  // The nested browser conditions survive untouched (order and all),
  // with paths flattened for dist
  expect(dot.browser).toEqual({
    types: "./standalone.d.ts",
    import: "./standalone.js",
    require: "./standalone.cjs"
  });
  expect(Object.keys(dot.browser)).toEqual(["types", "import", "require"]);

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("--save preserves author-added conditions in root exports (0.2.4)", async () => {
  const testDir = await createTempDir("save-custom-conditions");

  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "crank.ts"), "export const core = () => 1;");
  await FS.writeFile(Path.join(testDir, "src", "standalone.ts"), "export const jsx = () => 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "crank-save-order",
    version: "0.1.0",
    type: "module",
    main: "./dist/crank.cjs",
    module: "./dist/crank.js",
    private: true,
    exports: {
      ".": {
        types: "./dist/crank.d.ts",
        browser: {
          types: "./dist/standalone.d.ts",
          import: "./dist/standalone.js",
          require: "./dist/standalone.cjs"
        },
        import: "./dist/crank.js",
        require: "./dist/crank.cjs"
      }
    }
  }, null, 2));

  await build(testDir, true); // --save

  // The hand-authored browser condition survives the root write-back
  // (it used to be silently dropped) and keeps its spec-significant
  // position before import
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  const dot = rootPkg.exports["."];
  expect(dot.browser).toEqual({
    types: "./dist/standalone.d.ts",
    import: "./dist/standalone.js",
    require: "./dist/standalone.cjs"
  });
  const keys = Object.keys(dot);
  expect(keys.indexOf("browser")).toBeLessThan(keys.indexOf("import"));
  expect(keys.indexOf("types")).toBe(0);

  // dist keeps it too
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  const distKeys = Object.keys(distPkg.exports["."]);
  expect(distKeys.indexOf("browser")).toBeLessThan(distKeys.indexOf("import"));

  // Round-trip is idempotent: a second --save changes nothing
  await build(testDir, true);
  const rootPkg2 = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg2.exports["."]).toEqual(dot);

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("a '.' export naming the source file ships as the built module", async () => {
  const testDir = await createTempDir("source-export");

  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const index = 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "source-export",
    version: "0.1.0",
    type: "module",
    main: "./dist/index.cjs",
    private: true,
    // The package runs from src/ in its own repository: node resolves
    // a self-import to the source, and no build is needed to try it.
    exports: {
      ".": "./src/index.ts",
      "./package.json": "./package.json"
    }
  }, null, 2));

  await build(testDir, false);

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.exports["."].import).toBe("./index.js");
  expect(distPkg.exports["."].require).toBe("./index.cjs");
  expect(distPkg.exports["."].types).toBe("./index.d.ts");

  await removeTempDir(testDir);
}, 60000);

test("--save keeps a '.' export that names the source file", async () => {
  const testDir = await createTempDir("source-export-save");

  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const index = 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "source-export-save",
    version: "0.1.0",
    type: "module",
    main: "./dist/index.cjs",
    private: true,
    exports: {
      ".": "./src/index.ts",
      "./package.json": "./package.json"
    }
  }, null, 2));

  await build(testDir, true);

  // Rewriting these into dist/ is what --save does for every other package,
  // and it is exactly what a package running from source cannot have: the
  // build it points at goes stale on every edit, and a checkout has no
  // dist/package.json to resolve at all.
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports["."]).toBe("./src/index.ts");
  expect(rootPkg.exports["./package.json"]).toBe("./package.json");
  expect(rootPkg.types).toBeUndefined();
  expect(rootPkg.scripts.prepublishOnly).toBeDefined();

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.exports["."].import).toBe("./index.js");

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("--save leaves bin, main and module as written when the exports name source files", async () => {
  // dim runs from source (`bun link`, `bun bin/dim.ts`); a hand publish
  // rewrote its bin to dist/bin/dim.js and added module: ./dist/index.js,
  // neither of which a checkout has.
  const testDir = await createTempDir("source-export-save-bin");
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.mkdir(Path.join(testDir, "bin"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const index = 1;");
  await FS.writeFile(Path.join(testDir, "bin", "tool.ts"), '#!/usr/bin/env bun\nimport {index} from "../src/index.ts";\nconsole.log(index);\n');
  const written = {
    name: "source-export-save-bin",
    version: "0.1.0",
    type: "module",
    private: true,
    bin: {tool: "bin/tool.ts"},
    exports: {
      ".": "./src/index.ts",
      "./package.json": "./package.json"
    }
  };
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify(written, null, 2));

  await build(testDir, true);

  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.bin).toEqual({tool: "bin/tool.ts"});
  expect(rootPkg.module).toBeUndefined();
  expect(rootPkg.main).toBeUndefined();
  expect(rootPkg.types).toBeUndefined();
  expect(rootPkg.exports).toEqual(written.exports);

  // The published package still gets its built bin and modules.
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.bin.tool).toBe("bin/tool.js");
  expect(distPkg.exports["."].import).toBe("./index.js");

  await removeTempDir(testDir);
}, 60000);

test("a string exports field builds as the '.' export", async () => {
  const testDir = await createTempDir("string-exports");
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const index = 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "string-exports",
    version: "0.1.0",
    type: "module",
    private: true,
    exports: "./src/index.ts"
  }, null, 2));

  await build(testDir, false);

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.exports["."].import).toBe("./index.js");
  expect(Object.keys(distPkg.exports).every((key) => key.startsWith("."))).toBe(true);

  await removeTempDir(testDir);
}, 60000);

test("conditions with no '.' key build as the '.' export", async () => {
  const testDir = await createTempDir("condition-exports");
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const index = 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "condition-exports",
    version: "0.1.0",
    type: "module",
    private: true,
    exports: {import: "./src/index.ts"}
  }, null, 2));

  await build(testDir, false);

  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.exports["."].import).toBe("./index.js");
  expect(distPkg.exports.import).toBeUndefined();
  expect(Object.keys(distPkg.exports).every((key) => key.startsWith("."))).toBe(true);

  await removeTempDir(testDir);
}, 60000);

test("--save keeps a string exports field that names a source file", async () => {
  const testDir = await createTempDir("string-exports-save");
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), "export const index = 1;");
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "string-exports-save",
    version: "0.1.0",
    type: "module",
    private: true,
    exports: "./src/index.ts"
  }, null, 2));

  await build(testDir, true);

  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports).toBe("./src/index.ts");
  expect(rootPkg.types).toBeUndefined();

  await removeTempDir(testDir);
}, 60000);
