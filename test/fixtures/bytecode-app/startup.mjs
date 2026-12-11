// node startup.mjs <bytecode binary> <plain binary>
// Runs each binary several times and fails unless the one carrying bytecode
// starts at least twice as fast: proof the bytecode is used on this system.
import {spawnSync} from "node:child_process";

function median(binary) {
  const times = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    const ran = spawnSync(binary, [], {encoding: "utf-8"});
    times.push(performance.now() - start);
    if (ran.status !== 0 || ran.stdout.trim() !== "ok") {
      console.error(`${binary} exited ${ran.status}: ${ran.stdout}${ran.stderr}`);
      process.exit(1);
    }
  }
  times.sort((a, b) => a - b);
  return times[4];
}

const [bytecode, plain] = process.argv.slice(2);
median(bytecode), median(plain); // warm the file cache for both
const withBytecode = median(bytecode);
const without = median(plain);
console.log(`bytecode: ${withBytecode.toFixed(0)} ms, plain: ${without.toFixed(0)} ms, ${(without / withBytecode).toFixed(1)}x`);
if (withBytecode * 2 > without) {
  console.error("The bytecode binary is not twice as fast: its bytecode is probably not being used here.");
  process.exit(1);
}
