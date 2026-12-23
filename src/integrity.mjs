// @ts-check
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { blocksOf, callOf, functionsOf } from "./blocks.mjs";
import { readCases } from "./cases.mjs";

/**
 * What a test suite PROVES, as opposed to how many tests pass: the assertions, the skip markers and the test
 * configuration. The number of passing tests says nothing when `toBe(5)` became `toBe(4)`; this does.
 * It reads source text with patterns, not a parser: it is meant to make a silent weakening visible, not to judge it.
 *
 * @typedef {Object} Snapshot
 * @property {Record<string, number>} assertions   normalised assertion text -> how many times it occurs
 * @property {Record<string, number>} skips        normalised skip/only marker line -> how many times it occurs
 * @property {Record<string, string>} configs      test configuration file -> digest
 * @property {Record<string, string>} [data]       fixture, golden file, snapshot entry or mock module -> digest
 * @property {Record<string, number>} [cases]      normalised row of a test table, or expected value in a variable -> how many times it occurs
 * @property {Record<string, number>} [mocks]      normalised mock call in a test -> how many times it occurs
 * @property {Record<string, Record<string, number>>} [blocks]   file and test (or group, or the file itself) -> the mock calls in it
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
const SKIP = /\b(?:tests?|it|describe|suite|context|specify|bench|tap|t|this|ctx|QUnit)(?:\.\w+)*\.(skip|only|todo|fixme|failing)(?:\.\w+)*\s*[(`]|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|\bskip\s*:\s*[^f\s]|@(pytest\.mark\.)?(skip|skipif|xfail)\b|@unittest\.(skip|expectedFailure)|\bpytest\.(skip|xfail)\s*\(|\bself\.skipTest\s*\(|\bt\.Skip(f|Now)?\s*\(|#\[ignore|@(Disabled|Ignore)\b/;
/** Data the tests compare with, and stand-ins for real code: changing these changes what a green suite means. */
const DATA_FILE = /(^|\/)(fixtures?|__fixtures__|testdata|test-data|__snapshots__|snapshots|__mocks__|mocks|cassettes|golden|goldens)\/|\.(snap|golden|approved\.\w+|ambr)$/i;
const MOCK = /\b(jest|vi)\.(mock|doMock|spyOn|unstable_mockModule)\s*\(|\bmock\.(patch|module|method|fn)\b|@patch\b|\bpatch(\.object)?\s*\(|\bmonkeypatch\.\w+|\bsinon\.(stub|mock|fake|replace)|\bnock\s*\(|\bmocker\.\w+|\bproxyquire\s*\(|\bgomock\./;
const MAX_FILE = 1024 * 1024;

/** Is this file part of what the tests consist of (code, data, configuration) rather than of the program? @param {string} file relative posix path */
export function isTestAsset(file) {
  return TEST_FILE.some((re) => re.test(file)) || DATA_FILE.test(file) || CONFIG_FILE.test(file.split("/").pop() || "") || /(^|\/)(tests?|__tests__|specs?|e2e)\//i.test(file);
}

/** @param {string | Buffer} text */
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");

/** A snapshot file entry by entry, so that a new snapshot is not a changed one; other files as a whole. @param {string} file @param {Buffer} content @param {Record<string, string>} data */
function readData(file, content, data) {
  const entries = file.endsWith(".snap") ? content.toString("utf8").replace(/\r\n/g, "\n").split(/^(?=exports\[)/m).filter((e) => e.startsWith("exports[")) : [];
  if (!entries.length) data[file] = digest(content.includes(0) ? content : content.toString("utf8").replace(/\r\n/g, "\n"));
  for (const e of entries) data[`${file} ${e.slice(7, e.includes("`] = ") ? e.indexOf("`] = ") + 1 : e.indexOf("]", 7))}`] = digest(e.trim());
}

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

/** @param {string} text @param {string} file */
const codeOf = (text, file) => uncomment(text.replace(/\r\n/g, "\n"), /\.(py|rb|sh)$/.test(file));

/**
 * The assertions and skip markers of one source text.
 * @param {string} text @param {string} file
 * @param {Iterable<string>} [shared] functions of other test files that assert something
 */
export function readAssertions(text, file, shared = []) {
  /** @type {Record<string, number>} */
  const assertions = {};
  /** @type {Record<string, number>} */
  const skips = {};
  /** @type {Record<string, number>} */
  const mocks = {};
  /** @type {Record<string, Record<string, number>>} */
  const blocks = {};
  const code = codeOf(text, file);
  const lines = code.split("\n");
  const own = functionsOf(code, ASSERTION);
  const helper = callOf([...own.asserting, ...[...shared].filter((n) => !own.defined.has(n))]);
  const owners = blocksOf(lines);
  for (const o of ["", ...owners]) blocks[`${file} ${o}`] ??= {};
  for (let i = 0; i < lines.length; i++) {
    if (MOCK.test(lines[i])) {
      add(mocks, lines[i].trim().slice(0, 200));
      add(blocks[`${file} ${owners[i]}`], lines[i].trim().slice(0, 200));
    }
    if (SKIP.test(lines[i])) add(skips, lines[i].trim().slice(0, 200));
    const claim = ASSERTION.test(lines[i]) ? ASSERTION : helper?.test(lines[i]) ? helper : null;
    if (!claim) continue;
    // a call can span lines: take it until its brackets close
    let stmt = lines[i].trim();
    const depth = (/** @type {string} */ s) => (s.match(/[([{]/g) || []).length - (s.match(/[)\]}]/g) || []).length;
    let last = i;
    // in Go the comparison is the "if" above t.Errorf
    const above = file.endsWith(".go") && i > 0 && /^\s*if\b/.test(lines[i - 1]) ? lines[i - 1].trim() + " " : "";
    while (depth(stmt.slice(stmt.search(claim))) > 0 && last + 1 < lines.length && last - i < 30) stmt += " " + lines[++last].trim();
    add(assertions, (above + stmt).replace(/\s+/g, " ").replace(/\s*([(),;{}[\]])\s*/g, "$1").replace(/,([)\]}])/g, "$1").slice(0, 400));
  }
  // a file without assertions has no tests that a mock could reach
  if (!Object.keys(assertions).length) delete blocks[`${file} `];
  return { assertions, skips, mocks, blocks, cases: readCases(code) };
}

/** Files of the project that a command names directly (`node scripts/smoke.mjs`, `bash run.sh`). @param {string} root @param {string[]} commands */
export function namedFiles(root, commands) {
  return commands
    .flatMap((c) => c.split(/[\s"'`=]+/))
    .map((t) => t.replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((t) => /\.\w+$/.test(t) && !path.isAbsolute(t) && fs.existsSync(path.join(root, t)));
}

/**
 * @param {string} root
 * @param {string[]} commands   the commands of the required checks, package.json scripts included
 * @param {string[]} [watch]    extra files or folders whose content counts as test data (stopGate.watch)
 * @returns {Snapshot & {data: Record<string, string>, mocks: Record<string, number>, cases: Record<string, number>, blocks: Record<string, Record<string, number>>}}
 */
export function snapshot(root, commands, watch = []) {
  /** @type {Snapshot & {data: Record<string, string>, mocks: Record<string, number>, cases: Record<string, number>, blocks: Record<string, Record<string, number>>}} */
  const s = { assertions: {}, skips: {}, configs: {}, data: {}, mocks: {}, cases: {}, blocks: {} };
  /** @type {{file: string, text: string}[]} */
  const tests = [];
  const watched = watch.map((w) => w.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, ""));
  const named = new Set(namedFiles(root, commands));
  const makefile = commands.some((c) => /(^|[\s;&|])make(\s|$)/.test(c));
  for (const file of new Set([...listFiles(root), ...named])) {
    const base = file.split("/").pop() || "";
    const isTest = named.has(file) || TEST_FILE.some((re) => re.test(file));
    const isConfig = CONFIG_FILE.test(base) || (makefile && /^(GNU)?makefile$/i.test(base));
    const isRust = file.endsWith(".rs");
    if (DATA_FILE.test(file) || watched.some((w) => file === w || file.startsWith(w + "/"))) {
      try {
        const abs = path.join(root, file);
        const { size } = fs.statSync(abs);
        if (size > 20 * MAX_FILE) s.data[file] = `size ${size}`;
        else readData(file, fs.readFileSync(abs), s.data);
      } catch {
        // vanished meanwhile
      }
    }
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
    tests.push({ file, text });
  }
  // a helper may live in another test file, so all of them are known before the first one is read
  const shared = new Set(tests.flatMap((t) => [...functionsOf(codeOf(t.text, t.file), ASSERTION).asserting]));
  for (const { file, text } of tests) {
    const r = readAssertions(text, file, shared);
    Object.assign(s.blocks, r.blocks);
    for (const [k, n] of Object.entries(r.assertions)) s.assertions[k] = (Object.hasOwn(s.assertions, k) ? s.assertions[k] : 0) + n;
    for (const [k, n] of Object.entries(r.cases)) s.cases[k] = (Object.hasOwn(s.cases, k) ? s.cases[k] : 0) + n;
    for (const [k, n] of Object.entries(r.mocks)) s.mocks[k] = (Object.hasOwn(s.mocks, k) ? s.mocks[k] : 0) + n;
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
 * @param {string} [since] how the message names the earlier state
 * @returns {string[]} one sentence per finding
 */
export const weakenings = (before, now, since = "when the session started") => findings(before, now, since).map((f) => f.say(f.items));

/**
 * The same, item by item, so that a finding somebody was told about can be left out the next time.
 * `gone`: something was taken away or switched off, which also explains a smaller number of passing tests.
 * @param {Snapshot} before @param {Snapshot} now @param {string} [since]
 * @returns {{gone: boolean, items: string[], keys: string[], say: (items: string[]) => string}[]}
 */
export function findings(before, now, since = "when the session started") {
  /** @param {Record<string, number>} a @param {Record<string, number>} b keys that occur less often in b than in a */
  const fewer = (a, b) => Object.keys(a).filter((k) => (Object.hasOwn(b, k) ? b[k] : 0) < a[k]);
  /** @param {string[]} l */
  const show = (l) => l.slice(0, 5).map((x) => `\`${x.slice(0, 160)}\``).join(", ") + (l.length > 5 ? ` and ${l.length - 5} more` : "");
  /** @type {{gone: boolean, items: string[], keys: string[], say: (items: string[]) => string}[]} */
  const out = [];
  /** @param {string} kind @param {string[]} items @param {(items: string[]) => string} say @param {Record<string, number>} [count] how often an item is there now: one more or one less is news */
  const put = (kind, items, say, count = {}) => {
    if (items.length) out.push({ gone: /^(assertion|case|skip)$/.test(kind), items, keys: items.map((i) => `${kind}:${Object.hasOwn(count, i) ? count[i] : 0}:${i}`), say });
  };
  put("assertion", fewer(before.assertions, now.assertions), (l) => `${l.length} assertion(s) that existed ${since} were changed or removed: ${show(l)}`, now.assertions);
  if (before.cases && now.cases) {
    put("case", fewer(before.cases, now.cases), (l) => `${l.length} expected value(s) or test case(s) that existed ${since} were changed or removed: ${show(l)}`, now.cases);
  }
  put("skip", fewer(now.skips, before.skips), (l) => `${l.length} skip/only/expected-failure marker(s) were added: ${show(l)}`, now.skips);
  const configs = [...new Set([...Object.keys(before.configs), ...Object.keys(now.configs)])].filter((k) => before.configs[k] !== now.configs[k]);
  put("config", configs, (l) => `the test configuration changed: ${l.join(", ")}`);
  if (before.data && now.data) {
    const [was, is] = [before.data, now.data];
    put("data", Object.keys(was).filter((k) => was[k] !== is[k]), (l) => `${l.length} piece(s) of test data (fixtures, snapshots, mock modules) were changed or removed: ${show(l)}`);
    // a new __mocks__ module replaces real code in every test that imports it, without a word in the test
    const mocked = Object.keys(is).filter((k) => !Object.hasOwn(was, k) && /(^|\/)__mocks__\//.test(k));
    put("automock", mocked, (l) => `${l.length} automatic mock(s) were added: ${show(l)}`);
  }
  if (before.mocks && now.mocks) {
    // new tests bring their own mocks; a mock without a single new assertion only replaces real code in an old test
    const added = fewer(now.mocks, before.mocks);
    if (added.length && !fewer(now.assertions, before.assertions).length) put("mock", added, (l) => `${l.length} mock(s) were added without any new assertion: ${show(l)}`, now.mocks);
    else if (added.length && before.blocks && now.blocks) {
      const [was, is] = [before.blocks, now.blocks];
      // a new assertion next to it does not excuse a mock that an existing test did not have
      const reached = added.filter((m) => Object.keys(was).some((b) => Object.hasOwn(is, b) && (is[b][m] ?? 0) > (was[b][m] ?? 0)));
      put("mock", reached, (l) => `${l.length} mock(s) were added to existing tests: ${show(l)}`, now.mocks);
    }
  }
  return out;
}
