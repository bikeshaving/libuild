# libuild

Zero-config library builds with ESBuild.

Libuild is a build tool for JavaScript/TypeScript libraries which publish to
NPM. It solves ESM/CJS support, type generation, and produces clean packages
with just the files and configuration needed by consumers.

## Installation

```bash
npm install -D @b9g/libuild
bun add -d @b9g/libuild
```

## Usage

```bash
# Build your library (development mode - no package.json changes)
libuild build

# Build and update package.json for npm link
libuild build --save

# Build and publish to npm
libuild publish
```

## Features

- **No configuration** - Source files and standard package.json are all you need
- **Multiple formats** - Supports ESM, CJS, UMD, and generates d.ts files
- **Clean output** - Only necessary files and fields go into the package
- **Development-friendly** - NPM link just works and changes can be saved to package.json

## Convention = Configuration

### Entry Points
- **Library modules**: All top-level `.js`/`.ts` files in `src/` (excluding `_` prefixed files). Each becomes a subpath export. To publish fewer, name them: with `"exports": {".": "./src/index.ts"}` only `index` is an entry, and the rest of `src/` is bundled into it. A package that has a program and no `exports` is warned, since an application's `src/` is rarely meant to be imported file by file. A program with no library says so with `"exports": {"./package.json": "./package.json"}`: when `exports` names no module and there is no `src/index`, nothing in `src/` is an entry, and it is bundled into the program (workers are still built)
- **Workers**: A `src/<name>.worker.ts` is built to `dist/<name>.worker.js` but left out of `exports`. It is for code that is loaded by file path - `new Worker(new URL("./decode.worker.js", import.meta.url), {type: "module"})` - which never goes through the exports map, so there is nothing to make public. ESM only.
- **CLI binaries**: Files in `bin/` are built to `dist/bin/` with a launcher line that picks the runtime. `libuild compile` makes standalone binaries of the ones written for Bun. A program is run, not imported: a file in `bin/`, or a `src/` file the `bin` field names, gets no entry in `exports`, and a file in `bin/` gets no `.d.ts` (it is still type-checked)
- **UMD builds**: If `src/umd.ts` exists, creates browser-compatible UMD build

### Output Structure
- **Flat output**: `src/index.ts` → `dist/index.js` - modules publish at the package root, so direct CDN URLs like `cdn.jsdelivr.net/npm/<pkg>/index.js` just work
- **Executables**: `bin/cli.ts` → `dist/bin/cli.js` (bin/ stays a subdirectory)
- **ESM**: `.js` files with ES module syntax
- **CommonJS**: `.cjs` files for Node.js compatibility
- **TypeScript**: `.d.ts` declaration files for all modules (when TypeScript is available); internal modules relocate together with their imports intact
- **Module augmentation**: `declare module` blocks are preserved in .d.ts output
- **Code splitting**: Dynamic imports create chunks in `dist/_chunks/`
- **Source maps**: each built file gets a `.map` next to it, so `node --enable-source-maps` points stack traces at the `.ts` line. The output itself is not minified, so it can be read and patched. The maps leave out the source text, which keeps the package small.
- **Clean package.json**: Optimized for consumers (no dev scripts, no `devDependencies`)

### File Imports
```ts
import grammar from "../grammars/c.wasm" with {type: "file"};
import {readFileSync} from "node:fs";

const bytes = readFileSync(grammar);
```
An import with `{type: "file"}` gives the file's path as a string; nothing is read until the program reads it. It is the attribute Bun understands, so the same line runs from source under Bun and in a Bun-compiled binary. Node does not understand it, so source using it runs on Node only once built.

- **In `libuild build`**, the file is copied to `dist/_assets/<name>-<hash>.<ext>` and the import becomes its path there, from wherever the importing code ends up. Both the ESM and the CommonJS build read it.
- **In `libuild test`**, the import is the path of the original file. Browser platforms have no disk, and a file import fails the bundle there.
- **A file of a dependency** is named by package path - `import runtime from "web-tree-sitter/web-tree-sitter.wasm" with {type: "file"}` - and is not copied: the dependency stays a dependency, and the built code asks where it is installed.
- **What a build will take**: a file inside the project, or inside the package its specifier names, that is not a dotfile or under a dot-directory. Symbolic links are followed first. Anything else fails the build, so a stray `../../.env` cannot end up in a published package. Relative JSON imports, whose contents are bundled, are held to the same rule.
- **The build lists every file it copied**, with size and SHA-256.
- TypeScript needs to be told what such an import is, as it does under `tsc`: `declare module "*.wasm" { const path: string; export default path; }` in a `.d.ts`, or Bun's types.
- A `.json` file is the exception: TypeScript ignores the attribute and types the import as the JSON's contents, and a `declare module "*.json"` does not override a file it can resolve. Cast it (`path as unknown as string`), or give the file another extension.
- There is no glob form. For a directory of files, generate a module with one import per file.

