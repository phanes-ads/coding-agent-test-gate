// @ts-check
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules"]);

// Inside a git hook git exports these; they would point every call below at one repository, whatever the folder is.
const GIT_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];

/** @param {string} root @param {string[]} args @param {string} [input] @param {Record<string, string>} [extra] environment */
function git(root, args, input, extra) {
  const env = { ...process.env };
  for (const k of GIT_ENV) delete env[k];
  Object.assign(env, extra);
  return execFileSync("git", args, {
    cwd: root,
    env,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    // stderr is ignored on purpose: git prints line-ending warnings that are not part of the tested state.
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    input,
  });
}

/** @param {string} root */
function isGitWorkTree(root) {
  try {
    return git(root, ["rev-parse", "--is-inside-work-tree"]).toString().trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Is the project folder itself ignored by a repository above it? Then git sees none of its files and an empty
 * diff would mean "nothing changed" forever.
 * @param {string} root
 */
function rootIsIgnored(root) {
  try {
    git(root, ["check-ignore", "-q", "--", "."]);
    return true; // exit 0: ignored
  } catch {
    return false;
  }
}

/**
 * Feeds one file into the hash. A symlink contributes its target name and, when it points at a file, that file's content
 * (a link to a folder is not followed, so there are no loops). Never throws.
 * @param {import("node:crypto").Hash} h @param {string} abs
 */
function hashEntry(h, abs) {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) {
      h.update("L=" + fs.readlinkSync(abs) + "\n");
      try {
        if (fs.statSync(abs).isFile()) h.update(fs.readFileSync(abs));
        else h.update("<not a file>");
      } catch {
        h.update("<dangling>");
      }
    } else if (st.isFile()) {
      h.update(fs.readFileSync(abs));
    } else {
      h.update("<not a file>");
    }
  } catch {
    h.update("<unreadable>");
  }
}

/** @param {string} p */
const posix = (p) => p.split(path.sep).join("/");

/**
 * Which files `ignoreFiles` leaves out of the fingerprint. A pattern without a slash is a name in any folder (`*.md`),
 * one with a slash starts at the project (`docs/**`, `docs/`); `*` stays in one folder, `**` does not.
 * @param {string[]} [patterns] @returns {(file: string) => boolean}
 */
export function ignorer(patterns = []) {
  const all = patterns.map((p) => {
    const rel = p.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/$/, "/**");
    const body = rel.split(/(\*\*\/|\*\*|\*|\?)/).map((x) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[x] ?? x.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("");
    return new RegExp(`^${/[\\/]/.test(p) ? "" : "(?:.*/)?"}${body}$`);
  });
  // the gate's own config always counts
  return (file) => all.length > 0 && !/(^|\/)test-gate\.config\.json$/.test(file) && all.some((re) => re.test(file));
}

/**
 * The part of the project a check judges (its `files`), or undefined when that is everything. Only a file that another
 * required check names is left out: one that nobody names counts for every check, so a forgotten folder costs a run and
 * never goes unchecked.
 * @param {any} config @param {any} check @returns {{own: string[], others: string[]} | undefined}
 */
export function partOf(config, check) {
  if (!check?.files?.length) return undefined;
  const required = config.stopGate?.checks ?? Object.keys(config.checks);
  const others = required.filter((/** @type {string} */ n) => n !== check.name).flatMap((/** @type {string} */ n) => (Object.hasOwn(config.checks, n) ? (config.checks[n].files ?? []) : []));
  return { own: check.files, others };
}

/**
 * Does the working tree have uncommitted changes (the logs directory excluded)?
 * @param {string} root
 * @param {{logsDir: string, ignoreFiles?: string[]}} config
 * @returns {boolean|null} null when `root` is not a git work tree (the question has no answer there)
 */
export function isDirty(root, config) {
  const files = uncommitted(root, config);
  return files === null ? null : files.length > 0;
}

