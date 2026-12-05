import * as FS from "fs/promises";
import * as Path from "path";

/**
 * Lines added to the top of a built file after esbuild wrote it - a
 * shebang, a types reference, a UMD header - move every line of code down,
 * so its source map has to move by the same count.
 */
export async function shiftSourceMap(jsPath: string, lines: number): Promise<void> {
  if (lines <= 0) return;
  const mapPath = `${jsPath}.map`;
  const text = await FS.readFile(mapPath, "utf-8").catch(() => null);
  if (text === null) return;
  const map = JSON.parse(text);
  map.mappings = ";".repeat(lines) + map.mappings;
  await FS.writeFile(mapPath, JSON.stringify(map));
}

export function addedLines(before: string, after: string): number {
  return after.split("\n").length - before.split("\n").length;
}

/**
 * dist/ is the package root once published, so a source named relative to
 * the project - "../src/x.ts" - points outside the package, and a consumer's
 * stack trace reads node_modules/src/x.ts with the package name gone. Name
 * each source as if the project were dist/: node_modules/<pkg>/src/x.ts.
 */
export async function rootSourcesInDist(distDir: string): Promise<void> {
  const realDist = await FS.realpath(distDir).catch(() => null);
  if (realDist === null) return;
  const projectDir = Path.dirname(realDist);
  const entries = await FS.readdir(distDir, {recursive: true});
  for (const entry of entries) {
    if (!entry.endsWith(".map") || entry.split(Path.sep).includes("node_modules")) continue;
    const mapPath = Path.join(distDir, entry);
    const map = JSON.parse(await FS.readFile(mapPath, "utf-8"));
    map.sources = await Promise.all(map.sources.map(async (source: string) => {
      const resolved = Path.resolve(Path.dirname(mapPath), source);
      const real = await FS.realpath(resolved).catch(() => resolved);
      const inDist = Path.join(realDist, Path.relative(projectDir, real));
      return Path.relative(Path.dirname(Path.join(realDist, entry)), inDist).split(Path.sep).join("/");
    }));
    await FS.writeFile(mapPath, JSON.stringify(map));
  }
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Reads the VLQ value at the start of a segment: its value and its length. */
function decodeVLQ(segment: string): [value: number, length: number] {
  let value = 0;
  let shift = 0;
  let length = 0;
  for (;;) {
    const digit = BASE64.indexOf(segment[length++]);
    value += (digit & 31) * 2 ** shift;
    shift += 5;
    if (!(digit & 32)) break;
  }
  return [value % 2 ? -(value - 1) / 2 : value / 2, length];
}

function encodeVLQ(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let encoded = "";
  do {
    const digit = rest % 32;
    rest = Math.floor(rest / 32);
    encoded += BASE64[rest > 0 ? digit | 32 : digit];
  } while (rest > 0);
  return encoded;
}

/**
 * Text replaced inside a line of a built file after esbuild wrote it. `line`
 * is zero-based; `column` is where the replacement ends in the edited line;
 * `delta` is how much longer the replacement is than what it replaced.
 */
export interface ColumnEdit {
  line: number;
  column: number;
  delta: number;
}

/**
 * A replacement that changes the length of a line moves the code after it on
 * that line, so the mappings after it move by the same count. Edits on one
 * line must be given in the order they were applied.
 */
export async function shiftSourceMapColumns(jsPath: string, edits: ColumnEdit[]): Promise<void> {
  if (edits.every((edit) => edit.delta === 0)) return;
  const mapPath = `${jsPath}.map`;
  const text = await FS.readFile(mapPath, "utf-8").catch(() => null);
  if (text === null) return;
  const map = JSON.parse(text);
  const lines: string[] = map.mappings.split(";");
  const editsByLine = new Map<number, ColumnEdit[]>();
  for (const edit of edits) {
    editsByLine.set(edit.line, [...(editsByLine.get(edit.line) ?? []), edit]);
  }
  for (const [line, lineEdits] of editsByLine) {
    if (!lines[line]) continue;
    // A segment starts with its generated column, written as the distance
    // from the previous segment's; the rest of the segment is untouched.
    let before = 0;
    let after = 0;
    lines[line] = lines[line].split(",").map((segment) => {
      const [distance, length] = decodeVLQ(segment);
      before += distance;
      let column = before;
      for (const edit of lineEdits) {
        // Each edit's column is in the line as that edit left it.
        if (column >= edit.column - edit.delta) column += edit.delta;
      }
      const encoded = encodeVLQ(column - after) + segment.slice(length);
      after = column;
      return encoded;
    }).join(",");
  }
  map.mappings = lines.join(";");
  await FS.writeFile(mapPath, JSON.stringify(map));
}
