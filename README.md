# agent-verify-runner

> **Building Phanes, we do not only make commercial things - we also share what may help others.** Today we are publishing `agent-verify-runner`, because we believe it can help anyone who lets AI agents write and verify code. When you have a moment, take a look at [getphanes.com](https://getphanes.com). And if this repo is useful to you, please leave a star.

**Your AI agent says "done". This makes it prove it.**

`agent-verify` is a small runner for AI coding agents (Claude Code, Cursor, Codex and others). The agent runs its tests, lint and builds
through it and, instead of thousands of log lines, gets ONE short JSON verdict. For Claude Code there is also a **Stop gate**: the agent
cannot end its turn while the code it changed has no passing verification.

[Polski](README.pl.md) | English

## What it does for you

| | |
|---|---|
| **Proof instead of promises** | The agent cannot finish with "all tests pass" unless a check really passed for the exact code on disk (Claude Code Stop gate). |
| **Short answers** | One JSON line per run. Every failure keeps its message and context; the full log stays on disk. |
| **No pointless reruns** | Same code, same verdict, instantly. Any edit changes the code fingerprint and the check runs again. |
| **No false passes** | A crash, a timeout or a missing summary line is a failure, even when the exit code says 0. |

Works with any language and any test tool (it only needs a command that exits with a code). Zero dependencies, Node 18 or newer.
Includes an Agent Skill (`SKILL.md`) so Claude Code, Cursor, Codex and other agents use it correctly.

## Why

AI coding agents verify their own work all day. Four things go wrong again and again:

- **Logs flood the context.** A test run prints thousands of lines; the agent keeps all of them in its context for every following turn.
- **False passes.** A script that crashed halfway, timed out or never printed its summary still exits 0 in some setups, and the agent reports "tests pass".
- **The same suite runs again and again** on code that has not changed, and the agent cannot tell a fresh result from an old one.
- **"Done" without proof.** The agent edits code and ends its turn with "all tests pass" without running anything.

`agent-verify` fixes all four with a small, boring, deterministic wrapper and a hook that asks for proof instead of trusting words.

## What you get

- **One JSON line per run:** verdict, reason, counts, every failing line with its context, the path of the full log.
- **Never a false pass.** A run passes only when nothing contradicts it: no timeout, no kill signal, exit code 0, the required summary line present (when you require one), zero failing lines and, for a recognised test tool, more than zero tests. Colour codes in the output cannot hide a failure, and a run that prints several reports (`a; b`) is judged on all of them.
- **Cache keyed by the exact tree.** The fingerprint covers HEAD, every staged and unstaged change, untracked files and your lock files. Same fingerprint = same code = stored verdict (`cached: true`). Any edit changes it.
- **A gate for pushes and releases:** `agent-verify --status <check>` exits 0 only if the cached PASS is valid for the current tree. `agent-verify hook install git` turns that into a pre-push hook that works for any agent or person.
- **Only a PASS is cached.** A failed run is run again, so a flaky test gets a fresh try.
- **Failure evidence is never truncated.** Every failing line carries the lines after it. A crash without failing lines carries the error lines and the tail.
- **Timeouts kill the whole process tree**, so a hung child cannot keep the runner waiting.
- **Works outside git too** (it hashes the file tree instead).
- **Understands real test output.** `node:test`, TAP, Python `unittest`, `pytest` and Jest are parsed into exact counts and the failing tests with their messages. Every parser was written against captured real output. Any other tool works through its exit code and line patterns.
- **Secrets are redacted** from the log and the report (values of environment variables named like secrets, well-known token shapes, URL passwords, private keys). A safety net, not a guarantee.
- **Bounded memory.** A huge output is kept head and tail in memory (the log keeps everything); a run that dropped output and has no parsed format or `expectSummary` to prove it finished fails instead of guessing.
- **A typo in the config is an error**, not a silently disabled safeguard (`expectSumary` used to mean "no summary check").
- **A Stop gate for Claude Code:** the agent cannot end its turn while the code it changed has no valid verification. The proof is the runner's verdict for the current tree, not a sentence in the agent's last message.
- **`init` writes the config for you** from what the project already declares (package.json scripts, pytest, Go, Cargo).

## Quick start

```sh
git clone https://github.com/phanes-ads/agent-verify-runner.git
cd agent-verify-runner
npm link            # puts `agent-verify` on your PATH (or call: node bin/agent-verify.mjs ...)
```

In your project:

```sh
agent-verify init            # writes agent-verify.config.json from what the project declares
agent-verify unit            # a named check ...
agent-verify "npm test"      # ... or any raw command
```

## What it looks like

Real output from this repository's own suite (`node --test`, 98 tests at the time of measuring, an earlier version of the suite). A passing run, one line:

```json
{"command":"npm test","name":"npm_test","ok":true,"reason":null,"exitCode":0,"format":"node-test","counts":{"ok":98,"fail":0},"failures":[],"durationMs":24442,"logPath":".agent-logs/2026-12-22T20-31-01-280Z-npm_test.log","logBytes":7228,"completed":true,"cached":false,"reportBytes":402}
```

Run it again without touching the code and you get the same verdict in half a second with `"cached":true` instead of 24 seconds.

With one failing test the report names it, with the message and where it is (shortened here):

```json
{"ok":false,"reason":"exit code 1","exitCode":1,"format":"node-test","counts":{"ok":98,"fail":1},
 "failures":[{"line":"✖ injected failure (1.9145ms)","location":"test/zz-injected.test.mjs:2:1",
   "context":["  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:","  + actual - expected", "..."]}]}
```

And this is what a Claude Code agent is told when it tries to stop without proof (the Stop gate, from a live session):

```json
{"decision":"block","reason":"agent-verify: the code changed in this session has no valid verification: unit (no cached result). Run: agent-verify unit. Do not stop until each of them returns \"ok\": true for the current tree."}
```

## Stop gate for Claude Code: proof, not claims

A common failure: the agent edits code, then ends its turn with "all tests pass" without running anything. Hooks that read the
agent's message or a log can be satisfied by words. This gate cannot: it asks the runner whether a PASS exists **for the exact tree on disk**.

```sh
agent-verify hook install claude --check=unit,lint      # writes the Stop + SessionStart hooks into .claude/settings.json
agent-verify hook install claude --protect              # ... and deny rules so the agent's edit tools cannot rewrite the gate's files
agent-verify hook install claude --scope=local          # .claude/settings.local.json (not committed)
agent-verify hook install claude --scope=user --dry-run # show what it would write into ~/.claude/settings.json
agent-verify hook uninstall claude                      # removes only what the installer added
```

The installer adds two hooks. **SessionStart** records a *baseline* when a session starts: the tree fingerprint, the required checks, their definitions
and the number of passing tests of the last PASS. It prints nothing, so nothing is added to the model's context. `resume` and `compact` keep the existing baseline.
The baseline is stored **outside the project** (in `~/.agent-verify/`, one file per project and session), so it is not part of the tree the agent edits.
**Stop** then compares the current state with it, so committing does not hide anything: "the code changed in this session" is a fact, not a guess from `git status`.

### What the gate catches

| The agent does this | The gate |
|---|---|
| Ends its turn without running the checks | blocks, names the exact command |
| Edits after a PASS, or the last run failed | blocks |
| Commits unverified code (clean tree afterwards) | blocks: the tree differs from the session baseline |
| Rewrites a required check (command, `expectSummary`, patterns, format) so that it always passes | blocks, even with a PASS |
| Deletes the check from the config, or empties `stopGate.checks` | blocks: the required list was recorded at the start |
| Deletes or skips failing tests instead of fixing them | blocks when the number of passing tests dropped below the last PASS before the session |
| Switches `strict` off in the config mid-session | no effect: strict mode is remembered from the start |
| Writes a PASS into the cache by hand | no effect: stored results are signed with a key kept outside the project, and a PASS is valid only for the exact tree fingerprint |
| Rewrites the `npm test` script in `package.json` (`"test": "exit 0"`) | blocks as a rewritten check: the script behind `npm`/`pnpm`/`yarn`/`bun` commands, with its `pre`/`post` hooks, is part of the check's definition |
| Runs `cd src` and then stops | no effect: the project is found from `CLAUDE_PROJECT_DIR` or the nearest parent with a config (see the live finding below) |
| Rewrites the gate's files from the shell (`node -e`, `sed -i`, `rm`) | refused by the PreToolUse guard that `--protect` installs (string check, see the limits) |
| Deletes `.agent-logs/` | no effect on the baseline (it lives elsewhere) |
| Changes nothing in the session | never blocked, even if the tree was already dirty |

A block is the documented Stop-hook answer, `{"decision":"block","reason":"..."}`, and the reason says what to do: run this command, restore that check, or tell the user plainly what you removed and why.

**The gate judges every attempt.** Claude Code sets `stop_hook_active` when it is already continuing because of a stop hook. The gate does *not* wave the agent through then:
it evaluates again, because a second problem can appear after the first one was fixed (for example, the agent runs the check, as asked, on a suite it has just shrunk).
It lets go only when it would block for exactly the same reason as last time, so a condition that can never be met cannot loop. `--strict` never lets go;
Claude Code itself caps consecutive stop-hook continuations at 8. Use `--strict` for unattended runs.
The gate cannot know whether the user asked for a rewrite or a deletion; it makes the shortcut visible and slows it down, and the agent has to say it to the user.

### `--protect`: permission rules for the gate's own files

`--protect` adds `permissions.deny` rules for the config, both Claude Code settings files and the logs folder:
`Edit(**/agent-verify.config.json)`, `Edit(**/.claude/settings.json)`, `Edit(**/.claude/settings.local.json)`, `Edit(**/.agent-logs/**)`.
In a live Claude Code session the agent's Edit tool was refused on the config. The deny rules do not see shell commands, and in an earlier live session a `node -e` one-liner did rewrite a protected config
(the gate still blocked the stop and the agent told the user). So `--protect` also installs a **PreToolUse guard** on Bash and PowerShell: a command that mentions the config, Claude's settings, the cache/logs or the state folder
and is not plainly read-only (`cat`, `grep`, `git diff` ...) is refused. In a live session (`claude -p`, 2.1.356) the same one-liner was refused and the agent told the user instead.
The guard is a **string check**: it stops the honest shortcut, not a deliberate evasion (building the path from pieces, an indirect script). Treat deny rules, guard and baseline as layers; for a hard guarantee, run the agent in a sandbox that cannot write those files.

**Live finding that changed the code.** Claude Code sends the session's *current* folder as `cwd`. After the agent ran `cd src`, a gate that took its checks from `stopGate.checks` found no config there and let the agent stop
(same prompt, old version: stop allowed; new version: blocked, the agent ran the check from `src`, passed). The hooks now use `CLAUDE_PROJECT_DIR`, else the nearest parent folder with a config, and named checks also run from a subfolder.

Input the hook cannot read never blocks the agent. The installer keeps every other setting and hook (never removing a rule that is already there) and refuses to touch a settings file that is not valid JSON.

## Recognised test output

| Format | Detected from | You get |
|---|---|---|
| `node-test` (the default `node --test` reporter) | `ℹ tests N` / `ℹ fail N` lines | exact counts, each failing test with message and location |
| `tap` (e.g. `node --test --test-reporter=tap`) | `TAP version` line | counts, each `not ok` with its YAML block |
| `unittest` (Python) | `Ran N tests in ...` line | counts (errors count as failures, skipped are not passes), each `FAIL:` / `ERROR:` with its traceback |
| `pytest` | the final `N passed, M failed ... in Xs` line | counts (errors count as failures; skipped and xfailed are neither), each `FAILED` / `ERROR` with its traceback block |
| `jest` | `Tests:` and `Test Suites:` lines | counts (a suite that failed to load is a failure), each `● test` block with its file; `● Console` blocks are not failures |

Detection is automatic (`"format": "auto"`). Set `"format": "lines"` to use only the line patterns, or name a format to force it.
For other tools the exit code and the line patterns apply. New parsers are welcome, but only together with a real captured output sample.
Details that came from real output: a failing `TODO` test (node:test, TAP) does not fail the run; a cancelled `node:test` test (for example a test timeout) does; TAP that announces more tests than it reports, or says `Bail out!`, fails;
a recognised tool that ran **zero tests** fails unless `allowNoTests` is set (a wrong glob looks exactly like "0 tests, 0 failures").

## Configuration

Optional file `agent-verify.config.json` in the project root. Named checks let an agent say `agent-verify unit` instead of a long command.

```json
{
  "logsDir": ".agent-logs",
  "timeoutMs": 600000,
  "checks": {
    "unit":  { "cmd": "npm test" },
    "smoke": { "cmd": "node scripts/smoke.mjs", "expectSummary": "^ALL TESTS OK$" },
    "build": { "cmd": "npm run build", "timeoutMs": 1800000 }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `logsDir` | `.agent-logs` | Where full logs and `last.json` (the cache) are written. Add it to `.gitignore`. |
| `timeoutMs` | `600000` | Time limit per check (per-check value and `--timeout=` override it). |
| `contextLines` | `30` | Lines kept after every failing line. |
| `tailLines` | `80` | Tail kept when a run fails without a failing line. |
| `okLine` | `^(OK\|PASS)\b` | Regex for a passing line (counted in `counts.ok`). |
| `failLine` | `^(FAIL\|FAILED)\b` | Regex for a failing line. Any match makes the run fail. |
| `format` | `auto` | `auto`, `node-test`, `tap`, `unittest` or `lines` (line patterns only). Per check too. |
| `stopGate.checks` | none | Checks the Stop hook requires (when `--check=` is not given). |
| `stopGate.strict` | `false` | Keep blocking even while `stop_hook_active` is set. |
| `hashFiles` | common lock files | Files folded into the tree hash when they exist. |
| `allowNoTests` | `false` | A recognised test tool that reports 0 tests is a failure unless this is `true` (global or per check). |
| `redact` | `true` | Hide secrets in logs and reports. |
| `outputLimitBytes` | `67108864` | Output kept in memory for the analysis (head and tail); the log keeps everything. |
| `checks.<name>.cmd` | required | The shell command. |
| `checks.<name>.expectSummary` | none | Regex. The run fails when exit code is 0 but no line matches. |
| `checks.<name>.timeoutMs` | global | Time limit for this check. |
| `checks.<name>.okLine` / `failLine` | global | Per-check patterns. |

Unknown keys, wrong types and invalid regular expressions are errors (exit 2) that name the problem; keys starting with `$` or `_` (for example `$schema`) are ignored.
The exit code is always authoritative. The line patterns add evidence on top of it: a failing line with exit code 0 still fails the run.
If your test tool prints other markers, set `okLine` / `failLine`, or rely on the exit code alone.

## Command line

```text
agent-verify <check-name | "shell command"> [--force] [--timeout=<ms>] [--cwd=<dir>]
agent-verify --status <check-name | "shell command">
agent-verify --mark-stale
agent-verify init [--force]
agent-verify hook install|uninstall claude [--scope=project|local|user] [--check=a,b] [--strict] [--protect] [--dry-run]
agent-verify hook install|uninstall git [--check=a,b] [--force] [--dry-run]   # pre-push gate for any agent
agent-verify hook guard                                # the PreToolUse hook (installed by --protect)
agent-verify hook pre-push [--check=a,b]               # what the git hook runs
agent-verify hook stop [--check=a,b] [--strict]        # the Stop hook itself; reads Claude Code's JSON on stdin
agent-verify hook session-start [--check=a,b]          # the SessionStart hook: records the baseline
agent-verify --help | --version
```

| Option | What it does |
|---|---|
| `--force` | Rerun even when the tree is unchanged. |
| `--timeout=<ms>` | Override the time limit. |
| `--cwd=<dir>` | Run in another directory (it must exist). Without it, a named check that is not in the current folder's config is looked up in the nearest parent that has one. |
| `--status` | Is the cached PASS valid for the CURRENT tree? Exit 0 = yes. Never starts a run. |
| `--mark-stale` | Invalidate every cached result (for a change the tree hash cannot see). |
| `--` | Everything after it is the command (for a command that starts with `-`). |

Exit codes: `0` pass, the command's own code on a failure, `124` timeout, `128` killed by a signal, `1` for a failing line or a stale `--status`, `2` usage or configuration error.

## How a verdict is decided

| Situation | Verdict |
|---|---|
| Timeout | fail, exit 124 |
| Killed by a signal | fail, exit 128 |
| Exit code other than 0 | fail |
| Exit code 0 but the required summary line is missing | fail (the script did not finish) |
| Exit code 0 but a failing line was printed | fail |
| Exit code 0, recognised test tool, 0 tests | fail (unless `allowNoTests`) |
| Output so big that the middle was dropped, and no parsed format or `expectSummary` proves the run finished | fail |
| Anything else | pass |

## Use it with AI agents

The repository contains a ready skill: [`skills/agent-verify-runner`](skills/agent-verify-runner/SKILL.md). Copy that folder to your agent's skills directory:

| Agent | Folder |
|---|---|
| Claude Code | `~/.claude/skills/` (or `.claude/skills/` in a project) |
| Cursor | `~/.cursor/skills/` |
| Codex | `~/.agents/skills/` |

And add three lines to `CLAUDE.md` / `AGENTS.md` so every agent in the project uses it:

```markdown
## Verification
- Run every test, lint and build through `agent-verify <check>`. Its JSON line is the verdict.
- `cached: true` = this exact tree was already verified; do not rerun.
- While iterating run only the check for what you changed. Before a push run the full set once, then gate the push with `agent-verify --status <check>`.
```

## Next to output compressors

Tools such as RTK or tokf shorten the output of many commands before an agent reads it. `agent-verify` answers a different question:
did THIS exact code pass, and can the agent prove it? The two work well side by side. The JSON report carries `reportBytes` (its own size)
next to `logBytes` (the raw output kept on disk), so you can see what the agent was spared.

Measured on this repository's own suite at an earlier size (98 tests, `node --test`, default reporter), bytes the agent has to read:

| Run | Raw output of `npm test` | agent-verify report | Time |
|---|---|---|---|
| All green | 7,235 B (110 lines) | 402 B | 24.4 s |
| Same tree again | 7,235 B again | 401 B (`cached: true`) | 0.5 s |
| One failing test | 8,148 B (141 lines) | 1,353 B, including the failing test, its message and location | n/a |

These are bytes, not tokens (we did not count tokens), on a small, quiet suite. The saving grows with a more verbose reporter or a bigger suite;
We did not measure one. The report keeps the evidence that matters (every failure with its context), so the number to look at is not only the ratio.

## Honest limits

What was checked live and what was not:

- The gate was exercised in live Claude Code sessions (`claude -p`, 2.1.355 and 2.1.356) on scratch projects, one run per case, not a statistical study; models vary. Cases seen: stop without a check blocked and fixed by running it; commit without testing blocked; a rewritten check blocked; deleting two of five tests blocked ("passing tests dropped from 5 to 3"); the Edit tool refused on a protected config; a `node -e` rewrite of the config refused by the guard; the `cd src` hole (found live, fixed, re-run). Run `agent-verify hook install claude --dry-run` first and try it on a scratch project.
- All of it was developed and tested on **Windows 11 with Node 24**. I did not run the suite on Linux or macOS, nor on Node 18 or 20 (the declared minimum), and the POSIX process-group kill path was never exercised. The two symlink tests are skipped where symlinks cannot be created. Not checked.
- Parsers exist only for output that was captured from the real tool: `node:test`, TAP, `unittest`, `pytest` 9.2, Jest 30.5. Go and Cargo were not available here, so they have no parser and work through exit code and line patterns. Other pytest/Jest versions, plugins and reporters: not checked.

What the gate and the runner cannot do:

- A shortcut is slowed down and made visible, not made impossible. The guard is a string check, the signing key lives in your home folder, and an agent that deliberately reads or edits files there, removes the hooks, or writes the cache with the key defeats the gate. Real isolation needs a sandbox, not a hash.
- A test with weakened assertions (same number of passing tests) looks like a normal pass. A rewritten script is caught for `npm`/`pnpm`/`yarn`/`bun` commands only; other test configuration (`pytest.ini`, Makefile, runner configs) is not watched.
- Files that git ignores (build output, `.env`) are not part of the tree fingerprint, nor are changes inside a git submodule or behind `git update-index --assume-unchanged`. If a check depends on one, use `--force` after changing it, or list a file in `hashFiles`.
- If the SessionStart hook did not run (the settings were added mid-session), there is no baseline and the gate falls back to the simpler rule: uncommitted changes and stale results, not committed work, rewritten checks or dropped tests. `install` now says to start a new session.
- The Stop gate runs only in Claude Code. For other agents, the git pre-push hook gives a weaker but real gate (`git push --no-verify` skips it).
- Redaction is pattern based; a secret in an unusual shape, or one split across a very long line, can pass through. Logs are redacted, so they are no longer byte-exact copies of the output.
- Two processes that finish at the same moment are serialised by a lock file; a lock held for over 10 s is taken over, and after 5 s of waiting the writer goes ahead. Under that, an entry can still be lost in theory. A lost entry means a rerun, never a false PASS.
- The default line patterns match lines that START with `OK`/`PASS` or `FAIL`/`FAILED`. For other formats set `okLine` / `failLine`; the exit code keeps working either way.

## Compared with what is already out there

I did not benchmark any of these tools; this is from what they document and from how this one behaves.

| | agent-verify | Task caches (Turborepo, Nx, Bazel) | Incremental test selection (`jest --onlyChanged`, pytest-testmon) | CI |
|---|---|---|---|---|
| Result cached by the exact tree | yes, whole tree, one verdict | yes, per task with configurable inputs, remote cache, far more mature | partly (which tests to run, not a verdict) | no |
| Built for an AI agent's context | yes: one JSON line, failures with context | no | no | no |
| Refuses "done" without proof | yes (Claude Code Stop gate, git pre-push) | no | no | after the fact |
| Granularity | coarse: any change reruns the whole check | fine: per package and task | fine: per test | per job |
| Test-tool knowledge | 5 formats, otherwise exit code | none (opaque tasks) | deep, but for one tool each | none |
| Where it is weak | one machine, no remote cache, ignored files invisible, no sandbox, tested on Windows only | not agent-aware, caches only what you declare | one language each | slow feedback |

Where it is genuinely strong: the verdict is conservative (every doubtful case fails), the gate asks for proof instead of trusting words, and the failure modes of the gate itself are written down. Where it is weak: it does not make a slow suite fast (it only avoids repeating an unchanged one), and it is not a sandbox.

## Development

```sh
npm test      # 200 tests (1 skipped without symlink rights), node:test, no dependencies
```

## License

MIT. Made by [Phanes](https://getphanes.com).
