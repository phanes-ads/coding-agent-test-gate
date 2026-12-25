// @ts-check
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkDefinition, commandsOf } from "./baseline.mjs";
import { CONFIG_FILE, loadConfig, mustBeDefined, requiredChecks, resolveCheck } from "./config.mjs";
import { connect, notChecked, pullRequest, readApproval, readSettings } from "./github.mjs";
import { dependencyChanges } from "./deps.mjs";
import { isTestAsset, namedFiles, snapshot, weakenings } from "./integrity.mjs";
import { ignorer } from "./hash.mjs";
import { label, runCheck } from "./run.mjs";

/** Installed dependencies: git ignores them, the tests need them. They are linked, never copied. */
const DEPENDENCIES = new Set(["node_modules", ".venv", "venv", "vendor"]);

/** @param {string} cwd @param {string[]} args @param {Record<string, string>} [extra] environment */
function git(cwd, args, extra) {
  const env = { ...process.env, ...extra };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_PREFIX", ...(extra ? [] : ["GIT_INDEX_FILE"])]) if (!extra?.[k]) delete env[k];
  // earlier steps of the job may have left hooks: they get neither a chance to run nor the token
  for (const k of ["GITHUB_TOKEN", "GH_TOKEN"]) delete env[k];
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env, maxBuffer: 256 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).toString();
}

/** @param {string} root @param {string[]} args */
const list = (root, args) => git(root, args).split("\0").filter(Boolean);

/** Writes the tree of a commit into `to`, without touching the project's index or its list of work trees. @param {string} top @param {string} ref @param {string} to @param {string} scratch */
function exportTree(top, ref, to, scratch) {
  const index = { GIT_INDEX_FILE: path.join(scratch, `index-${path.basename(to)}`) };
  git(top, ["read-tree", ref], index);
  git(top, ["checkout-index", "-a", "-f", `--prefix=${to.split(path.sep).join("/")}/`], index);
}

/** @param {string} from @param {string} to */
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/** Links the dependencies and copies the .env files that git ignores. @param {string} top @param {string} to @param {string[]} links collects what was linked */
function bringIgnored(top, to, links) {
  for (const entry of list(top, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])) {
    const rel = entry.replace(/\/$/, "");
    const base = rel.split("/").pop() || "";
    const target = path.join(to, rel);
    if (entry.endsWith("/") && DEPENDENCIES.has(base) && !fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(path.join(top, rel), target, "junction");
      links.push(target);
    } else if (/^\.env(\.|$)/.test(base) && !entry.endsWith("/")) copy(path.join(top, rel), target);
  }
}

/**
 * Files that say how the tests are run, not what the code does. For the run of the new tests on the old code they come from
 * the change: a new test script or a new test library must not look like a test that noticed something.
 */
const SETUP = /(^|\/)(test-gate\.config\.json|package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile(\.lock)?|requirements[\w.-]*\.txt|go\.(mod|sum|work)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|Makefile|justfile|\.gitignore|\.env[\w.]*|tsconfig[\w.-]*\.json|jsconfig\.json|\.?(eslint|prettier|stylelint|biome|oxlint)(rc)?[\w.]*|Dockerfile[\w.-]*|(docker-)?compose[\w.-]*\.ya?ml|\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|Jenkinsfile|\.nvmrc|\.node-version|\.python-version|\.tool-versions)$|^\.(github|circleci|claude|cursor|codex|gemini|agents|vscode|idea|devcontainer|husky)\//;
const PROSE = /\.(md|mdx|rst|txt|adoc|png|jpe?g|gif|svg|webp|ico)$|(^|\/)(LICENSE|CODEOWNERS|\.editorconfig|\.gitattributes)$/i;

/** A failure as it is called in every copy of the project: some tools print the path of the file. @param {string} line */
const nameIn = (line) => label(line.replace(/\S*[\\/]test-gate-ci-[^\\/\s]+[\\/]\w+(?=[\\/])/g, ""));

