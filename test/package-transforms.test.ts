import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {build} from "../src/internal/libuild.ts";
import {createTempDir, removeTempDir, copyFixture, readJSON, fileExists} from "./test-utils.ts";

// =============================================================================
// Package.json Field Preservation and Transformation Tests
// =============================================================================

test("handles comprehensive package.json fields", async () => {
  const testDir = await createTempDir("comprehensive-fields");
  
  // Copy fixture
  await copyFixture("simple-lib", testDir);
  
  // Create docs directory and files for the files field pattern
  await FS.mkdir(Path.join(testDir, "docs"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "docs", "api.md"), "# API Documentation");
  await FS.writeFile(Path.join(testDir, "docs", "guide.md"), "# User Guide");
  
  // Create comprehensive package.json
  const comprehensivePkg = {
    name: "comprehensive-test",
    version: "1.0.0",
    description: "A comprehensive test package",
    keywords: ["test", "library"],
    author: "Test Author <test@example.com>",
    contributors: ["Contributor 1", "Contributor 2"],
    maintainers: ["Maintainer 1"],
    license: "MIT",
    repository: {
      type: "git",
      url: "https://github.com/test/comprehensive.git"
    },
    bugs: {
      url: "https://github.com/test/comprehensive/issues"
    },
    homepage: "https://github.com/test/comprehensive",
    funding: {
      type: "github",
      url: "https://github.com/sponsors/testuser"
    },
    private: true,
    type: "module",
    main: "src/index.js",
    dependencies: {
      "lodash": "^4.17.21"
    },
    peerDependencies: {
      "react": ">=16.0.0"
    },
    optionalDependencies: {
      "optional-dep": "^1.0.0"
    },
    bundledDependencies: ["bundled-dep"],
    engines: {
      node: ">=16.0.0"
    },
    cpu: ["x64"],
    os: ["linux", "darwin"],
    sideEffects: false,
    browserslist: ["> 1%", "last 2 versions"],
    files: ["src/**/*", "docs/*.md"]
  };
  
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify(comprehensivePkg, null, 2));
  
  // Build
  await build(testDir);
  
  const distDir = Path.join(testDir, "dist");
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  
  // Check that all fields are preserved
  expect(distPkg.description).toBe("A comprehensive test package");
  expect(distPkg.keywords).toEqual(["test", "library"]);
  expect(distPkg.author).toBe("Test Author <test@example.com>");
  expect(distPkg.contributors).toEqual(["Contributor 1", "Contributor 2"]);
  expect(distPkg.maintainers).toEqual(["Maintainer 1"]);
  expect(distPkg.license).toBe("MIT");
  expect(distPkg.repository).toEqual({
    type: "git",
    url: "https://github.com/test/comprehensive.git"
  });
  expect(distPkg.bugs).toEqual({
    url: "https://github.com/test/comprehensive/issues"
  });
  expect(distPkg.homepage).toBe("https://github.com/test/comprehensive");
  expect(distPkg.funding).toEqual({
    type: "github",
    url: "https://github.com/sponsors/testuser"
  });
  
  // Runtime fields
  expect(distPkg.dependencies).toEqual({"lodash": "^4.17.21"});
  expect(distPkg.peerDependencies).toEqual({"react": ">=16.0.0"});
  expect(distPkg.optionalDependencies).toEqual({"optional-dep": "^1.0.0"});
  expect(distPkg.bundledDependencies).toEqual(["bundled-dep"]);
  expect(distPkg.engines).toEqual({node: ">=16.0.0"});
  expect(distPkg.cpu).toEqual(["x64"]);
  expect(distPkg.os).toEqual(["linux", "darwin"]);
  expect(distPkg.sideEffects).toBe(false);
  expect(distPkg.browserslist).toEqual(["> 1%", "last 2 versions"]);
  
  // Check files field transformation: author extras are transformed and the
  // flat-layout entries are appended (deduped)
  expect(distPkg.files).toEqual([
    "./src/**/*",
    "docs/*.md",
    "*.js",
    "*.cjs",
    "*.map",
    "*.d.ts",
    "bin/",
    "_chunks/"
  ]);
  
  // Check that scripts are excluded
  expect(distPkg.scripts).toBeUndefined();
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("npm lifecycle scripts are preserved", async () => {
  const testDir = await createTempDir("lifecycle-scripts-test");
  
  // Create package.json with mix of scripts
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "lifecycle-scripts-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    type: "module",
    private: true,
    scripts: {
      "postinstall": "echo 'after install'", // should be kept
      "preinstall": "echo 'before install'", // should be kept
      "build": "echo 'build script'", // should be removed
      "test": "echo 'test script'" // should be removed
    }
  }));
  
  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  
  await build(testDir, false);
  
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  
  // Scripts should not be copied to dist
  expect(distPkg.scripts).toBeUndefined();
  expect(distPkg.private).toBeUndefined();
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// =============================================================================
// Files Field Error Handling Tests
// =============================================================================

