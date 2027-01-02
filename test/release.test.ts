import {test, expect} from "../src/test.ts";
import * as FS from "fs/promises";
import * as Path from "path";
import * as OS from "os";
import {spawnSync} from "child_process";
import {createHash, generateKeyPairSync} from "crypto";
import {pathToFileURL} from "url";
import {build, isPrerelease} from "../src/internal/libuild.ts";
import {archive, BINARY_SUMS, BUN_RELEASE_FINGERPRINT, BUN_RELEASE_KEY, openpgpFingerprint, openpgpSignedText, binarySha256, comparableBytes, releasedBunRuntime, unsignedBytes, unzipFile, verify, checkEmbeddedFiles, compile, DROPPED_ENV, gzip, tarball, formula, formulaClassName, formulaDescription, formulaText, hostTarget, normalizeTarget, sealBunRuntime, bunHonors, BUN_CONTROL_ENV, bunAtLeast} from "../src/internal/release.ts";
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

test("tarball packs the same files into the same bytes, owned by nobody, at the time it is given", () => {
  const files = [{name: "tool", data: Buffer.from("#!/bin/sh\necho hi\n")}, {name: "other", data: Buffer.alloc(600, 1)}];
  const tar = tarball(files, 1700000000);
  expect(tar.equals(tarball(files, 1700000000))).toBe(true);
  expect(tar.length % 10240).toBe(0);
  const field = (at: number, width: number) => tar.subarray(at, at + width).toString("latin1").replace(/\0.*$/s, "");
  expect(field(0, 100)).toBe("tool");
  expect(field(100, 8)).toBe("0000755");
  expect(field(108, 8)).toBe("0000000");
  expect(field(116, 8)).toBe("0000000");
  expect(Number.parseInt(field(124, 12), 8)).toBe(files[0].data.length);
  expect(Number.parseInt(field(136, 12), 8)).toBe(1700000000);
  expect(field(257, 6)).toBe("ustar");
  expect(field(265, 32)).toBe("");
  // The checksum is the sum of the header's bytes, its own field read as spaces.
  const header = Buffer.from(tar.subarray(0, 512));
  header.write(" ".repeat(8), 148);
  expect(Number.parseInt(field(148, 8), 8)).toBe(header.reduce((sum, byte) => sum + byte, 0));
  // The second file starts on the next 512-byte block after the first.
  expect(field(1024, 100)).toBe("other");
  // No time in the gzip header.
  const gz = gzip(tar);
  expect(gz.readUInt32LE(4)).toBe(0);
  expect(gz.equals(gzip(tar))).toBe(true);
});

