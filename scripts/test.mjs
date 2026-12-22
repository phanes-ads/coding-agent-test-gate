// `node --test "test/*.test.mjs"` needs Node 21+ to expand the pattern (Windows shells never do), so the files are listed here.
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const files = fs.readdirSync("test").filter((f) => f.endsWith(".test.mjs")).map((f) => `test/${f}`);
const r = spawnSync(process.execPath, ["--test", ...process.argv.slice(2), ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
