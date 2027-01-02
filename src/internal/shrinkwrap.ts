/**
 * npm-shrinkwrap.json for an application: the dependency tree the lockfile
 * tested, pinned for everyone who installs the package from npm.
 *
 * A published package's lockfile is not installed with it, so without a
 * shrinkwrap each install resolves the dependency ranges afresh, and the
 * provenance of the package covers none of what it pulls in. npm honors
 * npm-shrinkwrap.json in an installed package, and advises it for
 * applications, not libraries: a library's shrinkwrap would stop its
 * consumers from sharing its dependencies. So libuild writes one only for a
 * package with a bin and nothing to import (see isApplication).
 */
import * as FS from "fs/promises";
import * as Path from "path";

const REGISTRY = "https://registry.npmjs.org/";

type Deps = Record<string, string>;

interface PackageJSONLike {
  name?: string;
  version?: string;
  bin?: string | Record<string, string>;
  exports?: unknown;
  main?: string;
  module?: string;
  dependencies?: Deps;
  optionalDependencies?: Deps;
  peerDependencies?: Deps;
  peerDependenciesMeta?: Record<string, {optional?: boolean}>;
  engines?: Record<string, string>;
  license?: string;
}

/** A package as a lockfile records it. */
interface Locked {
  name: string;
  version: string;
  resolved: string;
  integrity?: string;
  dependencies: Deps;
  optionalDependencies: Deps;
  peerDependencies: Deps;
  optionalPeers: Set<string>;
  bin?: Record<string, string>;
  os?: string[];
  cpu?: string[];
  engines?: Record<string, string>;
  license?: string;
}

/**
 * Whether the built package is an application: it has a bin, and every
 * export is its package.json or a declaration file, so nothing imports it.
 */
export function isApplication(pkg: PackageJSONLike): boolean {
  if (!pkg.bin || (typeof pkg.bin === "object" && Object.keys(pkg.bin).length === 0)) return false;
  if (pkg.main || pkg.module) return false;
  const targets: string[] = [];
  const collect = (value: unknown, key?: string) => {
    if (key !== undefined) targets.push(key);
    if (typeof value === "string") targets.push(value);
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) collect(v, k.startsWith(".") ? k : undefined);
  };
  collect(pkg.exports);
  return targets.every((target) => /(^|\/)package\.json$/.test(target) || target.endsWith(".d.ts") || target === ".");
}

/** JSON with trailing commas, as bun.lock is written, parsed. */
export function parseJSONC(text: string): any {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      out += text.slice(i, end + 1);
      i = end;
    } else if (char === ",") {
      let next = i + 1;
      while (/\s/.test(text[next] ?? "")) next++;
      if (text[next] !== "}" && text[next] !== "]") out += char;
    } else {
      out += char;
    }
  }
  return JSON.parse(out);
}

/** A lockfile key ("a/@b/c/d", or npm's node_modules path) as the names of its nesting. */
function keyNames(key: string): string[] {
  const parts = key.replace(/^node_modules\//, "").split(/\/node_modules\/|\//);
  const names: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    names.push(parts[i].startsWith("@") ? `${parts[i]}/${parts[++i]}` : parts[i]);
  }
  return names;
}

const baseName = (name: string) => name.slice(name.lastIndexOf("/") + 1);

function binObject(name: string, bin: unknown): Record<string, string> | undefined {
  if (typeof bin === "string") return {[baseName(name)]: bin};
  if (bin && typeof bin === "object" && Object.keys(bin).length > 0) return bin as Record<string, string>;
  return undefined;
}

const list = (value: unknown): string[] | undefined =>
  typeof value === "string" ? (value === "none" ? undefined : [value]) : Array.isArray(value) ? value : undefined;

