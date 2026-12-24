// @ts-check
// Many tests can fail for one reason: the full evidence of 173 failures is hundreds of kilobytes, which is exactly what
// the agent was to be spared. The report has a budget; everything that does not fit stays in the log.

/** @typedef {{line: string, context: string[], location?: string, group?: string}} Failure */

const FRAME_NOISE = /^\s*at .*(node:|node_modules)|^\s*at process\.|^\s*-{4,}\s*$/;
const TELLING = /^E {3}|^>|\b\w*(Error|Exception|Panic)\b|\b(expected|actual|received|got|left|right|panicked)\b|!==|^\s*[-+] /i;

/** @param {any} o */
const size = (o) => Buffer.byteLength(JSON.stringify(o));
/** @param {string} l @param {number} max */
const cut = (l, max) => (l.length > max ? l.slice(0, max) + " ..." : l);

/** The lines of a failure that say what went wrong. @param {string[]} context @param {number} max @param {number} [width] */
export function tellingLines(context, max, width = 300) {
  const useful = context.filter((l) => l.trim() && !FRAME_NOISE.test(l));
  const telling = useful.filter((l) => TELLING.test(l));
  return (telling.length ? telling : useful).slice(0, max).map((l) => cut(l, width));
}

/**
 * Makes a result fit into `limit` bytes. The verdict and the counts never change. In this order: full evidence for as many
 * failures as half the budget holds (at least the telling lines of the first one), the telling lines of the next ones,
 * then names only. What is left out is counted in `shortened`.
 * @template {Record<string, any>} T
 * @param {T} result @param {number} limit bytes, 0 = no limit
 * @returns {T & {shortened?: {failures: number, notListed: number}}}
 */
export function fitReport(result, limit) {
  if (!limit || size(result) <= limit) return result;
  const all = /** @type {Failure[]} */ (result.failures ?? []);
  /** @type {any} */
  const out = { ...result, failures: [], shortened: { failures: all.length, notListed: 0 } };
  if (result.evidence) out.evidence = [];
  // room for the numbers that are filled in at the end
  let left = limit - size(out) - 40;

  if (all.length) {
    const names = all.map((f) => ({ ...f, line: cut(f.line, 240), context: /** @type {string[]} */ ([]) }));
    let count = 0;
    for (const n of names) {
      // names may take two thirds of the budget, the rest is for their evidence
      if (count && left - size(n) - 1 < limit / 3) break;
      left -= size(n) + 1;
      out.failures.push(n);
      count++;
    }
    let full = left / 2;
    for (let i = 0; i < count; i++) {
      const whole = all[i].context.filter((l) => !FRAME_NOISE.test(l));
      const cost = size(whole);
      const brief = tellingLines(all[i].context, 3, 240);
      if (cost <= full && cost <= left) {
        out.failures[i].context = whole;
        full -= cost;
        left -= cost;
      } else if (size(brief) <= left) {
        out.failures[i].context = brief;
        left -= size(brief);
      }
    }
    out.shortened.notListed = all.length - count;
  }
  // a crash: the end of the output says most
  const evidence = /** @type {string[]} */ (result.evidence ?? []);
  for (let i = evidence.length - 1; i >= 0; i--) {
    const l = cut(evidence[i], 500);
    if (size(l) + 1 > left) break;
    left -= size(l) + 1;
    out.evidence.unshift(l);
  }
  return out;
}
