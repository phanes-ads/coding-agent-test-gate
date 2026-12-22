// @ts-check
// Parsers for the output of test tools. Every parser here was written against REAL output captured from the tool
// (see test/fixtures/formats). A tool that is not listed is still fully supported through the exit code and the
// line patterns; add a parser only with a real captured sample.

/**
 * @typedef {Object} Parsed
 * @property {string} format
 * @property {{ok: number, fail: number}} counts
 * @property {number} total                 Tests the tool says it ran (skipped ones included). 0 means nothing was verified.
 * @property {{line: string, context: string[], location?: string}[]} failures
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

/** @param {string[]} lines @param {RegExp} re @returns {number|null} */
function lastNumber(lines, re) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(re);
    if (m) return Number(m[1]);
  }
  return null;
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
    if (plans.length === 1) {
      const planned = Number(plans[0].slice(3).match(/^\d+/)?.[0]);
      if (planned !== results.length) failures.push({ line: `plan ${plans[0].trim()} but ${results.length} result(s) were reported`, context: [] });
    }
    const pass = lastNumber(lines, /^# pass\s+(\d+)/);
    const fail = lastNumber(lines, /^# fail\s+(\d+)/);
    return { format: "tap", counts: { ok: pass ?? okLines, fail: fail ?? failures.length }, total: results.length, failures };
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
    const ran = lastNumber(lines, /^Ran (\d+) tests? in/) ?? 0;
    // the verdict line is "OK", "OK (skipped=N)" or "FAILED (failures=F, errors=E, skipped=S)"
    const status = lines.find((l) => /^(OK|FAILED)( \(.*\))?$/.test(l)) || "";
    const num = (/** @type {string} */ k) => Number((status.match(new RegExp(`${k}=(\\d+)`)) || [])[1] || 0);
    const fail = num("failures") + num("errors");
    const skipped = num("skipped");
    /** @type {Parsed["failures"]} */
    const failures = [];
    lines.forEach((l, i) => {
      if (/^(FAIL|ERROR): /.test(l)) {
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
const PYTEST_SUMMARY = /^(?:=+ )?((?:\d+ \w+(?:, )?)+|no tests ran)(?: in [\d.]+s)(?: \([^)]*\))?(?: =+)?$/;
const pytest = {
  name: "pytest",
  detect: (lines) => lines.some((l) => PYTEST_SUMMARY.test(l) && /passed|failed|error|skipped|xfailed|xpassed|deselected|no tests ran/.test(l)),
  parse(lines, contextLines) {
    const summary = [...lines].reverse().find((l) => PYTEST_SUMMARY.test(l)) || "";
    /** @param {RegExp} re */
    const n = (re) => Number((summary.match(re) || [])[1] || 0);
    const passed = n(/(\d+) passed/);
    const failed = n(/(\d+) failed/) + n(/(\d+) errors?\b/);
    const total = passed + failed + n(/(\d+) skipped/) + n(/(\d+) xfailed/) + n(/(\d+) xpassed/);
    /** @type {Parsed["failures"]} */
    const failures = [];
    lines.forEach((l) => {
      const m = l.match(/^(FAILED|ERROR) (\S+)/);
      if (!m) return;
      const name = m[2].split("::").pop() || m[2];
      // the block of this test: "____ name ____" up to the next block header or "====" line
      const head = lines.findIndex((x) => /^_{2,} .+ _{2,}$/.test(x) && x.includes(name));
      const context = head >= 0 ? take(lines, head + 1, contextLines, (x) => /^_{3,} .+ _{3,}$/.test(x) || /^={3,}/.test(x)) : [];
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
const JEST_TESTS = /^Tests:\s+((?:\d+ \w+(?:, )?)+)$/;
const jest = {
  name: "jest",
  detect: (lines) => lines.some((l) => JEST_TESTS.test(l)) && lines.some((l) => /^Test Suites:\s/.test(l)),
  parse(lines, contextLines) {
    const row = lines.filter((l) => JEST_TESTS.test(l)).pop() || "";
    /** @param {string} k */
    const n = (k) => Number((row.match(new RegExp(`(\\d+) ${k}`)) || [])[1] || 0);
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

export const FORMATS = Object.freeze({ "node-test": nodeSpec, tap, unittest, pytest, jest });

/**
 * @param {string[]} lines
 * @param {string} name   "auto" tries every parser in order; a name picks one; anything else returns null.
 * @param {number} contextLines
 * @returns {Parsed|null}
 */
export function parseFormat(lines, name, contextLines) {
  if (name === "auto") {
    for (const f of Object.values(FORMATS)) if (f.detect(lines)) return f.parse(lines, contextLines);
    return null;
  }
  const f = /** @type {any} */ (FORMATS)[name];
  return f && f.detect(lines) ? f.parse(lines, contextLines) : null;
}
