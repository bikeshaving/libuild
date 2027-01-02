# Changelog

All notable changes to this project will be documented in this file.

## [0.2.41] - 2027-01-02

### Added
- **A compiled binary refuses `BUN_JSC_*` variables.** Bun passes them to JavaScriptCore as engine options, and turns on the ones JavaScriptCore keeps for its developer shell; `BUN_JSC_functionOverrides` runs function bodies from a file in place of the program's, or of the engine's built-ins, so it ran code of anyone's choosing in a libuild binary, sealed, trimmed and signed. The binary now stops with a message naming the variables, before any of the program runs, its dependencies included. The check defines no function and calls none of the engine's JavaScript, so that an override cannot replace it: a test shows a CommonJS module would not do, since the bundle puts it in a function an override can match. It is a banner at the top of the bundle, or with `--aot`, which takes no banner, a CommonJS module imported first, which `--aot` runs before everything and compiles to machine code.
- **Reproducible binaries, wherever they are built.** CI built every target on Linux, macOS and Windows, and every binary matched but each runner's own target. The one Linux built for linux-x64 differed from the one macOS built in a single byte: Bun's flag for bytecode written on another platform (`CROSS_COMPILED_BYTECODE`), which only its analytics and crash reports read; the macOS one differed in that byte and in its signature. The checksums libuild writes and checks leave that flag out, and a Windows binary's header checksum, which covers every byte, and its Authenticode signature if it has one.
- **A binary no longer carries the path it was built in.** Bun writes each module's path on the building machine into the bundle for `__filename` and `__dirname` (`/Users/you/project/node_modules/undici/index.js`), so every binary that used them, or had a dependency that did, told its users where it was built, and differed with the directory: parkour, built in two directories, differed in 8.7 million bytes, and no Mac build could ever match CI's. They are now what `import.meta.filename` and `import.meta.dirname` are at run time, the program's path among Bun's embedded files, and the binaries match. A dependency that looked for files beside `__dirname` found them only on the machine that built it; it now looks among the embedded files. With `--aot` Bun still keeps the entry point's source path, for loading code from disk.
- **Reproducible binaries.** The same commit built with the same Bun and libuild makes the same binaries, byte for byte, on any machine and for every target: on one Mac, builds in two directories and builds of the Linux targets matched, and a new CI job builds the fixture for every target on Linux, macOS and Windows and fails if any binary differs. `libuild archive` writes `build/SHA256SUMS.binaries` with each binary's checksum, and each manifest (`.files.txt`) now starts with a line naming the target, libuild's version, Bun's revision and how it was built.
- **Binaries are built from Bun's runtime as released, checked.** compile downloads each target's zip from Bun's GitHub release once per Bun version, checks it against Bun's `SHASUMS256.txt` once that file's signature checks with Bun's release key (pinned, fingerprint `F3DC C08A 8572 C074 9B3E 1888 8EAB 4D40 A7B2 2B59`; checked in JavaScript, without gpg), keeps the runtime in Bun's cache and checks it again on each use, and builds from it, this machine's target included. Before, this machine's target was built from the `bun` installed, and CI found that the binaries for a runner's own target differed between runners while every other target matched. The manifest names the runtime's checksum; a canary's runtime is used unchecked, and the manifest says so.
- **Archives pack the same way every time.** `libuild archive` writes the tar itself instead of running `tar`, which recorded the packer's user, the files' times and its own format: every file is executable, owned by 0:0 with no names, dated `SOURCE_DATE_EPOCH` or the commit's time, and the gzip header has no time. Two archives of the same binaries were different files before; now they are the same, with the same zlib. Node's and Bun's zlib compress differently, so the binaries' checksums are the ones to compare across machines.
- **A compiled binary chooses its own certificates.** It trusts Bun's and the system's store (`--use-system-ca`, unless the shebang names a certificate flag), and when started with `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` or `NODE_TLS_REJECT_UNAUTHORIZED`, which let whoever sets them read its HTTPS, it starts again without them in the same process (`process.execve`); on Windows it stops and says so. A company's proxy authority installed in the system store still works.
- **An application ships `npm-shrinkwrap.json`.** A package with a `bin` and nothing to import gets the runtime part of its lockfile (`bun.lock`, translated, or `package-lock.json`) as `dist/npm-shrinkwrap.json`, so that `npm install -g` and `npx` install the tree that was tested, each package checked by its integrity hash, where before every install resolved the ranges afresh. Dev dependencies, optional peers and workspaces are left out, and a dependency the lockfile lacks, or one from git or a folder, stops the build. Tried on parkour through a local registry: npm installed all 18 packages at the lockfile's versions, where without it 8 of them came out newer. A library gets no shrinkwrap. Bun does not read a dependency's shrinkwrap.
- **`libuild verify`** checks binaries against a release: `--repo owner/name` asks GitHub whether that repository's workflows attested them, `--sums` checks them against a `SHA256SUMS.binaries`. A macOS binary is checked as if unsigned, which is also how `SHA256SUMS.binaries` lists it: a scratch copy signed with a Developer ID, a timestamp, the hardened runtime and entitlements gave the same bytes as the build it came from, so a binary signed on a Mac checks against the one CI attested. `--signer-workflow`, `--source-ref` and `--deny-self-hosted-runners` narrow `--repo` to one workflow, one tag and GitHub's runners. With `subject-checksums: build/SHA256SUMS.binaries` in a release's `attest-build-provenance` step, every binary is attested, not only the archives. Checked against cli/cli's own attested release, and a changed copy of it.

### Changed
- **`libuild compile` needs Bun 1.5 or later**, and says so with an older Bun instead of building. An older Bun cannot leave its command line (about 67 MB) or its crash uploads out of a binary, and ignores the flags that would, so its binaries would quietly be lesser ones; nothing tested them, since CI runs the latest Bun. The rest of libuild still runs with Bun 1.0 and later, or with Node.
- **Every compiled binary is trimmed:** `libuild compile` passes `--trim`, so a binary leaves out what the program cannot reach. Without `--aot` that is Bun's command line and tools, about 67 MB: on macOS arm64 dim went from 155.6 to 87.6 MB, riposte from 149.0 to 81.0 MB and parkour from 159.2 to 91.3 MB, and a hello world from 139 to 69 MB. With `--aot`, the APIs the program never names go too, as `--trim` did before. A trimmed binary given `BUN_BE_BUN=1` now says it has no Bun command line. `--trim` is still accepted, and changes nothing. With `--allow-bun-env` the command line is kept, since `BUN_BE_BUN` is that command line.
- **A compiled binary sends no crash reports.** After a crash, Bun on macOS and Windows runs `curl` (or PowerShell) to send a report to bun.report by itself, unless `DO_NOT_TRACK` was set before the program started; the person running a binary never chose that. Each binary now leaves Bun's crash reporting out (`--trim-without=CrashReport`), and the crash still prints the bun.report link, for a person to send. A test crashes a binary with a `curl` of its own first on `PATH` and checks that nothing ran it. Asked for by parkour.
- **A compiled binary reads no configuration from where it runs.** `--autoload` is gone, and with it the last way for a binary to load `.env` or `bunfig.toml` from its working directory; `tsconfig.json` and `package.json` are turned off explicitly too, and bunfig.toml's reader is left out of the binary. The program's own `tsconfig.json`, JSX settings included, still applies when it is built.

## [0.2.40] - 2026-12-29

### Added
- **`libuild test -t <pattern>`** (`--test-name-pattern`) runs only the tests whose full name, describe names included, matches a regular expression. It is applied by `@b9g/libuild/test` when tests register, so it means the same on bun, node, deno and in browsers, rather than whatever each runtime's own name flag does. Tests that don't match are reported as filtered out, separately from skipped; a pattern that matches nothing on a platform fails the run, and an invalid one is refused before anything runs. Tests that don't go through `@b9g/libuild/test` (an older copy, or `node:test` and `bun:test` imported directly) fail the run with `-t` instead of quietly running unfiltered. Asked for by termdom, whose fuzz files register one test per seed.

### Fixed
- On deno, a `describe` block with nothing in it was counted as a passing test.

### Changed
- **Rebuilds reuse the type-check behind the declarations.** Writing declarations was over 90% of a build (termdom: about 10s of 11s), nearly all of it TypeScript checking the program. That work is now kept between builds in the project's `node_modules/.cache/libuild`, as TypeScript's incremental build info plus the declarations it wrote, so a rebuild checks and emits only the files that changed, or whose types did. termdom's rebuild with nothing changed went from about 11s to 3.8s, and the output is the same byte for byte. Type errors are still reported from the cache on every build. No cache is kept where `node_modules` is missing or is a symlink to one shared with other projects; `LIBUILD_NO_CACHE=1` turns it off.
- **`libuild test` starts the slowest files first.** Each file's time is recorded per platform in the package's `node_modules/.cache/libuild/test-durations.json`, and the next run starts the files that took longest, with files it has no time for ahead of those. A run lasts until its last file ends, and a slow file started late kept the other workers idle while it finished. The same rules as the declaration cache: no record without a `node_modules` directory of the package's own, and `LIBUILD_NO_CACHE=1` turns it off.

## [0.2.39] - 2026-12-28

