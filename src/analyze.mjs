// @ts-check
import { DEFAULTS } from "./config.mjs";
import { FORMATS, parseFormat } from "./formats.mjs";

/**
 * @typedef {Object} AnalyzeInput
 * @property {string} text                Full stdout + stderr of the run.
 * @property {number|null} code           Exit code (null when killed).
 * @property {string|null} [signal]
 * @property {boolean} [timedOut]
 * @property {number} [timeoutMs]
 * @property {number} [omittedBytes]      Bytes dropped from the middle of the text because the output was too big.
 * @property {import("./config.mjs").Check} [check]
 * @property {Partial<import("./config.mjs").Config>} [options]
 */

// colour and cursor sequences (CSI) and OSC titles/hyperlinks: they sit in front of "FAIL" or "ℹ tests" and defeat the anchored patterns
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/** @param {string} name @param {string} source */
function compile(name, source) {
  try {
    return new RegExp(source);
  } catch (e) {
    throw new Error(`"${name}" is not a valid regular expression (${source}): ${/** @type {Error} */ (e).message}`);
  }
}

const ERROR_WORDS = /\b(error|Error|ERROR|TypeError|ReferenceError|SyntaxError|failed|FAILED|Traceback|panic|AssertionError)\b/;

/**
 * Turns the raw output of a run into a verdict. Pure: no I/O, so it is easy to test.
 * A run passes ONLY when nothing contradicts it: no timeout, no signal, exit code 0, the expected summary line
 * present (when required) and zero failing tests or lines. Absence of proof is never a pass.
 * @param {AnalyzeInput} input
 */
export function analyze({ text, code, signal = null, timedOut = false, timeoutMs, omittedBytes = 0, check = {}, options = {} }) {
  const contextLines = options.contextLines ?? DEFAULTS.contextLines;
  const tailLines = options.tailLines ?? DEFAULTS.tailLines;
  const okRe = compile("okLine", check.okLine ?? options.okLine ?? DEFAULTS.okLine);
  const failRe = compile("failLine", check.failLine ?? options.failLine ?? DEFAULTS.failLine);
  const summaryRe = check.expectSummary ? compile("expectSummary", check.expectSummary) : null;
  const allowNoTests = check.allowNoTests ?? options.allowNoTests ?? false;
  const formatName = check.format ?? options.format ?? "auto";

  const lines = text.replace(ANSI, "").split(/\r?\n/);
  const parsed = formatName === "lines" ? null : parseFormat(lines, formatName, contextLines);

  const okCount = lines.filter((l) => okRe.test(l)).length;
  /** @type {number[]} */
  const failIdx = [];
  lines.forEach((l, i) => {
    if (failRe.test(l)) failIdx.push(i);
  });
  const lineFailures = failIdx.map((i) => ({ line: lines[i], context: lines.slice(i + 1, i + 1 + contextLines) }));

  // A recognised test-tool format gives exact counts and the failing tests; otherwise the line patterns decide.
  const counts = parsed ? parsed.counts : { ok: okCount, fail: failIdx.length };
  // With a recognised format a printed "FAIL ..." line is only output of the code under test, not a verdict.
  const failing = parsed ? Math.max(parsed.counts.fail, parsed.failures.length) : failIdx.length;
  const summary = summaryRe ? (lines.find((l) => summaryRe.test(l)) ?? null) : null;

  /** @type {string|null} */
  let reason = null;
  let exitCode = code;
  if (timedOut) {
    reason = `timeout after ${timeoutMs} ms`;
    exitCode = 124;
  } else if (signal) {
    reason = `killed by signal ${signal}`;
    exitCode = 128;
  } else if (code !== 0) {
    reason = `exit code ${code}`;
  } else if (summaryRe && summary === null) {
    reason = `missing summary line matching ${summaryRe} - the script did not finish`;
  } else if (failing > 0) {
    reason = parsed ? `${failing} failing test(s) with exit code 0` : `${failing} failing line(s) with exit code 0`;
  } else if (!parsed && Object.hasOwn(FORMATS, formatName)) {
    // the config says which tool prints here; exit 0 without its report means the tool did not run
    reason = `no ${formatName} report in the output, although the check declares that format`;
  } else if (omittedBytes > 0 && !parsed && !summaryRe) {
    // the dropped middle could hold a failing line, and nothing at the end proves otherwise
    reason = `${omittedBytes} bytes of output were dropped (over outputLimitBytes) and no test format or expectSummary proves the run complete`;
  } else if (parsed && parsed.total === 0 && !allowNoTests) {
    // "0 tests, 0 failures" proves nothing: a wrong glob or a deleted suite looks exactly like this
    reason = "no tests ran (the tool reported 0 tests); set allowNoTests if that is expected";
  }
  const ok = reason === null;
  const failures = parsed && (ok || parsed.failures.length) ? parsed.failures : lineFailures;

  /** @type {string[]} */
  const evidence = [];
  // node:test says only 'test failed' about a file that did not load; the real error stands elsewhere in the output
  const isBare = (/** @type {{context: string[]}} */ f) => f.context.every((l) => /^\s*('test failed')?\s*$/.test(l));
  // a linter prints its findings first and the line with the mark last ("✖ 2 problems"): what explains it stands above
  const summaryOnly = !parsed && failures.length > 0 && failures.every(isBare);
  if (!ok && (failures.length === 0 || summaryOnly || (parsed && failures.some(isBare)))) {
    const seen = new Set();
    lines.forEach((l, i) => {
      if (!ERROR_WORDS.test(l)) return;
      for (let j = Math.max(0, i - 2); j < Math.min(lines.length, i + 1 + contextLines); j++) {
        if (!seen.has(j)) {
          seen.add(j);
          evidence.push(lines[j]);
        }
      }
    });
    if (!failures.length) evidence.push("--- tail ---", ...lines.slice(-tailLines));
    else if (summaryOnly) {
      const from = Math.max(0, lines.length - tailLines);
      evidence.push(...lines.slice(from).filter((l, i) => l.trim() && !seen.has(from + i)));
    }
  }

  return {
    ok,
    reason,
    exitCode,
    format: parsed ? parsed.format : null,
    counts,
    summary,
    failures,
    evidence: evidence.length ? evidence : undefined,
  };
}