/** The part of a result that belongs in a CI report. @param {any} r */
const short = (r) => ({ name: r.name, command: r.command, ok: r.ok, reason: r.reason, counts: r.counts, failures: r.failures, ...(r.evidence ? { evidence: r.evidence } : {}) });

/** @param {string} root @param {string[]} args */
const succeeds = (root, args) => {
  try {
    git(root, args);
    return true;
  } catch {
    return false;
  }
};

/**
 * Finds the base, and gets what is missing of it from the remote: a clone without the whole history cannot be compared.
 * A branch always wins over a tag of the same name, also when only the remote has the branch: whoever may push can create
 * a tag, and git itself would prefer it.
 * @param {string} root @param {string} wanted @returns {string} the commit
 */
function findBase(root, wanted) {
  // "main~2" is two commits before the branch main, not before a tag of that name
  const [, base, suffix] = /** @type {RegExpMatchArray} */ (wanted.replace(/^(remotes|heads|tags)\//, "refs/$1/").match(/^([^~^]*)(.*)$/s));
  const isShallow = () => git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
  const exists = (/** @type {string} */ ref) => succeeds(root, ["show-ref", "--verify", "--quiet", ref]);
  const commit = (/** @type {string} */ ref) => git(root, ["rev-parse", "--verify", "--quiet", `${ref}${suffix}^{commit}`]).trim();
  // the checkout may have dropped its credentials; the token of the job can read
  const { GITHUB_TOKEN: token, GITHUB_SERVER_URL: server = "https://github.com" } = process.env;
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  const header = `http.${server}/.extraheader`;
  // the empty value drops the header that the checkout may have left: GitHub refuses a request with two of them
  /** @type {Record<string, string>} */
  const auth = token
    ? { GIT_CONFIG_COUNT: String(n + 2), [`GIT_CONFIG_KEY_${n}`]: header, [`GIT_CONFIG_VALUE_${n}`]: "", [`GIT_CONFIG_KEY_${n + 1}`]: header, [`GIT_CONFIG_VALUE_${n + 1}`]: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` }
    : {};
  const isRemote = (/** @type {string} */ r) => Boolean(r) && succeeds(root, ["remote", "get-url", r]);
  const first = base.split("/")[0];
  const remote = base.includes("/") && isRemote(first) ? first : "origin";
  const ask = (/** @type {string[]} */ ...args) => {
    try {
      return git(root, args, { GIT_TERMINAL_PROMPT: "0", ...auth });
    } catch {
      throw new Error(`the missing history could not be fetched from ${remote}`);
    }
  };
  if (isShallow()) {
    ask("fetch", "--quiet", "--no-tags", "--unshallow", remote);
    // a history that stays cut could give an older common commit, and with it weaker tests as the measure
    if (isShallow()) throw new Error(`the history of ${remote} itself is cut`);
  }
  // git reads 40 hex digits as a commit, whatever refs are called like that
  if (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) {
    if (!succeeds(root, ["cat-file", "-e", `${base}^{commit}`])) ask("fetch", "--quiet", "--no-tags", remote, base);
    return commit(base);
  }
  if (base.startsWith("refs/tags/")) {
    if (!exists(base)) ask("fetch", "--quiet", "--no-tags", remote, `${base}:${base}`);
    return commit(base);
  }
  if (base === "HEAD" || base === "@") return commit("HEAD");
  // "origin/main" is the branch main of origin and nothing else: a change can bring a branch that is called "origin/main"
  const own = remote === first;
  const local = (base.startsWith("refs/") ? [base] : own ? [`refs/remotes/${base}`] : [`refs/remotes/${base}`, `refs/heads/${base}`, `refs/remotes/origin/${base}`]).find(exists);
  if (/^[0-9a-f]{4,63}$/i.test(base)) {
    const commits = git(root, ["rev-parse", `--disambiguate=${base}`]).split("\n").filter((o) => o && git(root, ["cat-file", "-t", o]).trim() === "commit");
    if (commits.length && (local || exists(`refs/tags/${base}`))) throw new Error(`"${base}" is both a commit and a branch or a tag: write the whole commit or the whole ref`);
    if (commits.length === 1) return commit(commits[0]);
    // nobody can tell a missing commit from a branch that somebody called like it
    if (base.length >= 7) throw new Error(`no commit ${base} in this clone; if it is a branch write refs/heads/${base}`);
  }
  if (local) return commit(local);
  // an expression that names no ref, such as :/text
  if (!base) return commit("");
  if (!isRemote(remote)) throw new Error(exists(`refs/tags/${base}`) ? `there is no branch ${base}; for the tag write refs/tags/${base}` : `there is no branch ${base}`);
  const full = base.startsWith("refs/");
  if (full && !/^refs\/(remotes\/origin|heads)\//.test(base)) throw new Error(`there is no ${base}`);
  const name = full ? base.replace(/^refs\/(remotes\/origin|heads)\//, "") : own ? base.slice(first.length + 1) : base;
  if (ask("ls-remote", "--heads", remote, `refs/heads/${name}`).trim()) {
    ask("fetch", "--quiet", "--no-tags", remote, `+refs/heads/${name}:refs/remotes/${remote}/${name}`);
    return commit(`refs/remotes/${remote}/${name}`);
  }
  if (full || own) throw new Error(`${remote} has no branch ${name}`);
  if (!exists(`refs/tags/${base}`)) ask("fetch", "--quiet", "--no-tags", remote, `refs/tags/${base}:refs/tags/${base}`);
  return commit(`refs/tags/${base}`);
}

/**
 * GitHub's merge commit must be one into the branch the pull request targets now. After a change of the target the old
 * merge can still be checked out, and it can hide what the pull request does to this base.
 * @param {string} root @param {string} base @returns {string | null} the problem
 */
function foreignMerge(root, base) {
  const pr = pullRequest(process.env);
  const [, first, second, more] = git(root, ["rev-list", "--parents", "-n1", "HEAD"]).trim().split(" ");
  if (!pr || second !== pr.head || more) return null;
  const live = `refs/remotes/origin/${pr.target}`;
  const target = succeeds(root, ["show-ref", "--verify", live]) ? live : base;
  return succeeds(root, ["merge-base", "--is-ancestor", first, target]) ? null : `the merge commit that is checked out was made for another target branch (its parent ${first.slice(0, 12)} is not part of the base): run the job again`;
}

/**
 * What GitHub says about this pull request, asked before any code of the branch runs.
 * The people and the rules come from the tip of the base: the branch cannot change them, nor pick an old commit that had others.
 * @param {{root: string, top: string, base: string, prefix: string, scratch: string}} at
 */
async function askGitHub({ root, top, base, prefix, scratch }) {
  const files = list(top, ["ls-tree", "-r", "--name-only", "-z", base]);
  const read = (/** @type {string} */ f) => (files.includes(f) ? git(top, ["show", `${base}:${f}`]) : null);
  const tip = path.join(scratch, "tip");
  fs.mkdirSync(tip);
  const text = read(prefix + CONFIG_FILE);
  if (text !== null) fs.writeFileSync(path.join(tip, CONFIG_FILE), text);
  const rules = loadConfig(tip).approval;
  const env = process.env;
  /** @type {import("./github.mjs").Approval | null} */
  let approval = rules ? { granted: false, reason: "" } : null;
  /** @type {import("./github.mjs").Setting[] | null} */
  let settings = null;
  if (rules || (env.GITHUB_TOKEN && env.GITHUB_REPOSITORY)) {
    try {
      const github = connect(env);
      settings = await readSettings({ github, checkName: rules?.checkName ?? env.GITHUB_JOB ?? "", people: rules?.people, files, read, config: prefix + CONFIG_FILE });
      if (rules) approval = await readApproval({ github, rules, config: prefix + CONFIG_FILE, blob: git(top, ["rev-parse", `${base}:${prefix}${CONFIG_FILE}`]).trim() });
      if (approval) {
        // the judged files must be the approved commit, or GitHub's merge of it into the base
        const [head, ...parents] = git(root, ["rev-list", "--parents", "-n1", "HEAD"]).trim().split(" ");
        if (head !== github.head && !(parents.length === 2 && parents[1] === github.head)) approval = { granted: false, reason: `the commit that is checked out (${head.slice(0, 12)}) is not the pull request's (${github.head.slice(0, 12)})` };
        const changed = list(top, ["diff", "--name-only", "-z", "HEAD"]);
        if (approval.granted && changed.length) approval = { granted: false, reason: `an earlier step of the job changed files after the checkout, so this is not what was approved: ${changed.slice(0, 5).join(", ")}` };
        if (approval.older !== undefined) approval.lookAgain = { approved: approval.older, files: null, findings: null };
        const old = approval.older;
        if (old && /^[0-9a-f]{40,64}$/.test(old)) {
          try {
            git(top, ["cat-file", "-e", `${old}^{commit}`]);
            approval.lookAgain.files = list(top, ["diff", "--name-only", "-z", old, github.head]);
          } catch {
            // the approved commit is gone (force push): everything has to be read again
          }
        }
      }
    } catch (e) {
      const why = /** @type {Error} */ (e).message;
      settings ??= notChecked(why);
      if (approval) approval = { granted: false, reason: why };
    }
  }
  // the code of the branch has no business with it
  delete env.GITHUB_TOKEN;
  delete env.GH_TOKEN;
  return { rules, approval, settings };
}

