// @ts-check
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bringIgnored, exportTree } from "./ci.mjs";
import { runCheck, storeBefore } from "./run.mjs";

/** @param {string} root @param {string[]} args */
const ask = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();

/**
 * Runs a check on the code of an earlier commit, in a temporary folder with the dependencies of the project. The project
 * itself, its index and its branches stay as they are. The names of the tests that fail there are stored (signed): the
 * Stop gate does not ask an agent to repair what was broken before it came.
 * @param {{root: string, config: import("./config.mjs").Config, check: import("./config.mjs").Check & {name: string}, ref?: string, by?: string}} args
 * @returns {Promise<any>}
 */
export async function runBefore({ root, config, check, ref = "HEAD", by }) {
  let commit, top, prefix;
  try {
    commit = ask(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
    top = path.resolve(ask(root, ["rev-parse", "--show-toplevel"]));
    prefix = ask(root, ["rev-parse", "--show-prefix"]);
  } catch {
    throw new Error(`--before: no commit "${ref}" here`);
  }
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-before-")));
  /** @type {string[]} */
  const links = [];
  try {
    const to = path.join(scratch, "tree");
    fs.mkdirSync(to);
    exportTree(top, commit, to, scratch);
    const there = path.join(to, prefix);
    if (!fs.existsSync(there)) throw new Error(`--before: this folder did not exist in ${commit.slice(0, 12)}`);
    bringIgnored(top, to, links);
    const r = await runCheck({ root: there, config, check, force: true, by, secretsFrom: root });
    return storeBefore({ root, config, check, commit, result: r });
  } finally {
    // the links first: nothing may be deleted through them
    for (const l of links) {
      try {
        fs.unlinkSync(l);
      } catch {
        fs.rmdirSync(l);
      }
    }
    try {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // on Windows a scanner can hold a file; a leftover temporary folder is harmless
    }
  }
}
