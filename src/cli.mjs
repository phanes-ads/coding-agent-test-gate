// @ts-check
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, mustBeDefined, resolveCheck, findProjectRoot, requiredChecks, CONFIG_FILE } from "./config.mjs";
import { foldersWith } from "./hash.mjs";
import { runBefore } from "./before.mjs";
import { lastSession } from "./baseline.mjs";
import { doctor } from "./doctor.mjs";
import { runCheck, checkStatus, markStale } from "./run.mjs";
import { initConfig } from "./init.mjs";
import { AGENTS, installAgentHook, uninstallAgentHook } from "./agents.mjs";
import { fitReport } from "./report.mjs";
import { explain, runCi } from "./ci.mjs";
import { runStopHook, runSessionStartHook, runGuardHook, onPath, pluginStepsBack, asPlugin, runPrePush, installClaudeHook, uninstallClaudeHook, installGitHook, uninstallGitHook } from "./hook.mjs";

const HELP = `test-gate - no "done" from an AI coding agent without passing tests

Usage:
  test-gate <check-name | "shell command"> [--force] [--timeout=<ms>] [--cwd=<dir>]
  test-gate --status <check-name | "shell command">      is the cached PASS valid for the CURRENT tree? (exit 0 = yes)
  test-gate doctor                                        for people: does the gate work here, and what does it want?
  test-gate <check-name> --before[=<commit>]              which tests failed already in that commit (default: where the last session began)? Runs in a temporary folder
  test-gate --mark-stale                                  invalidate every cached result
  test-gate init [--check=a,b] [--force]                    write ${CONFIG_FILE} from what the project declares
  test-gate ci --base=<ref> [--check=a,b] [--allow-test-changes]   for CI: fresh run, tests compared with the base, old tests on the new code
  test-gate hook install claude [--scope=project|local|user] [--check=a,b] [--strict] [--run] [--protect] [--dry-run]
  test-gate hook uninstall claude [--scope=project|local|user]
  test-gate hook install codex|gemini|cursor [--scope=project|user] [--check=a,b] [--strict] [--run|--no-run] [--protect] [--dry-run]
  test-gate hook uninstall codex|gemini|cursor [--scope=project|user]
  test-gate hook install git [--check=a,b] [--force] [--dry-run]    a pre-push hook for ANY agent: no push without a valid PASS
  test-gate hook uninstall git
  test-gate hook guard                                    the PreToolUse hook (installed by --protect): refuses shell writes to the gate's files
  test-gate hook stop [--check=a,b] [--strict] [--run]    the Stop hook itself (reads Claude Code's JSON on stdin)
  test-gate hook session-start [--check=a,b]              the SessionStart hook: records the baseline the Stop gate compares with
  test-gate --version | --help

Prints ONE JSON line: {command, name, treeHash, ok, reason, exitCode, format, counts, summary, failures, evidence, logPath, cached, ...}.
The exit code mirrors the verdict: 0 only when "ok" is true. Full output goes to <logsDir>/<timestamp>-<name>.log.
A raw command that starts with "-" must come after "--":  test-gate -- --flag-first-command

Configuration: ${CONFIG_FILE} in the working directory (optional). See the README.`;

/**
 * @param {string[]} argv
 * @returns {any}
 */
export function parseArgs(argv) {
  /** @type {any} */
  const out = {
    force: false,
    markStale: false,
    help: false,
    version: false,
    strict: false,
    dryRun: false,
    /** @type {boolean | undefined} undefined: the default of the agent */
    run: undefined,
    allowTestChanges: false,
    protect: false,
    plugin: false,
    agent: "claude",
    checks: /** @type {string[]} */ ([]),
    positional: /** @type {string[]} */ ([]),
  };
  let status = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      // behind a command it belongs to that command: npm test -- --watch=false
      out.positional.push(...argv.slice(out.positional.length ? i : i + 1));
      break;
    }
    if (a === "--force") out.force = true;
    else if (a === "--mark-stale") out.markStale = true;
    else if (a === "--strict") out.strict = true;
    else if (a === "--allow-test-changes") out.allowTestChanges = true;
    else if (a === "--before") out.before = "";
    else if (a.startsWith("--before=")) out.before = a.slice("--before=".length);
    else if (a.startsWith("--base=")) out.base = a.slice("--base=".length);
    else if (a === "--run") out.run = true;
    else if (a === "--no-run") out.run = false;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--protect") out.protect = true;
    // set by hooks/hooks.json: these hooks run in every project of the user, see pluginStepsBack
    else if (a === "--plugin") out.plugin = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--version" || a === "-v") out.version = true;
    else if (a === "--status") status = true;
    else if (a.startsWith("--timeout=")) {
      const n = Number(a.split("=")[1]);
      if (!Number.isFinite(n) || n <= 0) return { ...out, error: `invalid --timeout value: ${a}` };
      out.timeoutMs = n;
    } else if (a.startsWith("--cwd=")) out.cwd = a.slice("--cwd=".length);
    else if (a.startsWith("--check=")) out.checks = a.slice("--check=".length).split(",").map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith("--agent=")) {
      out.agent = a.slice("--agent=".length);
      if (!Object.hasOwn(AGENTS, out.agent)) return { ...out, error: `unknown agent: ${out.agent} (${Object.keys(AGENTS).join(", ")})` };
    } else if (a.startsWith("--scope=")) out.scope = a.slice("--scope=".length);
    // which deny rules the user had before --protect, for the uninstallation; the guard itself ignores it
    else if (a.startsWith("--had=")) continue;
    else if (a.startsWith("--command=")) out.commandName = a.slice("--command=".length);
    else if (a.startsWith("--")) return { ...out, error: `unknown option: ${a}` };
    else out.positional.push(a);
  }
  if (status) out.statusTarget = out.positional.splice(0);
  return out;
}

