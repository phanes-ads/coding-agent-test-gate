// @ts-check
// Parsers for the output of test tools. Every parser here was written against REAL output captured from the tool
// (see test/fixtures/formats). A tool that is not listed is still fully supported through the exit code and the
// line patterns; add a parser only with a real captured sample.

/**
 * @typedef {Object} Parsed
 * @property {string} format
 * @property {{ok: number, fail: number}} counts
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
    const pass = lastNumber(lines, /^ℹ pass (\d+)/) ?? 0;
    const fail = lastNumber(lines, /^ℹ fail (\d+)/) ?? 0;
    /** @type {Parsed["failures"]} */
    const failures = [];
    const section = lines.findIndex((l) => /^✖ failing tests:/.test(l));
    if (section >= 0) {
      for (let i = section + 1; i < lines.length; i++) {
        if (!/^✖ /.test(lines[i])) continue;
        const prev = lines[i - 1] || "";
        const loc = prev.match(/^test at (.+)$/);
        failures.push({
          line: lines[i],
          context: take(lines, i + 1, contextLines, (l) => /^test at /.test(l)),
          ...(loc ? { location: loc[1] } : {}),
        });
      }
    } else {
      lines.forEach((l, i) => {
        if (/^\s*✖ /.test(l)) failures.push({ line: l.trim(), context: take(lines, i + 1, contextLines, (x) => /^\s*[✔✖] /.test(x)) });
      });
    }
    return { format: "node-test", counts: { ok: pass, fail }, failures };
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
    const okLines = lines.filter((l) => /^ok \d+/.test(l)).length;
    /** @type {Parsed["failures"]} */
    const failures = [];
    lines.forEach((l, i) => {
      if (/^not ok \d+/.test(l)) {
        failures.push({ line: l, context: take(lines, i + 1, contextLines, (x) => /^(ok|not ok) \d+|^# Subtest|^1\.\.\d+/.test(x)) });
      }
    });
    const pass = lastNumber(lines, /^# pass (\d+)/);
    const fail = lastNumber(lines, /^# fail (\d+)/);
    return { format: "tap", counts: { ok: pass ?? okLines, fail: fail ?? failures.length }, failures };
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
    return { format: "unittest", counts: { ok: Math.max(0, ran - fail - skipped), fail }, failures };
  },
};

export const FORMATS = Object.freeze({ "node-test": nodeSpec, tap, unittest });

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
