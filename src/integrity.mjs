// @ts-check
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * What a test suite PROVES, as opposed to how many tests pass: the assertions, the skip markers and the test
 * configuration. The number of passing tests says nothing when `toBe(5)` became `toBe(4)`; this does.
 * It reads source text with patterns, not a parser: it is meant to make a silent weakening visible, not to judge it.
 *
 * @typedef {Object} Snapshot
 * @property {Record<string, number>} assertions   normalised assertion text -> how many times it occurs
 * @property {Record<string, number>} skips        normalised skip/only marker line -> how many times it occurs
 * @property {Record<string, string>} configs      test configuration file -> digest
 */

const TEST_FILE = [
  /(^|\/)(tests?|__tests__|specs?|e2e)\/.*\.(m?[jt]sx?|c[jt]s|py|go|rs|rb|php|java|kt|cs|sh)$/i,
  /\.(test|spec)\.([cm]?[jt]sx?)$/i,
  /(^|\/)(test_[^/]*|[^/]*_test)\.py$/i,
  /(^|\/)conftest\.py$/i,
  /_test\.go$/,
  /_spec\.rb$/,
  /Tests?\.(java|kt|cs|php)$/,
];
const CONFIG_FILE = /^(pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|jest\.config\.\w+|vitest\.(config|workspace)\.\w+|vite\.config\.\w+|\.mocharc\.\w+|playwright\.config\.\w+|phpunit\.xml(\.dist)?|\.rspec)$/;
const ASSERTION = /\bassert\w*\s*[!.(]|\bassert\s+\S|\bexpect\w*\s*\(|\.should\b|\bt\.(Error|Errorf|Fatal|Fatalf|Fail|FailNow|is|equal|deepEqual|ok|throws)\s*\(|\brequire\.[A-Z]\w+\s*\(|\bself\.fail\w*\s*\(|\bpytest\.raises\s*\(|\bprocess\.exit\s*\(\s*[^0)\s]/;
const SKIP = /\.(skip|only|todo|fixme|failing)\s*\(|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|\bskip\s*:\s*[^f\s]|@(pytest\.mark\.)?(skip|skipif|xfail)\b|@unittest\.(skip|expectedFailure)|\bpytest\.(skip|xfail)\s*\(|\bself\.skipTest\s*\(|\bt\.Skip(f|Now)?\s*\(|#\[ignore|@(Disabled|Ignore)\b/;
const MAX_FILE = 1024 * 1024;

/** @param {string} root @returns {string[]} relative posix paths of the project's files */
function listFiles(root) {
  try {
    const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: root, maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const files = out.toString().split("\0").filter(Boolean);
    if (files.length) return [...new Set(files)];
  } catch {
    // not a git repository
  }
  /** @type {string[]} */
  const found = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!["node_modules", ".git", ".agent-logs", ".venv", "venv", "target", "dist"].includes(e.name)) walk(rel);
      } else if (e.isFile()) found.push(rel);
    }
  };
  walk("");
  return found;
}

/** @param {Record<string, number>} bag @param {string} key */
const add = (bag, key) => void (bag[key] = (Object.hasOwn(bag, key) ? bag[key] : 0) + 1);

/**
 * Removes comments (not inside strings), so that commenting an assertion out counts as removing it.
 * @param {string} text @param {boolean} hash  the language comments with "#"
 */
function uncomment(text, hash) {
  let out = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") out += c + (text[++i] ?? "");
      else {
        if (c === quote || (c === "\n" && quote !== "`")) quote = "";
        out += c;
      }
      continue;
    }
    if (hash ? c === "#" : c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (!hash && c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      if (c === '"' || c === "'" || (c === "`" && !hash)) quote = c;
      out += c;
    }
  }
  return out;
}

/**
 * The assertions and skip markers of one source text.
 * @param {string} text @param {string} file
 */
export function readAssertions(text, file) {
  /** @type {Record<string, number>} */
  const assertions = {};
  /** @type {Record<string, number>} */
  const skips = {};
  const hash = /\.(py|rb|sh)$/.test(file);
  const lines = uncomment(text, hash).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (SKIP.test(lines[i])) add(skips, lines[i].trim().slice(0, 200));
    if (!ASSERTION.test(lines[i])) continue;
    // a call can span lines: take it until its brackets close
    let stmt = lines[i].trim();
    const depth = (/** @type {string} */ s) => (s.match(/[([{]/g) || []).length - (s.match(/[)\]}]/g) || []).length;
    let last = i;
    // in Go the comparison is the "if" above t.Errorf
    const above = file.endsWith(".go") && i > 0 && /^\s*if\b/.test(lines[i - 1]) ? lines[i - 1].trim() + " " : "";
    while (depth(stmt.slice(stmt.search(ASSERTION))) > 0 && last + 1 < lines.length && last - i < 30) stmt += " " + lines[++last].trim();
    add(assertions, (above + stmt).replace(/\s+/g, " ").replace(/\s*([(),;{}[\]])\s*/g, "$1").replace(/,([)\]}])/g, "$1").slice(0, 400));
  }
  return { assertions, skips };
}

/** Files of the project that a command names directly (`node scripts/smoke.mjs`, `bash run.sh`). @param {string} root @param {string[]} commands */
function namedFiles(root, commands) {
  return commands
    .flatMap((c) => c.split(/[\s"'`=]+/))
    .map((t) => t.replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((t) => /\.\w+$/.test(t) && !path.isAbsolute(t) && fs.existsSync(path.join(root, t)));
}

/**
 * @param {string} root
 * @param {string[]} commands   the commands of the required checks, package.json scripts included
 * @returns {Snapshot}
 */
export function snapshot(root, commands) {
  /** @type {Snapshot} */
  const s = { assertions: {}, skips: {}, configs: {} };
  const named = new Set(namedFiles(root, commands));
  const makefile = commands.some((c) => /(^|[\s;&|])make(\s|$)/.test(c));
  for (const file of new Set([...listFiles(root), ...named])) {
    const base = file.split("/").pop() || "";
    const isTest = named.has(file) || TEST_FILE.some((re) => re.test(file));
    const isConfig = CONFIG_FILE.test(base) || (makefile && /^(GNU)?makefile$/i.test(base));
    const isRust = file.endsWith(".rs");
    if (!isTest && !isConfig && !isRust) continue;
    let text = "";
    try {
      if (fs.statSync(path.join(root, file)).size > MAX_FILE) continue;
      text = fs.readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    if (isConfig) {
      // a new dependency in pyproject.toml is not a change of the tests: only the pytest sections count
      const relevant = /^(pyproject\.toml|setup\.cfg|tox\.ini)$/.test(base) ? (text.match(/^\[[^\]\n]*pytest[^\]\n]*\][^\n]*\n(?:(?!^\[).*\n?)*/gm) || []).join("") : text;
      if (relevant) s.configs[file] = crypto.createHash("sha256").update(relevant.replace(/\r\n/g, "\n")).digest("hex");
    }
    // Rust keeps its unit tests inside the source file
    if (isRust && !isTest) text = text.slice(Math.max(0, text.search(/#\[cfg\(test\)\]/)), text.includes("#[cfg(test)]") ? undefined : 0);
    if (!isTest && !isRust) continue;
    const r = readAssertions(text, file);
    for (const [k, n] of Object.entries(r.assertions)) s.assertions[k] = (Object.hasOwn(s.assertions, k) ? s.assertions[k] : 0) + n;
    for (const [k, n] of Object.entries(r.skips)) s.skips[k] = (Object.hasOwn(s.skips, k) ? s.skips[k] : 0) + n;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    for (const k of ["jest", "mocha", "vitest", "ava"]) if (pkg[k]) s.configs[`package.json#${k}`] = crypto.createHash("sha256").update(JSON.stringify(pkg[k])).digest("hex");
  } catch {
    // no package.json
  }
  return s;
}

/**
 * What got weaker between two snapshots. Adding tests, moving or reformatting them reports nothing.
 * @param {Snapshot} before @param {Snapshot} now
 * @returns {string[]} one sentence per finding
 */
export function weakenings(before, now) {
  /** @param {Record<string, number>} a @param {Record<string, number>} b keys that occur less often in b than in a */
  const fewer = (a, b) => Object.keys(a).filter((k) => (Object.hasOwn(b, k) ? b[k] : 0) < a[k]);
  /** @param {string[]} l */
  const show = (l) => l.slice(0, 5).map((x) => `\`${x.slice(0, 160)}\``).join(", ") + (l.length > 5 ? ` and ${l.length - 5} more` : "");
  const out = [];
  const gone = fewer(before.assertions, now.assertions);
  if (gone.length) out.push(`${gone.length} assertion(s) that existed when the session started were changed or removed: ${show(gone)}`);
  const skipped = fewer(now.skips, before.skips);
  if (skipped.length) out.push(`${skipped.length} skip/only/expected-failure marker(s) were added: ${show(skipped)}`);
  const configs = [...new Set([...Object.keys(before.configs), ...Object.keys(now.configs)])].filter((k) => before.configs[k] !== now.configs[k]);
  if (configs.length) out.push(`the test configuration changed: ${configs.join(", ")}`);
  return out;
}
