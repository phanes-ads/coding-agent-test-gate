// @ts-check
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { baselinePath, sessionsIn } from "./baseline.mjs";
import { CONFIG_FILE } from "./config.mjs";
import { recentRuns } from "./run.mjs";
import { QUOTED_WRITE, commandsIn } from "./shell.mjs";

/**
 * What a session may have changed, noted by the plugin around each of its tool calls. Files say that they changed, not who
 * changed them; with these notes the gate can tell two sessions in one folder apart.
 * The notes only ever excuse a session: whatever cannot be read as harmless counts as a change, and a session without
 * complete notes (other agents, installed hooks, a baseline made late) is judged as if it worked alone.
 *
 * @typedef {Object} Note
 * @property {number} at            when, in ms
 * @property {"edit" | "shell" | "run" | "commit" | "push" | "load" | "other" | "end"} kind   an edit tool, a shell command that may write, a check run
 *                                  through test-gate, `git add` and `git commit`, `git push`, a skill (its own commands run while
 *                                  it is read, what the agent does with it is noted by itself), or a tool whose effects nobody can see here (MCP servers, subagents); "end": the call with this id has returned
 * @property {string[]} [files]     what an edit tool writes, absolute
 * @property {string} [cwd]
 * @property {string} [id]           the call it belongs to
 * @property {string[]} [checks]     the checks a run names
 * @property {string[]} [folders]    where its checks, commits and pushes run, absolute
 * @property {string} [closing]      a shell command that ends with a run of this check, after everything else in it is done
 * @property {boolean} [ok]          "end": it returned without an error
 * @property {boolean} [lasting]    it can still be writing after the call has returned
 */

/** Commands that only print, whatever their arguments are. Everything else may write. */
const READS = new RegExp(
  `^\\s*(${[
    "(cat|ls|dir|head|tail|wc|grep|egrep|fgrep|jq|stat|pwd|which|where|whoami|date|cut|tr|column|nl|echo|printf|cd|pushd|popd|true|sleep|realpath|dirname|basename)(?=\\s|$)",
    "rg(?=\\s|$)(?!.*\\s--pre\\b)",
    "sort(?=\\s|$)(?!.*\\s(-\\w*o|--[oc]))",
    "find(?=\\s|$)(?!.*\\s-(delete|exec|ok|fprint|fls))",
    "sed\\s+-n\\s+[\\d,$]+p(\\s+[^-\\s]\\S*)*\\s*$",
    "git(\\s+(-C\\s+\\S+|--no-pager))*\\s+(status|log|show|diff|ls-files|ls-tree|blame|rev-parse|rev-list|check-ignore|cat-file|merge-base|describe|stash\\s+list|remote\\s+-v|branch(\\s+(--show-current|--list|-a|-v+|-r))*\\s*$)(?=\\s|$)(?!.*\\s--(ou|ext))",
    "(node|npm|npx|python3?|git|go|cargo|deno|bun)\\s+(--version|-v|-V|version)\\s*$",
    "(get-content|get-childitem|get-item|get-location|set-location|select-string|test-path|resolve-path|get-date|get-command|out-string|out-null|out-host|write-output|write-host|select-object|sort-object|measure-object|group-object|format-(table|list|wide)|convertfrom-json|convertto-json)(?=\\s|$)",
  ].join("|")})`,
  "i",
);
/** A named check, or a question about one. Not `test-gate "any command"`, and nothing that sets the gate up. */
const RUNS = /^\s*(?:node\s+\S*test-gate\.mjs|test-gate)(?:\s+--(?:status|force|timeout=\d+|cwd=\S+))*\s+(?!(?:init|hook|ci)\s*$)([\w:-]+)(?:\s+--(?:force|status|timeout=\d+|cwd=\S+))*\s*$/;
/** Stores what is there; only a commit hook can change files on the way. */
const COMMITS = /^\s*git(\s+-C\s+\S+)?\s+(add|commit)(?=\s|$)/;
/** Runs one hook at most, `pre-push`. Not with an option that names a program for the other side. */
const PUSHES = /^\s*git(\s+-C\s+\S+)?\s+push(?=\s|$)(?!.*(\s--[re]|::))/;
const QUIET = /\d?>>?\s*(\/dev\/null|\$null)(?=$|[\s;|&)])|\d?>&\d(?=$|[\s;|&)])/gi;
const BACKGROUND = /(^|[^&>|])&(?![&>\d])|\b(nohup|setsid|disown|start-process|start-job|start-threadjob|schtasks|crontab|at\s+now)\b|(^|[\s;&|])start\s/i;

