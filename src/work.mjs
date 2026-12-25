// @ts-check
import fs from "node:fs";
import path from "node:path";
import { baselinePath, sessionsIn } from "./baseline.mjs";
import { QUOTED_WRITE, commandsIn } from "./shell.mjs";

/**
 * What a session may have changed, noted by the plugin before each of its tool calls. Files say that they changed, not who
 * changed them; with these notes the gate can tell two sessions in one folder apart.
 * The notes only ever excuse a session: whatever cannot be read as harmless counts as a change, and a session without
 * complete notes (other agents, installed hooks, a baseline made late) is judged as if it worked alone.
 *
 * @typedef {Object} Note
 * @property {number} at            when, in ms
 * @property {"edit" | "shell" | "run" | "commit" | "load" | "other"} kind   an edit tool, a shell command that may write, a check run
 *                                  through test-gate, `git add` and `git commit`, a skill (its own commands run while
 *                                  it is read, what the agent does with it is noted by itself), or a tool whose effects nobody can see here (MCP servers, subagents)
 * @property {string[]} [files]     what an edit tool writes, absolute
 * @property {string} [cwd]
 * @property {boolean} [lasting]    it can still be writing after the call has returned
 */

/** Commands that only print, whatever their arguments are. Everything else may write. */
const READS = new RegExp(
  `^\\s*(${[
    "(cat|ls|dir|head|tail|wc|grep|egrep|fgrep|jq|stat|pwd|which|where|whoami|date|cut|tr|column|nl|echo|printf|cd|pushd|popd|true|sleep|realpath|dirname|basename|tree)(?=\\s|$)",
    "rg(?=\\s|$)(?!.*\\s--pre\\b)",
    "sort(?=\\s|$)(?!.*\\s(-\\w*o|--output|--compress-program))",
    "find(?=\\s|$)(?!.*\\s-(delete|exec|ok|fprint|fls))",
    "sed\\s+-n\\s+[\\d,$]+p(?=\\s|$)",
    "git(\\s+(-C\\s+\\S+|--no-pager))*\\s+(status|log|show|diff|ls-files|ls-tree|blame|rev-parse|rev-list|check-ignore|cat-file|merge-base|describe|stash\\s+list|remote\\s+-v|branch(\\s+(--show-current|--list|-a|-v+|-r))*\\s*$)(?=\\s|$)(?!.*\\s--(output|ext-diff))",
    "(node|npm|npx|python3?|git|go|cargo|deno|bun)\\s+(--version|-v|-V|version)\\s*$",
    "(get-content|get-childitem|get-item|get-location|set-location|select-string|test-path|resolve-path|get-date|get-command|out-string|out-null|out-host|write-output|write-host|select-object|sort-object|measure-object|group-object|format-(table|list|wide)|convertfrom-json|convertto-json)(?=\\s|$)",
  ].join("|")})`,
  "i",
);
/** A named check, or a question about one. Not `test-gate "any command"`, and nothing that sets the gate up. */
const RUNS = /^\s*(node\s+\S*test-gate\.mjs|test-gate)(\s+--(status|force|timeout=\d+|cwd=\S+))*\s+(?!(init|hook|ci)\s*$)[\w:-]+(\s+--(force|status|timeout=\d+|cwd=\S+))*\s*$/;
/** Stores what is there; only a commit hook can change files on the way. */
const COMMITS = /^\s*git(\s+-C\s+\S+)?\s+(add|commit)(?=\s|$)/;
const QUIET = /\d?>>?\s*(\/dev\/null|\$null)(?=$|[\s;|&)])|\d?>&\d/gi;
const BACKGROUND = /(^|[^&>|])&(?![&>\d])|\b(nohup|setsid|disown|start-process|start-job|start-threadjob|schtasks|crontab|at\s+now)\b|(^|[\s;&|])start\s/i;

/**
 * What a command line does at most: read, run named checks, commit, or write. In doubt it writes.
 * @param {string} command @param {boolean} powershell @returns {"read" | "run" | "commit" | "write"}
 */
export function shellKind(command, powershell) {
  // a script block can hold any program
  if (powershell && /[{}]/.test(command)) return "write";
  let parts;
  try {
    parts = commandsIn(command, powershell, () => undefined);
  } catch {
    return "write";
  }
  let kind = /** @type {"read" | "run" | "commit"} */ ("read");
  for (const part of parts) {
    const plain = part.replace(QUIET, " ").replaceAll(QUOTED_WRITE, " ");
    if (/[<>]\(|>/.test(plain)) return "write";
    for (const p of plain.split("|")) {
      if (COMMITS.test(p)) kind = "commit";
      else if (RUNS.test(p)) kind = kind === "commit" ? kind : "run";
      else if (!READS.test(p)) return "write";
    }
  }
  return kind;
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
    const kind = shellKind(command, input.tool_name === "PowerShell");
    if (kind === "read") return;
    note = { at: note.at, kind: kind === "write" ? "shell" : kind, cwd };
    if (kind === "write" && (input.tool_input.run_in_background === true || BACKGROUND.test(command))) note.lasting = true;
  }
  else if (input.tool_name === "Skill") note = { at: note.at, kind: "load", cwd };
  try {
    const file = notesPath(input.session_id);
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

/**
 * Who worked in this folder since the session began, as far as the notes prove it. Null when they prove nothing: the notes
 * of this session are not complete, or no other session is known to have written here.
 * @param {string} root @param {string | undefined} sessionId @param {import("./baseline.mjs").Baseline | null} baseline
 */
export function sharedWork(root, sessionId, baseline) {
  if (!baseline || baseline.watched !== true || sessionId === undefined) return null;
  const own = readNotes(notesPath(sessionId));
  if (own === null) return null;
  const top = real(root);
  const began = Date.parse(baseline.at);
  // an edit of a file outside of this folder changes nothing here
  const mine = own.filter((n) => n.lasting || (n.at >= began && (n.kind !== "edit" || (n.files ?? []).some((f) => below(top, f) !== null))));
  const others = sessionsIn(root)
    .filter((id) => notesPath(id) !== notesPath(sessionId))
    .flatMap((id) => readNotes(notesPath(id)) ?? [])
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
     * Has only somebody else changed something after this moment? @param {number} ms
     */
    onlyOthersSince: (ms) =>
      others.some((n) => n.at > ms) &&
      !mine.some((n) => n.lasting || (n.at > ms && n.kind !== "run" && (n.kind !== "commit" || mine.some((m) => m.kind === "shell" || m.kind === "load")))) &&
      // the note is taken before the call: the user can have allowed the edit much later. A commit hook can reformat a file
      [...edited].every((f) => {
        try {
          return fs.statSync(path.join(top, f)).mtimeMs < ms;
        } catch {
          return false;
        }
      }),
  };
}
