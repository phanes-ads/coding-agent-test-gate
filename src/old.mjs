// @ts-check

/** @typedef {{words: string[], plain: string}} Command */

/** Tools that build or look at the code and run no test: they may stand in front. */
const BUILD = new Set(["tsc", "vue-tsc", "tsup", "swc", "babel", "esbuild", "rollup", "webpack", "eslint", "prettier", "biome", "rimraf", "cd", "echo", "mkdir", "cp", "rm"]);
/** Options of node that take the next word. */
const NODE_VALUE = new Set(["--import", "-r", "--require", "--loader", "--experimental-loader", "-C", "--conditions"]);
/** They stop at the first failure, pick the tests by the last result, or fail for a reason that is no test. */
const PARTIAL = ["bail", "failfast", "failedfirst", "exitfirst", "maxfail", "stepwise", "sw", "lf", "ff", "lastfailed", "onlyfailures", "onlychanged", "changed", "lastcommit", "findrelatedtests", "coverage", "collectcoverage", "cov", "checkcoverage", "experimentaltestcoverage", "testcoverage", "testrerunfailures", "testglobalsetup", "swskip", "swreset", "overrideini"];
/** The same as single letters, which can be joined: `-vf`. @type {Record<string, RegExp>} */
const LETTERS = { jest: /[bfo]/, mocha: /b/, pytest: /[xo]/, unittest: /f/ };

