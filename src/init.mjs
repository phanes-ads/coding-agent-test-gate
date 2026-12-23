// @ts-check
import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE, mustBeDefined } from "./config.mjs";

/** @param {string} root @param {string} name */
const has = (root, name) => fs.existsSync(path.join(root, name));

/** @param {string} root @param {string} name */
const read = (root, name) => {
  try {
    return fs.readFileSync(path.join(root, name), "utf8");
  } catch {
    return "";
  }
};

/**
 * Looks at the project and proposes checks. It only uses the project's OWN declared commands
 * (package.json scripts, and the standard command of a language that is clearly in use); it never invents a script.
 * @param {string} root
 * @returns {Record<string, {cmd: string}>}
 */
export function detectChecks(root) {
  /** @type {Record<string, {cmd: string}>} */
  const checks = {};

  if (has(root, "package.json")) {
    /** @type {any} */
    let pkg = {};
    try {
      pkg = JSON.parse(read(root, "package.json"));
    } catch {
      // a broken package.json: no checks from it
    }
    const scripts = pkg.scripts || {};
    const pm = has(root, "pnpm-lock.yaml") ? "pnpm" : has(root, "yarn.lock") ? "yarn" : has(root, "bun.lockb") || has(root, "bun.lock") ? "bun" : "npm";
    /** @param {string} s */
    const run = (s) => (s === "test" ? `${pm} test` : pm === "npm" ? `npm run ${s}` : `${pm} ${s}`);
    // npm's placeholder for "no tests" exits 1 on purpose: not a real check
    const placeholder = /no test specified/;
    if (typeof scripts.test === "string" && !placeholder.test(scripts.test)) checks.unit = { cmd: run("test") };
    if (typeof scripts.lint === "string") checks.lint = { cmd: run("lint") };
    if (typeof scripts.typecheck === "string") checks.typecheck = { cmd: run("typecheck") };
    if (typeof scripts.build === "string") checks.build = { cmd: run("build") };
  }

  if (!checks.unit) {
    const pyTools = ["pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg"].map((f) => read(root, f)).join("\n");
    if (/pytest/i.test(pyTools) || has(root, "pytest.ini")) checks.unit = { cmd: "python -m pytest" };
    else if (has(root, "go.mod")) checks.unit = { cmd: "go test -v ./..." };
    else if (has(root, "Cargo.toml")) checks.unit = { cmd: "cargo test" };
  }
  return checks;
}

/**
 * Writes test-gate.config.json from what was detected. Never overwrites an existing file unless `force`.
 * `required`: the checks an agent has to pass before it may finish; all of them when none is named.
 * @param {{root: string, force?: boolean, required?: string[]}} args
 */
export function initConfig({ root, force = false, required = [] }) {
  const file = path.join(root, CONFIG_FILE);
  if (fs.existsSync(file) && !force) {
    throw new Error(`${CONFIG_FILE} already exists (use --force to replace it)`);
  }
  const checks = detectChecks(root);
  if (!Object.keys(checks).length) {
    throw new Error("could not detect any check (no package.json scripts, pytest, go.mod or Cargo.toml); write the config by hand, see the README");
  }
  mustBeDefined({ checks }, required);
  fs.writeFileSync(file, JSON.stringify({ checks, ...(required.length ? { stopGate: { checks: required } } : {}) }, null, 2) + "\n");
  const gitignore = read(root, ".gitignore");
  const note = /(^|\n)\/?\.agent-logs\/?(\n|$)/.test(gitignore) ? null : "add .agent-logs/ to .gitignore";
  return { file: CONFIG_FILE, checks: Object.keys(checks), note };
}
