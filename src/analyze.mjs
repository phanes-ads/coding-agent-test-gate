// @ts-check
import { DEFAULTS } from "./config.mjs";

/**
 * @typedef {Object} AnalyzeInput
 * @property {string} text                Full stdout + stderr of the run.
 * @property {number|null} code           Exit code (null when killed).
 * @property {string|null} [signal]
 * @property {boolean} [timedOut]
 * @property {number} [timeoutMs]
 * @property {import("./config.mjs").Check} [check]
 * @property {Partial<import("./config.mjs").Config>} [options]
 */

const ERROR_WORDS = /\b(error|Error|ERROR|TypeError|ReferenceError|SyntaxError|failed|FAILED|Traceback|panic|AssertionError)\b/;

/**
 * Turns the raw output of a run into a verdict. Pure: no I/O, so it is easy to test.
 * A run passes ONLY when nothing contradicts it: no timeout, no signal, exit code 0, the expected summary line
 * present (when required) and zero failing lines. Absence of proof is never a pass.
 * @param {AnalyzeInput} input
 */
export function analyze({ text, code, signal = null, timedOut = false, timeoutMs, check = {}, options = {} }) {
  const contextLines = options.contextLines ?? DEFAULTS.contextLines;
  const tailLines = options.tailLines ?? DEFAULTS.tailLines;
  const okRe = new RegExp(check.okLine ?? options.okLine ?? DEFAULTS.okLine);
  const failRe = new RegExp(check.failLine ?? options.failLine ?? DEFAULTS.failLine);
  const summaryRe = check.expectSummary ? new RegExp(check.expectSummary) : null;

  const lines = text.split(/\r?\n/);
  const okCount = lines.filter((l) => okRe.test(l)).length;
  /** @type {number[]} */
  const failIdx = [];
  lines.forEach((l, i) => {
    if (failRe.test(l)) failIdx.push(i);
  });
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
  } else if (failIdx.length) {
    reason = `${failIdx.length} failing line(s) with exit code 0`;
  }
  const ok = reason === null;

  // Every failing line is reported with its following context, never truncated.
  const failures = failIdx.map((i) => ({ line: lines[i], context: lines.slice(i + 1, i + 1 + contextLines) }));

  /** @type {string[]} */
  const evidence = [];
  if (!ok && failIdx.length === 0) {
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
    evidence.push("--- tail ---", ...lines.slice(-tailLines));
  }

  return {
    ok,
    reason,
    exitCode,
    counts: { ok: okCount, fail: failIdx.length },
    summary,
    failures,
    evidence: evidence.length ? evidence : undefined,
  };
}
