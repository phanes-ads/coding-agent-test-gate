// @ts-check
// Parsers for the output of test tools. Every parser here was written against REAL output captured from the tool
// (see test/fixtures/formats). A tool that is not listed is still fully supported through the exit code and the
// line patterns; add a parser only with a real captured sample.

/**
 * @typedef {Object} Parsed
 * @property {string} format
 * @property {{ok: number, fail: number}} counts
 * @property {number} total                 Tests the tool says it ran (skipped ones included). 0 means nothing was verified.
 * @property {{line: string, context: string[], location?: string, group?: string}[]} failures
 */

/** @param {string[]} lines @param {number} from @param {number} max @param {(l: string) => boolean} stop */
function take(lines, from, max, stop) {
  const out = [];
  for (let j = from; j < lines.length && out.length < max; j++) {
    if (stop(lines[j])) break;
    out.push(lines[j]);
  }
  return out;
}

/** Sum of the first capture group over every matching line (a command can run several suites one after another). @param {string[]} lines @param {RegExp} re @returns {number|null} */
function sumNumber(lines, re) {
  let total = null;
  for (const l of lines) {
    const m = l.match(re);
    if (m) total = (total ?? 0) + Number(m[1]);
  }
  return total;
}

/**
 * node:test default (spec) reporter. Summary lines: "ℹ pass N" / "ℹ fail N". Failures are repeated, with details,
 * in the "✖ failing tests:" section, each block starting with "test at <file>:<line>:<col>".
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const nodeSpec = {
  name: "node-test",
  detect: (lines) => lines.some((l) => /^ℹ tests \d+/.test(l)) && lines.some((l) => /^ℹ fail \d+/.test(l)),
  parse(lines, contextLines) {
    const pass = sumNumber(lines, /^ℹ pass (\d+)/) ?? 0;
    // a cancelled test (for example one that hit its own timeout) did not pass
    const fail = (sumNumber(lines, /^ℹ fail (\d+)/) ?? 0) + (sumNumber(lines, /^ℹ cancelled (\d+)/) ?? 0);
    const total = sumNumber(lines, /^ℹ tests (\d+)/) ?? 0;
    /** @type {Parsed["failures"]} */
    const failures = [];
    // the details name a nested test without its group; the tree above has it, and the duration makes the line unique
    /** @type {Map<string, string>} */
    const groups = new Map();
    /** @type {string[]} */
    const open = [];
    for (const l of lines) {
      const m = l.match(/^((?: {2})*)([▶✖]) (.+)$/);
      if (!m) continue;
      const depth = m[1].length / 2;
      if (m[2] === "▶") open.splice(depth, open.length, m[3]);
      else if (depth) groups.set(l.trim(), open.slice(0, depth).join(" > "));
    }
    // a command can print several reports (a; b): read the details of every "failing tests" section
    const sections = lines.flatMap((l, i) => (/^✖ failing tests:/.test(l) ? [i] : []));
    if (sections.length) {
      for (const section of sections) {
        for (let i = section + 1; i < lines.length; i++) {
          if (/^ℹ /.test(lines[i])) break;
          if (!/^✖ /.test(lines[i])) continue;
          // a failing TODO test is expected to fail: the tool does not count it either
          if (/ # TODO\b/.test(lines[i])) continue;
          const prev = lines[i - 1] || "";
          const loc = prev.match(/^test at (.+)$/);
          failures.push({
            line: lines[i],
            context: take(lines, i + 1, contextLines, (l) => /^test at /.test(l)),
            ...(loc ? { location: loc[1] } : {}),
            ...(groups.has(lines[i]) ? { group: groups.get(lines[i]) } : {}),
          });
        }
      }
    } else {
      lines.forEach((l, i) => {
        if (/^\s*✖ /.test(l) && !/ # TODO\b/.test(l)) failures.push({ line: l.trim(), context: take(lines, i + 1, contextLines, (x) => /^\s*[✔✖] /.test(x)) });
      });
    }
    return { format: "node-test", counts: { ok: pass, fail }, total, failures };
  },
};

