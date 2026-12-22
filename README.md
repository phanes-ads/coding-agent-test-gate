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
- **Never a false pass.** A run passes only when nothing contradicts it: no timeout, no kill signal, exit code 0, the required summary line present (when you require one) and zero failing lines.
- **Cache keyed by the exact tree.** The fingerprint covers HEAD, every staged and unstaged change, untracked files and your lock files. Same fingerprint = same code = stored verdict (`cached: true`). Any edit changes it.
- **A gate for pushes and releases:** `agent-verify --status <check>` exits 0 only if the cached PASS is valid for the current tree.
- **Failure evidence is never truncated.** Every failing line carries the lines after it. A crash without failing lines carries the error lines and the tail.
- **Timeouts kill the whole process tree**, so a hung child cannot keep the runner waiting.
- **Works outside git too** (it hashes the file tree instead).
- **Understands real test output.** `node:test`, TAP and Python `unittest` are parsed into exact counts and the failing tests with their messages. Every parser was written against captured real output. Any other tool works through its exit code and line patterns.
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

Real output from this repository's own suite (`node --test`, 98 tests). A passing run, one line:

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
| Writes a PASS into the cache by hand | no effect on a different tree: a PASS is valid only for the exact tree fingerprint |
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
In a live Claude Code session the agent's Edit tool was refused on the config. It is **not a complete lock**: a shell one-liner (`node -e` writing the file) is not covered
by these rules, and in a live session it did rewrite a protected config. In that run the gate still blocked the stop (definition rewritten) and the agent told the user.
Treat the rules and the baseline as two layers; for a hard guarantee, run the agent in a sandbox that cannot write those files.

Input the hook cannot read never blocks the agent. The installer keeps every other setting and hook (never removing a rule that is already there) and refuses to touch a settings file that is not valid JSON.

## Recognised test output

| Format | Detected from | You get |
|---|---|---|
| `node-test` (the default `node --test` reporter) | `ℹ tests N` / `ℹ fail N` lines | exact counts, each failing test with message and location |
| `tap` (e.g. `node --test --test-reporter=tap`) | `TAP version` line | counts, each `not ok` with its YAML block |
| `unittest` (Python) | `Ran N tests in ...` line | counts (errors count as failures, skipped are not passes), each `FAIL:` / `ERROR:` with its traceback |

Detection is automatic (`"format": "auto"`). Set `"format": "lines"` to use only the line patterns, or name a format to force it.
For other tools the exit code and the line patterns apply. New parsers are welcome, but only together with a real captured output sample.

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
| `checks.<name>.cmd` | required | The shell command. |
| `checks.<name>.expectSummary` | none | Regex. The run fails when exit code is 0 but no line matches. |
| `checks.<name>.timeoutMs` | global | Time limit for this check. |
| `checks.<name>.okLine` / `failLine` | global | Per-check patterns. |

The exit code is always authoritative. The line patterns add evidence on top of it: a failing line with exit code 0 still fails the run.
If your test tool prints other markers, set `okLine` / `failLine`, or rely on the exit code alone.

## Command line

```text
agent-verify <check-name | "shell command"> [--force] [--timeout=<ms>] [--cwd=<dir>]
agent-verify --status <check-name | "shell command">
agent-verify --mark-stale
agent-verify init [--force]
agent-verify hook install|uninstall claude [--scope=project|local|user] [--check=a,b] [--strict] [--dry-run]
agent-verify hook stop [--check=a,b] [--strict]        # the Stop hook itself; reads Claude Code's JSON on stdin
agent-verify hook session-start [--check=a,b]          # the SessionStart hook: records the baseline
agent-verify --help | --version
```

| Option | What it does |
|---|---|
| `--force` | Rerun even when the tree is unchanged. |
| `--timeout=<ms>` | Override the time limit. |
| `--cwd=<dir>` | Run in another directory. |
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

Measured on this repository's own suite (98 tests, `node --test`, default reporter), bytes the agent has to read:

| Run | Raw output of `npm test` | agent-verify report | Time |
|---|---|---|---|
| All green | 7,235 B (110 lines) | 402 B | 24.4 s |
| Same tree again | 7,235 B again | 401 B (`cached: true`) | 0.5 s |
| One failing test | 8,148 B (141 lines) | 1,353 B, including the failing test, its message and location | n/a |

These are bytes, not tokens (we did not count tokens), on a small, quiet suite. The saving grows with a more verbose reporter or a bigger suite;
We did not measure one. The report keeps the evidence that matters (every failure with its context), so the number to look at is not only the ratio.

## Honest limits

- The Stop hook follows the schema in the official Claude Code hooks documentation and is covered by tests that feed it that schema. It was also exercised in live Claude Code sessions (`claude -p`, version 2.1.355) on a scratch project: the agent edited a file and tried to stop, the hook blocked it, the agent ran the check named in the reason and only then stopped; without the hook the same prompt ended with the edit unverified. That is one run per case, not a statistical study, and models vary. Run `agent-verify hook install claude --dry-run` first and try it on a scratch project.
- Each protection was checked in a live Claude Code session (`claude -p`, 2.1.355), one run per case, on a scratch project, not a statistical study: committing without testing was blocked; rewriting a check was blocked; deleting two of five tests was blocked ("passing tests dropped from 5 to 3"); the Edit tool was refused on a protected config. A shortcut is slowed down and made visible, not made impossible: the agent can still say it to the user and go on when the user asked for it.
- Not covered: an agent that deliberately hunts down and edits files in your home folder (`~/.agent-verify/`), or removes the hooks, defeats the gate; a shell command can write files that `--protect` denies to the Edit tool (shown in a live run, where the baseline layer caught it instead); a cached PASS written by hand with the correct tree fingerprint is accepted; and a test whose assertions were weakened without changing the number of passing tests looks like a normal pass. Real isolation needs a sandbox, not a hash.
- If the SessionStart hook did not run (for example the settings were added mid-session), there is no baseline and the gate falls back to the simpler rule: it sees uncommitted changes and stale results, not committed work, rewritten checks or dropped tests.
- The gate runs only in Claude Code. For other agents you get the runner and the skill, not the enforcement.
- Parsers exist only for formats whose real output was captured (`node:test`, TAP, `unittest`). Jest, pytest, Go and Cargo work through exit code and line patterns until a sample is contributed.
- A failed verdict is cached as well. After you fix the code the tree changes and the check reruns. Use `--force` for flaky tests or for a change outside the tree (a service, an environment variable).
- Two runs of the same command at the same moment can overwrite each other's entry in `last.json`. Run checks one after another.
- Logs contain the complete output of your command. Do not run checks that print secrets.
- The default line patterns match lines that START with `OK`/`PASS` or `FAIL`/`FAILED`. For other formats set `okLine` / `failLine`; the exit code keeps working either way.

## Development

```sh
npm test      # 129 tests, node:test, no dependencies
```

## License

MIT. Made by [Phanes](https://getphanes.com).