### Added
- **The build checks that what it wrote can be imported.** After building, libuild links the built files back together with esbuild, leaving out every package and running nothing. It fails the build if a relative import or require names a file that isn't there, or an ES module imports a name the built file doesn't export. libuild before 0.2.34 (0.2.25, for one) could point a nested `./edit.js` at the public `edit` entry, and the build reported success while the package failed to import ("does not provide an export named 'synthesize'"); the check reports that output as an error. Run over ten existing packages' `dist`, it found nothing.
- **`libuild compile --aot` compiles to machine code ahead of time** (`bun build --compile --aot`, Bun 1.5 and later). The binary is smaller and starts faster, and has no JIT: signed with the hardened runtime and no entitlements, an AOT binary ran at full speed with `bun:ffi` working, where the same JIT binary ran 1.7x to 12x slower (depending on the program) and `bun:ffi` failed with "bun:ffi requires the JIT". It refuses `BUN_BE_BUN` and `BUN_OPTIONS` by itself, and is built from the sealed runtime all the same (see below). It builds only for the machine it runs on: with `--all` or another machine's target, compile stops before building anything. No bytecode is added, since there is nothing left to parse. Shebang flags are carried as before.
- **`libuild compile --aot --aot-allow-code-from-disk`** lets an AOT binary load code from disk at run time, for plugins. Built from Bun's own runtime, such a binary runs a `BUN_OPTIONS=--preload=…` script again, which is why `--aot` builds use the sealed runtime too; a test holds this.
- **`libuild compile --trim`** leaves out the Bun and Node.js APIs the program never calls (Bun 1.5 and later), with or without `--aot`. On macOS arm64 a hello world is 139 MB plain, 53 MB with `--aot` and 19.5 MB with `--aot --trim`.
- Both need Bun 1.5: earlier Bun ignores flags it does not know, so an `--aot` build would quietly have been an ordinary one, and compile says so instead.

## [0.2.38] - 2026-12-17

### Changed
- **A compiled binary ignores `BUN_BE_BUN`, `BUN_OPTIONS` and `BUN_INSPECT*`.** Bun reads these before the program starts, so anyone who can set a binary's environment could make it run code of theirs: `BUN_BE_BUN=1` turns it into the bun CLI, `BUN_OPTIONS=--preload=x.js` runs a file first, and `BUN_INSPECT` attaches a debugger. A signed, notarized binary then runs that code under its signer's name, which makes it a notarized interpreter for anyone's code ([oven-sh/bun#45374](https://github.com/oven-sh/bun/issues/45374)). Bun 1.4.5 has no flag to turn them off. `libuild compile` now builds from a copy of the target's Bun runtime in which each name ends in `=`, which no environment variable's name can contain, passed to Bun with `--compile-executable-path`. Only the runtime is changed, with every name keeping its length; the program's own code is not touched, and Bun signs the binary as it does any build, for every target. A name a runtime does not spell is tested instead: compile builds a probe for this machine from Bun's own runtime and sets that variable. If it has no effect, Bun no longer reads it and there is nothing to seal; if it still works, compile stops, since the binary would be exposed. A name missing from another target's runtime but present in this machine's cannot be tested here, so compile stops there too. `--allow-bun-env` builds from the runtime as it is.

### Internal
- **CI checks every system's binary ignores `BUN_BE_BUN` and `BUN_OPTIONS`.** Each runner starts the release binary with `BUN_BE_BUN=1 … -e` and with a `BUN_OPTIONS` preload, and fails if either runs.

## [0.2.37] - 2026-12-11

### Changed
- **A compiled binary no longer loads `.env` or `bunfig.toml` from the directory it runs in.** Bun's binaries do by default: run inside a cloned repository, a binary took that repository's environment and ran the preload scripts its `bunfig.toml` named. `libuild compile` now passes `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`; `--autoload` turns them back on.
- **`publish` and `stage` refuse a package marked `"private": true`.** The field is copied into `dist/package.json`, so npm refuses the real publish with EPRIVATE; its dry run does not check, so the failure only showed up at the end of a release. libuild now stops before npm runs, with or without `--dry-run`, and says to remove `"private"` and rely on the `prepublishOnly` guard that `--save` adds. The README no longer says `publish` warns when the root is not private.

### Added
- **`libuild compile` builds Bun's bytecode into each binary.** The program is compiled to bytecode ahead of time (`bun build --compile --bytecode --format=esm`), so the binary starts 2-3x faster for about 10% more size: riposte's `--version` went from 120 ms to 52 ms, dim's from 232 ms to 88 ms. ESM because Bun's bytecode otherwise means CommonJS, which has no top-level await. `--no-bytecode` leaves it out.
- **A Bun bin runs under node when the package declares `engines.node`.** The launcher in `dist/bin/` runs Bun with the shebang's flags when Bun is installed, as before; without Bun it now runs node, without those flags, if the package's `engines` names node. With neither, or without `engines.node`, it says what it needs.

### Fixed
- **The first-publish `npm trust` hint names the workflow that runs `libuild stage`.** It always said `--file release.yml`; the trust must name the workflow that stages, which is often `publish.yml`. With exactly one such workflow in `.github/workflows` it is named; otherwise the hint prints a placeholder and says what goes there.
- **`--save` leaves `bin`, `main` and `module` as written when the exports name source files.** It kept such exports, and `types`, so a checkout runs without a build, but still rewrote `bin` to `./dist/bin/<name>.js` and added `module: ./dist/index.js`, which a checkout does not have; `bun link` then installed a bin pointing at nothing. Found by dim publishing by hand.

### Internal
- **CI checks the bytecode is used on every system.** A large generated program is compiled with and without bytecode for all five targets, and each system's runner fails unless the bytecode binary starts at least twice as fast.

## [0.2.36] - 2026-12-08

### Changed
- **A bin has no export and no declaration.** A program is run, not imported. Every file in `bin/` was given `./bin/<name>` and `./bin/<name>.js` in `exports`, and a `dist/bin/<name>.d.ts`; a `src/` file named by the `bin` field was exported as `./<name>`. None of these are generated now, and ones an earlier `--save` wrote into the root `package.json` are removed on the next `--save`. The `bin` field and the built files are unchanged, a bin's source is still type-checked, and a `src/` program keeps its `.d.ts` like any other file in `src/`. A program that is also the package's main module keeps `"."`. Anything importing `<package>/bin/<name>` or a `src/` program's subpath stops resolving.
- **A `src/` file the `bin` field names is always built**, whatever `exports` says; it no longer needs an export of its own to be an entry.
- **The built `package.json` has no `devDependencies`.** Nothing installs them for a published package. The root manifest is untouched.
- **A program with no library publishes no modules.** When a package has a bin, its `exports` names no module (`{"./package.json": "./package.json"}` and nothing else) and there is no `src/index`, no file in `src/` is an entry or a subpath: `src/` is bundled into the program, and type-checked with it, and no `.d.ts` is written, since nothing can be imported. Before, every top-level `src/` file was built and exported; Parkour published eleven subpaths this way. `src/*.worker.ts` files are still built. A package with a `src/index` is unchanged: `index` alone is built.
- **A package with a program and no `exports` is warned** that every top-level file in `src/` is being built as an entry and published as a subpath, and told that `"exports": {".": "./src/index.ts"}` publishes `index` alone and `"exports": {"./package.json": "./package.json"}` publishes none. A library with no program is not warned; that is what the default is for.

### Fixed
- **`libuild build` on Windows wrote no declarations and failed.** TypeScript names the files it emits with forward slashes; the declaration step compared those names to a directory with backslashes, wrote nothing, and the build then failed its own check: "Declarations are missing". Found by riposte's Windows CI.
- **`--save` on Windows wrote `bin` and `typings` with backslashes** (`./dist\cli.js`).
- **On Windows, `import.meta.litest` drew a type error in every file that used it**, because libuild's own declaration of it was looked for at a path that named nothing.
- **On Windows, `libuild publish` and `libuild stage` could not start npm**, which there is a batch file and needs a shell.
- **A test file's `import.meta.url` is a proper file URL** on Windows, and for a path with characters a URL escapes.
- **`libuild archive` names its tarball relative to `build/`**, so a GNU tar on a Windows PATH does not read `C:\...` as a remote host.

### Internal
- The suite runs on Linux, macOS and Windows on every push (`.github/workflows/ci.yml`). The Release workflow ran it on Linux alone.
- CI compiles a fixture on macOS for darwin, linux and windows on arm64 and x64, packs it with `libuild archive`, and runs each binary on a machine of its own kind with no Bun installed; where Homebrew exists it installs and tests the generated formula from the archive. A binary built on one system for another had never been started.
- `libuild publish --dry-run` is tested with the CLI under node, which is how it runs once installed.

## [0.2.35] - 2026-12-05

### Added
- **File imports: `import path from "./logo.png" with {type: "file"}`.** The import gives the file's path as a string. It is the attribute Bun understands, so one line works from source under Bun, in a Bun-compiled binary, and in what libuild builds: `libuild build` copies the file to `dist/_assets/` and the import becomes its path there, from the dist root, `bin/` or `_chunks/`, in both the ESM and CommonJS builds; `libuild test` gives the path of the original on node, bun and deno. A dependency's file is named by package path (`"web-tree-sitter/web-tree-sitter.wasm"`) and is not copied. There is no glob form: for a directory, generate a module with one import per file. Source using the attribute does not run directly on Node.
- **A build only takes files from inside the project.** A file import must resolve, after following symbolic links, to a file inside the project or inside the package its specifier names, and not to a dotfile or anything under a dot-directory; otherwise the build fails. The build prints each file it copied, with size and SHA-256.
- **`libuild compile [target...]`** compiles each bin whose source starts with a Bun shebang into a standalone binary at `build/<target>/<name>`, with `bun build --compile`. No target means this machine; `--all` means darwin and linux on arm64 and x64. Flags on the shebang (`#!/usr/bin/env -S bun --smol`) are compiled in. Before compiling it reads Bun's own report of the bundle and refuses any embedded file - file, JSON or text import - that is outside the package of the module importing it, so a dependency cannot have a file from the machine compiled into the binary. The list of embedded files is printed and written beside the binary; it names a dependency's file as `<package>/<path within the package>`, never by a path on the machine that built it.
- **`libuild archive`** packs the binaries in `build/<target>/` as `<name>-<version>-<target>.tar.gz` with `SHA256SUMS`. It runs after signing, on the machine that signed, and packs whatever binaries are there.
- **`libuild formula`** writes a Homebrew formula for the archives in `build/`, from `package.json` alone: downloads are the GitHub release assets under the tag `v<version>`, and its test runs `<name> --version`. It covers the platforms it finds and says which. The formula passes `brew audit --strict`: a leading article and a trailing period are dropped from the description, the version is left for Homebrew to read from the URL, and it warns when the description is missing or over 80 characters, or the version is a prerelease.