const BUILTIN = /^(echo|exit|true|false|test|type|dir|ver|cd|chdir|set|unset|export|source|time|date|command|call|start|if|for|eval|exec|copy|del|erase|move|md|mkdir|rd|rmdir|ren|rename|cls|rem|vol|path|prompt|pushd|popd|title|color|verify|assoc|ftype|mklink|break|pause|setlocal|endlocal|goto|shift|wait|ulimit|umask|jobs|trap|alias|hash|read|printf|pwd|kill|bg|fg|times|let|declare|local|return|continue)$/i;
/** Is this word no program, as far as we can see? @param {string} w @param {string} root */
const unknownWord = (w, root) => /^[\w.:-]*\w[\w.:-]*$/.test(w) && !BUILTIN.test(w) && !onPath(w, root);

/** Could `a` be a slip of the finger for `b`? One letter more, less, wrong or two swapped. @param {string} a @param {string} b */
function slip(a, b) {
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 3) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y || x === y.slice(1) || x.slice(1) === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

/**
 * A misspelled check, or a check with arguments, would go to the shell and come back as "not recognized". Only what is
 * surely meant as a check is refused; anything else may be a command we cannot see, so it runs and gets a hint when it fails.
 * @param {import("./config.mjs").Config} config @param {string[]} words @param {string} root
 * @returns {string | undefined} a hint for the report
 */
