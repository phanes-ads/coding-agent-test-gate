// @ts-check
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules"]);

/** @param {string} root @param {string[]} args */
function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    // stderr is ignored on purpose: git prints line-ending warnings that are not part of the tested state.
    stdio: ["ignore", "pipe", "ignore"],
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
 * Does the working tree have uncommitted changes (the logs directory excluded)?
 * @param {string} root
 * @param {{logsDir: string}} config
 * @returns {boolean|null} null when `root` is not a git work tree (the question has no answer there)
 */
export function isDirty(root, config) {
  if (!isGitWorkTree(root) || rootIsIgnored(root)) return null;
  const logsRel = posix(path.relative(root, path.resolve(root, config.logsDir)));
  const entries = git(root, ["status", "--porcelain", "-z", "--untracked-files=all", "--", "."])
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((e) => e.slice(3));
  return entries.some((p) => !(logsRel && (p === logsRel || p.startsWith(logsRel + "/"))));
}

/**
 * @param {string} dir @param {string} root @param {string} logsRel
 * @returns {string[]} relative posix paths, sorted
 */
function walk(dir, root, logsRel) {
  /** @type {string[]} */
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = posix(path.relative(root, abs));
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || rel === logsRel) continue;
      out.push(...walk(abs, root, logsRel));
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      out.push(rel);
    }
  }
  return out.sort();
}

/**
 * A fingerprint of the EXACT state that is being tested: HEAD, every uncommitted change (staged or not),
 * the content of untracked files and the lock files. The same fingerprint means the same code, so a cached
 * verdict can be trusted; any edit changes it. Outside a git repository the whole tree is hashed instead.
 * The logs directory is excluded, otherwise every run would invalidate its own cache.
 * @param {string} root
 * @param {{logsDir: string, hashFiles: string[]}} config
 * @returns {string} hex sha256
 */
export function computeTreeHash(root, config) {
  const h = crypto.createHash("sha256");
  const logsRel = posix(path.relative(root, path.resolve(root, config.logsDir)));

  if (isGitWorkTree(root) && !rootIsIgnored(root)) {
    let head = "NOHEAD";
    try {
      head = git(root, ["rev-parse", "HEAD"]).toString();
    } catch {
      // a repository without commits is still a valid, hashable state
    }
    h.update("MODE=git\nHEAD=" + head);
    h.update("\nDIFF=");
    h.update(git(root, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--", "."]));
    h.update("\nCACHED=");
    h.update(git(root, ["diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--", "."]));
    const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
      .toString()
      .split("\0")
      .filter(Boolean)
      .filter((f) => !(logsRel && (f === logsRel || f.startsWith(logsRel + "/"))))
      .sort();
    for (const f of untracked) {
      h.update("\nU=" + f + "\n");
      hashEntry(h, path.join(root, f));
    }
  } else {
    h.update("MODE=files");
    for (const f of walk(root, root, logsRel)) {
      h.update("\nF=" + f + "\n");
      hashEntry(h, path.join(root, f));
    }
  }

  for (const lock of config.hashFiles) {
    try {
      const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, lock))).digest("hex");
      h.update(`\nLOCK:${lock}=${digest}`);
    } catch {
      // lock file absent: nothing to fold in
    }
  }
  return h.digest("hex");
}