### Changed
- **A bin whose source shebang names Bun runs under Bun or says it needs it.** Its launcher used to fall back to node, where code written for Bun fails with an import error. It now runs `bun` with the shebang's flags, and without Bun prints `<name> needs Bun to run`. Bins with a node shebang or none are unchanged.
- **A prerelease version is published under npm's `next` tag.** `libuild publish` and `libuild stage` add `--tag next` when the version has a suffix (`1.0.0-rc.1`), so it does not become what `npm install` gives everyone. A `--tag` given by hand wins.
- **A relative JSON import from outside the project fails the build.** JSON is bundled contents and all, so it is held to the same rule as a file import. A project that imports JSON from above its own root, as a workspace package might, has to copy or generate it inside.

### Fixed
- **A test that dynamically imports modules which import each other no longer hangs.** `libuild test` bundled each test file into one file, and in one file esbuild makes every module behind an `import()` a function that its importers await. When those modules import each other in a circle and something they share has a top-level await, each waits on the other and the `import()` never settles: the file ran until the timeout, on node and bun alike, while `bun test` passed it in seconds. Found on dim, where a test does `await import("../src/editor.ts")`. On node, bun and deno a dynamic import is now built as a file of its own and the runtime links the modules; a test file with no `import()` is bundled exactly as before. Browser bundles are still a single script, and would still hang on this shape.

## [0.2.34] - 2026-12-05

### Fixed
- **An import of one entry from another is found by its file, and written from where the importing code lands.** The check went by the specifier's name and always wrote `./name.js`, which broke two ways, both found building Parkour:
  - A file in a subdirectory named like an entry was taken for the entry: `./network.ts` inside `src/isolate/` became an import of `dist/network.js`, built from the unrelated `src/network.ts`. The build said nothing and linked the wrong module.
  - An entry imported from a subdirectory (`../network.ts`) was not recognised, so it was bundled a second time and hoisted into `_chunks/`, taking its own `./address.js` import with it. From `_chunks/` that path names nothing, and the package failed to load with `ERR_MODULE_NOT_FOUND`.

  An import is now an entry when it resolves to the entry's file, and its specifier is the path from the file the import ends up in: the dist root, `bin/` or `_chunks/`. Each entry's code is in `dist` once, in its own file, so a package that got chunks only from this bug no longer has a `_chunks/` directory. The same applies to the CommonJS build.
- **A `bin` field naming a `.ts` source points at the built `.js`.** `"bin": {"tool": "bin/tool.ts"}` kept its extension in `dist/package.json`, which named a file that was not there.

### Added
- **The build warns when `package.json` has an install-time script.** The built `package.json` has no `scripts`, so a `preinstall`, `install` or `postinstall` in the root never runs for whoever installs the package. That is unchanged; the build now says so.

## [0.2.33] - 2026-11-09

### Changed
- **Built files are no longer minified; the source maps stay.** 0.2.32 minified whitespace to save memory, and the saving does not hold up: on termdom, over ten runs each, Node's memory after import was lowest for the unminified build (median 47.8 MB) and highest for the minified one (52.4 MB). The 0.2.32 figure came from two runs on another commit. The minified `index.js` was also a single 2 MB line, which broke a downstream find-and-replace patch and made patch-package diffs and unmapped stack traces unreadable. Output is again what esbuild writes, comments included, and every built file still has its `.map`.

## [0.2.32] - 2026-11-07

### Changed
- **Built files are whitespace-minified, with source maps.** Whitespace and comments are removed, names are kept, and every ESM, CJS, chunk, worker, bin and UMD file gets a `.map` beside it, so `node --enable-source-maps` points stack traces at the `.ts` line. Node holds a module's source text in memory, and a large file containing any non-ASCII character is held at two bytes per character; termdom's 2.6 MB `index.js` had seven such characters, all in comments. It is now 2.0 MB, and Node's memory after import is about 4.5 MB lower. The maps leave out the source text, which keeps termdom's package at 1.8 MB instead of 3.8 MB, and they name sources as if `dist/` were the project, so a consumer's stack trace reads `node_modules/<pkg>/src/x.ts`.

### Fixed
- **A `bin/` file importing from `src/` no longer draws a false TypeScript error.** Declarations for `bin/` were emitted with `bin/` as the root directory, so each import of `src/` showed up as TS6059 in the type-error warning, which the project's own `tsc` never reports.

## [0.2.31] - 2026-11-02

### Fixed
- **A node test file that registers no tests passes as 0, not a failure.** Since 0.2.30 runs a node file in one process, a file with no tests leaves node's test runner unstarted and it writes no results, which read as "exited 0 without producing a test summary". A file whose only in-source code is `import.meta.litest` checks hit this on every node run. A clean exit with no results now counts as zero tests, as on bun and deno.

## [0.2.30] - 2026-10-16

### Fixed
- **The declaration step reports what `tsc -p` reports.** Three ways it differed, each found on termdom, which is clean under its own `tsc` and still drew 22 errors from 0.2.29:
  - It used libuild's TypeScript, not the project's. It now uses the compiler the project's own `tsc` runs, and libuild's only when the project has none.
  - Its program held only the bundle's files. A `.d.ts` is never a bundle input, so a project's own `declare module "untyped"` was missing; and since TypeScript 6 no `@types` package loads on its own, so `@types/node` arrived under `tsc` only because a test in the tsconfig referenced it. The program now holds the tsconfig's whole file list. Errors are still reported only for files under `src/`, and declarations are still written only for the bundle's files.
  - Parsed `node_modules` files were cached across builds by name alone; the key now includes the compiler version and language settings, which differ by project.
- **A build that would ship without its declarations fails.** If TypeScript is available and a TypeScript entry has no `.d.ts`, or the package's `types` or an `exports` types condition names a file that was not built, the build stops and names it, instead of publishing a package nobody can type. termdom 0.2.1 went to npm without `index.d.ts` and the build said nothing.
- **node test files run about 40% faster.** Each ran under `node --test`, which starts an orchestrating node that starts a second one per file; a file now runs in a single process, which on 20 small files took the run from 2.5s to 1.6s. In one process node no longer sets a test's own output apart from its results, so a test printing a line like `not ok 1 - x` would have been counted; the results are written to a file of their own and read from there.

## [0.2.29] - 2026-10-15

### Fixed
- **The declaration step judges a project by its own tsconfig.** The type errors 0.2.28 began printing were found with libuild's fixed compiler options, not the project's, so a project clean under `tsc -p .` drew a wall of false ones - 177 for termdom, from `allowImportingTsExtensions`, its `lib` and its `types`. The declaration program now starts from the compiler options of the nearest `tsconfig.json` and overrides only what emitting declarations into the flat layout needs, so the warning shows a project's real errors and nothing else. A project without a tsconfig is judged as before.

## [0.2.28] - 2026-10-15

### Fixed
- **A source file using `import.meta.litest` gets its declaration.** The strip plugin claims every file holding the marker, and the declaration step collected its files from the `onLoad` calls it was still allowed to see, so such a file shipped with no `.d.ts` and the build said nothing - termdom 0.2.1 went to npm without `index.d.ts`. The declaration step now takes its files from the build's metafile, which lists every input whichever plugin loaded it, and tells TypeScript the type of `import.meta.litest` from libuild's own declaration, so the guard is not a type error there.
- **Type errors found while generating declarations are printed.** They were computed by TypeScript and discarded. Declarations are still written, as `tsc` writes them, but the file and the error are now reported as a build warning rather than nothing.

## [0.2.27] - 2026-10-15

### Added
- **`libuild test --coverage`.** Coverage collected on the node shards and reported after the run, mapped back to source files through the bundles' source maps, so a report names `src/math.ts` and its uncovered lines rather than a bundle in a temp dir. `--coverage-reporter` picks c8's reporters (`text` by default; `lcov`, `html`, ...) and `--coverage-dir` says where file reports go. Test files are excluded. Node-only: bun does not write V8 coverage for a bundle, and deno writes its own format; shards on those runtimes run as usual.
- **`import.meta.litest` gates test-only code in any source file.** It was the test API only in a test bundle whose own test file held an in-source test; in every other bundle it stayed undefined, so a source file that gated a check on it - a from-scratch layout check that runs in a frame loop under test and must not ship - never ran the check. It is now the test API in every test bundle, for every file in it, and the build strips the gated code as before. The API import is added per file, only to files that reference the marker, so a bundle that never uses it pulls in nothing. Asked for by termdom.

## [0.2.26] - 2026-10-09

### Added
- **Worker entries.** A `src/<name>.worker.ts` is built to `dist/<name>.worker.js` and left out of `exports`. Code loaded by file path - `new Worker(new URL("./decode.worker.js", import.meta.url), {type: "module"})` - never goes through the exports map, so making it a public export was the only way to get it built and also wrong. The worker is always an entry, even when `exports` names only `"."` and everything else bundles into `index`; it is built as ESM only, since a module worker never loads the CJS file; and shared code is split between it and the modules that import it like any other entry. Asked for by termdom, whose image decoder runs on a worker.

### Fixed
- **Test shards no longer fill Bun's transpiler cache.** Bun keeps a compiled copy of every large file it runs, keyed by content and never evicted. A test bundle is a few megabytes and changes with any edit to the project, so every run after an edit left a whole new set behind - 35 GB and 18,000 entries in 8 days on one machine, and a full disk twice. 0.2.22 made bundles deterministic, which stopped the growth between edits; it could not stop the growth across them. Every shard now runs with `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`, whatever the shell has set, so nothing is cached: the bundles are throwaway and nothing reruns them.
- **`--concurrency` is honored.** The option was parsed and then dropped on the way into the runner, so every run used the default of one less than the CPU count, on every platform. A machine with 8 cores ran 7 shards at once no matter what was passed. Reported from a termdom run where 7 deno shards, each a few hundred megabytes, swapped an 8 GB machine.