function mustMakeSense(config, words, root) {
  const [first, ...rest] = words;
  const names = Object.keys(config.checks);
  // a check is often called "test", and so is a shell builtin that takes a condition
  if (!unknownWord(first, root) && !(first === "test" && rest.length && Object.hasOwn(config.checks, first) && !/^[-!(]/.test(rest[0]) && !/^[!=]?=$/.test(rest[1] ?? ""))) return;
  if (rest.length && Object.hasOwn(config.checks, first)) {
    const { cmd } = config.checks[first];
    throw new Error(`the check "${first}" takes no arguments. For a part of it run the command itself: test-gate "${cmd}${/^npm\b/.test(cmd) ? " --" : ""} ${rest.join(" ")}"`);
  }
  if (rest.length || Object.hasOwn(config.checks, first)) return;
  const none = `no check is called "${first}" (defined: ${names.join(", ")}), and it seems to be no program either`;
  if (names.some((n) => slip(first, n))) throw new Error(none);
  if (names.length) return none;
  const below = foldersWith(root, CONFIG_FILE);
  return `there is no ${CONFIG_FILE} here or above, so no check is called "${first}", and it seems to be no program either.${below.length ? ` There is one in ${below.slice(0, 5).join(", ")}: go there, or name it with --cwd=<folder>.` : " Run: test-gate init"}`;
}

/** What a result of `--before` is worth, in words. @param {any} r @param {ReturnType<typeof lastSession>} session @param {string} name */
function meaning(r, session, name) {
  if (r.ok) return "everything passed in that commit: what fails now is new";
  if (!r.completed) return `the run did not finish there (${r.reason}), so nothing can be compared`;
  if (session && typeof session.counts[name] === "number") return "the check passed when the last session started, so what fails now is new, whatever this copy says";
  if (r.doubts) return `this proves nothing, because in the copy ${r.doubts.join("; ")}. Tell the user which tests fail`;
  if (!r.failing.length) return `the check failed there too (${r.reason}), but names no tests, so nothing can be compared`;
  if (session?.head !== r.before) return "these tests failed in that commit already. The gate compares with the commit at which the session began, and this is another one";
  if (session?.dirty) return "these tests failed in that commit already, but some files were changed and not committed when the session began, so this is no proof for the gate. Tell the user which tests fail";
  return "these tests failed before the session already. If nothing else fails now, the gate accepts it although the check stays red: finish, and name them to the user";
}

/** @param {NodeJS.ReadStream} stream */
async function readStdin(stream) {
  if (stream.isTTY) return "";
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {string[]} argv
 * @param {{cwd?: string, stdinText?: string, home?: string, stdout?: {write: (s: string) => any}, stderr?: {write: (s: string) => any}}} [io]
 * @returns {Promise<number>} the process exit code
 */
export async function main(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const args = parseArgs(argv);
  if (args.error) {
    stderr.write(args.error + "\n");
    return 2;
  }
  if (args.help) {
    stdout.write(HELP + "\n");
    return 0;
  }
  if (args.version) {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
    stdout.write(pkg.version + "\n");
    return 0;
  }

  const root = path.resolve(args.cwd ?? io.cwd ?? process.cwd());
  const [sub, target] = args.positional;
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    stderr.write(`test-gate: working directory does not exist: ${root}\n`);
    return 2;
  }

  try {
    if (sub === "init" && args.positional.length === 1) {
      stdout.write(JSON.stringify(initConfig({ root, force: args.force, required: args.checks })) + "\n");
      return 0;
    }

    if (sub === "ci" && args.positional.length === 1) {
      if (!args.base) {
        stderr.write("usage: test-gate ci --base=<ref> [--check=a,b] [--allow-test-changes]\n");
        return 2;
      }
      const r = await runCi({ root, base: args.base, checks: args.checks, allowTestChanges: args.allowTestChanges });
      stderr.write(explain(r));
      const limit = loadConfig(root).reportLimitBytes;
      stdout.write(JSON.stringify({ ...r, checks: r.checks.map((c) => fitReport(c, limit)), oldTests: r.oldTests && r.oldTests.map((c) => fitReport(c, limit)) }) + "\n");
      return r.ok ? 0 : 1;
    }

    if (sub === "hook") {
      if (target === "stop") {
        let stdinText = io.stdinText ?? (await readStdin(process.stdin));
        if (args.plugin && pluginStepsBack({ stdinText, cwd: root, home: io.home })) return 0;
        if (args.plugin) stdinText = asPlugin(stdinText);
        const r = await runStopHook({ stdinText, checks: args.checks, run: args.run, strict: args.strict, cwd: root, agent: args.agent, loadConfig });
        if (r.stdout) stdout.write(r.stdout);
        if (r.stderr) stderr.write(r.stderr);
        return 0;
      }
      if (target === "session-start") {
        let stdinText = io.stdinText ?? (await readStdin(process.stdin));
        if (args.plugin) stdinText = asPlugin(stdinText);
        let r;
        try {
          r = runSessionStartHook({ stdinText, checks: args.checks, cwd: root, agent: args.agent, plugin: args.plugin, loadConfig });
        } catch (e) {
          // exit 2 would refuse the user's prompt, also the one that asks to repair the config
          stderr.write(`test-gate: ${/** @type {Error} */ (e).message}\n`);
          return 1;
        }
        if (r.stdout) stdout.write(r.stdout);
        if (r.stderr) stderr.write(r.stderr);
        return 0;
      }
      if (target === "guard") {
        const stdinText = io.stdinText ?? (await readStdin(process.stdin));
        if (args.plugin && pluginStepsBack({ stdinText, cwd: root, home: io.home, needsConfig: true })) return 0;
        const r = runGuardHook({ stdinText, agent: args.agent, home: io.home });
        if (r.stdout) stdout.write(r.stdout);
        if (r.stderr) stderr.write(r.stderr);
        return 0;
      }
      if (target === "pre-push") {
        const refs = io.stdinText ?? (await readStdin(process.stdin));
        const r = runPrePush({ root: findProjectRoot(root), config: loadConfig(findProjectRoot(root)), checks: args.checks, refs });
        if (r.stderr) stderr.write(r.stderr);
        return r.ok ? 0 : 1;
      }
      if (target === "install" && args.scope !== "user") {
        const config = loadConfig(root);
        // without a config yet there is nothing to compare the names with
        if (Object.keys(config.checks).length) mustBeDefined(config, requiredChecks(config, args.checks));
      }
      // the config can ask the hook to run the checks; the installed hook then needs the longer time limit
      if (target === "install" && args.run === undefined && loadConfig(root).stopGate?.run === true) args.run = true;
      if ((target === "install" || target === "uninstall") && args.positional[2] === "git") {
        const res = target === "install" ? installGitHook({ root, checks: args.checks, command: args.commandName, force: args.force, dryRun: args.dryRun }) : uninstallGitHook({ root });
        stdout.write(JSON.stringify(res) + "\n");
        return 0;
      }
      if ((target === "install" || target === "uninstall") && args.positional[2] === "claude") {
        const scope = args.scope ?? "project";
        if (!["project", "local", "user"].includes(scope)) {
          stderr.write(`invalid --scope: ${scope} (project, local or user)\n`);
          return 2;
        }
        const res =
          target === "install"
            ? installClaudeHook({ scope, root, home: io.home, checks: args.checks, command: args.commandName, strict: args.strict, run: args.run, protect: args.protect, dryRun: args.dryRun })
            : uninstallClaudeHook({ scope, root, home: io.home });
        stdout.write(JSON.stringify(res) + "\n");
        return 0;
      }
      const other = args.positional[2];
      if ((target === "install" || target === "uninstall") && other && Object.hasOwn(AGENTS, other)) {
        const scope = args.scope ?? "project";
        if (scope !== "project" && scope !== "user") {
          stderr.write(`invalid --scope: ${scope} (project or user)\n`);
          return 2;
        }
        const res =
          target === "install"
            ? installAgentHook({ agent: other, scope, root, home: io.home, checks: args.checks, command: args.commandName, strict: args.strict, run: args.run, protect: args.protect, dryRun: args.dryRun })
            : uninstallAgentHook({ agent: other, scope, root, home: io.home });
        stdout.write(JSON.stringify(res) + "\n");
        return 0;
      }
      stderr.write("usage: test-gate hook install|uninstall claude|codex|gemini|cursor|git | hook stop | hook session-start | hook guard | hook pre-push\n");
      return 2;
    }

    let config = loadConfig(root);
    let projectRoot = root;
    /** the config a misspelled check is compared with: that of the project around this folder @type {import("./config.mjs").Config} */
    let around = config;
    // a named check can be run from a subfolder: the project is the nearest parent whose config defines it
    const named = args.statusTarget ?? args.positional;
    if (args.cwd === undefined && named.length === 1 && !Object.hasOwn(config.checks, named[0])) {
      const up = findProjectRoot(root);
      if (up !== root) {
        const upConfig = loadConfig(up);
        if (!Object.keys(config.checks).length) around = upConfig;
        if (Object.hasOwn(upConfig.checks, named[0])) [config, projectRoot] = [upConfig, up];
      }
    }

    if (sub === "doctor" && args.positional.length === 1 && !Object.hasOwn(config.checks, "doctor")) {
      const d = doctor({ root: args.cwd === undefined ? findProjectRoot(root) : root, home: io.home });
      stdout.write(d.text);
      return d.ok ? 0 : 1;
    }

    if (args.markStale) {
      stdout.write(JSON.stringify(markStale({ root: projectRoot, config })) + "\n");
      return 0;
    }

    if (args.statusTarget) {
      if (!args.statusTarget.length) {
        stderr.write("--status needs a check name or a command\n");
        return 2;
      }
      mustMakeSense(around, args.statusTarget, root);
      const status = checkStatus({ root: projectRoot, config, check: resolveCheck(config, args.statusTarget) });
      stdout.write(JSON.stringify(status) + "\n");
      return status.valid ? 0 : 1;
    }

    if (!args.positional.length) {
      stderr.write('usage: test-gate <check-name | "shell command"> [--force] [--timeout=ms] | --status <name> | init | hook ...\n');
      return 2;
    }
    const hint = mustMakeSense(around, args.positional, root);
    if (args.before !== undefined) {
      const session = lastSession(projectRoot);
      const check = resolveCheck(config, args.positional);
      const r = await runBefore({ root: projectRoot, config, check, ref: args.before || session?.head || "HEAD" });
      stdout.write(JSON.stringify({ ...r, meaning: meaning(r, session, check.name) }) + "\n");
      return r.completed ? 0 : 1;
    }
    const result = await runCheck({
      root: projectRoot,
      config,
      check: resolveCheck(config, args.positional),
      force: args.force,
      timeoutMs: args.timeoutMs,
    });
    // reportBytes: the size of this very line, to compare with logBytes (the raw output kept on disk)
    // the signature is for the cache, not for the agent: keep the report short
    const { sig: _sig, failing: _failing, advice: _advice, ...all } = result;
    if (hint && !all.ok) all.note = hint;
    // cmd.exe hands single quotes to the program: a filter in them matches nothing, and nothing looks like a pass
    if (process.platform === "win32" && /(^|[\s=])'[^']*'/.test(all.command.replace(/"[^"]*"/g, "")) && !all.note) all.note = "on Windows this ran in cmd.exe, where single quotes are ordinary characters: use double quotes";
    const shown = fitReport(all, config.reportLimitBytes);
    const line = JSON.stringify(shown);
    const withSize = JSON.stringify({ ...shown, reportBytes: Buffer.byteLength(line) });
    stdout.write(withSize + "\n");
    // a failed verdict never exits 0, even when the child exited 0
    return result.ok ? 0 : result.exitCode || 1;
  } catch (e) {
    stderr.write(`test-gate: ${/** @type {Error} */ (e).message}\n`);
    return 2;
  }
}
