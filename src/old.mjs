// @ts-check

/** A program that runs tests, names every one that fails, and does nothing else. */
const RUNNER = new RegExp(
  "^(?:(?:(?:npx )?cross-env )?(?:[A-Za-z_]\\w*=\\S* )*)" +
    "(?:(?:npx|bunx|pnpx)(?: -\\S+)* |(?:pnpm|yarn|bun) (?:exec |dlx |x )?|(?:uv|poetry|pipenv|hatch) run )?" +
    "(?:node(?: -\\S+(?: [^\\s-]\\S*)?)*? --test(?= |$)|(?:node(?: -\\S+)* )?(?:\\S*[\\\\/])?(?:jest|vitest|mocha|_mocha)(?:\\.[cm]?js|\\.cmd)?(?= |$)|(?:\\S*[\\\\/])?(?:python[\\d.]*|py)(?:\\.exe)?(?: -\\w+)* -m (?:pytest|unittest)(?= |$)|(?:\\S*[\\\\/])?pytest(?:\\.exe)?(?= |$)|go test(?= |$))",
);
const SCRIPT = /^(npm|pnpm|yarn|bun) /;
/** It stops at the first failure, picks its tests by the last result, or fails for a reason that is no test. */
const PARTIAL = /(^| )(-f|-x|-b|-o|-failfast|--(bail|failfast|exitfirst|maxfail|stepwise|sw|lf|last-failed|ff|failed-first|onlyFailures|onlyChanged|changed|lastCommit|coverage|cov|cov-fail-under|check-coverage|experimental-test-coverage)(?=[ =.-]|$)|--no-exit)/;
/** npm test in several packages: one report for each, and the first that fails can end it. */
const SEVERAL = /(^| )(-ws?|-r|-F|--workspaces?|--recursive|--filter|--parallel)(?=[ =]|$)/;

/**
 * Would every failure of this command show up by name? Only what is known to work is accepted: one test runner, directly
 * or behind a package.json script. Anything else can hide a new failure behind an old one.
 * @param {any} def a check definition
 */
export function namesAll(def) {
  const scripts = def?.scripts ?? {};
  const good = (/** @type {string} */ text) => {
    const bare = String(text ?? "").replace(/"[^"]*"|'[^']*'/g, "x").replace(/\s+/g, " ").trim();
    if (/[;|\n]|(^|[^&>])&([^&\d]|$)/.test(bare)) return false;
    const steps = bare.split("&&").map((s) => s.trim());
    const last = /** @type {string} */ (steps.pop());
    // a build in front is fine: when it fails, no test runs and nothing is compared
    if (steps.some((s) => RUNNER.test(s) || SCRIPT.test(s))) return false;
    if (PARTIAL.test(last) || (/pytest/.test(last) && / -[a-z]*x/.test(last))) return false;
    return RUNNER.test(last) || (SCRIPT.test(last) && !SEVERAL.test(last) && Object.keys(scripts).length > 0);
  };
  return (
    good(def?.cmd) &&
    Object.entries(scripts).every(([key, text]) => {
      const [, dir, hook, of] = key.match(/^(.* )?(pre|post)?(.+)$/) ?? [];
      const isHook = hook && Object.hasOwn(scripts, (dir ?? "") + of);
      // npm leaves out what comes after a failed test
      return isHook ? hook === "pre" : good(text);
    })
  );
}

/**
 * Was everything that fails now broken before the session already? The only proof is a run on the project itself, on
 * exactly the state the session began with. Every doubt counts against it: "still red, as before" must never cover a
 * failure of this session.
 * @param {import("./baseline.mjs").Red} red what fails now @param {import("./baseline.mjs").Red | null} old what failed at the start
 * @param {{def: any, passed: boolean, late: boolean}} start
 * @returns {{old?: boolean, drop?: number, why?: string}}
 */
export function oldOrNew(red, old, { def, passed, late }) {
  const few = (/** @type {string[]} */ l) => `${l.slice(0, 5).join(", ")}${l.length > 5 ? ` and ${l.length - 5} more` : ""}`;
  if (passed) return { why: `it passed when the session started, so this is new: ${few(red.failing)}` };
  if (!old) return { why: `failing: ${few(red.failing)}. ${late ? "The gate came into this session late" : "There is no run from before this session"}, so nobody can prove which of these are old. Do not repair what you did not break: name it to the user, who can run the check before the next session` };
  const left = [...old.failing];
  const fresh = red.failing.filter((t) => !left.includes(t) || !left.splice(left.indexOf(t), 1));
  if (fresh.length) return { why: `new since the session started: ${few(fresh)}` };
  if (red.fail > old.fail) return { why: `${red.fail} failures now, ${old.fail} when the session started` };
  const named = [red, old].every((r) => r.failing.length > 0 && r.failing.length >= r.fail);
  // mocha exits with the number of failures
  const sameEnd = red.exitCode === old.exitCode || [red, old].every((r) => r.exitCode === r.fail);
  if (!named || !sameEnd || !namesAll(def)) return { why: "the tests that fail by name failed before the session too, but the report does not name everything that can fail in this command, so something new can hide behind them. Look at the log and tell the user" };
  if (red.ok < old.ok) return { drop: old.ok - red.ok };
  return { old: true };
}
