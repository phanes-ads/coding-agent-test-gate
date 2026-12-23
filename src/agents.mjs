// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJson } from "./config.mjs";

/**
 * Everything that differs between the agents: where their hooks are configured, what the events are called, what comes in
 * and what must go out. The decision itself (hook.mjs) is the same for all of them.
 *
 * Sources: developers.openai.com/codex/hooks, geminicli.com/docs/hooks/reference, cursor.com/docs/hooks.
 *
 * @typedef {Object} Agent
 * @property {string} file                         the hook file, relative to the project or to the home folder
 * @property {{start: string, prompt: string, stop: string, guard: string}} events
 * @property {string} matcher                      tools the guard looks at
 * @property {(cmd: string, seconds: number, matcher?: string) => any} entry   one entry of an event's list
 * @property {(reason: string) => any} block       answer that keeps the agent working
 * @property {(reason: string) => any} deny        answer that refuses a tool call
 * @property {boolean} tellsUser                   a Stop answer can carry a `systemMessage` that is shown to the user
 * @property {string} note
 */

/** @param {number} unit how many of the agent's timeout units make a second */
const grouped = (unit) => (/** @type {string} */ command, /** @type {number} */ seconds, /** @type {string|undefined} */ matcher) => ({
  ...(matcher ? { matcher } : {}),
  hooks: [{ type: "command", command, timeout: seconds * unit }],
});

/** @type {Record<string, Agent>} */
export const AGENTS = {
  claude: {
    file: ".claude/settings.json",
    events: { start: "SessionStart", prompt: "UserPromptSubmit", stop: "Stop", guard: "PreToolUse" },
    matcher: "Bash|PowerShell",
    entry: grouped(1),
    block: (reason) => ({ decision: "block", reason }),
    deny: (reason) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }),
    tellsUser: true,
    note: "",
  },
  codex: {
    file: ".codex/hooks.json",
    events: { start: "SessionStart", prompt: "UserPromptSubmit", stop: "Stop", guard: "PreToolUse" },
    matcher: "Bash|apply_patch",
    entry: grouped(1),
    block: (reason) => ({ decision: "block", reason }),
    deny: (reason) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }),
    tellsUser: true,
    note: "Codex skips new or changed hooks until you review them: open /hooks in Codex and trust these. Project hooks also need a trusted project",
  },
  gemini: {
    file: ".gemini/settings.json",
    events: { start: "SessionStart", prompt: "BeforeAgent", stop: "AfterAgent", guard: "BeforeTool" },
    matcher: "run_shell_command|write_file|replace",
    entry: grouped(1000),
    block: (reason) => ({ decision: "deny", reason }),
    deny: (reason) => ({ decision: "deny", reason }),
    tellsUser: true,
    note: "start a new Gemini CLI session in a trusted folder",
  },
  cursor: {
    file: ".cursor/hooks.json",
    events: { start: "sessionStart", prompt: "beforeSubmitPrompt", stop: "stop", guard: "preToolUse" },
    matcher: "Shell|Write|Delete",
    entry: (command, timeout, matcher) => ({ command, timeout, ...(matcher ? { matcher } : {}) }),
    // Cursor cannot refuse a stop; it can send the agent a next message by itself (5 times by default)
    block: (reason) => ({ followup_message: reason }),
    deny: (reason) => ({ permission: "deny", user_message: reason, agent_message: reason }),
    tellsUser: false,
    note: "Cursor cannot refuse a stop: the gate sends the agent a follow-up message instead (at most 5 in a row by default)",
  },
};

/** Tools that run a shell command, whatever the agent calls them. */
const SHELL = new Set(["Bash", "PowerShell", "Shell", "run_shell_command"]);

/**
 * An agent's hook input in the one shape hook.mjs works with (Claude Code's).
 * `edits` lists the files a tool call is about to write.
 * @param {string} agent @param {any} input
 * @returns {any}
 */