/**
 * Judges a change from the outside, against its base (normally the target branch of a pull request):
 *  1. every required check of the base AND of the change must pass on the change, freshly run;
 *  2. a check may not be rewritten or removed, and the tests may not prove less than on the base;
 *  3. when existing tests were changed or deleted, the OLD tests are run against the NEW code: that is what shows
 *     that a test was adapted to a bug.
 * An approval of exactly this commit turns 2 and 3 into notes; it never excuses a failing check. Who may give it is written
 * in the config of the base (`approval`). Without that list `allowTestChanges` does the same, on the word of the caller.
 * `unnoticed` adds one more run: the NEW tests against the OLD code. When they pass there as well, no test notices the change.
 * That is right for a refactoring and a gap for a fix, so it is told and never a problem.
 * @param {{root: string, base: string, checks?: string[], allowTestChanges?: boolean, unnoticed?: boolean}} args
 */
export async function runCi({ root, base, checks = [], allowTestChanges = false, unnoticed = false }) {
  let mergeBase;
  let top;
  try {
    top = path.resolve(root, git(root, ["rev-parse", "--show-toplevel"]).trim());
    base = findBase(root, base);
    mergeBase = git(root, ["merge-base", base, "HEAD"]).trim();
  } catch (e) {
    // what git printed is not repeated: the command line can hold a header
    const why = /** @type {any} */ (e).status === undefined ? `; ${/** @type {Error} */ (e).message}` : "";
    throw new Error(`cannot compare with "${base}": not a git repository, an unknown ref, or a shallow clone${why} (in GitHub Actions use actions/checkout with fetch-depth: 0)`);
  }
  const prefix = git(root, ["rev-parse", "--show-prefix"]).trim();
  const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-ci-")));
  /** @type {string[]} */
  const links = [];
  /** @type {string[]} */
  const notes = [];
  try {
    const baseTop = path.join(scratch, "base");
    fs.mkdirSync(baseTop);
    exportTree(top, mergeBase, baseTop, scratch);
    const baseRoot = path.join(baseTop, prefix);
    fs.mkdirSync(baseRoot, { recursive: true });

    const { rules, approval, settings } = await askGitHub({ root, top, base, prefix, scratch });
    const config = loadConfig(root);
    const baseConfig = loadConfig(baseRoot);
    /** @param {import("./config.mjs").Config} c */
    const required = (c) => (checks.length ? checks.filter((n) => Object.hasOwn(c.checks, n)) : requiredChecks(c, []));
    const unknown = checks.filter((n) => !Object.hasOwn(config.checks, n) && !Object.hasOwn(baseConfig.checks, n));
    if (unknown.length) mustBeDefined(config, unknown);
    const baseNames = required(baseConfig);
    const names = [...new Set([...baseNames, ...required(config)])];
    if (!names.length) throw new Error("no checks to run: define them in test-gate.config.json (stopGate.checks, or every check when that is not set)");

    /** @type {string[]} */
    const problems = [];
    const foreign = foreignMerge(root, base);
    if (foreign) problems.push(foreign);
    /** @type {string[]} */
    const reviewable = [];
    /** @type {Record<string, any>} */
    const baseDefs = {};
    for (const n of baseNames) {
      try {
        baseDefs[n] = checkDefinition(baseConfig, n, baseRoot);
      } catch {
        // the base required a check it did not define: nothing to compare with
      }
    }
    const now = JSON.stringify(config.approval);
    // a branch that is only behind still has the list it started with
    if (now !== JSON.stringify(rules) && now !== JSON.stringify(baseConfig.approval)) {
      if (rules) reviewable.push(`who may approve was changed: was ${JSON.stringify(rules)}, now ${now ?? "nobody"}`);
      else notes.push(`WHO MAY APPROVE is written here for the first time: ${now}. It rules every later pull request, so check these names`);
    }
    if (rules && allowTestChanges) notes.push("--allow-test-changes is ignored: the base names the people who may approve, and this option is not bound to a commit");
    // read before any code of the branch runs
    const inBase = new Set(list(top, ["ls-tree", "-r", "--name-only", "-z", mergeBase]));
    const text = (/** @type {string} */ dir, /** @type {string} */ f) => {
      const stat = fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) return `link to ${fs.readlinkSync(path.join(dir, f))}`;
      if (stat?.isDirectory()) return "submodule";
      return stat?.isFile() ? fs.readFileSync(path.join(dir, f), "utf8") : null;
    };
    const tools = dependencyChanges(list(top, ["diff", "--name-only", "--no-renames", "-z", mergeBase]), (f) => (inBase.has(f) ? text(baseTop, f) : null), (f) => text(top, f), list(top, ["ls-files", "-z"]));
    reviewable.push(...tools.map((t) => `the tools behind the tests were changed: ${t}`));

    /** @type {any[]} */
    const results = [];
    for (const n of names) {
      if (!Object.hasOwn(config.checks, n)) {
        reviewable.push(`check ${n} was removed`);
        continue;
      }
      if (baseDefs[n]) {
        const now = checkDefinition(config, n, root);
        if (JSON.stringify(now) !== JSON.stringify(baseDefs[n])) reviewable.push(`check ${n} was rewritten: was ${JSON.stringify({ cmd: baseDefs[n].cmd, scripts: baseDefs[n].scripts })}, now ${JSON.stringify({ cmd: now.cmd, scripts: now.scripts })}${JSON.stringify(now.ignoreFiles) === JSON.stringify(baseDefs[n].ignoreFiles) ? "" : ` (ignoreFiles was ${JSON.stringify(baseDefs[n].ignoreFiles ?? [])}, now ${JSON.stringify(now.ignoreFiles ?? [])})`}${JSON.stringify(now.files) === JSON.stringify(baseDefs[n].files) ? "" : ` (files was ${JSON.stringify(baseDefs[n].files?.own ?? "everything")}, now ${JSON.stringify(now.files?.own ?? "everything")}, of the other checks ${JSON.stringify(now.files?.others ?? [])})`}`);
      }
      const r = await runCheck({ root, config, check: resolveCheck(config, [n]), force: true });
      results.push(short(r));
      if (!r.ok) problems.push(`check ${n} failed: ${r.reason}`);
      else if (r.treeChanged) problems.push(`check ${n} changed the files it was testing`);
    }

    const commands = commandsOf(baseDefs);
    reviewable.push(...weakenings(snapshot(baseRoot, commands, baseConfig.stopGate?.watch), snapshot(root, commands, baseConfig.stopGate?.watch), "on the base"));

    if (approval?.lookAgain?.files) {
      // what became weaker since the commit that was approved
      const then = path.join(scratch, "approved");
      fs.mkdirSync(path.join(then, prefix), { recursive: true });
      exportTree(top, approval.lookAgain.approved, then, scratch);
      approval.lookAgain.findings = weakenings(snapshot(path.join(then, prefix), commands, baseConfig.stopGate?.watch), snapshot(root, commands, baseConfig.stopGate?.watch), "on the approved commit");
    }
    if (approval) delete approval.older;

    /** @type {any[] | null} */
    let oldTests = null;
    const named = new Set(namedFiles(baseRoot, commands).map((f) => prefix + f));
    const asset = (/** @type {string} */ f) => isTestAsset(f) || named.has(f);
    const touched = list(top, ["diff", "--name-only", "--no-renames", "--diff-filter=MD", "-z", mergeBase, "--", "."]).filter((f) => f.startsWith(prefix) && asset(f));
    /** A tree of its own from two: some files as they are now, some as they were on the base. @param {string} name @param {(f: string) => boolean} now @param {(f: string) => boolean} then */
    const mix = (name, now, then) => {
      const to = path.join(scratch, name);
      fs.mkdirSync(to);
      const isFile = (/** @type {string} */ abs) => fs.existsSync(abs) && fs.lstatSync(abs).isFile();
      for (const f of list(top, ["ls-files", "-co", "--exclude-standard", "-z"])) if (now(f) && isFile(path.join(top, f))) copy(path.join(top, f), path.join(to, f));
      for (const f of list(top, ["ls-tree", "-r", "--name-only", "-z", mergeBase])) if (then(f) && isFile(path.join(baseTop, f))) copy(path.join(baseTop, f), path.join(to, f));
      bringIgnored(top, to, links);
      return to;
    };
    if (touched.length && Object.keys(baseDefs).length) {
      // the new code with the old tests: today's tree, its test files replaced by those of the base
      const mixed = mix("mixed", (f) => !asset(f), asset);
      let baseReady = false;
      oldTests = [];
      for (const n of Object.keys(baseDefs)) {
        const check = resolveCheck(baseConfig, [n]);
        const r = await runCheck({ root: path.join(mixed, prefix), config: baseConfig, check, force: true, secretsFrom: root });
        /** @type {any} */
        const entry = short(r);
        if (!r.ok) {
          if (!baseReady) bringIgnored(top, baseTop, links);
          baseReady = true;
          const before = await runCheck({ root: baseRoot, config: baseConfig, check, force: true, secretsFrom: root });
          const known = new Set(before.failures.map((/** @type {any} */ f) => nameIn(f.line)));
          // already red before the change, and nothing new broke
          if (!before.ok && r.failures.every((/** @type {any} */ f) => known.has(nameIn(f.line)))) entry.alreadyFailing = true;
          else reviewable.push(`the tests of the base fail on the new code (check ${n}: ${r.reason}); changed test files: ${touched.slice(0, 10).join(", ")}`);
        }
        oldTests.push(entry);
      }
    }
    /** @type {{files: string[], noticed: boolean | null, checks: any[]} | null} */
    let newTests = null;
    if (unnoticed && results.length && results.every((r) => r.ok)) {
      const nowNamed = new Set(namedFiles(root, commandsOf(Object.fromEntries(names.filter((n) => Object.hasOwn(config.checks, n)).map((n) => [n, checkDefinition(config, n, root)])))).map((f) => prefix + f));
      const fromChange = (/** @type {string} */ f) => isTestAsset(f) || nowNamed.has(f) || SETUP.test(f);
      const ignored = ignorer(config.ignoreFiles);
      const code = list(top, ["diff", "--name-only", "--no-renames", "-z", mergeBase, "--", "."]).filter((f) => f.startsWith(prefix) && !fromChange(f) && !PROSE.test(f) && !ignored(f.slice(prefix.length)));
      // a note never decides: whatever goes wrong here must not turn a good branch red
      if (code.length) try {
        const before = path.join(mix("before", fromChange, (f) => !fromChange(f)), prefix);
        newTests = { files: code, noticed: false, checks: [] };
        /** the old code with its own tests, made the same way @type {string | undefined} */
        let control;
        /** @type {string[]} */
        const unclear = [];
        for (const { name } of results) {
          const r = await runCheck({ root: before, config, check: resolveCheck(config, [name]), force: true, secretsFrom: root });
          newTests.checks.push({ name: r.name, ok: r.ok, reason: r.reason, counts: r.counts });
          if (r.ok) continue;
          // red because of the change, or red in such a copy anyway (a build is missing there)?
          control ??= path.join(mix("control", (f) => SETUP.test(f), (f) => !SETUP.test(f)), prefix);
          const c = await runCheck({ root: control, config, check: resolveCheck(config, [name]), force: true, secretsFrom: root });
          const known = new Set(c.failures.map((/** @type {any} */ f) => nameIn(f.line)));
          // one check that tells the old code from the new one is enough
          if (c.ok || r.failures.some((/** @type {any} */ f) => !known.has(nameIn(f.line)))) {
            newTests.noticed = true;
            break;
          }
          unclear.push(name);
        }
        if (unclear.length && !newTests.noticed) {
          newTests.noticed = null;
          notes.push(`cannot tell whether a test notices this change: ${unclear.join(", ")} fails with the old code whatever the tests are, for example because a build is missing there`);
        } else if (!newTests.noticed) notes.push(`NO CHECK NOTICES THIS CHANGE: ${results.map((r) => r.name).join(", ")} also pass with the code as it was before (${code.slice(0, 10).join(", ")}${code.length > 10 ? ` and ${code.length - 10} more` : ""}). Right for a refactoring; for a fix or a new behaviour a test is missing`);
      } catch (e) {
        newTests = null;
        notes.push(`the new tests could not be run on the old code: ${/** @type {Error} */ (e).message}`);
      }
    }
    const accept = approval ? approval.granted : allowTestChanges;
    if (!accept) problems.push(...reviewable);
    return { ok: problems.length === 0, base: mergeBase, problems, accepted: accept ? reviewable : [], approval, settings, notes, checks: results, oldTests, ...(unnoticed ? { newTests } : {}) };
  } finally {
    try {
      // the links first: nothing may be deleted through them
      for (const l of links) {
        try {
          fs.unlinkSync(l);
        } catch {
          fs.rmdirSync(l);
        }
      }
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (e) {
      // on Windows a scanner can hold a file; a leftover folder says nothing about the change that was judged
      notes.push(`a temporary folder could not be removed: ${scratch} (${/** @type {Error} */ (e).message})`);
    }
  }
}