/** bun.lock's packages, keyed by nesting ("a", "a/b"), and the workspace's dependencies. */
function fromBunLock(text: string, workspace: string): {packages: Map<string, Locked>; start: string[]} {
  const lock = parseJSONC(text);
  const packages = new Map<string, Locked>();
  for (const [key, entry] of Object.entries<any[]>(lock.packages ?? {})) {
    const spec: string = entry[0];
    const at = spec.lastIndexOf("@");
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    // An npm package is [spec, registry, meta, integrity]; anything else
    // (a workspace, git, a tarball or a folder) has no registry to pin.
    if (entry.length !== 4 || typeof entry[1] !== "string" || /^(workspace|link|file|git|github|root):/.test(version)) {
      packages.set(key, {name, version, resolved: "", dependencies: {}, optionalDependencies: {}, peerDependencies: {}, optionalPeers: new Set()});
      continue;
    }
    const [, registry, meta, integrity] = entry as [string, string, any, string];
    const base = registry || REGISTRY;
    packages.set(key, {
      name,
      version,
      resolved: `${base.endsWith("/") ? base : `${base}/`}${name}/-/${baseName(name)}-${version}.tgz`,
      integrity: integrity || undefined,
      dependencies: meta.dependencies ?? {},
      optionalDependencies: meta.optionalDependencies ?? {},
      peerDependencies: meta.peerDependencies ?? {},
      optionalPeers: new Set(meta.optionalPeers ?? []),
      bin: binObject(name, meta.bin),
      os: list(meta.os),
      cpu: list(meta.cpu),
    });
  }
  // A workspace other than the root resolves from its own name first, where
  // Bun links it into node_modules.
  const own = workspace === "" ? [] : [lock.workspaces?.[workspace]?.name].filter(Boolean);
  return {packages, start: own};
}

/** package-lock.json's (or npm-shrinkwrap.json's) packages, keyed the same way. */
function fromNpmLock(text: string): {packages: Map<string, Locked>; start: string[]} {
  const lock = JSON.parse(text);
  if (!lock.packages) throw new Error("a package-lock.json older than lockfileVersion 2, which lists no packages by path: run npm install with npm 7 or later");
  const packages = new Map<string, Locked>();
  for (const [path, entry] of Object.entries<any>(lock.packages)) {
    if (!path.startsWith("node_modules/")) continue;
    const names = keyNames(path);
    const name = entry.name ?? names[names.length - 1];
    packages.set(names.join("/"), {
      name,
      version: entry.version ?? "",
      resolved: entry.link ? "" : entry.resolved ?? "",
      integrity: entry.integrity,
      dependencies: entry.dependencies ?? {},
      optionalDependencies: entry.optionalDependencies ?? {},
      peerDependencies: entry.peerDependencies ?? {},
      optionalPeers: new Set(Object.entries<any>(entry.peerDependenciesMeta ?? {}).filter(([, meta]) => meta?.optional).map(([peer]) => peer)),
      bin: binObject(name, entry.bin),
      os: list(entry.os),
      cpu: list(entry.cpu),
      engines: entry.engines,
      license: entry.license,
    });
  }
  return {packages, start: []};
}

/**
 * The npm-shrinkwrap.json (lockfile version 3) that pins `pkg`'s
 * dependencies as `packages` has them: each dependency found the way Node
 * resolves it, from the nesting of the package that asks for it up to the
 * top, following dependencies, optional dependencies and the peers that are
 * not optional, which npm installs too.
 */
