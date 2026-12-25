// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AGENTS } from "./agents.mjs";
import { lastSession } from "./baseline.mjs";
import { CONFIG_FILE, loadConfig, readJson, requiredChecks, resolveCheck } from "./config.mjs";
import { computeTreeHash, foldersWith, ignorer, partOf } from "./hash.mjs";
import { gitGateFile } from "./hook.mjs";
import { checkStatus, lastResult, runningFor } from "./run.mjs";

/** @param {string} iso */
const ago = (iso) => {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return min < 1 ? "just now" : min < 90 ? `${min} min ago` : min < 60 * 36 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
};

/**
 * Answers for a person: does the gate work in this project, and what does it want now? It reads, and changes nothing.
 * @param {{root: string, home?: string}} args
 * @returns {{ok: boolean, text: string}} ok: a gate has run here, and the configuration can be used
 */
export function doctor({ root, home = os.homedir() }) {
  const out = [`project   ${root}`];
  const end = (/** @type {boolean} */ ok) => ({ ok, text: out.map((l) => l + "\n").join("") });
  if (!fs.existsSync(path.join(root, CONFIG_FILE))) {
    const below = foldersWith(root, CONFIG_FILE);
    out.push(`config    MISSING: no ${CONFIG_FILE} here or above, so nothing is judged.${below.length ? ` There is one in ${below.slice(0, 5).join(", ")}: open the session there.` : " Run: test-gate init --check=unit"}`);
    return end(false);
  }
  let config;
  try {
    config = loadConfig(root);
  } catch (e) {
    out.push(`config    BROKEN: ${/** @type {Error} */ (e).message}`);
    return end(false);
  }
  out.push(`config    ${CONFIG_FILE}`);
  const required = requiredChecks(config, []);
  /** @type {string[]} */
  const unknown = [];
  for (const name of Object.keys(config.checks)) {
    const check = resolveCheck(config, [name]);
    const s = checkStatus({ root, config, check });
    const tree = s.currentTreeHash;
    const since = s.valid ? null : runningFor({ root, config, check, treeHash: tree });
    const state = s.valid ? `passed on exactly this code, ${ago(/** @type {string} */ (s.finishedAt))}` : since !== null ? `is running, started ${since} s ago` : `no valid pass (${s.reason})`;
    if (required.includes(name) && !s.valid && since === null && lastResult({ root, config, check })?.treeHash !== tree) unknown.push(name);
    out.push(`check     ${name}${required.includes(name) ? " (required)" : ""}: ${check.cmd} - ${state}`);
    const part = partOf(config, check);
    if (part) {
      /** @type {Map<string, string>} */
      const files = new Map();
      computeTreeHash(root, config, files);
      const named = ignorer(part.own);
      const n = [...files.keys()].filter(named).length;
      out.push(`          its part: ${part.own.join(", ")} (${n ? `${n} file(s)` : "MATCHES NO FILE: look for a typo"}), and every file no other required check names`);
    }
  }
  if (unknown.length) out.push(`tip       run ${unknown.map((n) => `test-gate ${n}`).join(" and ")} before you open a session: only then can the gate tell failures that were there from new ones`);
  if (!required.length) out.push("gate      stopGate.checks is empty: nothing is required");

  /** @type {string[]} */
  const found = [];
  const base = process.env.CLAUDE_CONFIG_DIR;
  for (const [agent, a] of Object.entries(AGENTS)) {
    const files = [path.join(root, a.file), ...(agent === "claude" ? [path.join(root, ".claude", "settings.local.json")] : []), agent === "claude" && base ? path.join(base, "settings.json") : path.join(home, a.file)];
    for (const file of new Set(files)) {
      try {
        if (/test-gate[^"]*hook stop/.test(JSON.stringify(readJson(file).hooks).replace(/\\"/g, ""))) found.push(`hook      ${agent}: ${file}`);
      } catch {
        // no such file, or not readable
      }
    }
  }
  const push = gitGateFile(root);
  if (push) found.push(`hook      before a push: ${push}`);
  out.push(...(found.length ? found : ["hook      none in a settings file (the Claude Code plugin needs none)"]));
  const last = lastSession(root);
  out.push(last ? `session   the hooks last saw a session here ${ago(last.at)}${last.plugin ? " (Claude Code plugin)" : ""}` : "session   NONE YET: no agent session has started here with the hooks active. Start a new one, then ask again");
  return end(last !== null && required.length > 0);
}