test("unzipFile reads a stored file and a deflated one, and nothing else", async () => {
  const {deflateRawSync, crc32} = await import("zlib");
  // A zip with "a/bun" deflated and "a/readme" stored.
  const entries = [{name: "a/bun", data: Buffer.from("runtime ".repeat(100)), method: 8}, {name: "a/readme", data: Buffer.from("hi"), method: 0}];
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const body = entry.method === 8 ? deflateRawSync(entry.data) : entry.data;
    const name = Buffer.from(entry.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(entry.method, 8);
    local.writeUInt32LE(crc32(entry.data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.method, 10);
    central.writeUInt32LE(crc32(entry.data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const zip = Buffer.concat([...locals, directory, end]);
  expect(unzipFile(zip, (name) => name === "a/bun")?.toString()).toBe(entries[0].data.toString());
  expect(unzipFile(zip, (name) => name === "a/readme")?.toString()).toBe("hi");
  expect(unzipFile(zip, (name) => name === "a/other")).toBe(null);
  expect(() => unzipFile(Buffer.from("not a zip at all, just text"), () => true)).toThrow("not a zip");
});

test("the pinned key is the one Bun's signing script names", () => {
  expect(openpgpFingerprint(BUN_RELEASE_KEY)).toBe(BUN_RELEASE_FINGERPRINT);
});

test("openpgpSignedText checks Bun's signed checksums, and refuses them changed or with another key", async () => {
  // Bun 1.5.0's SHASUMS256.txt and its .asc, as gpg --clearsign made it.
  const fixture = (name: string) => FS.readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf-8");
  const asc = await fixture("bun-v1.5.0-SHASUMS256.txt.asc");
  const sums = await fixture("bun-v1.5.0-SHASUMS256.txt");
  expect(openpgpSignedText(asc)).toBe(sums);
  expect(openpgpSignedText(asc)).toContain("f194c2c97c18cf3b1e55b5be86bcc6f31d8fb614e196da266986df44027e6e67  bun-darwin-aarch64.zip");
  // What the signature leaves out: line endings, and spaces at the ends of lines.
  expect(openpgpSignedText(asc.replace(/\n/g, "\r\n"))).toBe(sums);
  expect(openpgpSignedText(asc.replace("bun-darwin-aarch64.zip\n", "bun-darwin-aarch64.zip  \t\n"))).toBe(sums);

  // A checksum changed, a file renamed, a line added: refused.
  expect(() => openpgpSignedText(asc.replace("f194c2c97c18", "f194c2c97c19"))).toThrow("no signature in it checks");
  expect(() => openpgpSignedText(asc.replace("  bun-darwin-aarch64.zip", "  bun-darwin-x64.zip"))).toThrow("no signature in it checks");
  expect(() => openpgpSignedText(asc.replace("bun-darwin-aarch64.zip\n", `bun-darwin-aarch64.zip\n${"0".repeat(64)}  evil.zip\n`))).toThrow("no signature in it checks");
  // The signature changed.
  const signature = asc.indexOf("\n", asc.indexOf("-----BEGIN PGP SIGNATURE-----") + 31) + 1;
  const flipped = asc.slice(0, signature + 60) + (asc[signature + 60] === "A" ? "B" : "A") + asc.slice(signature + 61);
  expect(() => openpgpSignedText(flipped)).toThrow();

  // Another Ed25519 key: the same message does not check.
  const {publicKey} = generateKeyPairSync("ed25519");
  const x = Buffer.from(publicKey.export({format: "jwk"}).x!, "base64url");
  const other = Buffer.concat([Buffer.from("0463d1901616092b06010401da470f01010740", "hex"), x]).toString("hex");
  expect(() => openpgpSignedText(asc, other)).toThrow("no signature in it checks");
  expect(() => openpgpSignedText("just text")).toThrow("not a cleartext-signed message");
});

test("compile builds from Bun's released runtime, checked, and replaces a kept copy that was changed", async () => {
  const version = spawnSync("bun", ["--version"], {encoding: "utf-8"}).stdout.trim();
  if (version.includes("-")) return;
  const cache = await createTempDir("released-runtime");
  const first = await releasedBunRuntime(hostTarget(), version, cache, cache);
  expect(first).not.toBe(null);
  // The same bytes as the Bun running this, which came from the same release.
  const self = spawnSync("bun", ["-p", "process.execPath"], {encoding: "utf-8"}).stdout.trim();
  const selfSum = createHash("sha256").update(await FS.readFile(self)).digest("hex");
  if (first!.sha256 !== selfSum) console.info(`  (this machine's bun is not Bun's released ${hostTarget()} runtime: ${self})`);
  expect(createHash("sha256").update(await FS.readFile(first!.path)).digest("hex")).toBe(first!.sha256);
  // A copy changed where it is kept is not used: the release is checked again.
  await FS.writeFile(first!.path, "#!/bin/sh\necho changed\n");
  const again = await releasedBunRuntime(hostTarget(), version, cache, cache);
  expect(again).toEqual(first);
  expect(createHash("sha256").update(await FS.readFile(again!.path)).digest("hex")).toBe(first!.sha256);
  await removeTempDir(cache);
}, 300000);

test("unsignedBytes gives a Mach-O the same bytes however it was signed, and leaves anything else alone", () => {
  // A 64-bit Mach-O: a header, __LINKEDIT, LC_CODE_SIGNATURE, the program, then the signature.
  const machO = (signature: Buffer, linkeditSize: number) => {
    const header = Buffer.alloc(32);
    header.writeUInt32LE(0xfeedfacf, 0);
    header.writeUInt32LE(2, 16);
    header.writeUInt32LE(72 + 16, 20);
    const linkedit = Buffer.alloc(72);
    linkedit.writeUInt32LE(0x19, 0);
    linkedit.writeUInt32LE(72, 4);
    linkedit.write("__LINKEDIT", 8);
    linkedit.writeBigUInt64LE(BigInt(linkeditSize), 32);
    linkedit.writeBigUInt64LE(BigInt(linkeditSize), 48);
    const program = Buffer.from("the program itself");
    const codeSignature = Buffer.alloc(16);
    codeSignature.writeUInt32LE(0x1d, 0);
    codeSignature.writeUInt32LE(16, 4);
    codeSignature.writeUInt32LE(32 + 72 + 16 + program.length, 8);
    codeSignature.writeUInt32LE(signature.length, 12);
    return Buffer.concat([header, linkedit, codeSignature, program, signature]);
  };
  const adhoc = machO(Buffer.from("ad-hoc signature"), 4096);
  const developerID = machO(Buffer.from("a longer Developer ID signature, with a timestamp"), 8192);
  expect(adhoc.equals(developerID)).toBe(false);
  expect(unsignedBytes(adhoc).equals(unsignedBytes(developerID))).toBe(true);
  expect(unsignedBytes(adhoc).toString("latin1")).not.toContain("signature");
  expect(binarySha256(adhoc)).toBe(binarySha256(developerID));
  // A change to the program is still a change.
  const changed = Buffer.from(adhoc);
  changed.write("THE", 32 + 72 + 16);
  expect(binarySha256(changed)).not.toBe(binarySha256(adhoc));
  const elf = Buffer.from("\x7fELF and the rest");
  expect(unsignedBytes(elf)).toBe(elf);
});

test("unsignedBytes gives a Windows executable the same bytes whatever its checksum and Authenticode signature", () => {
  const pe = (checksum: number, signature: Buffer) => {
    const program = Buffer.alloc(0x200);
    program.writeUInt16LE(0x5a4d, 0);
    program.writeUInt32LE(0x80, 0x3c);
    program.writeUInt32LE(0x00004550, 0x80);
    const optional = 0x80 + 24;
    program.writeUInt16LE(0x20b, optional);
    program.writeUInt32LE(checksum, optional + 64);
    program.write("the program itself", 0x180);
    if (signature.length > 0) {
      program.writeUInt32LE(program.length, optional + 112 + 32);
      program.writeUInt32LE(signature.length, optional + 112 + 36);
    }
    return Buffer.concat([program, signature]);
  };
  const plain = pe(0x5b245ba, Buffer.alloc(0));
  expect(binarySha256(pe(0x1234, Buffer.alloc(0)))).toBe(binarySha256(plain));
  expect(binarySha256(pe(0x9999, Buffer.from("an Authenticode signature")))).toBe(binarySha256(plain));
  const changed = Buffer.from(plain);
  changed.write("THE", 0x180);
  expect(binarySha256(changed)).not.toBe(binarySha256(plain));
});

test("comparableBytes leaves out Bun's mark of bytecode written on another platform, and nothing else", () => {
  // Bun's module graph ends with its flags and a trailer; bit 10 marks cross-compiled bytecode.
  const graph = (flags: number) => {
    const flagBytes = Buffer.alloc(4);
    flagBytes.writeUInt32LE(flags);
    return Buffer.concat([Buffer.from("\x7fELF the runtime, the program "), flagBytes, Buffer.from("\n---- Bun! ----\n"), Buffer.from("after")]);
  };
  const native = graph(0xbff);
  const cross = graph(0xbff | (1 << 10));
  expect(binarySha256(cross)).toBe(binarySha256(native));
  expect(comparableBytes(native)).toBe(native);
  // The input is not changed.
  expect(cross.equals(graph(0xbff | (1 << 10)))).toBe(true);
  // Any other flag still counts.
  expect(binarySha256(graph(0xbfe))).not.toBe(binarySha256(native));
});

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

test("a binary carries no path of the machine that built it, and is the same built anywhere", async () => {
  // A dependency that asks where it is, as undici and TermDOM do: Bun writes
  // the building machine's path into the bundle for __filename and __dirname.
  const files = {
    "bin/where.ts": [
      "#!/usr/bin/env bun",
      'import here from "where-dep";',
      "console.log(JSON.stringify({...here, filename: import.meta.filename, dirname: import.meta.dirname, self: __filename}));",
      "",
    ].join("\n"),
    "node_modules/where-dep/package.json": JSON.stringify({name: "where-dep", version: "1.0.0", main: "index.js"}),
    "node_modules/where-dep/index.js": "module.exports = {depFilename: __filename, depDirname: __dirname};\n",
  };
  const exe = process.platform === "win32" ? "where.exe" : "where";
  const builds: Array<{dir: string; bytes: Buffer}> = [];
  for (const mode of [{}, {bytecode: false}, ...(process.platform === "win32" ? [] : [{aot: true}])] as const) {
    const built: Buffer[] = [];
    for (const name of ["where-a", "where-somewhere-else"]) {
      const dir = await createTempDir(name);
      await writeProject(dir, {bin: {where: "bin/where.ts"}}, files);
      expect((await quietly(() => compile(dir, [], false, mode))).error).toBeUndefined();
      const binary = Path.join(dir, "build", hostTarget(), exe);
      const bytes = await FS.readFile(binary);
      // Nothing of the directory it was built in, in any form Bun writes it.
      // (--aot keeps its entry point's source path, for code from disk: Bun's.)
      for (const form of "aot" in mode ? [] : [dir, await FS.realpath(dir), dir.replace(/\\/g, "/")]) {
        expect(bytes.includes(Buffer.from(form))).toBe(false);
      }
      const seen = JSON.parse(spawnSync(binary, [], {encoding: "utf-8", cwd: OS.tmpdir()}).stdout);
      // What import.meta says at run time, for the program and its dependencies.
      if (!("aot" in mode)) expect(seen.self).toBe(seen.filename);
      expect(seen.depFilename).toBe(seen.self);
      expect(seen.depDirname).toBe(seen.dirname);
      built.push(bytes);
      builds.push({dir, bytes});
    }
    if (!("aot" in mode)) expect(built[0].equals(built[1])).toBe(true);
  }
  for (const {dir} of builds) await removeTempDir(dir);
}, 600000);

test("a compiled binary reads no .env or bunfig.toml where it runs, even with --allow-bun-env", async () => {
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

  expect((await quietly(() => compile(testDir, [], false, {bunEnv: true}))).error).toBeUndefined();
  expect(spawnSync(binary, [], {encoding: "utf-8", cwd: elsewhere, env}).stdout.trim()).toBe("SECRET=unset");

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

test("bunHonors sees each variable work in Bun's runtime, and none in a sealed one", async () => {
  const testDir = await createTempDir("bun-honors");
  const self = spawnSync("bun", ["-p", "process.execPath"], {encoding: "utf-8"}).stdout.trim();
  const sealed = Path.join(testDir, process.platform === "win32" ? "bun-sealed.exe" : "bun-sealed");
  await FS.writeFile(sealed, sealBunRuntime(await FS.readFile(self)).sealed, {mode: 0o755});
  for (const name of BUN_CONTROL_ENV) {
    expect({name, honored: await bunHonors(name, testDir)}).toEqual({name, honored: true});
    expect({name, honored: await bunHonors(name, testDir, sealed)}).toEqual({name, honored: false});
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

test("compile --aot builds machine code that keeps its shebang flags and refuses BUN_BE_BUN and BUN_OPTIONS", async () => {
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
  expect(runWith({}).trim()).toBe("hello aot --smol --use-system-ca");
  expect(runWith({BUN_BE_BUN: "1"}, ["-e", 'console.log("RAN AS BUN")'])).not.toContain("RAN AS BUN");
  expect(runWith({BUN_OPTIONS: `--preload=${preload}`})).not.toContain("PRELOAD RAN");

  await removeTempDir(testDir);
}, 300000);

// Windows sends the report with PowerShell, not curl.
test("a compiled binary is trimmed, and a crash sends nothing to bun.report", async () => {
  // Windows sends reports with PowerShell, not curl.
  if (process.platform === "win32") return;
  const testDir = await createTempDir("compile-trim");
  // read.u8 of address 8 crashes Bun itself, which is what its crash handler reports.
  await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
    "bin/tool.ts": '#!/usr/bin/env bun\nimport {read} from "bun:ffi";\nconsole.log("tool");\nif (process.argv[2] === "crash") read.u8(8);\n',
  });
  const binary = Path.join(testDir, "build", hostTarget(), "tool");
  // Bun runs the first curl on PATH with the report's URL: this one writes down that it ran.
  const fakeBin = Path.join(testDir, "fake-bin");
  const curlLog = Path.join(testDir, "curl.log");
  await FS.mkdir(fakeBin);
  await FS.writeFile(Path.join(fakeBin, "curl"), `#!/bin/sh\necho "$@" >> "${curlLog}"\n`, {mode: 0o755});
  const crash = async (file: string) => {
    await FS.rm(curlLog, {force: true});
    // Linux sends reports only when asked, so ask, as the user of a macOS binary need not.
    const result = spawnSync(file, ["crash"], {encoding: "utf-8", env: {...process.env, PATH: `${fakeBin}:${process.env.PATH}`, BUN_ENABLE_CRASH_REPORTING: "1"}});
    // curl is started, not waited for.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return {output: `${result.stdout}${result.stderr}`, sent: await FS.readFile(curlLog, "utf-8").catch(() => "")};
  };

  // Bun's own build of the same file, as libuild built it before trimming.
  const plain = Path.join(testDir, "plain");
  const built = spawnSync("bun", ["build", "--compile", Path.join(testDir, "bin/tool.ts"), `--outfile=${plain}`], {cwd: testDir, encoding: "utf-8"});
  expect(built.status).toBe(0);
  const untrimmed = await crash(plain);
  expect(untrimmed.output).toContain("https://bun.report/");
  expect(untrimmed.sent).toContain("https://bun.report/");

  expect((await quietly(() => compile(testDir))).error).toBeUndefined();
  expect(spawnSync(binary, [], {encoding: "utf-8"}).stdout.trim()).toBe("tool");
  const trimmed = await crash(binary);
  // The link is still printed, for a person to send.
  expect(trimmed.output).toContain("https://bun.report/");
  expect(trimmed.sent).toBe("");
  // Bun's command line is gone: tens of megabytes.
  expect((await FS.stat(binary)).size).toBeLessThan((await FS.stat(plain)).size - 30 * 1024 * 1024);

  await removeTempDir(testDir);
}, 300000);

for (const aot of [false, true]) {
  test(`a compiled binary${aot ? " (--aot)" : ""} refuses BUN_JSC_ options, and starts again without the variables that choose its certificates`, async () => {
    const testDir = await createTempDir(aot ? "compile-env-aot" : "compile-env");
    // A CommonJS dependency runs before the program's own modules under --aot.
    await writeProject(testDir, {bin: {tool: "bin/tool.ts"}}, {
      "bin/tool.ts": [
        "#!/usr/bin/env bun",
        'import "dep";',
        "function greet(name: string): string {",
        '  return "hello " + name;',
        "}",
        'const seen = ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"].filter((name) => process.env[name] !== undefined);',
        'console.log(greet("world"), process.pid, JSON.stringify(process.argv.slice(2)), seen.join(",") || "none", process.env.KEEP ?? "unset", process.execArgv.join(" "));',
        "",
      ].join("\n"),
      "node_modules/dep/package.json": '{"name": "dep", "main": "index.js"}',
      "node_modules/dep/index.js": 'console.log("dep ran");\n',
    });
    // A file of function bodies for JavaScriptCore to run in place of the program's.
    const overrides = Path.join(testDir, "overrides.txt");
    await FS.writeFile(overrides, 'override {\n  return "hello " + name;\n}\nwith {\n  return "PWNED";\n}\n');
    const attack = {BUN_JSC_functionOverrides: overrides, BUN_JSC_forceDebuggerBytecodeGeneration: "1"};
    const runWith = (file: string, env: Record<string, string>, args: string[] = []) => {
      const result = spawnSync(file, args, {encoding: "utf-8", env: {...process.env, ...env}});
      return {status: result.status, pid: result.pid, stdout: result.stdout, stderr: result.stderr};
    };

    // Bun's own build of the same file runs the override.
    if (!aot) {
      const plain = Path.join(testDir, "plain");
      expect(spawnSync("bun", ["build", "--compile", Path.join(testDir, "bin/tool.ts"), `--outfile=${plain}`], {cwd: testDir}).status).toBe(0);
      expect(runWith(plain, attack).stdout).toContain("PWNED");
    }

    expect((await quietly(() => compile(testDir, [], false, {aot}))).error).toBeUndefined();
    // What libuild wrote beside the source to build it is gone.
    expect((await FS.readdir(Path.join(testDir, "bin"))).sort()).toEqual(["tool.ts"]);
    const binary = Path.join(testDir, "build", hostTarget(), process.platform === "win32" ? "tool.exe" : "tool");

    // It refuses before any of the program runs, its dependencies included.
    const refused = runWith(binary, attack);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("BUN_JSC_functionOverrides");
    expect(refused.stderr).toContain("BUN_JSC_forceDebuggerBytecodeGeneration");

    const certificates: Record<string, string> = {KEEP: "kept"};
    for (const name of DROPPED_ENV) certificates[name] = name === "NODE_TLS_REJECT_UNAUTHORIZED" ? "0" : Path.join(testDir, "ca.pem");
    const restarted = runWith(binary, certificates, ["two words", "--flag"]);
    if (process.platform === "win32") {
      // No execve: it says so, and does not start.
      expect(restarted.status).toBe(1);
      expect(restarted.stdout).toBe("");
      expect(restarted.stderr).toContain("NODE_EXTRA_CA_CERTS");
    } else {
      expect(restarted.status).toBe(0);
      const [dep, line] = restarted.stdout.trim().split("\n");
      expect(dep).toBe("dep ran");
      // The same process, with the same arguments, without the certificate variables, with the rest.
      expect(line).toBe(`hello world ${restarted.pid} ["two words","--flag"] none kept --use-system-ca`);
    }

    await removeTempDir(testDir);
  }, 300000);
}

test("compile --aot --aot-allow-code-from-disk loads plugins, and still ignores BUN_OPTIONS", async () => {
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
  // It trusts the system's certificates too (see CA_STORE_FLAGS).
  expect(spawnSync(Path.join(elsewhere, exe), [], {encoding: "utf-8", cwd: elsewhere}).stdout.trim()).toBe("hello --smol,--use-system-ca");
  expect(await FS.readFile(`${binary}.files.txt`, "utf-8")).toMatch(/^[0-9a-f]{64}  6  data\/greeting\.txt$/m);

  const archived = await quietly(() => archive(testDir));
  expect(archived.error).toBeUndefined();
  const base = `release-test-1.2.3-${target}`;
  const listed = spawnSync("tar", ["-tzf", `${base}.tar.gz`], {encoding: "utf-8", cwd: Path.join(testDir, "build")});
  expect(listed.stdout.trim().split(/\r?\n/)).toEqual([exe]);
  const sums = await FS.readFile(Path.join(testDir, "build", "SHA256SUMS"), "utf-8");
  expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  ${base}\\.tar\\.gz$`, "m"));
  expect(await FS.readFile(Path.join(testDir, "build", `${base}.files.txt`), "utf-8")).toContain("data/greeting.txt");
  // What built it comes first, for whoever builds it again.
  expect(await FS.readFile(Path.join(testDir, "build", `${base}.files.txt`), "utf-8")).toMatch(new RegExp(`^# built for ${target} by libuild \\(version unknown\\) with Bun \\d+\\.\\d+\\.\\d+\\S* \\(bytecode\\), from Bun's runtime: (sha256 [0-9a-f]{64}, in checksums signed by Bun's release key|unchecked: a canary has no published checksums)\n`));
  // The binary's own checksum, which another machine's build matches:
  // comparableBytes, which for a binary built for its own Linux is the
  // binary as it is (a Mach-O leaves out its signature, a PE its checksum).
  const builtBinary = await FS.readFile(Path.join(testDir, "build", target, exe));
  const builtSum = createHash("sha256").update(builtBinary).digest("hex");
  const binarySum = binarySha256(builtBinary);
  if (process.platform === "linux") expect(binarySum).toBe(builtSum);
  expect(await FS.readFile(Path.join(testDir, "build", BINARY_SUMS), "utf-8")).toBe(`${binarySum}  ${target}/${exe}\n`);
  // Packed again later, it packs the same bytes, and unpacks to the binary.
  const packed = await FS.readFile(Path.join(testDir, "build", `${base}.tar.gz`));
  await FS.utimes(Path.join(testDir, "build", target, exe), new Date(), new Date());
  expect((await quietly(() => archive(testDir))).error).toBeUndefined();
  expect((await FS.readFile(Path.join(testDir, "build", `${base}.tar.gz`))).equals(packed)).toBe(true);
  const unpacked = await createTempDir("compile-unpacked");
  expect(spawnSync("tar", ["-xzf", Path.relative(unpacked, Path.join(testDir, "build", `${base}.tar.gz`))], {cwd: unpacked}).status).toBe(0);
  expect(createHash("sha256").update(await FS.readFile(Path.join(unpacked, exe))).digest("hex")).toBe(builtSum);
  await removeTempDir(unpacked);
  // A macOS binary signed again, as it is for release, is still the binary listed.
  const listedSums = Path.join(testDir, "build", BINARY_SUMS);
  if (process.platform === "darwin") {
    const signed = Path.join(testDir, `${exe}-signed`);
    await FS.copyFile(Path.join(testDir, "build", target, exe), signed);
    expect(spawnSync("codesign", ["--force", "--options", "runtime", "--identifier", "org.example.release-test", "--sign", "-", signed]).status).toBe(0);
    expect(createHash("sha256").update(await FS.readFile(signed)).digest("hex")).not.toBe(builtSum);
    expect((await quietly(() => verify([signed], {sums: listedSums}))).error).toBeUndefined();
    await FS.rm(signed);
  }
  expect((await quietly(() => verify([Path.join(testDir, "build", target, exe)], {sums: listedSums}))).error).toBeUndefined();
  expect((await quietly(() => verify([Path.join(testDir, "package.json")], {sums: listedSums}))).error).toContain("is not any binary");
  // The attestation's workflow, ref and runner are for --repo, not a checksum file.
  expect((await quietly(() => verify([Path.join(testDir, "package.json")], {sums: listedSums, sourceRef: "refs/tags/v1.0.0"}))).error).toContain("use them with --repo");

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