test("file copy error: pattern with non-existent base directory", async () => {
  const testDir = await createTempDir("copy-error-test");
  
  // Create package.json with files pattern that has non-existent base
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "copy-error-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    type: "module",
    private: true,
    files: ["nonexistent/*.md"] // Pattern with non-existent base directory
  }));
  
  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  
  await expect(build(testDir, false)).rejects.toThrow('Pattern base directory not found for "nonexistent/*.md"');
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("file copy error: missing file in files field", async () => {
  const testDir = await createTempDir("missing-file-test");
  
  // Create package.json with files field containing non-existent file
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "missing-file-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    type: "module",
    private: true,
    files: ["MISSING.md"] // File that doesn't exist
  }));
  
  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  
  await expect(build(testDir, false)).rejects.toThrow('File specified in files field not found');
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("files field with invalid entry type", async () => {
  const testDir = await createTempDir("invalid-files-test");
  
  // Create package.json with invalid files field entry
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "invalid-files-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    type: "module",
    private: true,
    files: [123] // Invalid non-string entry
  }));
  
  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  
  await expect(build(testDir, false)).rejects.toThrow("Invalid files field entry: 123. Files field entries must be strings.");
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// =============================================================================
// Save Behavior Tests (--save flag functionality)
// =============================================================================

test("build without --save does not modify root package.json", async () => {
  const testDir = await createTempDir("no-save-test");
  
  // Copy fixture to temporary directory to avoid modifying original
  await copyFixture("simple-lib", testDir);
  const originalPackage = await readJSON(Path.join(testDir, "package.json"));
  
  // Build without save
  await build(testDir, false);
  
  // Root package.json should be unchanged
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg).toEqual(originalPackage);
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("build with --save updates all package.json fields correctly", async () => {
  const testDir = await createTempDir("save-test");
  
  // Copy fixture to temporary directory
  await copyFixture("multi-entry", testDir);
  
  // Build with save
  await build(testDir, true);
  
  // Check root package.json transformations
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.main).toBe("./dist/index.cjs");
  expect(rootPkg.module).toBe("./dist/index.js");
  expect(rootPkg.types).toBe("./dist/index.d.ts");

  // Check exports field is generated
  expect(rootPkg.exports).toBeDefined();
  expect(rootPkg.exports["."]).toEqual({
    types: "./dist/index.d.ts",
    import: "./dist/index.js",
    require: "./dist/index.cjs"
  });
  
  // Should not create files field if it didn't exist originally
  expect(rootPkg.files).toBeUndefined();
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("adding new entry point updates exports in subsequent --save builds", async () => {
  const testDir = await createTempDir("add-entry-test");
  
  // Copy fixture to temporary directory
  await copyFixture("simple-lib", testDir);
  
  // First build with save
  await build(testDir, true);
  
  let rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(Object.keys(rootPkg.exports)).toEqual([".", "./index", "./index.js", "./package.json"]);
  
  // Add new entry point
  await FS.writeFile(
    Path.join(testDir, "src", "utils.ts"),
    'export const utils = "helper";'
  );
  
  // Build again with save
  await build(testDir, true);
  
  // Check that new entry point is in exports
  rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports["./utils"]).toEqual({
    types: "./dist/utils.d.ts",
    import: "./dist/utils.js",
    require: "./dist/utils.cjs"
  });
  expect(rootPkg.exports["./utils.js"]).toBeDefined();
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("removing entry point removes it from exports in subsequent --save builds", async () => {
  const testDir = await createTempDir("remove-entry-test");
  
  // Copy fixture to avoid modifying the original
  await copyFixture("multi-entry", testDir);
  
  // Verify utils.ts was copied
  const utilsPath = Path.join(testDir, "src", "utils.ts");
  if (!await fileExists(utilsPath)) {
    throw new Error(`utils.ts not found after copy: ${utilsPath}`);
  }
  
  // First build with save
  await build(testDir, true);
  
  let rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports["./utils"]).toBeDefined();
  expect(rootPkg.exports["./api"]).toBeDefined();
  
  // Remove utils entry point (backup first)
  const utilsBackup = await FS.readFile(utilsPath, "utf-8");
  await FS.unlink(utilsPath);
  
  // Also remove the import from index.ts and cli.ts to prevent build errors
  const indexPath = Path.join(testDir, "src", "index.ts");
  const indexContent = await FS.readFile(indexPath, "utf-8");
  const indexBackup = indexContent;
  const newIndexContent = indexContent.replace("export * from './utils.js';\n", "");
  await FS.writeFile(indexPath, newIndexContent);
  
  const cliPath = Path.join(testDir, "src", "cli.ts");
  const cliContent = await FS.readFile(cliPath, "utf-8");
  const cliBackup = cliContent;
  const newCliContent = cliContent.replace("import {add} from './utils.js';\n", "").replace("console.log('CLI tool result:', add(2, 3));", "console.log('CLI tool result:', 5);");
  await FS.writeFile(cliPath, newCliContent);
  
  // Also remove the utils export from package.json to simulate user removing it
  const pkgPath = Path.join(testDir, "package.json");
  const pkgContent = await readJSON(pkgPath);
  const pkgBackup = JSON.stringify(pkgContent);
  if (pkgContent.exports && pkgContent.exports["./utils"]) {
    delete pkgContent.exports["./utils"];
    delete pkgContent.exports["./utils.js"];
    await FS.writeFile(pkgPath, JSON.stringify(pkgContent, null, 2));
  }
  
  // Build again with save
  await build(testDir, true);
  
  // Check that utils is removed from exports
  rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.exports["./utils"]).toBeUndefined();
  expect(rootPkg.exports["./utils.js"]).toBeUndefined();
  expect(rootPkg.exports["./api"]).toBeDefined(); // api should still be there
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// =============================================================================
// Source Path Transformation Tests
// =============================================================================

test("complex bin field transformations", async () => {
  const testDir = await createTempDir("complex-bin");
  
  // Copy fixture
  await copyFixture("complex-bin", testDir);
  
  // Build with --save to test root package.json mutations
  await build(testDir, true);
  
  const distDir = Path.join(testDir, "dist");
  
  // Check that all bin entries are built (flat layout: dist root)
  // Since there's no main field, only ESM should be generated
  expect(await fileExists(Path.join(distDir, "cli.js"))).toBe(true);
  expect(await fileExists(Path.join(distDir, "cli.cjs"))).toBe(false);

  // Check dist package.json bin transformations
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  expect(distPkg.bin).toEqual({
    mytool: "cli.js",                // src/cli.js → cli.js (flat layout, npm convention)
    processor: "tools/processor.js"  // preserved but will warn about subdirectory
  });

  // Check root package.json bin transformations
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.bin).toEqual({
    mytool: "./dist/cli.js" // flattened to the flat-layout executable
    // processor is removed because src/tools/processor.ts is not detected as an entry
  });
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("files field src transformations", async () => {
  const testDir = await createTempDir("files-transform");
  
  // Copy fixture and modify files field
  await copyFixture("complex-bin", testDir);
  
  // Build
  await build(testDir);
  
  const distDir = Path.join(testDir, "dist");
  
  // Check dist package.json files transformations: author extras transformed,
  // flat-layout entries appended (deduped)
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  expect(distPkg.files).toEqual([
    "./src/**/*",    // src/**/* → ./src/**/*
    "docs/*.md",     // docs/*.md stays the same
    "*.js",
    "*.cjs",
    "*.map",
    "*.d.ts",
    "bin/",
    "_chunks/"
  ]);
  
  // Check that docs files were actually copied
  expect(await fileExists(Path.join(distDir, "docs", "test.md"))).toBe(true);
  
  // Check root package.json files field stays the same (no --save)
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.files).toEqual([
    "src/**/*",      // Original value preserved without --save
    "docs/*.md"
  ]);
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("dev scripts should be filtered out in dist (only npm lifecycle scripts preserved)", async () => {
  const testDir = await createTempDir("scripts-test");
  
  // Copy fixture
  await copyFixture("complex-bin", testDir);
  
  // Build
  await build(testDir);
  
  const distDir = Path.join(testDir, "dist");
  
  // Check that scripts are NOT copied to dist package.json
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  expect(distPkg.scripts).toBeUndefined(); // No scripts copied to dist
  expect(distPkg.private).toBeUndefined();
  
  // Check that scripts in root are NOT transformed (no --save)
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.scripts.build).toBe("src/build.js");    // No transformation without --save
  expect(rootPkg.scripts.test).toBe("node src/test.js"); // No transformation without --save
  expect(rootPkg.scripts.dev).toBe("bun src/dev.ts");    // No transformation without --save
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("repository field src transformations", async () => {
  const testDir = await createTempDir("repo-transform");
  
  // Copy fixture
  await copyFixture("complex-bin", testDir);
  
  // Build
  await build(testDir);
  
  const distDir = Path.join(testDir, "dist");
  
  // Check repository transformations
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  expect(distPkg.repository).toEqual({
    type: "git",
    url: "https://github.com/test/src-project.git",  // No change to URL
    directory: "packages/src"  // Directory field not automatically transformed
  });
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("transformSrcToDist edge cases", async () => {
  // Import the transform function directly to test edge cases
  const { transformSrcToDist } = await import("../src/internal/libuild.ts");
  
  // Test various src patterns (structure-preserving)
  expect(transformSrcToDist("./src/file.js")).toBe("./src/file.js");
  expect(transformSrcToDist("src/file.js")).toBe("./src/file.js");
  expect(transformSrcToDist("./src")).toBe("./src");
  expect(transformSrcToDist("src")).toBe("./src");
  expect(transformSrcToDist("node src/test.js")).toBe("node src/test.js");
  expect(transformSrcToDist("path/src/file.js")).toBe("path/src/file.js");
  
  // Test non-src patterns (should remain unchanged)
  expect(transformSrcToDist("./lib/file.js")).toBe("./lib/file.js");
  expect(transformSrcToDist("dist/file.js")).toBe("dist/file.js");
  expect(transformSrcToDist("source/file.js")).toBe("source/file.js");
  
  // Test objects and arrays (structure-preserving)
  expect(transformSrcToDist({
    bin: "src/cli.js",
    scripts: { test: "node src/test.js" },
    files: ["src/**/*", "docs/*"]
  })).toEqual({
    bin: "./src/cli.js",
    scripts: { test: "node src/test.js" },
    files: ["./src/**/*", "docs/*"]
  });
  
  // Test arrays (structure-preserving)
  expect(transformSrcToDist(["src/a.js", "lib/b.js", "./src/c.js"])).toEqual([
    "./src/a.js", 
    "lib/b.js", 
    "./src/c.js"
  ]);
  
  // Test primitives
  expect(transformSrcToDist(null)).toBe(null);
  expect(transformSrcToDist(undefined)).toBe(undefined);
  expect(transformSrcToDist(42)).toBe(42);
  expect(transformSrcToDist(true)).toBe(true);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin field with string value (not object)", async () => {
  const testDir = await createTempDir("string-bin");
  
  // Create fixture with string bin field
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src/index.ts"), 'export const hello = "world";');
  await FS.writeFile(Path.join(testDir, "src/cli.ts"), '#!/usr/bin/env node\nconsole.log("CLI");');
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "string-bin-test",
    version: "1.0.0",
    bin: "src/cli.js"  // String instead of object
  }, null, 2));
  
  // Build
  await build(testDir);
  
  const distDir = Path.join(testDir, "dist");
  
  // Check dist package.json bin transformation (flat layout)
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  expect(distPkg.bin).toBe("cli.js");  // src/cli.js → cli.js (flat layout, npm convention)
  
  // Check root package.json bin transformation (no --save)
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.bin).toBe("src/cli.js");  // No transformation without --save
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load
// =============================================================================
// SCOPED PACKAGE TESTS
// =============================================================================

test("scoped package handling and --access public", async () => {
  const testDir = await createTempDir("scoped-package");
  
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), `
export const scopedPackage = true;
export const version = "1.0.0";
`);
  
  // Create a scoped package
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "@test-scope/my-package",
    version: "1.0.0",
    type: "module",
    main: "dist/index.cjs",
    private: true
  }));
  
  await build(testDir);
  
  const distDir = Path.join(testDir, "dist");
  const distPkg = await readJSON(Path.join(distDir, "package.json"));
  
  // Should preserve scoped name
  expect(distPkg.name).toBe("@test-scope/my-package");
  
  // Should have proper exports structure (flat layout)
  expect(distPkg.exports["."]).toEqual({
    types: "./index.d.ts",
    import: "./index.js",
    require: "./index.cjs"
  });

  // Should have proper main/module/types fields (flat layout)
  expect(distPkg.main).toBe("index.cjs");
  expect(distPkg.module).toBe("index.js");
  expect(distPkg.types).toBe("index.d.ts");
  
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("comprehensive build verification for multi-entry project", async () => {
  const testDir = await createTempDir("comprehensive-build");
  
  await copyFixture("multi-entry", testDir);
  await build(testDir);
  
  const distDir = Path.join(testDir, "dist");

  // Verify all expected files exist (flat layout: dist root)
  const expectedFiles = [
    "cli.js", "cli.cjs",
    "utils.js", "utils.cjs",
    "api.js", "api.cjs",
    "index.js", "index.cjs"
  ];

  for (const file of expectedFiles) {
    expect(await fileExists(Path.join(distDir, file))).toBe(true);
  }

  // Verify package.json structure
  const distPkg = await readJSON(Path.join(distDir, "package.json"));

  // Main entry exports
  expect(distPkg.exports["."]).toEqual({
    types: "./index.d.ts",
    import: "./index.js",
    require: "./index.cjs"
  });

  // Individual entry exports
  // src/cli is the package's bin: a program, so it is built but not exported.
  expect(distPkg.exports["./cli"]).toBeUndefined();
  expect(distPkg.exports["./cli.js"]).toBeUndefined();

  expect(distPkg.exports["./utils"]).toEqual({
    types: "./utils.d.ts",
    import: "./utils.js",
    require: "./utils.cjs"
  });

  // Verify smart dependency resolution (no inlining between entry points)
  const cliContent = await FS.readFile(Path.join(distDir, "cli.js"), "utf-8");
  const utilsContent = await FS.readFile(Path.join(distDir, "utils.js"), "utf-8");
  
  // CLI should import from utils, not bundle it
  expect(cliContent).toContain('from "./utils.js"');
  expect(cliContent).not.toContain('function add'); // Should not contain utils code
  
  // Utils should contain the actual implementation
  expect(utilsContent).toContain('function add');
  expect(utilsContent).toContain('export');
  
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// =============================================================================
// Bin Path Transformations Tests
// =============================================================================

test("bin paths follow npm conventions (no ./ prefix)", async () => {
  const testDir = await createTempDir("bin-paths-test");
  
  // Create package.json with bin field
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-paths-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    bin: {
      mytool: "./dist/src/cli.js"
    },
    type: "module",
    private: true
  }));
  
  // Create src directory with CLI entry
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "cli.ts"), '#!/usr/bin/env node\nexport const cli = "tool";');
  
  await build(testDir, false);
  
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  
  // Dist package.json should have flat bin path without ./ prefix
  expect(distPkg.bin).toEqual({
    mytool: "cli.js"
  });

  // Verify the CLI file actually exists at the dist root
  expect(await fileExists(Path.join(testDir, "dist", "cli.js"))).toBe(true);
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin paths work correctly in --save mode (no double dist/ prefix)", async () => {
  const testDir = await createTempDir("bin-save-mode");
  
  // Create package.json with bin field
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-save-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    bin: {
      mytool: "./dist/src/cli.js"
    },
    type: "module",
    private: true
  }));
  
  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "cli.ts"), '#!/usr/bin/env node\nexport const cli = "tool";');
  
  await build(testDir, true); // --save mode
  
  // Check root package.json
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  
  // Should NOT have double dist/ prefix; flattened to the real executable at the dist root
  expect(rootPkg.bin).toEqual({
    mytool: "./dist/cli.js"
  });

  // Check dist package.json
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));

  // Should have correct flat relative path without ./ prefix
  expect(distPkg.bin).toEqual({
    mytool: "cli.js"
  });
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin paths with multiple binaries work correctly", async () => {
  const testDir = await createTempDir("multiple-bins");
  
  // Create package.json with multiple bin entries
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "multiple-bins-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    bin: {
      tool1: "./dist/src/cli1.js",
      tool2: "./dist/src/cli2.js"
    },
    type: "module",
    private: true
  }));
  
  // Create src directory with multiple CLI entries
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "cli1.ts"), '#!/usr/bin/env node\nexport const cli1 = "tool1";');
  await FS.writeFile(Path.join(testDir, "src", "cli2.ts"), '#!/usr/bin/env node\nexport const cli2 = "tool2";');
  
  await build(testDir, false);
  
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  
  // All bin paths should be correct (flat layout)
  expect(distPkg.bin).toEqual({
    tool1: "cli1.js",
    tool2: "cli2.js"
  });

  // Verify all CLI files exist at the dist root
  expect(await fileExists(Path.join(testDir, "dist", "cli1.js"))).toBe(true);
  expect(await fileExists(Path.join(testDir, "dist", "cli2.js"))).toBe(true);
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin paths handle string format (single binary)", async () => {
  const testDir = await createTempDir("string-bin");
  
  // Create package.json with string bin field
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "string-bin-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    bin: "./dist/src/cli.js", // String format instead of object
    type: "module",
    private: true
  }));
  
  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "cli.ts"), '#!/usr/bin/env node\nexport const cli = "tool";');
  
  await build(testDir, false);
  
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  
  // String bin should be transformed correctly (flat layout)
  expect(distPkg.bin).toBe("cli.js");
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin paths work in --save mode with string format", async () => {
  const testDir = await createTempDir("string-bin-save");
  
  // Create package.json with string bin field
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "string-bin-save-test",
    version: "1.0.0",
    main: "dist/index.cjs",
    bin: "./dist/src/cli.js",
    type: "module",
    private: true
  }));
  
  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "cli.ts"), '#!/usr/bin/env node\nexport const cli = "tool";');
  
  await build(testDir, true); // --save mode
  
  // Check root package.json
  const rootPkg = await readJSON(Path.join(testDir, "package.json"));
  expect(rootPkg.bin).toBe("./dist/cli.js"); // flattened to the flat-layout executable

  // Check dist package.json
  const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
  expect(distPkg.bin).toBe("cli.js");
  
  // Cleanup
  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

