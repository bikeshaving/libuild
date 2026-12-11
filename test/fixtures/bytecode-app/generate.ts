// Writes bin/bccheck.ts: a program big enough that compiling it at startup
// takes long enough to see. CI compiles it with and without Bun's bytecode
// and runs both on each system; the bytecode one starting several times
// faster there shows the bytecode is used on that system, not just carried.
import * as FS from "fs";
import * as Path from "path";

const lines = ["#!/usr/bin/env bun", "const fs: Array<(x: number) => number> = [];"];
for (let i = 1; i <= 20000; i++) {
  lines.push(`fs.push(function f${i}(x) { let s = 0; for (let j = 0; j < x; j++) s += j * ${i}; return s + ${i}; });`);
}
// Top-level await: the bytecode build has to be ESM.
lines.push("let total = await Promise.resolve(0);");
lines.push("for (const f of fs) total += f(1);");
lines.push('console.log(total > 0 ? "ok" : "wrong");');

const out = Path.join(import.meta.dirname, "bin", "bccheck.ts");
FS.mkdirSync(Path.dirname(out), {recursive: true});
FS.writeFileSync(out, lines.join("\n") + "\n");