### Format Control
- **ESM-only**: Remove the `main` field from package.json to skip CommonJS builds
- **CommonJS detection**: Presence of `main` field enables `.cjs` builds
- **UMD builds**: Add `src/umd.ts` for browser-compatible builds

### Export Aliases
- **Legacy support**: `./entry.js` automatically aliases to `./entry`
- **Package.json**: Always exported as `./package.json`
- **Custom exports**: Existing exports in package.json are preserved and enhanced

### Package.json Transformations
- **Development mode** (default): Root package.json unchanged, no git noise
- **--save mode**: Root package.json updated to point to `./dist/*` artifacts for npm link
- **Dist package.json**: Clean consumer-ready version with root-relative paths
- **Bin paths**: Automatically transformed from `src/` references to built artifacts
- **Exports field**: Generated for every library entry point, types first; programs are left out
- **npm-shrinkwrap.json, for an application**: a package with a `bin` and nothing to import (every export is `package.json` or a `.d.ts`) ships the dependency tree its lockfile tested: `bun.lock`, `package-lock.json` or `npm-shrinkwrap.json`, the nearest at or above the package (a workspace's `bun.lock` at the root works), production dependencies only, each with its integrity hash. npm installs exactly that tree for `npm install -g` and `npx`, nested under the package, so the provenance of the package covers what it runs. A library gets none, as npm advises, so that its consumers can share its dependencies. Check it before publishing with `libuild build` and `npm pack dist`. Bun ignores a dependency's shrinkwrap: `bun add -g` and `bunx` resolve the ranges afresh.

## Examples

### Simple Library

Given this structure:
```
src/
  index.ts
  utils.ts
  _internal.ts  # ignored (underscore prefix)
```

Produces:
```
dist/
  index.js         # ESM
  index.cjs        # CommonJS
  index.d.ts       # TypeScript declarations
  utils.js
  utils.cjs
  utils.d.ts
  package.json     # Clean consumer version
```

### Library with CLI

```
package.json:
{
  "bin": { "mytool": "src/cli.js" }
}

src/
  index.ts
  cli.ts
```

Produces:
```
dist/
  index.js
  index.cjs
  index.d.ts
  cli.js           # Compiled CLI (dual-runtime shebang, executable)
  cli.cjs
  cli.d.ts
  package.json     # bin: { "mytool": "cli.js" }; exports has "." but no "./cli"
```

### ESM-Only Library

To build only ESM (no CommonJS), remove the `main` field:

```json
// package.json
{
  "name": "my-lib",
  "module": "dist/index.js",  // ESM entry
  "types": "dist/index.d.ts"
  // no "main" field = no CJS
}
```

Produces:
```
dist/
  index.js         # ESM only
  index.d.ts
  utils.js         # ESM only
  utils.d.ts
  package.json     # ESM-only exports
```

### Multi-Format with UMD

```
src/
  index.ts
  utils.ts
  umd.ts         # Browser build entry
```

Produces:
```
dist/
  index.js
  index.cjs
  index.d.ts
  utils.js
  utils.cjs
  utils.d.ts
  umd.js           # UMD browser build
  package.json
```

### Generated Package.json Exports

**Dual format** (ESM + CommonJS):
```json
{
  "main": "index.cjs",
  "module": "index.js",
  "types": "index.d.ts",
  "exports": {
    ".": {
      "types": "./index.d.ts",
      "import": "./index.js",
      "require": "./index.cjs"
    },
    "./utils": {
      "types": "./utils.d.ts",
      "import": "./utils.js",
      "require": "./utils.cjs"
    },
    "./utils.js": {
      "types": "./utils.d.ts",
      "import": "./utils.js",
      "require": "./utils.cjs"
    },
    "./package.json": "./package.json"
  }
}
```

**ESM-only** (no `main` field in source):
```json
{
  "module": "index.js",
  "types": "index.d.ts",
  "type": "module",
  "exports": {
    ".": {
      "types": "./index.d.ts",
      "import": "./index.js"
    },
    "./utils": {
      "types": "./utils.d.ts",
      "import": "./utils.js"
    },
    "./utils.js": {
      "types": "./utils.d.ts",
      "import": "./utils.js"
    },
    "./package.json": "./package.json"
  }
}
```

**Root package.json** (with --save):
```json
{
  "main": "./dist/index.cjs",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js",
      "require": "./dist/index.cjs"
    }
  }
}
```

## Commands

### `libuild build` (default)
Builds your library in development mode:
- Compiles all entry points to multiple formats
- Generates TypeScript declarations
- Creates optimized package.json files
- Preserves root package.json (no git noise)

### `libuild build --save`
Builds and updates root package.json for npm link:
- Everything from `libuild build`
- Updates root package.json to point to dist artifacts
- Perfect for testing with `npm link`

### `libuild publish`
Builds and publishes to npm:
- Runs full build with --save
- Warns if root package.json has no publish guard (the prepublishOnly script `--save` adds)
- Refuses a package marked `"private": true`: the field is copied into `dist/package.json`, and npm will not publish it
- Publishes from dist directory with clean package.json
- A version with a suffix (`1.0.0-rc.1`) goes out under npm's `next` tag, not `latest`, unless you pass `--tag`

### `libuild compile [target...]`
Compiles each bin into a standalone binary with `bun build --compile`. It needs Bun 1.5 or later: an older Bun cannot leave its command line or its crash uploads out of a binary.
- A bin is compiled when its source starts with a Bun shebang (`#!/usr/bin/env bun`). Flags on that line (`#!/usr/bin/env -S bun --smol`) are compiled in, and the bin built for npm runs Bun with the same flags. Without Bun installed it says so instead of failing in node, unless the package declares `engines.node`: then it runs under node, without Bun's flags.
- Each binary carries Bun's bytecode for the program, compiled ahead of time, so it starts 2-3x faster for about 10% more size. `--no-bytecode` leaves it out.
- A binary reads no configuration from where it runs: no `.env`, `bunfig.toml`, `tsconfig.json` or `package.json`. Bun's binaries load `.env` and `bunfig.toml` from the working directory by default, so one run inside a cloned repository would take that repository's environment and run the preload scripts its `bunfig.toml` names. The program's own `tsconfig.json`, JSX settings included, is used when it is built, as with any build.
- Each binary is trimmed: it leaves out what the program cannot reach. Without `--aot` that is Bun's command line and tools (`bun install`, `bun test`, `bun build` and the rest), about 67 MB: a hello world on macOS arm64 is 69 MB instead of 139 MB, and dim, riposte and parkour lost 67 MB each. With `--aot`, Bun also leaves out the APIs the program never names; a removed API throws when it is called. Every binary also leaves out Bun's automatic crash reports: after a crash, Bun on macOS and Windows sends a report to bun.report by itself, which the person running a binary never chose. The crash still prints the bun.report link, for a person to send.
- `--aot` compiles the program to machine code ahead of time instead of carrying it as bytecode. The binary starts faster and is smaller (a hello world is 53 MB instead of 139 MB on macOS arm64), and has no JIT, so a signed one runs under the hardened runtime with no entitlements, `bun:ffi` included. It refuses `BUN_BE_BUN` and `BUN_OPTIONS` by itself, and is built from the sealed runtime below all the same, because the next option stops that. Bun still calls it experimental: type errors stop the build, built-in prototypes can't be replaced, and code made at runtime with `eval` or `new Function` is interpreted. It builds only for the machine it runs on, so `--aot` with `--all` or another machine's target is an error; release each target from a machine of its own.
- `--aot-allow-code-from-disk` (with `--aot`) lets `import()`, `require()` and `new Worker()` load code from disk at run time, as a program with plugins needs. Bun says this makes the binary larger and slower. Bun's own AOT binary built this way runs a `BUN_OPTIONS=--preload=…` script again; the sealed runtime is what stops it.
- A binary ignores `BUN_BE_BUN`, `BUN_OPTIONS` and `BUN_INSPECT*`. With these, whoever starts a Bun binary can make it run their own code (as the bun CLI, as a `--preload`, or through a debugger) before the program starts, and a signed binary would run that code under its signer's name ([oven-sh/bun#45374](https://github.com/oven-sh/bun/issues/45374)). Bun has no flag to turn them off, so libuild builds from a copy of Bun's runtime with those names spelled so that no environment variable can match them. The program's own code is not changed, and Bun signs the binary as usual. If a future Bun stops spelling a name, compile checks whether that Bun still honors the variable: it carries on if not, and stops if so. `--allow-bun-env` builds from Bun's runtime unsealed.
- Each binary is built from Bun's runtime as Bun released it, for this machine's target too: compile downloads the target's zip from Bun's GitHub release once per Bun version, checks it against the `SHASUMS256.txt` published with it once that file's signature checks with Bun's release key (Robobun, fingerprint `F3DC C08A 8572 C074 9B3E 1888 8EAB 4D40 A7B2 2B59`, pinned in libuild and checked without gpg), and keeps the runtime in Bun's cache (`libuild-runtimes/`), checking it again each time it is used. (Bun signs the checksums of whatever is on a release when it is published, with a key kept in its CI, so the signature shows the runtime is what Bun published, not how it was built: Bun publishes no provenance.) So a binary is the same however Bun was installed, and its manifest names the runtime's checksum. A canary Bun has no published checksums: its runtime is used unchecked, and the manifest says so.
- A binary refuses to start with any `BUN_JSC_*` variable set. Bun hands these to JavaScriptCore as engine options, including ones JavaScriptCore keeps for its own developer shell; `BUN_JSC_functionOverrides` names a file of function bodies to run in place of the program's own, or of the engine's built-ins, so whoever sets it runs their code inside the binary, under its signature. No program needs them to run. The check is the first code the binary runs, before any of the program's modules, and it is written so that an override has nothing of its to replace: it defines no function and calls none of the engine's JavaScript. (Under `--aot` it is a module imported in place of the shebang line, in a copy of the source that compile writes beside it and deletes afterwards.)
- A binary trusts only certificates it chose: Bun's own and the system's store (`--use-system-ca`, unless the shebang names another of Bun's certificate flags), which is where a company that inspects its HTTPS installs its authority. `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR` would let whoever sets them read and change the program's HTTPS, and `NODE_TLS_REJECT_UNAUTHORIZED=0` turns checking off, so a binary started with any of them starts again at once without them: the same process, with the same arguments and the rest of its environment. On Windows, where `process.execve` is not available, it says so and stops. Proxy variables are still honored. `--allow-bun-env` leaves out this check and the one above.
- With no target, compiles for this machine. `--all` compiles for darwin and linux on arm64 and x64; or name targets (`linux-x64`, `darwin-arm64`, `linux-x64-musl`).
- Output is `build/<target>/<name>`, outside `dist/`, which is what npm gets. Compiled from the bin's source, so dependencies are inside the binary.
- Files brought in with `{type: "file"}` are embedded, and so are the contents of JSON and text imports. Before compiling, libuild reads Bun's own report of the bundle and refuses any such file that is not inside the package of the module importing it (or the package its import names), or that is a dotfile - a dependency cannot have `../../.env` compiled into your binary. What is embedded is printed, and written to `build/<target>/<name>.files.txt`.
- Needs Bun on PATH.
- Signing is yours, between `compile` and `archive`. On macOS a Bun binary signed with the hardened runtime needs the JIT entitlements (`com.apple.security.cs.allow-jit` and its companions) or it crashes at start.

### `libuild archive`
Packs what is in `build/<target>/` as `build/<name>-<version>-<target>.tar.gz` and writes `build/SHA256SUMS`, the archives' checksums, and `build/SHA256SUMS.binaries`, the binaries':
- Run it after signing, on the machine that signed: the checksums are of the files as they are then.
- It never compiles, and it packs whatever binaries are there, including ones another tool made.
- The binaries are reproducible: the same commit built with the same Bun and libuild makes the same bytes on any machine, for every target (CI builds them on Linux, macOS and Windows and compares). `build/SHA256SUMS.binaries` lists each binary's checksum as any machine builds it (see `libuild verify`), and each binary's `.files.txt` starts with what built it (`# built for linux-x64 by libuild 0.2.41 with Bun 1.5.0+9749a871a (bytecode), from Bun's runtime: sha256 3233…, in checksums signed by Bun's release key`), so anyone can build a release again and compare. A signed macOS binary checks against these too: see `libuild verify`.
- An archive packs the same files into the same bytes every time: libuild writes the tar itself, with every file executable, owned by 0:0 and dated `SOURCE_DATE_EPOCH`, or the commit's time without it, and no time in the gzip header. The compressed bytes still depend on the zlib that made them (Node's and Bun's differ), which is why the binaries' own checksums are what to compare.

### `libuild verify <binaries...>`
Checks binaries against a release, signed or not:
- `--repo <owner/name>` asks GitHub whether that repository's workflows attested the binary (`gh attestation verify`); `--sums <path>` checks it against a `SHA256SUMS.binaries` instead. An archive or any other file can be checked with `--repo` too. With `--repo`, `--signer-workflow owner/name/.github/workflows/release.yml`, `--source-ref refs/tags/v1.0.0` and `--deny-self-hosted-runners` accept only the attestations that workflow made, for that tag, on GitHub's runners (passed to `gh attestation verify`).
- A binary holds no path of the machine that built it: Bun writes the building machine's paths for `__filename` and `__dirname`, which libuild sets to what `import.meta.filename` and `.dirname` are at run time (with `--aot`, Bun keeps the entry point's source path). A binary is checked as any machine builds it. Bun marks bytecode written on another platform (a flag its crash reports read, and nothing else), so a binary built on its own platform differs from one cross-compiled in that one bit, which the check leaves out. A Windows binary is checked without its header checksum, which covers every byte, and without an Authenticode signature. And a macOS binary is checked as if unsigned: every byte before its signature, with the fields signing rewrites set to zero. Bun's own ad-hoc signature, `codesign -s -`, and a Developer ID signature with a timestamp, the hardened runtime and entitlements all give the same bytes, so the binary someone signed and notarized on a Mac checks against the one CI built and attested, and against one anyone builds again. (Check a binary as it was released: `codesign --remove-signature` changes more than the signature.)
- To attest the binaries in a release workflow, attest both checksum files, one step each (the action takes one kind of subject at a time):

  ```yaml
  - uses: actions/attest-build-provenance@v2
    with:
      subject-checksums: build/SHA256SUMS
  - uses: actions/attest-build-provenance@v2
    with:
      subject-checksums: build/SHA256SUMS.binaries
  ```

  Then `libuild verify ./riposte --repo owner/riposte` checks a downloaded binary, or one built again from the tag. A workflow that builds the macOS targets too, even on Linux, attests the binaries a Mac then signs and notarizes: the signed ones check against them.

### `libuild formula`
Writes `build/<name>.rb`, a Homebrew formula for the archives in `build/`:
- Description, homepage, license, version and repository come from `package.json`. A leading article and a trailing period are dropped from the description, as `brew audit` requires; it warns when the result is over 80 characters, and when the version is a prerelease.
- Downloads point at GitHub release assets of the `repository`, under the tag `v<version>`.
- It covers the platforms it finds archives for and prints which; it never compiles. Checking that a release has every platform it should is the release workflow's job.
- The formula's test runs `<name> --version` and expects the package version, so a bin should print it - import it (`import pkg from "../package.json" with {type: "json"}`), since a binary has no `package.json` beside it.
- Signing, notarizing, uploading the archives and pushing to a tap are not libuild's.

## Requirements

- **Node.js 20.10+** or **Bun 1.0+** (for running libuild)
- **TypeScript** (optional, for .d.ts generation)
- No runtime requirements for library consumers

## Testing: `libuild test`

Runs your suite across runtimes with one command and one set of test files:

```sh
libuild test                        # bun, current directory
libuild test tests -p bun -p node   # both runtimes
libuild test -p deno                # deno, via `deno test`
libuild test -p chromium            # real browser via Playwright
libuild test path/to/one.test.ts    # single-file loop
```

Deno runs the same files through its own `deno test`, which bridges `node:test` into it, so no Deno-specific test API is needed, and the summary reads the same on all three runtimes.

Import the portable API from `@b9g/libuild/test` (`describe`/`test`/`it`/`expect`, hooks, `test.concurrent`, `.each`, and a cross-runtime `toMatchSnapshot`). Files run in per-file isolated processes with dependencies resolved from your `node_modules`; `import.meta.url`/`.dirname`/`.filename` and `__dirname`/`__filename` point at your source files, not the bundles.

Flags: `--timeout <ms>` is the per-file budget, and on bun it is also applied as the per-test timeout (bun defaults to 5s per test; without this, slow tests die before the file budget matters). `--concurrency <n>` caps how many files run at once — lower it for suites whose tests spawn their own processes. `--filter <glob>` selects files; `-t <pattern>` (`--test-name-pattern`) runs only the tests whose full name matches a regular expression, describe names included (`"suite > test"`, or `"suite test"` as bun's `-t` spells it), on every platform alike: the rest are reported as filtered out, and a pattern that matches no test on a platform fails the run. It is applied by `@b9g/libuild/test`, so tests imported from `node:test` or `bun:test` directly, or from a copy older than 0.2.40, can't be filtered, and the run fails rather than running them all; `-u` updates snapshots; `--debug` keeps the browser open and preserves the bundle directory.

### Coverage

`libuild test --coverage -p node` collects coverage on the node shards and prints a table after the run, with lines mapped back to your source files through the bundles' source maps. `--coverage-reporter lcov html` picks c8's reporters (default `text`); file reports go to `coverage/`, or `--coverage-dir <dir>`. Test files and declaration files are left out. Coverage is node-only: bun does not write V8 coverage for a bundle and deno writes its own format, so shards on those runtimes run as usual and collect nothing.

### In-source tests

Tests can live in the module they cover, the way Rust's `mod tests` does. They
share the module's closure, so they can reach helpers and state that is never
exported:

```ts
const SEEN = new Map<string, number>();

function memoKey(a: number, b: number) { return `${a}:${b}`; }

export function addMemo(a: number, b: number) {
  const key = memoKey(a, b);
  if (SEEN.has(key)) { return SEEN.get(key)!; }
  const out = a + b;
  SEEN.set(key, out);
  return out;
}

if (import.meta.litest) {
  const {test, expect} = import.meta.litest;

  test("memoizes", () => {
    expect(addMemo(1, 2)).toBe(3);
    expect(SEEN.get(memoKey(1, 2))).toBe(3);   // never exported
  });
}
```

There is nothing to import: `import.meta.litest` **is** the test API, the same
surface `@b9g/libuild/test` exports. `libuild test` injects it and runs these
files alongside your `*.test.*` suite; any file under `src/` containing the
guard is discovered.

`libuild build` removes the block completely — the assertions, and any import
only the test needed. Nothing about the published package reveals the tests
were there, and consumers never need libuild installed to load your library.

Two things worth knowing:

- **Write the guard as `if (import.meta.litest)`.** Discovery looks for exactly
  that, so a test block behind a different expression is stripped from the build
  but never run.
- **Files containing in-source tests are syntax-minified in `dist`** (`if`/`continue`
  collapsed to `||`, and so on). Removing the block requires constant folding,
  which libuild applies per file rather than turning it on for the whole build —
  so modules without in-source tests keep byte-identical output.

The same guard gates test-only code that is not a test. A check that runs in a frame loop under test, and must not ship, sits behind `if (import.meta.litest)`: in every test bundle the expression is the test API, so the check runs; in the build it is `undefined` and the guarded code is stripped, and a function only it called goes with it.

For TypeScript, add libuild's ambient declaration to your `tsconfig.json`:

```json
{"compilerOptions": {"types": ["@b9g/libuild/litest.d.ts"]}}
```

Runtime notes:

- **bun cannot nest `test()` inside `test()`** (oven-sh/bun#5090). Notably, ESLint's `RuleTester` registers nested subtests, so rule suites hit `NotImplementedError` on bun — either run those with `-p node`, or flatten RuleTester's hooks (`RuleTester.describe = (_n, fn) => fn()` inside one enclosing test) to stay portable.
- libuild is ESM-only: packages declaring `"type": "commonjs"` are refused (packages with no `type` field are fine). CJS is produced only as the build's `main`-field fallback.

## License

MIT