/** Spaces and brackets of a quoted path, so that it stays one word without its quotes. */
const KEPT = [" ", "(", ")"];
/**
 * The gate prints its own command with quoted paths. Only plain characters are taken out of the quotes: nothing between
 * them could be a command, even if these quotes in truth close one text and open the next.
 * @param {string} command
 */
const unquoted = (command) =>
  command.replace(/(\bnode\s+|\s--cwd=)"([\w .:/\\~()+@-]+)"(?=$|[\s;|&)])/g, (all, before, file) =>
    before.startsWith("node") && !/test-gate\.mjs$/.test(file) ? all : before + file.replaceAll("\\", "/").replace(/[ ()]/g, (/** @type {string} */ c) => String.fromCharCode(0xe000 + KEPT.indexOf(c))),
  );
/** @param {string} file */
const requoted = (file) => file.replace(/[\ue000-\ue002]/g, (c) => KEPT[c.charCodeAt(0) - 0xe000]);

/**
 * What a command line does at most: read, run named checks, commit, push, or write. In doubt it writes.
 * @param {string} line @param {boolean} powershell @param {string[]} [checks] collects the names of the checks it runs
 * @returns {"read" | "run" | "commit" | "push" | "write"}
 */
export function shellKind(line, powershell, checks) {
  const command = unquoted(line);
  // a script block can hold any program, and brackets any method
  if (powershell && /[{}()]|\]\s*::/.test(command)) return "write";
  // a quote in a comment, or an escaped one in $'...', would hide what comes after it
  if (/(^|[\s;&|(])#|\$'/.test(command)) return "write";
  let parts;
  try {
    parts = commandsIn(command, powershell, () => undefined);
  } catch {
    return "write";
  }
  let kind = /** @type {"read" | "run" | "commit" | "push"} */ ("read");
  for (const part of parts) {
    const plain = part.replace(QUIET, " ").replaceAll(QUOTED_WRITE, " ");
    if (/[<>]\(|>/.test(plain)) return "write";
    for (const p of plain.split("|")) {
      if (PUSHES.test(p)) kind = "push"; // its rule holds for a commit as well
      else if (COMMITS.test(p)) kind = kind === "push" ? kind : "commit";
      else if (RUNS.test(p)) {
        if (/\s--status(?=\s|$)/.test(p)) continue; // only asks
        checks?.push(/** @type {RegExpMatchArray} */ (p.match(RUNS))[1]);
        if (kind === "read") kind = "run";
      }
      else if (!READS.test(p)) return "write";
    }
  }
  return kind;
}

const MOVES = /^\s*(cd|chdir|sl|pushd|popd|(set|push|pop)-location)(?=\s|$)/i;

/**
 * The folders in which a command runs its checks, commits and pushes. Null when that cannot be read from it.
 * @param {string} line @param {boolean} powershell @param {string} cwd @returns {string[] | null}
 */
export function foldersOf(line, powershell, cwd) {
  const command = unquoted(line);
  // a move inside of brackets ends with them
  if (/\([^]*(^|[\s;&|(])(cd|chdir|sl|pushd|popd|(set|push|pop)-location)(?=\s|$)/i.test(command)) return null;
  // Git Bash writes C:\x as /c/x
  const to = (/** @type {string} */ from, /** @type {string} */ dir) => path.resolve(from, process.platform === "win32" ? dir.replace(/^\/([a-z])(?=\/|$)/i, "$1:/") : dir);
  /** @type {string[]} */
  const out = [];
  let at = cwd;
  try {
    for (const part of commandsIn(command, powershell, () => undefined)) {
      const piped = part.replace(QUIET, " ").split("|");
      for (const p of piped) {
        if (MOVES.test(p)) {
          const dir = p.replace(MOVES, "").trim();
          if (piped.length > 1 || !dir || /^[-~]|[$`*?]/.test(dir)) return null;
          at = to(at, dir);
        } else if (RUNS.test(p)) {
          const named = [...p.matchAll(/\s--cwd=(\S+)/g)].map((m) => to(at, requoted(m[1])));
          out.push(...(named.length ? named : [at]));
        } else if (COMMITS.test(p) || PUSHES.test(p)) {
          const named = p.match(/^\s*git\s+-C\s+(\S+)/)?.[1];
          out.push(named ? to(at, named) : at);
        }
      }
    }
  } catch {
    return null;
  }
  return [...new Set(out)];
}

/**
 * "Write, then test" in one command: the check it ends with, when nothing else in it can still be running by then.
 * @param {string} line @param {boolean} powershell @returns {string | undefined}
 */
export function closingCheck(line, powershell) {
  const command = unquoted(line);
  if (BACKGROUND.test(command.replace(QUIET, " "))) return undefined;
  // words that can end the command, or skip its last part, and still report success. In doubt also inside of a text
  if (/\|\||#|\b(exit|return|exec|set|trap|throw|break|goto)\b/i.test(command)) return undefined;
  try {
    const parts = commandsIn(command, powershell, () => undefined);
    const last = parts.at(-1)?.trim();
    // named once, or an earlier run in the same command could speak for the last one
    if (parts.flatMap((p) => p.replace(QUIET, " ").split("|")).filter((p) => RUNS.test(p)).length !== 1) return undefined;
    if (!last || !command.trim().endsWith(last)) return undefined;
    const [run, ...after] = last.replace(QUIET, " ").split("|");
    return !/\s--status(?=\s|$)/.test(run) && after.every((p) => READS.test(p) && !/[<>]/.test(p)) ? run.match(RUNS)?.[1] : undefined;
  } catch {
    return undefined;
  }
}

/** @param {string | undefined} sessionId */
const notesPath = (sessionId) => path.join(path.dirname(baselinePath(".", sessionId)), `work-${path.basename(baselinePath(".", sessionId)).slice(17, -5)}.jsonl`);

/** Notes a tool call that is about to run. Never throws: a gate that cannot take notes still judges. @param {any} input the normalised hook input */
export function noteCall(input) {
  if (typeof input?.session_id !== "string" || typeof input.tool_name !== "string") return;
  const cwd = path.resolve(typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd());
  /** @type {Note} */
  let note = { at: Date.now(), kind: "other", cwd, lasting: true };
  const command = input.tool_input?.command;
  if (input.edits?.length) note = { at: note.at, kind: "edit", cwd, files: input.edits.map((/** @type {string} */ f) => path.resolve(cwd, f)) };
  else if ((input.tool_name === "Bash" || input.tool_name === "PowerShell") && typeof command === "string") {
    /** @type {string[]} */
    const checks = [];
    const powershell = input.tool_name === "PowerShell";
    const kind = shellKind(command, powershell, checks);
    if (kind === "read") return;
    const folders = foldersOf(command, powershell, cwd);
    note = { at: note.at, kind: kind === "write" || !folders ? "shell" : kind, cwd, ...(checks.length ? { checks } : {}), ...(folders?.length ? { folders } : {}) };
    const closing = kind === "write" && folders ? closingCheck(command, powershell) : undefined;
    if (input.tool_input.run_in_background === true || BACKGROUND.test(command.replace(QUIET, " "))) note.lasting = true;
    else if (closing) note.closing = closing;
  }
  else if (input.tool_name === "Skill") note = { at: note.at, kind: "load", cwd };
  if (typeof input.tool_use_id === "string") note.id = input.tool_use_id;
  write(input.session_id, note);
}

/**
 * Notes that a call has returned. Without this note it counts as still running: the user can have allowed it much later,
 * and calls run side by side. Never throws. @param {any} input the hook input
 */
export function noteEnd(input) {
  if (typeof input?.session_id !== "string" || typeof input.tool_use_id !== "string" || !fs.existsSync(notesPath(input.session_id))) return;
  const r = input.tool_response;
  // a command can go on in the background although nobody asked for it (it took too long, or the user sent it there)
  const lasting = r && typeof r === "object" && Object.entries(r).some(([k, v]) => /background/i.test(k) && v);
  write(input.session_id, { at: Date.now(), kind: "end", id: input.tool_use_id, ok: input.hook_event_name === "PostToolUse" && !r?.interrupted, ...(lasting ? { lasting: true } : {}) });
}

/** @param {string} sessionId @param {Note} note */
function write(sessionId, note) {
  try {
    const file = notesPath(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(note) + "\n");
  } catch {
    // the state folder cannot be written: there is no baseline then either
  }
}

/** @param {string} file @returns {Note[] | null} null: they cannot be read */
function readNotes(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT" ? [] : null;
  }
  try {
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return null;
  }
}

/** The real path, also of a file that does not exist (yet). @param {string} p @returns {string} */
function real(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(real(up), path.basename(p));
  }
}

/** The path below `root` in posix form, or null when it is outside. @param {string} root a real path @param {string} file */
function below(root, file) {
  const rel = path.relative(root, real(file));
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel.split(path.sep).join("/");
}

/** @param {string} root @param {string[]} args */
const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** Is this the pre-push hook that test-gate writes, and nothing more? It only looks at results. @param {string} file */
const managed = (file) => /^#!\/bin\/sh\n# test-gate managed pre-push gate\nexec [^\n;|&`$]* hook pre-push[^\n;|&`$]*\n$/.test(fs.readFileSync(file, "utf8"));

/** Can a commit, or a push, run a program here that changes files? In doubt yes. @param {string} root @param {boolean} push */
function gitHooks(root, push) {
  try {
    const dir = path.resolve(root, git(root, ["rev-parse", "--git-path", "hooks"]));
    if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => !f.endsWith(".sample") && (f !== "pre-push" || (push && !managed(path.join(dir, f)))))) return true;
    // newer versions of git also read hooks from the settings
    return /^hook\./im.test(git(root, ["config", "--list", "--name-only"]));
  } catch {
    return true;
  }
}

/** Does test-gate judge this project when it is started in this folder? @param {string} top a real path @param {string} folder */
function judgedFrom(top, folder) {
  for (let at = real(folder); ; at = path.dirname(at)) {
    if (at === top) return true;
    if (at === path.dirname(at) || fs.existsSync(path.join(at, CONFIG_FILE))) return false;
  }
}

/** Is this the same repository, with the same hooks? @param {string} root @param {string} folder */
function sameRepo(root, folder) {
  try {
    const top = (/** @type {string} */ dir) => real(git(dir, ["rev-parse", "--show-toplevel"]));
    return top(root) === top(folder);
  } catch {
    return false;
  }
}

/**
 * Can an edit of this file, outside of the project, change nothing that a check here depends on? Only for the places where
 * agents keep their own notes: a committed neighbour or a file from `hashFiles` counts there as well.
 * @param {string} root @param {string} file @param {import("./config.mjs").Config} config
 */
function elsewhere(root, file, config) {
  const homes = [os.tmpdir(), process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")];
  if (!homes.some((h) => below(real(h), file) !== null)) return false;
  if ((config.hashFiles ?? []).some((h) => below(real(path.resolve(root, h)), file) !== null)) return false;
  try {
    return below(real(git(root, ["rev-parse", "--show-toplevel"])), file) === null;
  } catch {
    return true; // no repository: there are no neighbours
  }
}

/**
 * Who worked in this folder since the session began, as far as the notes prove it. Null when they prove nothing: the notes
 * of this session are not complete, or no other session is known to have written here.
 * @param {string} root @param {string | undefined} sessionId @param {import("./baseline.mjs").Baseline | null} baseline
 * @param {import("./config.mjs").Config} config
 */
export function sharedWork(root, sessionId, baseline, config) {
  if (!baseline || baseline.watched !== true || sessionId === undefined) return null;
  const own = readNotes(notesPath(sessionId));
  if (own === null) return null;
  const top = real(root);
  const began = Date.parse(baseline.at);
  const ends = new Map(own.filter((n) => n.kind === "end").map((n) => [n.id, n]));
  const mine = own.filter((n) => n.kind !== "end" && (n.lasting || (n.at >= began && (n.kind !== "edit" || (n.files ?? []).some((f) => below(top, f) !== null || !elsewhere(top, f, config))))));
  /** when the call had returned for good, in ms @param {Note} n @param {Map<string | undefined, Note>} [of] */
  const ended = (n, of = ends) => {
    const e = n.id === undefined ? undefined : of.get(n.id);
    return e && !e.lasting ? e.at : Infinity;
  };
  /**
   * Can another session have started a check between these moments? Subagents are noted by their own commands, and a session
   * that has been silent for hours is over: its last command may never have been noted as returned.
   * @param {number} from @param {number} to
   */
  const company = (from, to) =>
    theirs.some((notes) => {
      const of = new Map(notes.filter((n) => n.kind === "end").map((n) => [n.id, n]));
      if (Math.max(0, ...notes.map((n) => n.at)) < from - 6 * 3600_000) return false;
      return notes.some((n) => !["edit", "load", "other", "end"].includes(n.kind) && n.at <= to && (n.lasting || ended(n, of) >= from));
    });
  /**
   * Can this call have changed a file after the pass of `name` that began at `ms`?
   * @param {Note} n @param {string} name @param {number} ms @param {{from: number, to: number, ok: boolean}[]} runs
   */
  const late = (n, name, ms, runs) => {
    if (n.lasting) return true;
    if (n.kind === "edit") return n.at > ms; // and by the time of the file, below
    if (ended(n) < ms) return false;
    // a check of another project is a command like any other
    const here = (n.folders ?? []).every((f) => judgedFrom(top, f));
    if (n.closing === name && here) {
      // the command succeeded, so it did reach the check at its end, and nothing in it came after that. The only run
      // meanwhile was a pass that nobody else can have started: it is that check
      const inside = runs.filter((r) => r.from >= n.at && r.to <= ended(n));
      if (ended(n) !== Infinity && ends.get(n.id)?.ok && !company(n.at, ended(n)) && inside.length === 1 && inside[0].ok && ms >= inside[0].from) return false;
    }
    const known = !n.checks?.length || (here && n.checks.every((c) => Object.hasOwn(config.checks, c)));
    // what a check changed is known from its result. One that was stopped half way leaves none. Any other name is a command
    // A later run cannot speak for it: it does not know what the first one wrote
    const complete = () => ended(n) !== Infinity && (ends.get(n.id)?.ok || !n.checks?.length || (!company(n.at, ended(n)) && n.checks.every((c) => recentRuns(root, config, c).some((r) => r.from >= n.at && r.to <= ended(n)))));
    if (n.kind === "run") return !known || !complete();
    if (n.kind === "commit" || n.kind === "push") return !known || !complete() || !(n.folders ?? []).every((f) => sameRepo(root, f)) || gitHooks(root, n.kind === "push");
    return true;
  };
  const theirs = sessionsIn(root)
    .filter((id) => notesPath(id) !== notesPath(sessionId))
    .map((id) => readNotes(notesPath(id)) ?? []);
  const others = theirs
    .flat()
    .filter((n) => n.at >= began && ((n.kind === "edit" && (n.files ?? []).some((f) => below(top, f) !== null)) || (n.kind === "shell" && below(top, n.cwd ?? "/") !== null)));
  if (!others.length) return null;
  const inside = (/** @type {Note[]} */ notes) => notes.flatMap((n) => n.files ?? []).map((f) => below(top, f)).filter((f) => f !== null);
  const edited = new Set(inside(mine));
  return {
    /** nothing this session did can have changed a file here */
    idle: mine.length === 0,
    /** files that another session wrote with an edit tool, and this one did not */
    files: [...new Set(inside(others))].filter((f) => !edited.has(f)),
    /**
     * Has only somebody else changed something after the pass of the check `name` that began at `ms`?
     * @param {string} name @param {number} ms @param {{from: number, to: number, ok: boolean}[]} runs
     */
    onlyOthersSince: (name, ms, runs) =>
      others.some((n) => n.at > ms) &&
      !mine.some((n) => late(n, name, ms, runs)) &&
      // the note is taken before the call: the user can have allowed the edit much later
      mine.flatMap((n) => n.files ?? []).every((f) => {
        try {
          return fs.statSync(f).mtimeMs < ms;
        } catch (e) {
          // gone again: whatever removed it has a note of its own
          return /** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT";
        }
      }),
  };
}
