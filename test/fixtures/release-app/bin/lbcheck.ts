#!/usr/bin/env -S bun --smol
// Compiled by CI on macOS for every target, then run on each of them: it has
// to print its version, and read a file that was embedded in the binary.
import pkg from "../package.json" with {type: "json"};
import greeting from "../data/greeting.txt" with {type: "file"};
import {readFileSync} from "node:fs";

if (process.argv.includes("--version")) {
  console.log(pkg.version);
} else {
  console.log(`${readFileSync(greeting, "utf8").trim()} from ${process.platform}-${process.arch} ${process.execArgv.join(",")}`);
}