/** The part of the verdict a person has to act on, for the log of the job. @param {{problems: string[], accepted: string[], approval: any, settings: any[] | null, notes: string[]}} r */
export function explain({ problems, accepted, approval, settings, notes }) {
  const out = [...notes];
  // without a finding nobody has to approve anything
  if (approval && (problems.length || accepted.length)) {
    out.push(`approval: ${approval.granted ? (approval.strength === "weaker" ? "accepted, the weaker way" : "accepted") : "none"}: ${approval.reason}`);
    const again = approval.lookAgain;
    if (again) {
      out.push(again.files ? `look again at what changed since that review: ${again.files.slice(0, 30).join(", ") || "no file"}${again.files.length > 30 ? ` and ${again.files.length - 30} more` : ""}` : "the reviewed commit is not available: look at the whole pull request again");
      for (const f of again.findings ?? []) out.push(`  since then: ${f}`);
    }
  }
  for (const s of settings ?? []) if (s.state !== "ok") out.push(`settings: ${s.name}: ${s.state === "weak" ? "WEAK" : "not checked"}: ${s.detail}`);
  return out.map((l) => `test-gate: ${l}\n`).join("");
}

/**
 * The same for the page of the job: nobody opens the log of a green one. Only what is worth a look, as plain text.
 * @param {Parameters<typeof explain>[0]} r
 */
export function summarise(r) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  const lines = [...r.problems, ...r.notes];
  if (!file || !lines.length) return;
  try {
    // names of files and checks come from the branch: they must not become markup
    fs.appendFileSync(file, `### test-gate\n\n${lines.map((l) => `    ${l.replace(/\s+/g, " ")}\n`).join("")}\n`);
  } catch {
    // the log has it as well
  }
}
