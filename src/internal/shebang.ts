import * as Path from "path";

/**
 * A bin whose source begins "#!/usr/bin/env bun" (or "env -S bun --smol",
 * or a path to bun) is a Bun program: it is run by Bun, with those flags,
 * wherever it is run. Returns the flags, or null when the line does not
 * name Bun. The shebang is the one place this is written; the built bin's
 * launcher and the compiled binary both take it from there.
 */
export function bunShebangFlags(firstLine: string | undefined): string[] | null {
  if (!firstLine?.startsWith("#!")) return null;
  const words = firstLine.slice(2).trim().split(/\s+/).filter(Boolean);
  if (words.length > 0 && Path.basename(words[0]) === "env") {
    words.shift();
    if (words[0] === "-S") words.shift();
  }
  if (words.length === 0 || Path.basename(words[0]) !== "bun") return null;
  return words.slice(1);
}

/**
 * The flags go into a line of shell, and into a command line, verbatim.
 * Anything that is not plainly a flag is refused.
 */
export function unsafeFlag(flags: string[]): string | null {
  return flags.find((flag) => !/^-[A-Za-z0-9=_.,:\/@+-]*$/.test(flag)) ?? null;
}