## [0.2.25] - 2026-09-16

### Added
- **Deno is a test platform.** `libuild test -p deno` runs a suite under Deno, alongside bun, node and the browsers. Deno bridges `node:test` into its own runner, so the bundle and the `@b9g/libuild/test` backend are the node ones; `deno run` would register the tests and never run them, so the runner uses `deno test --allow-all`. Results are read from a JUnit report Deno writes beside the bundle, not from its summary line, which counts a `describe` as one test and its children as steps. Deno reports a `todo` test as skipped, so the test file counts what it registered as todo and the runner tells them apart; passed, failed, todo and skipped read the same on bun, node and deno.

### Fixed
- **Browser tests no longer fail when a string holds `<!--` and `<script`.** The runner pasted the test bundle straight into its page between script tags. esbuild escapes `</script` in strings but not `<!--` or `<script`, and that pair changes how the HTML parser finds the end of a script: the page's own closing tag stopped ending the script, so the bundle never ran and the run failed with "the bundle never evaluated (crashed at load?)", with nothing pointing at the cause. The bundle is now served as its own file and loaded with `<script src>`, so the HTML parser never reads the code. Reported from crank, whose HTML renderer tests hit it.
- **`test.skipIf`, `test.todoIf` and `test.if` work on node.** Bun has all three on `test`, `it` and `describe`; node's test module has none. A bun suite that used one crashed on node with `TypeError: test.skipIf is not a function`, which took down every test registered after that line and showed up only as a file-level failure. They are now added on node from `skip` and `todo`, the same way `concurrent` already was.
- **A bun test file is counted from bun's own summary.** The runner read the first line that looked like ` N pass` or ` N fail` anywhere in a file's output. A test that logged such a line, or ran bun itself and printed the result, was counted from that text instead: a passing file could report `0 passed, 1 failed`, and a failing one could report as passing. It now uses the last summary, which bun always prints at the end.
- **A string `exports` field, or conditions with no `"."` key, builds as the `"."` export.** `"exports": "./src/index.ts"` failed with `Export path '.' must point to a valid entrypoint`. `"exports": {"import": "./src/index.ts"}` built without error but wrote a dist manifest that mixed `"import"` with `"."` keys, which node refuses to load, so the published package could not be imported. Both forms now mean `"."`, as they do in node, and `--save` keeps a string that names a source file as written.

## [0.2.24] - 2026-09-05

### Fixed
- **`--save` keeps a root export that names a source file.** A manifest whose `"."` is `./src/index.ts` resolves the package's own name to source, so a checkout runs its examples and tests without a build. `--save` rewrote that export to `./dist/index.js`, and `"./package.json"` to `./dist/package.json`, which does not exist in a checkout at all - so saving undid the thing the source export is for. A manifest that names a source file now keeps its exports as written, and gets no top-level `types` pointing into dist, which is what TypeScript would otherwise fall back to. Packages that do not name a source file are unaffected.

## [0.2.23] - 2026-09-03

### Fixed
- **A `"."` export naming its source file ships as the built module.** A root manifest can point `"."` at `./src/index.ts`, so that node resolves the package's own name to the source and the repository runs its examples without a build. The dist manifest carried the `.ts` path through as `./index.ts`, which no consumer could load. The source path now lands as `./index.js`, beside the `require` and `types` conditions the build fills in.

## [0.2.22] - 2026-08-27

