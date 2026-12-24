// @ts-check
import fs from "node:fs";
import path from "node:path";
import { CONFIG_FILE, mustBeDefined } from "./config.mjs";
import { repositoryOf } from "./hash.mjs";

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

/** @param {string} root */
const list = (root) => {
  try {
    return fs.readdirSync(root);
  } catch {
    return [];
  }
};

/** A file without its byte order mark. @param {string} root @param {string} name */
const plain = (root, name) => read(root, name).replace(/^\ufeff/, "");

/** The standard test command of a build tool whose file lies in the project. @param {string} root @returns {string | null} */
function otherTools(root) {
  const files = list(root);
  // a wrapper is started differently by cmd.exe and by sh; with `.\\` it is also found where cmd.exe may not look in the current folder
  const wrapper = (/** @type {string} */ name) => (process.platform === "win32" ? `.\\${name}` : `./${name}`);
  if (has(root, "pom.xml")) return `${has(root, "mvnw") ? wrapper("mvnw") : "mvn"} test`;
  if (has(root, "build.gradle") || has(root, "build.gradle.kts")) return `${has(root, "gradlew") ? wrapper("gradlew") : "gradle"} test`;
  if (files.some((f) => /\.slnx?$/.test(f))) return "dotnet test";
  if (has(root, ".rspec") || (has(root, "Gemfile") && /rspec/.test(read(root, "Gemfile")))) return "bundle exec rspec";
  if (has(root, "composer.json")) {
    try {
      if (JSON.parse(plain(root, "composer.json")).scripts?.test) return "composer test";
    } catch {
      // broken: no script from it
    }
  }
  if (has(root, "phpunit.xml") || has(root, "phpunit.xml.dist")) return "php vendor/bin/phpunit";
  const deno = ["deno.json", "deno.jsonc"].find((f) => has(root, f));
  if (deno) return /"tasks"\s*:\s*\{[^}]*"test"\s*:/.test(read(root, deno)) ? "deno task test" : "deno test";
  if (/^test\s*:(?!=)/m.test(read(root, "Makefile"))) return "make test";
  return null;
}

/** Scripts that could be a check, for a project where none has a usual name. @param {string} root @returns {string[]} */
function scriptNames(root) {
  try {
    return Object.keys(JSON.parse(plain(root, "package.json")).scripts ?? {});
  } catch {
    return [];
  }
}

/**
 * Looks at the project and proposes checks. It only uses the project's OWN declared commands
 * (package.json scripts, and the standard command of a language that is clearly in use); it never invents a script.
 * @param {string} root
 * @returns {Record<string, {cmd: string}>}
 */
export function detectChecks(root) {
  /** @type {Record<string, {cmd: string}>} */
  const checks = {};
  // npm's placeholder for "no tests" exits 1 on purpose: not a real check
  const placeholder = /no test specified/;

  if (has(root, "package.json")) {
    /** @type {any} */
    let pkg = {};
    try {
      pkg = JSON.parse(plain(root, "package.json"));
    } catch {
      // a broken package.json: no checks from it
    }
    const scripts = pkg.scripts || {};
    const declared = String(pkg.packageManager ?? "").match(/^(npm|pnpm|yarn|bun)@/)?.[1];
    const pm = declared ? declared : has(root, "pnpm-lock.yaml") ? "pnpm" : has(root, "yarn.lock") ? "yarn" : has(root, "bun.lockb") || has(root, "bun.lock") ? "bun" : "npm";
    /** @param {string} s */
    const run = (s) => {
      // `bun test` and `bun build` are commands of bun itself, not the scripts of that name
      if (pm === "bun" && (s === "test" || s === "build") && scripts[s] !== `bun ${s}`) return `bun run ${s}`;
      return s === "test" ? `${pm} test` : pm === "npm" ? `npm run ${s}` : `${pm} ${s}`;
    };
    /** @param {...string} names the first of these scripts that exists and ends by itself */
    const first = (...names) => names.find((n) => typeof scripts[n] === "string" && !placeholder.test(scripts[n]) && !/(^|\s)--watch(All)?(?![\w=-])/.test(scripts[n]));
    const found = { unit: first("test", "test:unit", "test:ci", "test:run", "unit"), lint: first("lint"), typecheck: first("typecheck", "type-check", "check-types", "tsc"), build: first("build") };
    for (const [name, script] of Object.entries(found)) if (script) checks[name] = { cmd: run(script) };
  }

  if (!checks.unit) {
    const pyTools = ["pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg", "Pipfile", ...list(root).filter((f) => /^requirements[\w.-]*\.txt$/.test(f))].map((f) => read(root, f)).join("\n");
    if (/pytest/i.test(pyTools) || has(root, "pytest.ini")) checks.unit = { cmd: `${has(root, "uv.lock") ? "uv run " : has(root, "poetry.lock") ? "poetry run " : has(root, "Pipfile") ? "pipenv run " : ""}python -m pytest` };
    else if (has(root, "go.mod")) checks.unit = { cmd: "go test -v ./..." };
    else if (has(root, "Cargo.toml")) checks.unit = { cmd: "cargo test" };
    else {
      const cmd = otherTools(root);
      if (cmd) checks.unit = { cmd };
    }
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
    const scripts = scriptNames(root);
    throw new Error(`could not detect any check.${scripts.length ? ` package.json has these scripts: ${scripts.slice(0, 20).join(", ")}.` : ""} Write ${CONFIG_FILE} by hand, with the command that tests your project (one that ends by itself):\n{ "checks": { "unit": { "cmd": "your test command" } } }`);
  }
  mustBeDefined({ checks }, required);
  fs.writeFileSync(file, JSON.stringify({ checks, ...(required.length ? { stopGate: { checks: required } } : {}) }, null, 2) + "\n");
  const gitignore = read(root, ".gitignore");
  // in a repository the logs folder ignores itself
  const note = repositoryOf(root) || /(^|\n)\/?\.agent-logs\/?(\n|$)/.test(gitignore) ? null : "add .agent-logs/ to .gitignore";
  return { file: CONFIG_FILE, checks: Object.keys(checks), note };
}