function shrinkwrapOf(pkg: PackageJSONLike, packages: Map<string, Locked>, start: string[], lockName: string): object {
  const out: Record<string, any> = {};
  const required = new Set<string>();
  const reached = new Set<string>();

  const resolve = (from: string[], dep: string): string[] | null => {
    for (let depth = from.length; depth >= 0; depth--) {
      const names = [...from.slice(0, depth), dep];
      if (packages.has(names.join("/"))) return names;
    }
    return null;
  };

  const walk = (from: string[], deps: Array<[string, boolean]>, optionalPath: boolean, asker: string) => {
    for (const [dep, optional] of deps) {
      const names = resolve(from, dep);
      if (names === null) {
        if (optional) continue;
        throw new Error(`${lockName} has no ${dep}, which ${asker} needs: install again so that the lockfile is complete`);
      }
      const key = names.join("/");
      const locked = packages.get(key)!;
      if (!locked.resolved) {
        throw new Error(`${dep}@${locked.version}, which ${asker} needs, is not from a registry, so npm-shrinkwrap.json cannot pin it`);
      }
      const isRequired = !optionalPath && !optional;
      if (reached.has(key) && (required.has(key) || !isRequired)) continue;
      reached.add(key);
      if (isRequired) required.add(key);
      walk(names, edges(locked), !isRequired, `${locked.name}@${locked.version}`);
    }
  };

  const edges = (p: {dependencies?: Deps; optionalDependencies?: Deps; peerDependencies?: Deps; optionalPeers?: Set<string>}): Array<[string, boolean]> => {
    const optional = p.optionalDependencies ?? {};
    return [
      ...Object.keys(p.dependencies ?? {}).filter((dep) => !(dep in optional)).map((dep): [string, boolean] => [dep, false]),
      ...Object.keys(optional).map((dep): [string, boolean] => [dep, true]),
      // npm installs a peer unless it is optional; an optional one is in the
      // tree only when something else needs it.
      ...Object.keys(p.peerDependencies ?? {}).filter((dep) => !p.optionalPeers?.has(dep)).map((dep): [string, boolean] => [dep, false]),
    ];
  };

  const rootPeersOptional = new Set(Object.entries(pkg.peerDependenciesMeta ?? {}).filter(([, meta]) => meta?.optional).map(([peer]) => peer));
  walk(start, edges({...pkg, optionalPeers: rootPeersOptional}), false, pkg.name ?? "the package");

  const root: Record<string, any> = {name: pkg.name, version: pkg.version};
  for (const field of ["license", "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "engines"] as const) {
    if (pkg[field] !== undefined) root[field] = pkg[field];
  }
  const bin = pkg.name ? binObject(pkg.name, pkg.bin) : undefined;
  if (bin) root.bin = bin;
  out[""] = root;

  for (const key of [...reached].sort()) {
    const locked = packages.get(key)!;
    const entry: Record<string, any> = {version: locked.version, resolved: locked.resolved};
    if (locked.integrity) entry.integrity = locked.integrity;
    if (!required.has(key)) entry.optional = true;
    if (locked.license) entry.license = locked.license;
    if (Object.keys(locked.dependencies).length) entry.dependencies = locked.dependencies;
    if (Object.keys(locked.optionalDependencies).length) entry.optionalDependencies = locked.optionalDependencies;
    if (Object.keys(locked.peerDependencies).length) {
      entry.peerDependencies = locked.peerDependencies;
      if (locked.optionalPeers.size) entry.peerDependenciesMeta = Object.fromEntries([...locked.optionalPeers].sort().map((peer) => [peer, {optional: true}]));
    }
    if (locked.bin) entry.bin = locked.bin;
    if (locked.engines) entry.engines = locked.engines;
    if (locked.os) entry.os = locked.os;
    if (locked.cpu) entry.cpu = locked.cpu;
    out[`node_modules/${keyNames(key).join("/node_modules/")}`] = entry;
  }
  return {name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: out};
}

/**
 * The shrinkwrap for the package built from `cwd`, whose built package.json
 * is `pkg`, from the nearest lockfile at or above `cwd`: npm-shrinkwrap.json
 * or package-lock.json, else bun.lock. Null when there is no lockfile.
 */
export async function shrinkwrapFor(cwd: string, pkg: PackageJSONLike): Promise<{shrinkwrap: object; lockfile: string} | null> {
  for (let dir = Path.resolve(cwd); ; dir = Path.dirname(dir)) {
    for (const name of ["npm-shrinkwrap.json", "package-lock.json", "bun.lock"]) {
      const path = Path.join(dir, name);
      const text = await FS.readFile(path, "utf-8").catch(() => null);
      if (text === null) continue;
      const lockName = Path.relative(cwd, path) || name;
      if (name !== "bun.lock" && dir !== Path.resolve(cwd)) {
        throw new Error(`${lockName} belongs to a workspace root, which libuild does not read for npm-shrinkwrap.json yet`);
      }
      const workspace = Path.relative(dir, cwd).split(Path.sep).join("/");
      const {packages, start} = name === "bun.lock" ? fromBunLock(text, workspace) : fromNpmLock(text);
      return {shrinkwrap: shrinkwrapOf(pkg, packages, start, lockName), lockfile: path};
    }
    if (Path.dirname(dir) === dir) return null;
  }
}