export function normaliseInput(agent, input) {
  if (input === null || typeof input !== "object") return input;
  const out = { ...input };
  if (agent === "cursor") {
    out.session_id = input.conversation_id ?? input.session_id;
    const root = Array.isArray(input.workspace_roots) ? input.workspace_roots[0] : undefined;
    // on Windows the folder can arrive as "/c:/work"
    if (typeof root === "string") out.cwd = root.replace(/^\/(?=[a-z]:)/i, "");
    out.stop_hook_active = Number(input.loop_count) > 0;
    // the user pressed stop, or the run broke: do not start it again
    if (typeof input.status === "string" && input.status !== "completed") out.ended = true;
  }
  if (input.hook_event_name === AGENTS[agent].events.prompt) out.hook_event_name = "UserPromptSubmit";
  // only the guard of the plugin sees these; the installed one leaves them to the deny rules of --protect
  if (agent === "claude" && /^(Edit|MultiEdit|Write|NotebookEdit)$/.test(input.tool_name)) out.edits = [input.tool_input?.file_path, input.tool_input?.notebook_path].filter((f) => typeof f === "string");
  if (agent !== "claude" && typeof input.tool_name === "string") {
    const t = input.tool_input ?? {};
    if (SHELL.has(input.tool_name)) out.tool_name = "Bash";
    else if (input.tool_name === "apply_patch") out.edits = [...String(t.command ?? "").matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((m) => m[1].trim());
    else out.edits = [t.file_path, t.path, t.target_file].filter((f) => typeof f === "string");
  }
  return out;
}

/** @param {string} agent @param {"project"|"user"} scope @param {string} root @param {string} home */
const fileOf = (agent, scope, root, home) => path.join(scope === "user" ? home : root, AGENTS[agent].file);

/** @param {string} file @returns {any} */
function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return readJson(file);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it first, nothing was changed`);
  }
}

/** @param {any} h */
const ours = (h) => typeof h?.command === "string" && h.command.includes("test-gate") && /\bhook (stop|session-start|guard)\b/.test(h.command);

/** Removes our entries from every event; drops what became empty. @param {any} settings */
function strip(settings) {
  for (const event of Object.keys(settings.hooks ?? {})) {
    if (!Array.isArray(settings.hooks[event])) continue;
    const kept = settings.hooks[event]
      .filter((/** @type {any} */ e) => !ours(e))
      .map((/** @type {any} */ e) => (Array.isArray(e.hooks) && e.hooks.some(ours) ? { ...e, hooks: e.hooks.filter((/** @type {any} */ h) => !ours(h)) } : e))
      .filter((/** @type {any} */ e) => !Array.isArray(e.hooks) || e.hooks.length);
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
}

/**
 * Adds (or updates) the gate in the hook file of Codex, Gemini CLI or Cursor. Everything else in the file stays.
 * @param {{agent: string, scope?: "project"|"user", root: string, home?: string, checks?: string[], command?: string, strict?: boolean, run?: boolean, protect?: boolean, dryRun?: boolean}} args
 */
export function installAgentHook({ agent, scope = "project", root, home = os.homedir(), checks = [], command = "test-gate", strict = false, run = agent === "codex", protect = false, dryRun = false }) {
  // Codex runs the agent's commands in a sandbox where a healthy suite can fail (no access to the temp folder); its hooks run outside
  const a = AGENTS[agent];
  const file = fileOf(agent, scope, root, home);
  const settings = readSettings(file);
  strip(settings);
  if (agent === "cursor") settings.version ??= 1;
  const hooks = (settings.hooks ??= {});
  const arg = ` --agent=${agent}${checks.length ? ` --check=${checks.join(",")}` : ""}`;
  /** @param {string} event @param {any} entry */
  const add = (event, entry) => void (hooks[event] = [...(hooks[event] ?? []), entry]);
  const stop = `${command} hook stop${arg}${strict ? " --strict" : ""}${run ? " --run" : ""}`;
  add(a.events.start, a.entry(`${command} hook session-start${arg}`, 60));
  add(a.events.prompt, a.entry(`${command} hook session-start${arg}`, 60));
  add(a.events.stop, a.entry(stop, run ? 600 : 60));
  if (protect) add(a.events.guard, a.entry(`${command} hook guard --agent=${agent}`, 10, a.matcher));
  const next = JSON.stringify(settings, null, 2) + "\n";
  const changed = !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== next;
  if (changed && !dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, next);
  }
  return { agent, file, command: stop, changed, dryRun, protect, note: a.note };
}

/** @param {{agent: string, scope?: "project"|"user", root: string, home?: string}} args */
export function uninstallAgentHook({ agent, scope = "project", root, home = os.homedir() }) {
  const file = fileOf(agent, scope, root, home);
  if (!fs.existsSync(file)) return { agent, file, removed: false };
  const settings = readSettings(file);
  const before = JSON.stringify(settings);
  strip(settings);
  const removed = JSON.stringify(settings) !== before;
  if (removed) fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return { agent, file, removed };
}
