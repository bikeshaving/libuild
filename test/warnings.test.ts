import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import {build} from "../src/internal/libuild.ts";
import {createTempDir, removeTempDir, copyFixture, readJSON} from "./test-utils.ts";

test("warns when package.json lacks publish protection", async () => {
  const testDir = await createTempDir("warn-publish-guard");

  // Copy fixture and remove publish protection
  await copyFixture("simple-lib", testDir);

  const pkg = await readJSON(Path.join(testDir, "package.json"));
  pkg.private = false;
  delete pkg.scripts?.prepublishOnly;
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify(pkg, null, 2));

  // Capture console output
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args) => warnings.push(args.join(" "));

  try {
    await build(testDir);

    // Should have warned about missing publish protection
    expect(warnings.some(w => w.includes("lacks publish protection"))).toBe(true);
  } finally {
    console.warn = originalWarn;
    await removeTempDir(testDir);
  }
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("warns when dist/ is not in .gitignore", async () => {
  const testDir = await createTempDir("warn-gitignore");

  // Copy fixture
  await copyFixture("simple-lib", testDir);

  // Create .gitignore without dist/
  await FS.writeFile(Path.join(testDir, ".gitignore"), "node_modules/\n*.log\n");

  // Capture console output
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args) => warnings.push(args.join(" "));

  try {
    await build(testDir);

    // Should have warned about missing dist/ in gitignore
    expect(warnings.some(w => w.includes("dist/ directory is not in .gitignore"))).toBe(true);
  } finally {
    console.warn = originalWarn;
    await removeTempDir(testDir);
  }
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("no gitignore warning when dist/ is properly ignored", async () => {
  const testDir = await createTempDir("good-gitignore");

  // Copy fixture
  await copyFixture("simple-lib", testDir);

  // Create proper .gitignore with dist/
  await FS.writeFile(Path.join(testDir, ".gitignore"), "node_modules/\ndist/\n*.log\n");

  // Capture console output
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args) => warnings.push(args.join(" "));

  try {
    await build(testDir);

    // Should NOT have warned about gitignore
    expect(warnings.some(w => w.includes("dist/ directory is not in .gitignore"))).toBe(false);
  } finally {
    console.warn = originalWarn;
    await removeTempDir(testDir);
  }
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("detects various dist/ gitignore patterns", async () => {
  const testDir = await createTempDir("gitignore-patterns");

  // Copy fixture
  await copyFixture("simple-lib", testDir);

  const patterns = [
    "dist/",
    "/dist",
    "dist\n",
    "dist\r\n"
  ];

  for (const pattern of patterns) {
    // Create .gitignore with the pattern
    await FS.writeFile(Path.join(testDir, ".gitignore"), `node_modules/\n${pattern}*.log\n`);

    // Capture console output
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args) => warnings.push(args.join(" "));

    try {
      await build(testDir);

      // Should NOT warn for any of these patterns
      expect(warnings.some(w => w.includes("dist/ directory is not in .gitignore"))).toBe(false);
    } finally {
      console.warn = originalWarn;
    }
  }

  await removeTempDir(testDir);
}, 60000);  // builds a fixture - beyond bun's 5s default under load

test("warns that an install-time script does not reach the built package", async () => {
  const testDir = await createTempDir("warn-install-script");
  await copyFixture("simple-lib", testDir);

  const pkg = await readJSON(Path.join(testDir, "package.json"));
  pkg.scripts = {...pkg.scripts, postinstall: "node scripts/postinstall.js", lint: "eslint ."};
  await FS.writeFile(Path.join(testDir, "package.json"), JSON.stringify(pkg, null, 2));

  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args) => warnings.push(args.join(" "));

  try {
    await build(testDir);

    const warning = warnings.find(w => w.includes("will not run for people who install"));
    expect(warning).toContain(`"postinstall"`);
    expect(warning).not.toContain("lint");
    const distPkg = await readJSON(Path.join(testDir, "dist", "package.json"));
    expect(distPkg.scripts).toBeUndefined();
  } finally {
    console.warn = originalWarn;
    await removeTempDir(testDir);
  }
}, 60000);

test("no install-script warning for a package without one", async () => {
  const testDir = await createTempDir("no-install-script");
  await copyFixture("simple-lib", testDir);

  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args) => warnings.push(args.join(" "));

  try {
    await build(testDir);
    expect(warnings.some(w => w.includes("will not run for people who install"))).toBe(false);
  } finally {
    console.warn = originalWarn;
    await removeTempDir(testDir);
  }
}, 60000);