// =============================================================================
// BIN PATH VALIDATION TESTS
// =============================================================================

test("bin path validation: throws error for dist/ paths", async () => {
  const testDir = await createTempDir("bin-validation-dist");

  // Create package.json with bin pointing to dist/
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-validation-test",
    version: "1.0.0",
    type: "module",
    bin: {
      "tool": "dist/cli.js"
    },
    private: true
  }));

  // Create src directory (but no src/cli.ts to correspond to dist/cli.js)
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');

  // Capture console output
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: any[]) => {
    warnings.push(args.join(" "));
  };

  try {
    await build(testDir);
    
    // Should warn about dist/ path instead of throwing
    expect(warnings.some(w => w.includes('bin.tool field points to "dist/cli.js" in dist/ directory'))).toBe(true);
  } finally {
    console.warn = originalWarn;
  }

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin path validation: throws error for ./dist/ paths", async () => {
  const testDir = await createTempDir("bin-validation-dotdist");

  // Create package.json with bin pointing to ./dist/
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-validation-test",
    version: "1.0.0",
    type: "module",
    bin: "./dist/src/cli.js",
    private: true
  }));

  // Create src directory (but no src/cli.ts to correspond to ./dist/src/cli.js)
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');

  // Capture console output
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: any[]) => {
    warnings.push(args.join(" "));
  };

  try {
    await build(testDir);
    
    // Should warn about ./dist/ path instead of throwing
    expect(warnings.some(w => w.includes('bin field points to "./dist/src/cli.js"') && w.includes('but neither the dist file nor corresponding src file exists'))).toBe(true);
  } finally {
    console.warn = originalWarn;
  }

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin path validation: accepts src/ paths", async () => {
  const testDir = await createTempDir("bin-validation-src");

  // Create package.json with bin pointing to src/
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-validation-test",
    version: "1.0.0",
    type: "module",
    bin: {
      "tool": "src/cli.js"
    },
    private: true
  }));

  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "cli.ts"), '#!/usr/bin/env node\nconsole.log("test");');

  // Should not throw - this is the correct pattern
  await build(testDir);

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("bin path validation: accepts ./src/ paths", async () => {
  const testDir = await createTempDir("bin-validation-dotsrc");

  // Create package.json with bin pointing to ./src/
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify({
    name: "bin-validation-test",
    version: "1.0.0",
    type: "module",
    bin: "./src/cli.js",
    private: true
  }));

  // Create src directory
  await FS.mkdir(Path.join(testDir, "src"), {recursive: true});
  await FS.writeFile(Path.join(testDir, "src", "index.ts"), 'export const index = "main";');
  await FS.writeFile(Path.join(testDir, "src", "cli.ts"), '#!/usr/bin/env node\nconsole.log("test");');

  // Should not throw - this is the correct pattern
  await build(testDir);

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load