/** The files that differ from the last commit, new ones included. Null when `root` is not a git work tree. @param {string} root @param {{logsDir: string, ignoreFiles?: string[]}} config @returns {string[] | null} */
export function uncommitted(root, config) {
  if (!isGitWorkTree(root) || rootIsIgnored(root)) return null;
  const logsRel = posix(path.relative(root, path.resolve(root, config.logsDir)));
  const ignored = ignorer(config.ignoreFiles);
  // unlike ls-files, `git status --porcelain` names every file from the top of the repository
  const prefix = git(root, ["rev-parse", "--show-prefix"]).toString().trim();
  const entries = git(root, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", "."])
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((e) => e.slice(3))
    .map((f) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f));
  return entries.filter((p) => !(logsRel && (p === logsRel || p.startsWith(logsRel + "/"))) && !ignored(p));
}

/** Which of these files git tracks. @param {string} root @param {string[]} files @returns {string[]} */
export function tracked(root, files) {
  try {
    return files.length ? git(root, ["--literal-pathspecs", "ls-files", "-z", "--", ...files]).toString().split("\0").filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** The current commit; null without git or without a commit. @param {string} root @returns {string | null} */
export function headCommit(root) {
  try {
    return git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).toString().trim() || null;
  } catch {
    return null;
  }
}

/** Is commit `a` part of the history of `b`? @param {string} root @param {string} a @param {string} b */
export function isAncestor(root, a, b) {
  try {
    git(root, ["merge-base", "--is-ancestor", a, b]);
    return true;
  } catch {
    return false;
  }
}

/** Does the project folder have the same content in two commits? @param {string} root @param {string} a @param {string} b */
export function sameContent(root, a, b) {
  try {
    const prefix = git(root, ["rev-parse", "--show-prefix"]).toString().trim().replace(/\/$/, "");
    const tree = (/** @type {string} */ c) => git(root, ["rev-parse", "--verify", `${c}:${prefix}`]).toString().trim();
    return tree(a) === tree(b);
  } catch {
    return false;
  }
}

/**
 * How git itself moved the branch since a moment: a pull, a merge, a rebase, another branch. What came with it was not
 * written in this session.
 * @param {string} root @param {number} ms @returns {string[]} such as "pull: Fast-forward"
 */
export function movedSince(root, ms) {
  try {
    const second = Math.floor(ms / 1000);
    const rows = git(root, ["log", "-g", "-n", "200", "--date=unix", "--format=%gd%x09%gs", "HEAD"]).toString().split("\n");
    const out = rows.map((l) => l.match(/@\{(\d+)\}\t(.*)$/)).filter((m) => m !== null && Number(m[1]) >= second).map((m) => /** @type {RegExpMatchArray} */ (m)[2]);
    return [...new Set(out.filter((s) => /^(pull|merge|rebase|checkout)\b/.test(s)).map((s) => s.slice(0, 80)))].slice(0, 3);
  } catch {
    return [];
  }
}

/** What stands next to a project folder in the current commit, on every level up to the top of the repository. @param {string} root @param {string} prefix @returns {string} */
function neighbours(root, prefix) {
  const top = path.resolve(git(root, ["rev-parse", "--show-toplevel"]).toString().trim());
  const parts = prefix.split("/").filter(Boolean);
  return parts.map((own, i) => {
    let rows = "";
    try {
      rows = git(top, ["ls-tree", "-z", `HEAD:${parts.slice(0, i).join("/")}`]).toString();
    } catch {
      // this level is not in the commit yet: it has no neighbours there
    }
    return rows.split("\0").filter((l) => l && l.slice(l.indexOf("\t") + 1) !== own).join("\0");
  }).join("\0\0");
}

/** When the current commit was made, in milliseconds; null without git or without a commit. @param {string} root */
export function headTime(root) {
  try {
    return isGitWorkTree(root) ? Number(git(root, ["log", "-1", "--format=%ct", "HEAD"]).toString()) * 1000 || null : null;
  } catch {
    return null;
  }
}

/** The repository a folder belongs to; the same for all its worktrees. Null without git. @param {string} root @returns {string | null} */
export function repositoryOf(root) {
  try {
    return isGitWorkTree(root) ? fs.realpathSync.native(path.resolve(root, git(root, ["rev-parse", "--git-common-dir"]).toString().trim())) : null;
  } catch {
    return null;
  }
}

/**
 * For a folder in another worktree of the repository of `home`: the folder there that corresponds to `home`, and whether
 * `home` is in the main checkout. Null when they are not in two worktrees of one repository.
 * @param {string} home @param {string} dir @returns {{same: string, homeIsMain: boolean} | null}
 */
export function otherWorktree(home, dir) {
  const repo = repositoryOf(home);
  if (repo === null || repo !== repositoryOf(dir)) return null;
  const ask = (/** @type {string} */ at, /** @type {string} */ what) => git(at, ["rev-parse", what]).toString().trim();
  const top = ask(dir, "--show-toplevel");
  if (top === ask(home, "--show-toplevel")) return null;
  return { same: path.join(path.resolve(top), ask(home, "--show-prefix")), homeIsMain: fs.realpathSync.native(path.resolve(home, ask(home, "--git-dir"))) === repo };
}

/**
 * Where a worktree stood before a moment. Its reflog knows exactly, also after a rebase gave the commits new dates. A
 * worktree made after that moment (`older` is false) stood at the last commit of its first state that is older.
 * `untouched`: it still is there with nothing changed.
 * @param {string} root @param {number} ms @param {import("./config.mjs").Config} config
 * @returns {{commit: string, older: boolean, untouched: boolean} | null}
 */
export function branchBefore(root, ms, config) {
  const ask = (/** @type {string[]} */ ...args) => git(root, args).toString().trim();
  try {
    // whole seconds: what happened in that very second belongs to the time after it
    const second = Math.floor(ms / 1000);
    const states = ask("log", "-g", "--date=unix", "--format=%H %gd", "HEAD").split("\n").map((l) => l.match(/^(\w+) .*@\{(\d+)\}$/)).filter((m) => m !== null);
    const then = states.find((m) => Number(m[2]) < second);
    const commit = then?.[1] ?? ask("rev-list", "-1", "--first-parent", `--before=${second - 1}`, states.at(-1)?.[1] ?? "HEAD");
    if (!commit) return null;
    return { commit, older: then !== undefined, untouched: ask("rev-parse", "HEAD") === commit && isDirty(root, config) === false };
  } catch {
    return null;
  }
}

/** Was this worktree a sparse checkout before a moment, or does it have the rules of a main checkout that was? @param {string} root @param {number} ms */
function sparseSince(root, ms) {
  try {
    const own = path.resolve(root, git(root, ["rev-parse", "--git-path", "info/sparse-checkout"]).toString().trim());
    if (fs.statSync(own).mtimeMs < ms) return true;
    const main = path.join(repositoryOf(root) ?? "", "info", "sparse-checkout");
    return fs.statSync(main).mtimeMs < ms && fs.readFileSync(main, "utf8") === fs.readFileSync(own, "utf8");
  } catch {
    return false;
  }
}

/** Writes the files that a folder had in a commit into `to`; the index and the files of the project stay as they are. @param {string} root @param {string} commit @param {string} to an empty folder @param {string} scratch @param {number} ms when the session began @returns {string} the folder in `to` that corresponds to `root` */
export function exportFolder(root, commit, to, scratch, ms) {
  const top = path.resolve(git(root, ["rev-parse", "--show-toplevel"]).toString().trim());
  const prefix = git(root, ["rev-parse", "--show-prefix"]).toString().trim();
  const index = { GIT_INDEX_FILE: path.join(scratch, "index") };
  git(top, ["read-tree", commit], undefined, index);
  const list = (/** @type {string} */ how, /** @type {Record<string, string>} */ env) => git(top, ["--literal-pathspecs", "ls-files", how, "-z", ...(prefix ? ["--", prefix] : [])], undefined, env).toString().split("\0").filter(Boolean);
  // what a sparse checkout leaves out was not there before either; one that was set up during the session hides files
  const leftOut = new Set(sparseSince(root, ms) ? list("-t", {}).filter((l) => l.startsWith("S ") && !fs.existsSync(path.join(top, l.slice(2)))).map((l) => l.slice(2)) : []);
  const files = list("-c", index).filter((f) => !leftOut.has(f));
  git(top, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${posix(to)}/`], files.map((f) => `${f}\0`).join(""), index);
  return path.join(to, prefix);
}

/** The folders below `root` that have a file of this name (tracked, or new and not ignored). @param {string} root @param {string} name @returns {string[]} */
export function foldersWith(root, name) {
  try {
    if (!isGitWorkTree(root)) return [];
    const files = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `*/${name}`]).toString().split("\0");
    return [...new Set(files.filter(Boolean).map((f) => path.posix.dirname(f)))].filter((f) => fs.existsSync(path.join(root, f, name)));
  } catch {
    return [];
  }
}

/**
 * @param {string} dir @param {string} root @param {string} logsRel @param {(file: string) => boolean} [ignored]
 * @returns {string[]} relative posix paths, sorted
 */
function walk(dir, root, logsRel, ignored = () => false) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = posix(path.relative(root, abs));
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || rel === logsRel) continue;
      out.push(...walk(abs, root, logsRel, ignored));
    } else if ((entry.isFile() || entry.isSymbolicLink()) && !ignored(rel)) {
      out.push(rel);
    }
  }
  return out.sort();
}

/** @param {string} abs */
function digestEntry(abs) {
  const h = crypto.createHash("sha256");
  hashEntry(h, abs);
  return h.digest("hex");
}

/**
 * The content of a git work tree as "path -> mode + content id". It describes what is on disk, not how git stores it:
 * staging or committing the same content gives the same result. It also looks where `git diff` does not:
 * submodules, untracked nested repositories, and files flagged assume-unchanged or skip-worktree.
 * @param {string} root @param {string} logsRel
 * @param {Map<string, string>} [files] collects "path -> mode + content id"
 * @param {(file: string) => boolean} [ignored]
 * @returns {string}
 */
function gitContent(root, logsRel, files = new Map(), ignored = () => false) {
  const list = (/** @type {string[]} */ args) => git(root, args).toString().split("\0").filter(Boolean);
  const inLogs = (/** @type {string} */ f) => (!!logsRel && (f === logsRel || f.startsWith(logsRel + "/"))) || ignored(f);
  /** @type {Map<string, string>} path -> mode, for files whose content must be read from disk */
  const read = new Map();

  for (const row of list(["ls-files", "-s", "-v", "-z"])) {
    const m = row.match(/^(\S) (\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/);
    if (!m || inLogs(m[5])) continue;
    const [, tag, mode, id, , file] = m;
    if (mode === "160000") {
      const sub = path.join(root, file);
      files.set(file, fs.existsSync(path.join(sub, ".git")) ? `repo ${gitContent(sub, "")}` : `gitlink ${id}`);
    } else if (tag === "S" || tag !== tag.toUpperCase()) read.set(file, mode); // git was told not to look at it
    else files.set(file, `${mode} ${id}`);
  }
  const raw = list(["diff-files", "--raw", "-z", "--no-renames", "--ignore-submodules=all", "--relative"]);
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const file = raw[i + 1];
    if (inLogs(file)) continue;
    const [, mode, , , status] = raw[i].split(" ");
    if (status.startsWith("D")) files.delete(file);
    else read.set(file, mode === "000000" ? "100644" : mode);
  }
  for (const file of list(["ls-files", "--others", "--exclude-standard", "-z"])) {
    if (inLogs(file)) continue;
    const abs = path.join(root, file);
    if (file.endsWith("/")) {
      files.set(file.slice(0, -1), `repo ${gitContent(abs, "")}`); // a repository inside this one: git lists only its folder
      continue;
    }
    let exec = false;
    try {
      exec = process.platform !== "win32" && (fs.lstatSync(abs).mode & 0o111) !== 0;
    } catch {
      // vanished meanwhile
    }
    read.set(file, exec ? "100755" : "100644");
  }

  // Regular files get the id git would give them (same id before and after `git add`); anything else is read directly.
  /** @type {string[]} */
  const regular = [];
  for (const [file, mode] of read) {
    let plain = false;
    try {
      plain = fs.lstatSync(path.join(root, file)).isFile() && !file.includes("\n");
    } catch {
      files.set(file, "absent");
      continue;
    }
    if (plain) regular.push(file);
    else files.set(file, `${mode} ${digestEntry(path.join(root, file))}`);
  }
  if (regular.length) {
    /** @type {string[]} */
    let ids = [];
    try {
      // hash-object reads its list from the top of the repository, wherever it is started
      const [top, prefix = ""] = git(root, ["rev-parse", "--show-toplevel", "--show-prefix"]).toString().split(/\r?\n/);
      ids = git(top, ["hash-object", "--stdin-paths"], regular.map((f) => prefix + f).join("\n") + "\n").toString().trim().split("\n");
    } catch {
      // a file that git cannot read: fall through to our own digest
    }
    regular.forEach((file, i) => files.set(file, `${read.get(file)} ${ids.length === regular.length ? ids[i] : digestEntry(path.join(root, file))}`));
  }
  const h = crypto.createHash("sha256");
  for (const file of [...files.keys()].sort()) h.update(`${file}\0${files.get(file)}\0`);
  return h.digest("hex");
}

/**
 * A fingerprint of the EXACT state that is being tested: the content of every tracked and untracked file that git does
 * not ignore, plus `hashFiles` (lock files, `.env` files, anything you add) and the environment variables in `hashEnv`.
 * The same fingerprint means the same code, so a cached verdict can be trusted; any edit changes it, a commit of the same
 * content does not. Outside a git repository the whole tree is hashed instead.
 * The logs directory is excluded, otherwise every run would invalidate its own cache; so is what `ignoreFiles` names.
 * @param {string} root
 * @param {{logsDir: string, hashFiles: string[], hashEnv?: string[], ignoreFiles?: string[]}} config
 * @param {Map<string, string>} [files] collects what every file contributed, to name the ones that changed (git only)
 * @param {ReturnType<typeof partOf>} [part] only this part of the project
 * @returns {string} hex sha256
 */
export function computeTreeHash(root, config, files, part) {
  const h = crypto.createHash("sha256");
  const logsRel = posix(path.relative(root, path.resolve(root, config.logsDir)));
  const [never, own, others] = [ignorer(config.ignoreFiles), ignorer(part?.own), ignorer(part?.others)];
  const ignored = part ? (/** @type {string} */ f) => never(f) || (others(f) && !own(f) && !own(`${f}/`)) : never; // "sub/": git names a submodule without the slash
  if (part) h.update(`PART=${JSON.stringify([part.own, part.others])}\n`);
  if (config.ignoreFiles?.length) h.update(`IGNORE=${JSON.stringify(config.ignoreFiles)}\n`);

  if (isGitWorkTree(root) && !rootIsIgnored(root)) {
    h.update("MODE=git\n" + gitContent(root, logsRel, files, ignored));
    // A project in a subfolder of a repository can depend on its neighbours: a commit that changes them counts too.
    const prefix = git(root, ["rev-parse", "--show-prefix"]).toString().trim();
    if (prefix) {
      try {
        h.update("\nNEXT=" + neighbours(root, prefix));
      } catch {
        // a repository without commits is still a valid, hashable state
      }
    }
  } else {
    h.update("MODE=files");
    for (const f of walk(root, root, logsRel, ignored)) {
      h.update("\nF=" + f + "\n");
      hashEntry(h, path.join(root, f));
    }
  }

  for (const name of config.hashFiles) {
    const abs = path.join(root, name);
    try {
      if (fs.statSync(abs).isDirectory()) for (const f of walk(abs, root, logsRel)) h.update(`\nDIR:${f}=${digestEntry(path.join(root, f))}`);
      else h.update(`\nLOCK:${name}=${digestEntry(abs)}`);
    } catch {
      // absent: nothing to fold in
    }
  }
  for (const name of config.hashEnv ?? []) h.update(`\nENV:${name}=${process.env[name] ?? "<unset>"}`);
  return h.digest("hex");
}