/**
 * TAP (version 13), as printed by `node --test --test-reporter=tap`. Top-level "not ok N - name" lines are failures;
 * the indented YAML block after them is the context.
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const tap = {
  name: "tap",
  detect: (lines) => lines.some((l) => /^TAP version \d+/.test(l)),
  parse(lines, contextLines) {
    const directive = /\s#\s*(TODO|SKIP)\b/i;
    const results = lines.filter((l) => /^(not )?ok \d+/.test(l));
    const okLines = results.filter((l) => /^ok /.test(l) && !directive.test(l)).length;
    /** @type {Parsed["failures"]} */
    const failures = [];
    lines.forEach((l, i) => {
      // "not ok ... # TODO" is a test that is allowed to fail
      if (/^not ok \d+/.test(l) && !directive.test(l)) {
        failures.push({ line: l, context: take(lines, i + 1, contextLines, (x) => /^(ok|not ok) \d+|^# Subtest|^1\.\.\d+/.test(x)) });
      }
    });
    // a stream that stops early (a crash, a cut pipe) announces more tests than it delivers, or bails out
    const bail = lines.findIndex((l) => /^Bail out!/i.test(l));
    if (bail >= 0) failures.push({ line: lines[bail], context: lines.slice(bail + 1, bail + 1 + contextLines) });
    const plans = lines.filter((l) => /^1\.\.\d+/.test(l));
    const streams = lines.filter((l) => /^TAP version \d+/.test(l)).length;
    if (plans.length === streams) {
      const planned = sumNumber(plans, /^1\.\.(\d+)/);
      if (planned !== results.length) failures.push({ line: `plan 1..${planned} but ${results.length} result(s) were reported`, context: [] });
    }
    // the totals a tool prints are only trusted when every stream has them
    const passes = lines.filter((l) => /^# pass\s+\d+/.test(l)).length;
    const pass = passes === streams ? sumNumber(lines, /^# pass\s+(\d+)/) : null;
    return { format: "tap", counts: { ok: pass ?? okLines, fail: Math.max(sumNumber(lines, /^# fail\s+(\d+)/) ?? 0, failures.length) }, total: results.length, failures };
  },
};

/**
 * Python unittest. "Ran N tests in Xs" then "OK" or "FAILED (failures=F, errors=E, skipped=S)".
 * Failures are the "FAIL: ..." / "ERROR: ..." headers, followed by the traceback.
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const unittest = {
  name: "unittest",
  detect: (lines) => lines.some((l) => /^Ran \d+ tests? in [\d.]+s$/.test(l)),
  parse(lines, contextLines) {
    const ran = sumNumber(lines, /^Ran (\d+) tests? in/) ?? 0;
    // the verdict line is "OK", "OK (skipped=N)" or "FAILED (failures=F, errors=E, skipped=S)"
    const statuses = lines.filter((l) => /^(OK|FAILED)( \(.*\))?$/.test(l));
    const num = (/** @type {string} */ k) => sumNumber(statuses, new RegExp(`(?:\\(|, )${k}=(\\d+)`)) ?? 0;
    const fail = Math.max(num("failures") + num("errors") + num("unexpected successes"), statuses.some((l) => l.startsWith("FAILED")) ? 1 : 0);
    // an expected failure is neither a pass nor a failure
    const skipped = num("skipped") + num("expected failures");
    /** @type {Parsed["failures"]} */
    const failures = [];
    lines.forEach((l, i) => {
      // the header of a failure stands under a rule; anything else was printed by the code under test
      if (/^(FAIL|ERROR): /.test(l) && /^={20,}$/.test(lines[i - 1] ?? "")) {
        failures.push({ line: l, context: take(lines, i + 1, contextLines, (x) => /^={20,}$/.test(x) || /^Ran \d+ tests?/.test(x)) });
      }
    });
    return { format: "unittest", counts: { ok: Math.max(0, ran - fail - skipped), fail }, total: ran, failures };
  },
};

/**
 * pytest. The last line is "N passed, M failed, ... in 0.08s" (wrapped in "=" signs unless -q) or "no tests ran in 0.02s".
 * Failures are the "FAILED path::test - message" and "ERROR path::test" lines of the short summary; the traceback
 * block with the test's name is the context. skipped, xfailed and deselected are neither passes nor failures.
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const PYTEST_SUMMARY = /^(?:=+ )?((?:\d+ [a-z]+(?: [a-z]+)?(?:, )?)+|no tests ran)(?: in [\d.]+s)(?: \([^)]*\))?(?: =+)?$/;
/** "____ test_name ____"; a long name leaves a single underscore on each side. "_ _ _ _" only separates traceback entries. @param {string} l */
const pytestTitle = (l) => (/^(_ )+_?$/.test(l) ? null : (l.match(/^_+ (.+) _+$/) ?? [null, null])[1]);
const pytest = {
  name: "pytest",
  detect: (lines) => lines.some((l) => PYTEST_SUMMARY.test(l) && /passed|failed|error|skipped|xfailed|xpassed|deselected|no tests ran/.test(l)),
  parse(lines, contextLines) {
    const summaries = lines.filter((l) => PYTEST_SUMMARY.test(l));
    /** @param {RegExp} re */
    const n = (re) => sumNumber(summaries, re) ?? 0;
    const passed = n(/(\d+) passed/);
    const failed = n(/(\d+) failed/) + n(/(\d+) errors?\b/);
    const total = passed + failed + n(/(\d+) skipped/) + n(/(\d+) xfailed/) + n(/(\d+) xpassed/);
    /** @type {Parsed["failures"]} */
    const failures = [];
    // only the short summary names failing tests; before it, "FAILED ..." was printed by the code under test
    let named = false;
    lines.forEach((l) => {
      if (/^=+ short test summary info =+$/.test(l)) named = true;
      else if (PYTEST_SUMMARY.test(l)) named = false;
      const m = named && l.match(/^(FAILED|ERROR) (\S+)/);
      if (!m) return;
      const name = m[2].split("::").pop() || m[2];
      // the block of this test: "____ name ____" up to the next block header or "====" line
      const titles = (/** @type {(title: string) => boolean} */ ok) => lines.findIndex((x) => ok(pytestTitle(x) ?? ""));
      let head = titles((t) => t.split(/[. ]/).pop() === name || t.endsWith(`.${name}`) || t.endsWith(` ${name}`) || t === name);
      if (head < 0) head = titles((t) => t.includes(name));
      // the error stands at the END of the block; the source of a parametrised test can be longer than the context
      const block = head >= 0 ? take(lines, head + 1, 2000, (x) => pytestTitle(x) !== null || /^={3,}/.test(x)) : [];
      const context = block.length > contextLines ? block.slice(-contextLines) : block;
      failures.push({ line: l, context });
    });
    return { format: "pytest", counts: { ok: passed, fail: failed }, total, failures };
  },
};

/**
 * Jest. "Tests:  1 failed, 1 skipped, 1 passed, 3 total". A failing test is a "  ● name" block (the "FAIL ./file" header
 * above it gives the location). "● Console" blocks are console.log output, not failures. A suite that could not even
 * load ("● Test suite failed to run") counts as one failure: Jest does not count it in "Tests:".
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const JEST_NONE = /^No tests found, exiting with code 0/;
const JEST_TESTS = /^Tests:\s+((?:\d+ \w+(?:, )?)+)$/;
const jest = {
  name: "jest",
  detect: (lines) => lines.some((l) => JEST_NONE.test(l)) || (lines.some((l) => JEST_TESTS.test(l)) && lines.some((l) => /^Test Suites:\s/.test(l))),
  parse(lines, contextLines) {
    const rows = lines.filter((l) => JEST_TESTS.test(l));
    /** @param {string} k */
    const n = (k) => sumNumber(rows, new RegExp(`(\\d+) ${k}`)) ?? 0;
    /** @type {Parsed["failures"]} */
    const failures = [];
    const seen = new Set();
    let file = "";
    let unloadable = 0;
    lines.forEach((l, i) => {
      const f = l.match(/^(?:FAIL|PASS) (.+)$/);
      if (f) file = f[1].trim();
      const b = l.match(/^  ● (.+)$/);
      if (!b || /^Console\b/.test(b[1])) return;
      const key = `${file}|${b[1]}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (/^Test suite failed to run/.test(b[1])) unloadable++;
      failures.push({
        line: `● ${b[1]}`,
        context: take(lines, i + 1, contextLines, (x) => /^  ● /.test(x) || /^(FAIL|PASS) /.test(x) || /^Test Suites:/.test(x)),
        ...(file ? { location: file } : {}),
      });
    });
    return { format: "jest", counts: { ok: n("passed"), fail: n("failed") + unloadable }, total: n("total") + unloadable, failures };
  },
};

/**
 * Vitest (default reporter). "      Tests  1 failed | 3 passed (5)". Details follow " FAIL  file > suite > test" headers and end
 * at a "⎯⎯⎯" rule. A file that could not load is listed under "Failed Suites" and unhandled errors under "Errors":
 * neither is counted in "Tests", both are failures.
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const VITEST_NONE = /^No test files found, exiting with code 0/;
const VITEST_TESTS = /^\s+Tests {2}(?:\d+ \w+(?: \| )?)+(?: \(\d+\))?\s*$/;
const vitest = {
  name: "vitest",
  detect: (lines) => lines.some((l) => VITEST_NONE.test(l)) || (lines.some((l) => /^\s*Test Files {2}/.test(l)) && lines.some((l) => VITEST_TESTS.test(l) || /^\s+Tests {2}no tests/.test(l))),
  parse(lines, contextLines) {
    const rows = lines.filter((l) => VITEST_TESTS.test(l));
    /** @param {string} k */
    const n = (k) => sumNumber(rows, new RegExp(`(\\d+) ${k}`)) ?? 0;
    const suites = sumNumber(lines, /^⎯+ ?Failed Suites (\d+)/) ?? 0;
    const errors = sumNumber(lines, /^\s+Errors {2}(\d+) errors?/) ?? 0;
    const fail = n("failed") + suites + errors;
    /** @type {Parsed["failures"]} */
    const failures = [];
    lines.forEach((l, i) => {
      if (/^ ?FAIL {2}\S/.test(l)) failures.push({ line: l.trim(), context: take(lines, i + 1, contextLines, (x) => /^⎯{5,}/.test(x)) });
    });
    return { format: "vitest", counts: { ok: n("passed"), fail }, total: n("passed") + fail + n("skipped") + n("todo"), failures };
  },
};

/**
 * Mocha (spec reporter). "  2 passing (5ms)", "  1 failing", "  1 pending"; after "failing" every failure is a "  1) title" block.
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const mocha = {
  name: "mocha",
  detect: (lines) => lines.some((l) => /^ {2}\d+ passing \(\d+\w+\)$/.test(l)),
  parse(lines, contextLines) {
    const ok = sumNumber(lines, /^ {2}(\d+) passing \(/) ?? 0;
    const fail = sumNumber(lines, /^ {2}(\d+) failing$/) ?? 0;
    /** @type {Parsed["failures"]} */
    const failures = [];
    let details = false;
    lines.forEach((l, i) => {
      if (/^ {2}\d+ passing \(/.test(l)) details = false;
      else if (/^ {2}\d+ failing$/.test(l)) details = true;
      else if (details && /^ {2}\d+\) /.test(l)) {
        // the title goes on over the next lines, one suite deeper each, and ends with a colon
        let j = i + 1;
        const title = [l.trim()];
        while (!/:$/.test(lines[j - 1]) && j - i < 12 && /^ {5,}\S/.test(lines[j] ?? "")) title.push(lines[j++].trim());
        const whole = j > i + 1 && /:$/.test(lines[j - 1]);
        failures.push({
          line: whole ? title.join(" > ").replace(/:$/, "") : l.trim(),
          context: take(lines, whole ? j : i + 1, contextLines, (x) => /^ {2}\d+\) /.test(x)),
        });
      }
    });
    return { format: "mocha", counts: { ok, fail }, total: ok + fail + (sumNumber(lines, /^ {2}(\d+) pending$/) ?? 0), failures };
  },
};

/**
 * `go test`. One "ok / FAIL / ?" line per package. With -v every test has a "--- PASS:" line and tests are counted;
 * without it a passing test is invisible, so passing PACKAGES are counted. A package that failed without a failing test
 * (it did not build, it exited) is a failure of its own. A parent test is not listed next to its failing subtest.
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const GO_PACKAGE = /^(ok {2}|FAIL|\? {3})\t(\S+)(?:\t| \[|$)/;
const go = {
  name: "go",
  detect: (lines) => lines.some((l) => GO_PACKAGE.test(l)),
  parse(lines, contextLines) {
    const verbose = lines.some((l) => /^=== RUN /.test(l));
    /** @type {Parsed["failures"]} */
    const failures = [];
    let packages = 0;
    let skipped = 0;
    let passed = 0;
    let inPackage = 0;
    lines.forEach((l, i) => {
      const t = l.match(/^\s*--- (PASS|FAIL|SKIP): (\S+)/);
      if (t) {
        if (t[1] === "PASS") passed++;
        else if (t[1] === "SKIP") skipped++;
        else {
          inPackage++;
          let sub = false;
          for (let j = i + 1; j < lines.length && /^\s/.test(lines[j]); j++) if (lines[j].trim().startsWith(`--- FAIL: ${t[2]}/`)) sub = true;
          if (sub) return;
          // -v prints the messages before the result line, plain mode after it
          const start = lines.lastIndexOf(`=== RUN   ${t[2]}`, i);
          const before = start >= 0 ? take(lines, start + 1, contextLines, (x) => /^\s*(---|===) /.test(x)) : [];
          const after = take(lines, i + 1, contextLines, (x) => /^\s*(---|===) /.test(x) || GO_PACKAGE.test(x) || /^(FAIL|PASS)$/.test(x));
          failures.push({ line: l.trim(), context: [...before, ...after].slice(0, contextLines) });
        }
        return;
      }
      const p = l.match(GO_PACKAGE);
      if (!p) return;
      if (p[1] === "FAIL" && inPackage === 0) {
        const head = lines.findIndex((x) => x.startsWith(`# ${p[2]}`));
        const context = head >= 0 && head < i ? take(lines, head + 1, contextLines, (x) => /^# /.test(x) || GO_PACKAGE.test(x)) : lines.slice(Math.max(0, i - contextLines), i);
        failures.push({ line: l, context });
      }
      // the package stands below its tests: two packages can have a test of the same name
      if (inPackage) for (const f of failures.slice(-inPackage)) if (f.line.startsWith("---")) f.location ??= p[2];
      if (p[1] === "ok  " && !/\[no tests to run\]/.test(l)) packages++;
      inPackage = 0;
    });
    const ok = verbose ? passed : packages;
    return { format: "go", counts: { ok, fail: failures.length }, total: ok + failures.length + (verbose ? skipped : 0), failures };
  },
};

/**
 * `cargo test`. Every test binary prints "running N tests" and then "test result: ok. 1 passed; 0 failed; ...".
 * A binary that announced tests and never printed a result died on the way.
 * @type {{name: string, detect: (lines: string[]) => boolean, parse: (lines: string[], contextLines: number) => Parsed}}
 */
const CARGO_RESULT = /^test result: (?:ok|FAILED)\. \d+ passed; \d+ failed/;
const cargo = {
  name: "cargo",
  detect: (lines) => lines.some((l) => CARGO_RESULT.test(l)),
  parse(lines, contextLines) {
    const results = lines.filter((l) => CARGO_RESULT.test(l));
    /** @param {string} k */
    const n = (k) => sumNumber(results, new RegExp(`(\\d+) ${k}`)) ?? 0;
    /** @type {Parsed["failures"]} */
    const failures = [];
    lines.forEach((l, i) => {
      const m = l.match(/^test (.+) \.\.\. FAILED$/);
      if (!m) return;
      const head = lines.indexOf(`---- ${m[1]} stdout ----`, i);
      failures.push({ line: l, context: head >= 0 ? take(lines, head + 1, contextLines, (x) => /^---- .+ stdout ----$|^failures:$/.test(x)) : [] });
    });
    const started = lines.filter((l) => /^running \d+ tests?$/.test(l)).length;
    const lost = Math.max(0, started - results.length);
    if (lost) failures.push({ line: `${lost} test binary(ies) started but never printed a result`, context: [] });
    return { format: "cargo", counts: { ok: n("passed"), fail: n("failed") + lost }, total: n("passed") + n("failed") + n("ignored") + lost, failures };
  },
};

export const FORMATS = Object.freeze({ "node-test": nodeSpec, tap, unittest, pytest, jest, vitest, mocha, go, cargo });

/**
 * @param {string[]} lines
 * @param {string} name   "auto" uses every parser that recognises the output (one command can run several tools) and adds
 *                        their results up; a name picks one; anything else returns null.
 * @param {number} contextLines
 * @returns {Parsed|null}
 */
export function parseFormat(lines, name, contextLines) {
  const wanted = name === "auto" ? Object.values(FORMATS) : [/** @type {any} */ (FORMATS)[name]].filter(Boolean);
  const found = wanted.filter((f) => f.detect(lines)).map((f) => f.parse(lines, contextLines));
  if (found.length < 2) return found[0] ?? null;
  return {
    format: found.map((p) => p.format).join("+"),
    counts: { ok: found.reduce((a, p) => a + p.counts.ok, 0), fail: found.reduce((a, p) => a + Math.max(p.counts.fail, p.failures.length), 0) },
    total: found.reduce((a, p) => a + p.total, 0),
    failures: found.flatMap((p) => p.failures),
  };
}