### Fixed
- **`--save` no longer writes a `module` field pointing at nothing.** A package with no main entry (several src entries, none named `index` or matching the package name - libuild's own shape since 0.2.20 stopped guessing one) had that absent entry interpolated into the root manifest as `"module": "./dist/undefined.js"`. Anything resolving through it - a bundler, `npm link` against the repo - then failed to find an entry. `main` had the same hole whenever a CJS format was on. The published manifest already guarded this; only the `--save` path did not.
- **Test bundles no longer poison bun's transpiler cache.** Every run wrote its generated entry into a fresh `mkdtemp` directory, and esbuild records each input's path as a comment - so a bundle whose code had not changed at all still differed by the six random characters of the temp directory name. Above bun's size threshold that cache is content-addressed with no eviction and no TTL, so an unchanged test file deposited a fresh ~1.7MB entry on every run, permanently, and `bun pm cache rm` does not reach it (that clears the install cache, a different directory). Bundling now runs with `absWorkingDir` set to the temp root, so recorded paths are relative and the output is byte-identical across runs - the cache hits instead of growing. Reported from a real 49G / 34,204-file cache.
- **Interrupted runs no longer leave their temp trees behind.** Cleanup lived only in a `finally`, which a signal does not run, so every Ctrl-C stranded a full bundle directory. `SIGINT`/`SIGTERM`/`SIGHUP` now remove it synchronously and re-raise, leaving the exit status conventional.

### Added
- **In-source tests.** A test block can live in the module it covers, the way Rust's `mod tests` does, sharing the module's closure so it can reach helpers and state that are never exported:

  ```ts
  if (import.meta.litest) {
    const {test, expect} = import.meta.litest;
    test("add", () => { expect(add(1, 2)).toBe(3); });
  }
  ```

  `import.meta.litest` **is** the test API - the same surface `@b9g/libuild/test` exports - so there is nothing to import, and therefore no import that can leak into the published package. `libuild test` injects it and discovers any file under `src/` carrying the guard; `libuild build` removes the block entirely, on the ESM, CJS and UMD paths alike. Ambient types via `"types": ["@b9g/libuild/litest.d.ts"]`.

  Two constraints worth knowing: write the guard as `if (import.meta.litest)`, since discovery matches exactly that (another expression is still stripped from the build, but never run); and files containing in-source tests are syntax-minified in `dist`, because removing the block requires constant folding. That folding is applied per file rather than to the whole build, so modules without in-source tests keep byte-identical output.

## [0.2.21] - 2026-08-18

### Fixed
- **Relative JSON imports bundle into dist.** They were externalized without relocation, so the published package carried a `../*.json` specifier pointing above its own root - builds and publishes succeeded, only installed consumers broke. esbuild's JSON loader now bundles them (import attributes included).
- **`--timeout` now also sets bun's per-test timeout.** bun's 5s per-test default was killing slow tests long before the per-file budget applied.

### Changed
- **No more `.libuild-test/` in your project.** Test bundles live in a per-run temp directory under the OS tmpdir, with your `node_modules` ancestry symlink-mirrored so dependency resolution (hoisted workspaces included) is unchanged. Also fixes litter after crashed runs and a collision between simultaneous runs.
- **Builds are faster:** TypeScript's lib and dependency declarations are parsed once per process instead of once per build.
- The publish-guard message now says "Use libuild to publish or stage the package" instead of naming one workflow.

### Added
- **First-publish hint:** publishing a never-published name prints the `npm trust ... --allow-stage-publish` command that enables staged releases from CI - both that grant and staging itself require the package to exist, so the first publish is the only moment to learn it.
- README documentation for `libuild test` (flags, timeout semantics, runtime notes incl. bun's no-nested-test limitation).

## [0.2.20] - 2026-08-18

### Removed
- **The `.` / `./libuild` root export is gone: libuild is a CLI, not a library.** `build()`/`publish()` were never a designed API - the root export existed because zero-config discovery promoted a top-level implementation file. The implementation now lives in `src/internal/` (with the other internals: esbuild recovery, snapshots, the test runners) and the package surface is exactly the `libuild` bin plus `@b9g/libuild/test`. Importing `@b9g/libuild` now fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- **Main-entry detection no longer guesses.** With nothing declared (no `exports["."]`, `main`, `module`, or `index` entry, multiple entries, no name match), the build now emits NO root export instead of alphabetically electing one - the old fallback would have silently made `.` point at `cli.js` here. Single-entry and name-matching packages are unaffected.

### Added
- **Concurrent tests with correct snapshot attribution, via AsyncContext.** Run-time current-test tracking is now an `AsyncContext.Variable` (`@b9g/async-context`, the TC39-shaped shim over `AsyncLocalStorage`) instead of a module global, so interleaved test bodies each see their own name: `toMatchSnapshot()` inside `test.concurrent` (bun) or options-form `test(name, {concurrency}, fn)` (node) files each snapshot under its own key - previously concurrent bodies would have silently misattributed each other's snapshots through the shared global, and `.concurrent` bodies weren't name-tracked or registration-counted at all. `test.concurrent` is also shimmed where the runtime lacks it (node backend, browser runner) as plain registration - sequential execution is a conforming implementation of concurrent semantics - so bun-authored concurrent suites run unchanged everywhere. Adds a `@b9g/async-context` dependency; `node:async_hooks` joins the browser-bundle stubs. `.each` is now implemented once by libuild for every runtime rather than delegated: rows register through the wrapped block, so each row gets its formatted name, a tracked body, and an accurate count identically on bun and node (delegating left rows sharing one snapshot bucket numbered in execution order - fine sequentially, order-dependent under concurrency). Sub-methods are wrapped recursively, so chains (`test.concurrent.each`, `test.skip.each`) survive and runtime-specific variants (`skipIf`, `todoIf`) get tracking for free.

  **Known limitation:** an `async` describe body suspends with its prefix pushed, so a sibling describe registering during that suspension inherits it. The prefix cannot be async-scoped: registering a `bun:test` test from inside an `AsyncLocalStorage` scope makes bun hang waiting for a `done` callback (verified on bun 1.3.14). Sync describe bodies - every real-world case - are unaffected.
- **`libuild stage`: staged publishing as its own command.** Builds and runs `npm stage publish` inside `dist/` - the version is uploaded to the registry in a not-installable state until a human runs `npm stage approve <stage-id>`, which always prompts for 2FA and therefore cannot be automated. A separate command rather than a `publish` flag: staging is a different operation, not a variant - the artifact does not go live. Shares publish's whitelist-validated flag parsing, `--access public` for scoped names, and `--save` semantics. Two preflights fail fast with clear errors before anything builds: staged publishing needs npm >= 11.15.0, and the package must already exist on the registry (a first release must be a normal `libuild publish`). The release workflow now runs `libuild stage --provenance`, so with a stage-only trusted publisher CI can never make a version live on its own.

### Changed
- **libuild's own suite is self-hosted: `npm test` runs it through `libuild test` on bun AND node.** "libuild works under node" is now a gate, not a claim - and the migration immediately caught four runner bugs consumers would have hit (below: `__dirname`, the require-shim collision, `NODE_TEST_CONTEXT` inheritance, and the missing concurrency knob). Raw `bun test` still works (`test:bun`): the suite imports the platform dispatcher, which picks bun's backend natively there.

### Added
- **`--concurrency <n>`: max test files running at once per platform** (default: CPU count - 1). A suite whose every test spawns its own processes (builds, servers) multiplies at full parallelism and starves itself - libuild's own suite runs at 4.

### Fixed
- **`__dirname` / `__filename` work in test files** - raw bun provides the CJS globals even in transpiled TS, so jest-heritage suites are full of them, and ESM bundles have neither. They join the per-file `import.meta` rewrite, pointing at each source file's real location.
- **The require-shim banner no longer collides with consumer imports of `createRequire`** - the banner now imports `node:module` under a private namespace, so a test file (or its imports) using `createRequire` itself bundles cleanly.
- **Spawned `node --test` shards no longer inherit `NODE_TEST_CONTEXT`** - when libuild test is itself invoked from inside a node:test run, the inherited marker made every child conclude it was recursing and exit 0 having run nothing ("skipping running files"); the completed-guard turned that into loud failures, but now it just works. The env var is stripped from shard environments.
- **`import.meta.url` / `.dirname` / `.filename` point at the source test file, not the bundle** (reported by the fold migration). Bundling collapsed every module's location to `.libuild-test/bundle-*.js`, silently breaking the fixtures-next-to-the-test pattern (`new URL("./fixtures/x.json", import.meta.url)`) with failures that read as bugs in the code under test. On node/bun bundles, esbuild's `define` now maps the three path-shaped members to per-file bindings injected (one line, no line-number shift) into each file that mentions `import.meta`. Browser bundles are unchanged - a page has no source filesystem. (`import.meta` used bare, or other properties, still see the bundle.)
- **A file that registers no tests counts as `0 passed`, not `1`** (fold's `tests/helpers.js`). node fabricates one passing test named with the file's path when a file registers nothing, and includes it in `# pass`; the synthetic entry is now recognized and excluded, so shared helpers swept up by the test glob report honestly.

### Changed
- **`typescript` peer range widened to `^5.0.0 || ^6.0.0`** - installs alongside TypeScript 6 no longer ERESOLVE.

## [0.2.19] - 2026-08-12

### Fixed
- **Browser timeout is stall-based, not an absolute deadline** (crank #375, firefox). `--timeout` means per-file on node/bun, but the browser runs the whole suite as one bundle - a single absolute deadline meant a 30-file suite (browser launch included) had to finish in one file's allowance, so large suites "timed out" at the default while making steady progress. Progress - the entry's ready flag, the runner starting, each completed test - now resets the clock; `timeout` ms with NO progress is a genuine hang. Crank's 602-test suite passes on firefox at the default timeout. (Measured while diagnosing: firefox's cost is ~8s of launch overhead, not bundle parsing - the 1.6MB bundle parses in under 600ms.)
- **Uncaught page errors are phase-aware; mid-run unhandled rejections no longer fail the run.** 0.2.17 failed the run on ANY `pageerror`, but browsers don't agree on what reaches it - firefox surfaces unhandled rejections there, chromium/webkit don't - so suites that deliberately float rejections to test error propagation (crank's async generators) failed on firefox only, with a message ("tests registered after this error never ran") their own registration counts disproved. Uncaught errors are now captured in the page, where phase is known synchronously: before the runner starts, registration was genuinely cut short - red; during the run (module bodies are complete by ESM guarantee), nothing was lost - a yellow warning. Identical behavior on all three browsers.
- **A bundle that throws during load fails in seconds, naming the error** - a module-body throw means the runner can never start, so the harness no longer waits out the full timeout in silence.
- **Browser runner: a failing test no longer skips its own `afterEach`** (#25). Cleanup hooks now run in all cases (each individually guarded, the test's own error kept as the reported failure), matching node:test/bun:test. Skipping cleanup on failure compounds: one real failure left a `console.error` stub installed and crank's webkit run reported 23 failures for 1 bug, burying the real assertion text.

## [0.2.18] - 2026-08-12

### Fixed
- **node backend: a throw during suite registration is a named failure instead of a dropped-green run** (#23). An exception in a `describe()` callback body (registration time, not inside a test) appears in node's TAP stream as a `not ok` suite entry - but node counts it under `# suites` rather than `# fail` and still exits 0, so the runner reported green while every test declared after the throw silently never registered. In one real migration (crank's eslint-plugin, PR bikeshaving/crank#376), nine such sites made a 126-test suite report "95 passed, 0 failed" on node. The TAP parser now processes each entry's full YAML block and counts suites with `failureType: 'testCodeFailure'` as failures, surfacing the actual thrown error; suites that are `not ok` merely because a child failed (`'subtestsFailed'`) are excluded, so ordinary failures aren't double-counted through their parents. Failing tests also now carry their real `error:` text in the summary instead of a generic label.

### Added
- **`test.each` / `it.each` / `describe.each` on the node backend** (#23). bun:test and jest have `.each`; node:test does not - and it's the single most likely API to bite a suite moving over from `bun test`, precisely because the resulting `TypeError` sat inside `describe()` callbacks where the bug above swallowed it. Each table row registers one ordinary test, so snapshot name-tracking and registration counting see plain calls; row names support the positional printf tokens (`%i`/`%s`/`%d`/`%f`/`%p`/`%j`/`%o`/`%#`/`%%`). Array tables only (template-literal tables throw with a clear message), attached only when the runtime lacks `.each`, so a future node:test implementation wins.

### Changed
- **libuild is ESM-only, stated as policy and enforced (#21).** Source entrypoints are ES modules; `.mjs`/`.cjs`/`.mts`/`.cts` entrypoints are not supported; CommonJS exists solely as the `main`-field fallback artifact the build emits. A package that explicitly declares `"type": "commonjs"` is now refused by **both** `libuild build` and `libuild test` (all platforms) with a one-line fix: set `"type": "module"`. Previously such packages half-worked - node/bun test runs passed incidentally while browser bundles died as an esbuild syntax error (esbuild classifies files in a commonjs-typed package as CJS from the package `type` even when they use `import` syntax, which puts the test dispatcher's required `await init_...()` inside a non-async wrapper). Partial support is still support, and worse, unreliable support; #21's namespace-plugin workaround was considered and rejected as quiet reinterpretation of an explicit declaration. Packages with **no** `type` field are unaffected: nothing was declared, and every tool involved classifies files by their own syntax.
- **Test bundles are plain `.js` again; the bundle directory declares itself ESM.** 0.2.17's `.mjs` bundle extension is replaced by a `{"type": "module"}` package.json written into `.libuild-test/` - one statement of the policy instead of per-file extension encoding. Bundles still load as ESM under node in consumers without a `type` of their own, and the generated entry is classified ESM by esbuild for the same reason.
- **Build errors exit with a one-line message instead of an unhandled-rejection stack dump.**

## [0.2.17] - 2026-08-12

### Fixed
- **Browser test bundles no longer break from live `bun:test`/`node:test` imports.** `@b9g/libuild/test`'s never-run node/bun branches were marked `external` in browser bundles, surviving as live dynamic imports. That forced esbuild to give the dispatcher a lazy async wrapper, and — depending on the esbuild version's wrapper choice — the resulting `await init_test()` could land inside a non-async wrapper, making the entire bundle a syntax error before a single test ran (every browser run then died on Playwright's 30s timeout). Those specifiers now resolve inside the bundle to stubs whose module bodies throw: they link cleanly, the dispatcher stays plain ESM with its top-level await at genuine top level, and a browser-dead code path that ever actually evaluates one fails loudly.
- **Browser runner no longer starts before all tests register** (crank PR #375). The dispatcher's top-level await makes it an async module, so every importing test file's body is deferred past the runner's old `queueMicrotask` start — it ran with zero tests registered and reported a green empty run. Scheduler-based starts (a `setTimeout` included) all lose some race with top-level await, so the generated entry now sets a ready flag as its **last statement** — ESM guarantees that runs only after every imported test file, including TLA continuations spanning any number of macrotasks, has fully evaluated — and the runner waits on that flag. The runner also sweeps for tests registered during or just after the run instead of iterating a fixed snapshot.
- **Uncaught page errors fail the browser run, even when tests passed around them.** In a single browser bundle, one file throwing during load aborts every later file's registrations while earlier tests still run — previously that was `N passed, 0 failed`, exit 0, with the real cause visible only as a log line. Page errors are now part of the result, and a bundle that breaks before the runner starts is reported as a platform failure carrying those errors (instead of an uncaught Playwright timeout crashing the CLI and leaking the browser process).
- **A browser run that registers zero tests is a hard failure, not a green exit 0** (crank PR #375). Discovered-files-but-nothing-registered would merge as "suite silently disabled, CI green". A genuinely empty run (no files found) still exits 0, and all-skipped files count as skipped, not as zero.
- **The browser runner now has `test.skip`/`test.todo`/`describe.skip`.** They were missing entirely, so a file shared with node/bun that used them died with a `TypeError` mid-load — killing every registration after it in the bundle. They register nothing and tally into the run's skipped count.
- **`libuild test test/` discovers files without the `.test.` infix.** A single directory argument becomes the discovery root, and the `**/test/**` default glob evaluated from *inside* a directory named `test` demands a nested `test/test/` — so files that only matched by living under a test directory (crank's `test/dom.tsx`) stopped matching the moment you pointed at that directory. When the root itself is named `test`/`tests`/`__tests__`, everything under it now counts, same as the parent-rooted glob always claimed.
- **Browser stubs are scoped to libuild's own imports.** `expect` and `pretty-format` were stubbed for the whole bundle graph, so a consumer's browser test importing them for itself got a libuild-branded throw instead of the real package. Only libuild's internal imports are stubbed now (matched by the package's resolved realpath, so linked installs behave); node builtins and `bun:test`/`node:test` stay stubbed globally — they can never meaningfully resolve in a browser bundle, and the deferred throw is what keeps consumers' runtime-guarded `await import("fs")` patterns building.
- **`--platform node` works in packages without `"type": "module"`.** Test bundles for node/bun are now written as `.mjs`, so node's format detection no longer falls back to the consumer's package `type` and refuse the ESM bundle ("Cannot use import statement outside a module").
- **A dead esbuild service no longer cascades into every remaining build.** esbuild keeps one long-lived service child per process and never respawns it: if that child dies (OOM, reaped under load), every later `build()` fails forever — in libuild's own suite, one such death turned a green run into 139 failures. All builds now go through a wrapper that recovers by calling `esbuild.stop()` (dropping the dead handle so the retry spawns a fresh service) and retrying once. Recovery is **single-flight** via a service-generation counter: the runner races many concurrent builds, and if each failing caller ran its own `stop()`, the second would kill the fresh service the first retry just spawned — and esbuild strands (never settles) requests in flight on a stopped service, so that would hang the run forever. Both death spellings are matched: builds started after the death get "The service is no longer running", builds in flight when it died get "The service was stopped". Ordinary build errors are not retried.

### Added
- **Timeout failures report "x of y": how many tests finished out of how many the file registered.** `@b9g/libuild/test` counts registrations as they happen (in the same proxy that tracks names for snapshots) and emits the total on stdout, where the runner parses it back out and strips it from displayed output. A timed-out file now reports `40 of 47 test(s) finished` instead of a bare `40`. The count covers `test`/`it` plus `.only`/`.skip`/`.todo`/`.failing` and `.each` (one per table row), matching what the runtimes report (bun's skip/todo summary lines are now parsed into the numerator too); if an unwrapped registration path ever makes the denominator inconsistent, it is suppressed rather than shown wrong. The marker is parsed and stripped only as a full line, so a test's own output mentioning it can neither hijack the count nor vanish from failure dumps. Files that don't import `@b9g/libuild/test` keep the numerator-only message, and a shard that finishes cleanly right at the timeout buzzer is not misreported as timed out.

## [0.2.16] - 2026-08-11

### Fixed
- **A test file that exceeds the timeout is now a failure instead of quietly vanishing from a green run** (#18). When a file blew the per-file budget, `libuild test` stayed green and the file's remaining tests simply didn't appear in the totals — nothing failed, nothing named the file, and the only way to notice was knowing what the count should have been. The cause: the timeout was enforced by `spawn`'s own `timeout` option and then *reconstructed* afterwards from the exit status. That reconstruction is impossible for node, which traps the resulting `SIGTERM` and exits `(code 1, signal null)` after printing valid TAP for the tests it did finish — indistinguishable by exit status from an ordinary failing run, so the check (which looked only at "did we see test lines" and "was there a signal") read it as a clean partial pass. libuild now enforces the timeout itself, so "we killed this for running too long" is a fact it records rather than infers, and escalates to `SIGKILL` after a grace period so a runner that traps `SIGTERM` can't hang the suite. A timed-out shard is reported red, names the file, and states how many of its tests finished before the timeout. The exit-status check also no longer trusts a completed-looking run that exited non-zero while reporting no failing test — that means tests went missing somewhere invisible (an unhandled rejection, a runner-level error), which is red, not green.

### Added
- **`libuild test` accepts test files and globs, not just a directory** (#19). The smallest runnable unit used to be "every test file under the directory", so iterating on one file meant paying the full-suite cost, or dropping to `bun test path/to/file.test.ts` — which runs under bun's harness instead of libuild's, silently skipping the node platform, and doesn't apply libuild's loader. Now `libuild test path/to/file.test.ts` (one file, several files, or a quoted glob like `'test/**/*-snapshot.test.ts'`) runs exactly that selection under the same loader, setup file, and platforms as the directory form. A single directory argument keeps its original meaning. `--filter <patterns...>` does the same by glob. The setup file (`test-setup.test.*`) is always discovered with the full default globs rather than the selection patterns, so narrowing what you run never silently drops your preload. A selection that matches nothing exits non-zero rather than reporting a green empty run, and a mistyped path is a clear error instead of a silent no-op.

## [0.2.15] - 2026-08-06 — SKIPPED (Claude error)

Never published: Claude bumped straight to `0.2.16` without checking that `0.2.15` had shipped. npm goes `0.2.14` → `0.2.16`; the change below shipped in **0.2.16**.

### Added
- **Colored test output.** `libuild test` now colors its per-file lines and the results summary (green pass, red fail, yellow todo, dim skipped), and — because each test file runs in its own child process whose output libuild captures over a pipe — it forwards `FORCE_COLOR` to those children so their own failure detail (e.g. bun's assertion diffs) stays colored too. Zero-config and no flag: color is on when stdout is a TTY and off when piped or redirected, honoring the standard `NO_COLOR` (force off) and `FORCE_COLOR` (force on) environment variables. Child summaries are ANSI-stripped before the pass/fail counts are parsed, so forced color never corrupts the tallies. (An earlier build emitted summary color codes unconditionally, even when piped; that's now gated on the same detection.)

## [0.2.14] - 2026-08-05

### Fixed
- **Snapshot test wrapper no longer depends on the runner's object shape (fixes bun `test.todo`/`.skip`/`.only`/`.each`).** The wrapper that tracks test names for snapshot keys used to enumerate and copy each block's sub-methods, which coupled it to how each runtime exposes them and broke twice on bun: 0.2.12's own-property copy missed bun's prototype-based sub-methods (so `test.todo` threw and aborted the file), and 0.2.13's prototype-walk then read bun's `describe.failing`, a getter that throws for `describe`, crashing at module import. The wrapper is now a `Proxy` that forwards access lazily, so prototype-vs-own, throwing getters, and future sub-methods all behave as the native block with nothing read at import. bun's sub-methods are additionally *branded* (getters on `ScopeFunctions.prototype` that require `this instanceof ScopeFunctions` both when read and when called), so the proxy resolves each getter against the real target and binds the result to it; node's plain data properties are unaffected. Only two things are intercepted: calling a block (to name-track its body) and reading `.only` (whose body also runs). Verified end-to-end against a real consumer suite on both runtimes (bun and node) without the workaround.

## [0.2.13] - 2026-08-05

### Fixed
- **Snapshot test wrapper no longer drops `test.todo`/`.skip`/`.only`/`.each` on bun.** 0.2.12's `toMatchSnapshot` wraps `describe`/`test`/`it` to track the current test name, copying their sub-methods with `Object.getOwnPropertyNames`. bun exposes those sub-methods on the **prototype**, not as own properties, so the copy found only `length`/`name` and dropped them all — every bun test file calling `test.todo(...)` (etc.) then threw `undefined is not a function` and aborted the rest of that file, silently reducing the bun test count. (node exposes them as own properties, so node was unaffected.) The wrapper now walks the prototype chain, covering both runtimes.

## [0.2.12] - 2026-08-01

Everything since 0.2.11 (the last published release). Interim `0.2.12` and `0.2.13` were committed during development but never published, so their changes ship here under a single version rather than leaving npm with a gap.

### Added
- **Portable `toMatchSnapshot` across bun and node.** `@b9g/libuild/test` now installs one snapshot matcher that overrides each runtime's native/absent support, so `expect(value).toMatchSnapshot()` writes and verifies the **same** `.snap` files on both platforms — previously it passed on bun (its native matcher) and threw on node (`toMatchSnapshot is not a function`). Snapshots live in `__snapshots__/<file>.snap` next to the source test, in a jest-compatible format written and parsed without `eval`. Strings are stored verbatim (the rendered-output case); other values serialize via `pretty-format`. Keys are the jest-style `<describe > test> <n>`, tracked by wrapping `describe`/`test`/`it`. Update stale snapshots with `libuild test -u` (`--update-snapshots`). The exported `expect` type now includes `toMatchSnapshot`, so it typechecks. Browsers have no filesystem, so their `toMatchSnapshot` throws a clear "not supported on the browser platform" error (bun/node parity covers the use case). Adds a `pretty-format` dependency.

### Changed (BREAKING)
- **One public test entrypoint: `@b9g/libuild/test`.** The platform shims `@b9g/libuild/test-bun`, `/test-node`, and `/test-browser` (and their `.js` aliases) are removed. `test-bun`/`test-node` were trivial wrappers over `bun:test` and `node:test`+`expect`; they're collapsed into the single dispatcher, and the browser runner is now an internal chunk (`_test-browser`). `@b9g/libuild/test` detects the runtime (`typeof Bun` / `typeof process` — a real browser has no `process`, which distinguishes it from node+jsdom) and loads the right backend directly, so bun/node use their own builtins rather than a libuild module. Consumers import from `@b9g/libuild/test` exactly as before — only the internal sub-paths are gone.
- **The test runner is now internal — `@b9g/libuild/test-runner` is no longer a public export.** It exposed the runner machinery plus a pile of helpers only meant for libuild's own unit tests (`bundleTests`, `collectTests`, `parseTapOutput`, etc.) and a dead `detectPlatforms()`. Every public export is a liability; the runner was never a deliberate consumer contract. The public test surface remains `@b9g/libuild/test` (the `describe`/`test`/`expect` API). `detectPlatforms()` is removed.

### Fixed
- **Setup file now recognized for the `.spec.` convention, not just `.test.`.** Test discovery accepts both `*.test.*` and `*.spec.*`, but setup recognition only matched `test-setup.test.*` — so a `.spec.`-convention project's `test-setup.spec.ts` was silently run as an ordinary (test-less) shard and set up nothing for the other files. Both `test-setup.test.*` and `test-setup.spec.*` are now recognized.
- **Browser test bundles now build.** The browser target was `es2020`, which can't emit the top-level `await` the `@b9g/libuild/test` dispatcher now uses to select its backend — so `-p chromium/firefox/webkit` failed to bundle. Bumped to `es2022`, which every Playwright-driven browser supports.

### Removed
- **`libuild test --watch`** — the flag was wired up but never did anything (a no-op). Removed rather than left advertising behavior it doesn't have.

### Notes
- `--timeout` is **per file** (each file runs in its own process as of 0.2.10), not a whole-suite budget. Browser, which still runs a combined bundle, applies it per run.

## [0.2.11] - 2026-07-28

### Changed (BREAKING)
- **Test setup file renamed to `test-setup.test.{ts,tsx,js,jsx}`, discovered anywhere your tests are.** The `test/test-setup.*` convention from 0.2.7 was inconsistent: test files are discovered by glob (`*.test.*` co-located anywhere, or under `test/`), but the setup file was pinned to a hardcoded `test/` location — so a project that co-locates tests in `src/` had nowhere to put one. The setup file now carries the `.test.` infix, so it's a `*.test.*` match found by the **same** discovery as every other test file — wherever your tests live — then recognized by name, excluded from the run, and imported first. One discovery mechanism, not two. More than one `test-setup.test.*` is now an error (one global setup is the model). **Migration:** rename `test/test-setup.ts` → `test/test-setup.test.ts` (or place it beside your tests anywhere).

## [0.2.10] - 2026-07-28

### Changed
- **`libuild test` runs each test file in its own process (per-file isolation, now the default).** Previously every file was bundled into one process per platform. For runtimes that don't return native/off-heap memory to the OS mid-process (bun/JSC), a large jsdom-backed suite grew until it thrashed and never finished; node (V8) reclaimed and passed the same bundle. Each file now bundles and runs in its own process (reusing the setup-file injection and externalization), so native memory is freed between files; independent files run in parallel bounded to ~`cpus-1`. Results aggregate across files into the per-platform summary, and per-file lines report as each finishes. No flag — this is just how the runner works. Browser keeps its single-page Playwright execution. Resolves [#16](https://github.com/bikeshaving/libuild/issues/16).

## [0.2.9] - 2026-07-28

### Fixed
- **A killed or crashed test child was reported as a green pass** - `runNodeTests`/`runBunTests` ignored the child's exit code and signal, and the parsers returned `0 passed, 0 failed` when a run was killed (spawn timeout / OOM) or crashed before printing a summary — which `printResults` then treated as success (exit 0). A run in which zero tests completed could report green. The runners now require a parsed result summary AND no kill signal to count as success; a killed/incomplete child is a failure naming the reason. Groundwork for per-file process isolation ([#16](https://github.com/bikeshaving/libuild/issues/16)), where a killed shard must count as a failure.

## [0.2.8] - 2026-07-28

### Fixed
- **`libuild test` reported node `test.todo`/skipped tests as failures** - `parseTapOutput` counted every TAP `not ok` line as a failure, ignoring the trailing directive. Node emits `test.todo` as `not ok N - name # TODO` and skipped tests as `# SKIP`, so a run node itself reports as green (`# fail 0`) printed a false red (e.g. "466 passed, 26 failed" for a suite with 25 todo + 1 skip). The parser now honors `# TODO`/`# SKIP` directives (ignoring an escaped `\#` inside a test name), prefers node's authoritative `# pass`/`# fail`/`# todo`/`# skipped` summary lines for the counts, and lists only genuine failures. Todo/skip counts are surfaced in the summary and no longer stream as `✗`. Bun's path was already correct. Fixes [#15](https://github.com/bikeshaving/libuild/issues/15).

## [0.2.7] - 2026-07-28

### Added
- **Test setup/preload file** - If `test/test-setup.{ts,tsx,js,jsx}` exists, it is imported once at the top of the generated test entry, before any test files, on every platform (bun, node, browsers). Use it to register global `beforeEach`/`afterEach` hooks, install polyfills, or do environment setup that must run ahead of the suite. There is no config or flag - it's a single conventional file, discovered like the tests themselves and excluded from the run so it isn't executed as a test. Platform-specific behavior lives inside the one file via runtime detection (e.g. `if (typeof Bun !== "undefined") { ... }`), since all tests share a single bundle per platform. Resolves [#13](https://github.com/bikeshaving/libuild/issues/13).

## [0.2.6] - 2026-07-28

### Fixed
- **`libuild test` bundled all dependencies for node/bun, breaking bundle-hostile packages** - The test runner inlined every `node_modules` dependency into the test bundle. For the `node` and `bun` platforms this both broke un-bundleable deps (jsdom spawns a worker thread from `xhr-sync-worker.js` via `require.resolve`, which no longer resolves once inlined) and was unnecessary, since those runtimes resolve deps from `node_modules` directly. Node/bun bundles now externalize `node_modules` (`packages: "external"`, matching the library build); only the browser platform still bundles, since it has no `node_modules` at runtime. Fixes [#12](https://github.com/bikeshaving/libuild/issues/12).

### Changed
- **Test bundles for node/bun now use the runtime's module interop, not esbuild's.** Because deps are external, Node's stricter ESM/CJS interop applies in test code just as it does for consumers of the built package - so a default-only CJS export must be imported as a default (`import Terminal from "@xterm/headless"`), not via named imports. This surfaces interop mismatches in tests instead of hiding them behind esbuild's looser bundled interop. A corollary: a test that imports the package under test *by its own name* now resolves it from `node_modules` at runtime, so the package must be built/linked (previously it could be pulled from source by the bundler).

## [0.2.5] - 2026-07-26

### Fixed
- **Relocated subdirectory declarations excluded from the published package** - When the author kept a `files` field, the generated dist whitelist only matched flat output (`*.d.ts` etc.), so declaration trees relocated from src/ subdirectories (`dist/internal/*.d.ts`) were silently excluded by `npm pack` while `index.d.ts` still imported them - consumers got a package whose types failed to resolve. Each dist subdirectory holding relocated declarations is now whitelisted. Fixes [#11](https://github.com/bikeshaving/libuild/issues/11).

## [0.2.4] - 2026-07-25

### Fixed
- **`--save` silently dropped author-added export conditions from root package.json** - The root write-back only handled one level of string values when rewriting exports to `./dist/` paths, so a nested condition object (e.g. a hand-authored `browser: { types, import, require }`) was discarded without warning. The rewrite now recurses through nested conditions (and fallback arrays), preserving custom conditions and their order across the `--save` round-trip.

## [0.2.3] - 2026-07-25

### Fixed
- **User-authored export condition order not preserved** - Condition order is spec-significant (Node and bundlers match conditions top to bottom, first wins), but the exports generator reordered merged export objects: a custom condition the author placed before `import`/`require` (e.g. `browser`) came out after `import`, making it dead code for ESM bundlers. Expanding/filling an existing export now preserves the author's relative order; fabricated conditions slot in around it (`types` first, `default` kept last).

## [0.2.2] - 2026-07-25

### Fixed
- **UMD bundle broken in both browser and require modes** - The UMD wrapper enclosed esbuild's CJS output without neutralizing its internal `module.exports =` assignment or capturing a return value. In a browser `<script>` the bare `module.exports` threw `ReferenceError: module is not defined` before the global was ever assigned; under `require()` the factory wrote to the real module then returned `undefined`, which the wrapper assigned back over the exports. The factory now gets its own CommonJS shim (`var module = { exports: {} }`) and returns `module.exports`, so AMD, CJS, and browser-global modes all work.

## [0.2.1] - 2026-07-25

### Fixed
- **Broken types path for typeless export subpaths** - An exports entry with no types and no matching entry (e.g. a UMD-only subpath like `"./umd": {"require": "./dist/umd.js"}`) came out of the build as `{"types": "./undefined.d.ts", ...}`, pointing at a nonexistent file. Fabricated `types` conditions are now only emitted when the corresponding `.d.ts` actually exists, and exports with no entry to fill from pass through untouched.

## [0.2.0] - 2026-07-17

### Changed (BREAKING)
- **Flat output layout** - Modules now publish at the package root (`<pkg>/index.js`) instead of nested under `src/` (`<pkg>/src/index.js`). Direct CDN file URLs (jsDelivr, unpkg) serve literal paths and do not consult the exports map, so the old layout 404'd copy-paste URLs like `cdn.jsdelivr.net/npm/<pkg>/index.js`. Executables stay under `bin/`, code-splitting chunks move to `_chunks/` (was `src/_chunks/`). Fixes [#9](https://github.com/bikeshaving/libuild/issues/9).
- **Old `src/` paths break on republish** - This is a clean break: no compatibility layer ships. Literal deep URLs into previously published packages (`cdn.jsdelivr.net/npm/<pkg>/src/index.js`) 404 once the package republishes with 0.2.0. Node consumers are unaffected: exports-map keys never contained `src/`, and bare specifiers resolve through the regenerated map.
- **`--save` paths** - Root package.json now points at `./dist/<entry>.*` (was `./dist/src/<entry>.*`). Old saved paths are migrated automatically on the next `--save` run.
- **Node 20 floor** - Build target raised from `node18` to `node20` (Node 18 is EOL since April 2025), and libuild itself now requires Node >=20.10.0. Emitted output may use syntax unsupported by Node 18.

### Added
- **`.tsx` entry points** - Top-level `.tsx` files in `src/` are now discovered as entry points. esbuild and the declaration generator honor the project's tsconfig `jsx`/`jsxImportSource` settings (or `/** @jsx */` pragmas); declarations fall back to `jsx: preserve`. Fixes [#6](https://github.com/bikeshaving/libuild/issues/6).

### Fixed
- **UMD build corrupted sibling entries** - The UMD wrapper was applied to every `.js` file in the output directory, silently wrapping (and breaking) other entry modules in packages with a `src/umd.ts`. It now wraps only the UMD output file.
- **`--save` bin pointed at stale nested paths** - Saved bin paths are normalized to the flat artifact locations.
- **`--save` dropped the `import` condition from the `.` export** - A types-only `"."` export passed through without its `import` (and `require`) conditions, breaking bundler resolution of symlinked packages. Missing conditions are now filled in from the main entry. Fixes [#7](https://github.com/bikeshaving/libuild/issues/7).
- **npm flag filtering restored on `libuild publish`** - The flag whitelist from the original security hardening was silently dropped in the commander CLI rewrite; unknown or unsafe npm flags are again warned about and stripped instead of being forwarded (or hard-crashing the publish).

### Maintenance
- **esbuild `^0.19` → `^0.28`**, commander 15, dependency patch bumps.
- Removed dead code paths (unreachable `src/bin` entry flavor, unused parameters).

## [0.1.25] - 2026-07-14

### Fixed
- **CJS build bundled npm dependencies inline** - The CJS build was missing `packages: "external"`, so it bundled every bare-specifier import — including `peerDependencies` — into the `.cjs` output, while the ESM build correctly externalized them. Consumers of the CJS entry got a second copy of each peer package, and builds failed with `Could not resolve` in CI when a peer's `dist/` wasn't present. Fixes [#8](https://github.com/bikeshaving/libuild/issues/8).

## [0.1.24] - 2026-02-21

### Fixed
- **Bin exports not rewritten for dist** - `fixExportsForDist` now handles `./dist/bin/` → `./bin/` paths, matching the existing `./dist/src/` → `./src/` behavior. Previously, packages with bin exports would publish with broken import paths in the exports map.

## [0.1.23] - 2026-02-20

### Added
- **Cross-platform test runner** - Test runner with Bun, Node, and browser support (#3)

## [0.1.22] - 2025-12-22

### Fixed
- **Bin imports from src polluting source tree** - Fixed .d.ts files being emitted to source directories when bin entries import from `../src/`. This caused lint failures and polluted the src/ folder. Fixes [#2](https://github.com/bikeshaving/libuild/issues/2).

## [0.1.21] - 2025-12-22

### Fixed
- **Internal module .d.ts generation** - Fixed issue where .d.ts files were not generated for internal modules (e.g., `src/impl/utils.ts`), causing broken import paths in published packages. TypeScript now follows imports to generate declarations for all modules, not just entry points.
- **Module augmentation in .d.ts** - Fixed `declare module` blocks (module augmentation) not appearing in published type definitions. This resolves [#1](https://github.com/bikeshaving/libuild/issues/1).
- **Symlink path consistency** - Fixed path mismatches on macOS where `/tmp` symlinks to `/private/tmp`, which could cause .d.ts files to be emitted to wrong locations.

### Changed
- **Chunk files location** - ESM code splitting chunks are now placed in `dist/src/_chunks/` instead of the dist root, keeping the package structure cleaner.

## [0.1.20] - 2025-12-08

### Fixed
- **Ambient .d.ts export validation** - Fixed validation error when using `--save` with ambient .d.ts files. The build now correctly handles both `./src/` and `./dist/src/` paths for ambient declarations in exports.

## [0.1.19] - 2025-12-08

### Added
- **Ambient .d.ts exports** - Ambient TypeScript declaration files (*.d.ts) in src/ are now automatically added to the exports map, making them discoverable and importable by consumers.
- **Triple-slash references for ambient types** - Generated .d.ts files now include triple-slash reference directives to ambient .d.ts files, ensuring TypeScript can find ambient type declarations.

### Fixed
- **Hard fail on invalid workspace package.json** - Invalid JSON in workspace dependencies now causes build to fail immediately with clear error instead of silently continuing with a warning.

## [0.1.18] - 2025-12-02

### Changed
- **BREAKING: Scripts not copied to dist** - Scripts field is no longer copied to dist/package.json as they don't work correctly in the dist context (can't reference other scripts that were filtered out). This fixes the issue where prepublishOnly guards would block `libuild publish`. Users who need install scripts (postinstall, etc.) can manually add them to dist/package.json if needed.
- **prepublishOnly guards for root** - Root package.json gets `prepublishOnly` guard (via `--save`) to prevent accidental publishing from root directory.
- **Copy private field** - The `private` field is now properly copied from root to dist/, enabling actual private packages to work with libuild while npm prevents their publication.

## [0.1.17] - 2025-11-25

### Added
- **Ambient .d.ts file copying** - Hand-written ambient TypeScript declaration files (e.g., global.d.ts with `declare module` statements) are now automatically copied from src/ to dist/src/ during build. These files are automatically discovered by TypeScript when the package is consumed, providing global type declarations for module augmentation.

### Fixed
- **Non-deterministic export field ordering** - Fixed issue where package.json exports fields (types/import/require) would reorder non-deterministically across rebuilds with --save flag, causing unnecessary git diffs. All builds now consistently use types-first ordering.

## [0.1.16] - 2025-01-14

### Added
- **Code splitting for dynamic imports** - ESM builds now use ESBuild's `splitting: true` to create separate chunk files for dynamically imported modules, enabling lazy loading and reducing initial bundle size
- **Smart entry point detection** - Packages with only "." or bin exports build only index.ts as entry point, allowing subdirectory files to be chunked when dynamically imported
- **Code splitting warning** - Warns when dual-format builds have chunks, informing users that CommonJS builds cannot benefit from code splitting (CJS bundles dynamic imports inline)

### Fixed
- **Export validation** - Invalid export paths that don't point to src/ files are now properly validated and rejected with clear error messages

## [0.1.15] - 2025-01-14

### Fixed
- **Support bin-only packages** - Packages with only bin/ executables and no src/ library code no longer crash. Main/module/types fields and "." export are now correctly omitted for bin-only packages, while bin exports are properly generated.

## [0.1.14] - 2025-01-14

### Fixed
- **Eliminate stderr noise from dual-purpose shebang** - Changed from `//bin/true` to standard polyglot pattern `':' //;` to prevent shell from attempting to execute non-existent path, eliminating "No such file or directory" errors while maintaining dual runtime detection

## [0.1.13] - 2025-01-14

### Fixed
- **Dual runtime shebang for src/ executables** - src/ files referenced in package.json bin field now correctly receive dual runtime shebang support (previously only bin/ directory files were processed)
- All executable files now have consistent dual runtime behavior regardless of directory location

## [0.1.12] - 2025-01-14

### Added
- **Dual runtime support** for bin entries with intelligent bun/node detection based on package manager context
- **Top-level await (TLA) support** with graceful CJS fallback - automatically disables CJS generation when TLA is detected
- **bin/ directory support** for executable entrypoints alongside src/ entries
- Respect `engines.bun` field for runtime preferences in dual runtime detection
- Automatic shebang replacement with shell script wrapper for maximum compatibility

### Changed
- **Single-batch ESM build** - combined src/ and bin/ builds for better performance
- **Smart externalization** - entry points are externalized, nested files are bundled to prevent code duplication
- TypeScript declarations now conditional on tsc availability (no failures in environments without TypeScript)

### Fixed
- Fix TypeScript declaration generation for bin entries
- Fix CLI argument parsing for directory paths with npm flags
- Fix externalization to only apply to entry points, not nested utility files

## [0.1.11] - 2025-11-02

### Fixed
- **CRITICAL**: Workspace dependencies (workspace:*) are now properly resolved to actual version numbers during build
- Validation warnings for valid libuild output paths (dist/src/ files that libuild creates)

## [0.1.10] - 2025-10-29

### Added
- Automatic cleanup of invalid bin/exports paths when using --save flag
- Clear messaging that libuild is zero-config with NO libuild.config.js file

### Fixed
- --save now validates and removes bin/exports entries pointing to non-existent files
- Package.json fields are regenerated based on actual built files during --save
- Validation logic is now context-aware of --save flag to prevent warnings about configuration that libuild itself creates
- CLI argument parsing to prevent npm flags from being incorrectly treated as directory arguments

## [0.1.9] - 2025-10-29

### Fixed
- Preserve import attributes (`with { type: "json" }`) in externalized JSON imports to prevent Node.js runtime errors
- Upgrade Node.js target to 18+ and engines requirement to >=18.20.0 for import attributes support

## [0.1.8] - 2025-10-29

### Added
- Directory argument support for CLI commands - can now run `libuild build /path/to/project`

### Fixed  
- Eliminated unnecessary CommonJS helpers (`__commonJS`, `__require`) in ESM output by externalizing JSON imports
- Simplified externalization strategy using `packages: "external"` for cleaner Node.js CLI builds

## [0.1.7] - 2025-10-28

### Added
- Auto-ignore patterns for common test file conventions
  - Automatically ignores `*.test.*` files (Jest/Vitest standard)
  - Automatically ignores `*.spec.*` files (Jasmine/Angular standard)
  - Automatically ignores `__tests__/` directories (Facebook/React standard)
  - Automatically ignores `test/` directories (simple test directory standard)