/** The words of a command line without their quotes, for each step between `&&`; null for anything with more than that. @param {string} text @returns {string[][] | null} */
function stepsOf(text) {
  // what a variable holds, and what a backslash hides, is not visible here
  if (/[$%]|\\-|(^|\s)-\S*\\/.test(text)) return null;
  /** @type {string[][]} */
  const steps = [[]];
  let word = "";
  let open = false;
  const end = () => {
    if (open) steps[steps.length - 1].push(word);
    [word, open] = ["", false];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const to = text.indexOf(c, i + 1);
      if (to < 0) return null;
      word += text.slice(i + 1, to);
      open = true;
      i = to;
    } else if (/[;|`\r\n^]/.test(c)) return null;
    else if (c === "&") {
      if (text[i - 1] === ">") word += c; // 2>&1
      else if (text[i + 1] !== "&") return null;
      else {
        end();
        steps.push([]);
        i++;
      }
    } else if (c === " " || c === "\t") end();
    else {
      word += c;
      open = true;
    }
  }
  end();
  return steps.every((s) => s.length) ? steps : null;
}

/** `node_modules/.bin/jest.cmd` is jest. @param {string} [word] */
const tool = (word = "") => (word.split(/[\\/]/).pop() ?? "").replace(/\.([cm]?js|cmd|exe)$/, "");

/** Does none of these arguments leave tests out? @param {string} runner @param {string[]} args */
function whole(runner, args) {
  return args.every((a) => {
    const python = /pytest|unittest/.test(runner);
    if (!a.startsWith("-")) return !(python && a.startsWith("@")); // @file: arguments in a file
    const name = a.replace(/^-+(test\.)?/, "").split(/[=.]/)[0].replace(/-/g, "").toLowerCase();
    // Python accepts the beginning of an option as well
    const short = python && a.startsWith("--") && name.length > 0;
    if (PARTIAL.some((p) => name === p || (p.length > 2 && name.startsWith(p)) || (short && p.startsWith(name)))) return false;
    return (a.startsWith("--") && name.length > 1) || !LETTERS[runner]?.test(a.replace(/^-+/, ""));
  });
}

/** Is this one test runner that names every test that fails? @param {string[]} words */
function isRunner(words) {
  let w = [...words];
  const variables = () => {
    while (/^[A-Za-z_]\w*=/.test(w[0] ?? "")) {
      const value = w[0].slice(w[0].indexOf("=") + 1);
      if (/ADDOPTS/i.test(w[0]) || !whole("", value.split(/\s+/))) return false;
      w.shift();
    }
    return true;
  };
  if (!variables()) return false;
  const launched = () => {
    if (/^(npx|bunx|pnpx)$/.test(w[0])) {
      w.shift();
      while (/^(-y|--yes|--no|--no-install)$/.test(w[0] ?? "")) w.shift();
    } else if (/^(pnpm|yarn|bun)$/.test(w[0])) {
      w.shift();
      if (/^(exec|dlx|x)$/.test(w[0] ?? "")) w.shift();
      if (w[0] === "test") w = []; // the runner of Bun, or a script that is not there
    } else if (/^(uv|poetry|pipenv|hatch)$/.test(w[0]) && w[1] === "run") w.splice(0, 2);
  };
  launched();
  if (tool(w[0]) === "cross-env") {
    w.shift();
    if (!variables()) return false;
    launched();
  }
  let runner = tool(w.shift());
  if (runner === "node") {
    while (w[0]?.startsWith("-") && w[0] !== "--test") {
      if (!whole("node", [w[0]])) return false;
      if (NODE_VALUE.has(/** @type {string} */ (w.shift()))) w.shift();
    }
    runner = w[0] === "--test" ? "node" : tool(w[0]);
    if (runner === "node" ? w[0] !== "--test" : !/^(jest|vitest|mocha|_mocha)$/.test(runner)) return false;
    w.shift();
  } else if (/^(python[\d.]*|py)$/.test(runner)) {
    while (/^-[A-Za-z\d.]+$/.test(w[0] ?? "") && w[0] !== "-m") w.shift();
    if (w[0] !== "-m" || !/^(pytest|unittest)$/.test(w[1] ?? "")) return false;
    runner = w[1];
    w.splice(0, 2);
  } else if (runner === "go") {
    if (w.shift() !== "test") return false;
  } else if (!/^(jest|vitest|mocha|_mocha|pytest)$/.test(runner)) return false;
  return whole(runner.replace("_", ""), w);
}

/** The package.json script a command starts, and what is handed to it. @param {string[]} words @returns {{name: string, args: string[]} | null} */
function scriptCall(words) {
  const [program, ...w] = words.filter((a) => !/^(-s|--silent)$/.test(a));
  if (!/^(npm|pnpm|yarn|bun)$/.test(program)) return null;
  let run = false;
  for (;;) {
    if (/^--(prefix|dir|cwd)=/.test(w[0] ?? "")) w.shift();
    else if (/^(--prefix|--dir|--cwd|-C)$/.test(w[0] ?? "")) w.splice(0, 2);
    else if (!run && /^run(-script)?$/.test(w[0] ?? "")) run = Boolean(w.shift());
    else break;
  }
  const name = w.shift();
  if (!name || name.startsWith("-") || (program === "npm" && !run && !/^(t|tst|test)$/.test(name)) || (program === "bun" && !run)) return null;
  // npm keeps for itself what stands before `--`: `-w`, `--workspaces`
  if (program === "npm" && w.length && w[0] !== "--") return null;
  return { name: program === "npm" && /^(t|tst)$/.test(name) ? "test" : name, args: w.filter((a) => a !== "--") };
}

/**
 * Would every failure of this command show up by name? Only what is known to work is accepted: one test runner, directly
 * or behind a package.json script. Anything else can hide a new failure behind an old one.
 * @param {any} def a check definition
 */
export function namesAll(def) {
  /** @type {Record<string, string>} */
  const scripts = def?.scripts ?? {};
  /** @param {string} name the script, and the scripts of that name in other folders @returns {string[]} */
  const keys = (name) => Object.keys(scripts).filter((k) => k === name || k.endsWith(`/package.json ${name}`));
  /** @param {string} name @param {number} depth @param {(text: string, depth: number) => boolean} judge */
  const script = (name, depth, judge) => {
    const own = keys(name);
    // npm leaves out what comes after a failed test
    return depth < 10 && own.length > 0 && !keys(`post${name}`).length && keys(`pre${name}`).every((k) => builds(scripts[k], depth + 1)) && own.every((k) => judge(scripts[k], depth + 1));
  };
  /** @param {string[]} words @param {number} depth @returns {boolean} */
  const build = (words, depth) => {
    const call = scriptCall(words);
    if (call) return script(call.name, depth, builds);
    if (words.some((a) => /^--(on-?success|exec)/i.test(a))) return false; // it starts something else
    const w = /^(npx|bunx|pnpx)$/.test(words[0]) ? words.slice(1) : words;
    return BUILD.has(tool(w[0])) || (/^(vite|next|nuxt|astro)$/.test(w[0]) && w[1] === "build") || (w[0] === "node" && w[1] === "-e" && w[2] === "0") || (w[0] === "go" && /^(build|vet|generate)$/.test(w[1] ?? ""));
  };
  /** @param {string} text @param {number} depth @returns {boolean} */
  const builds = (text, depth) => Boolean(stepsOf(String(text))?.every((s) => build(s, depth)));
  /** @param {string} text @param {number} depth @returns {boolean} */
  const tests = (text, depth) => {
    const steps = stepsOf(String(text));
    const last = steps?.pop();
    // a build in front is fine: when it fails, no test runs and nothing is compared
    if (!steps || !last || !steps.every((s) => build(s, depth))) return false;
    const call = scriptCall(last);
    if (call && keys(call.name).length) return whole("jest", call.args) && whole("pytest", call.args) && script(call.name, depth, tests);
    return isRunner(last);
  };
  return tests(def?.cmd ?? "", 0);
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
  // one file that pytest cannot load ends the whole run
  if (!red.ok) return { why: "these tests failed before the session too, but no test passed, so it is not known whether the others ran at all. Look at the log and tell the user" };
  if (red.ok < old.ok) return { drop: old.ok - red.ok };
  return { old: true };
}
