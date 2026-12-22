# agent-verify-runner

> **Building Phanes, we do not only make commercial things - we also share what we learn.** Today we are publishing `agent-verify-runner`, because we believe it can help anyone who lets AI agents write and verify code. When you have a moment, take a look at [getphanes.com](https://getphanes.com). And if this repo is useful to you, please leave a star.

**A deterministic verification runner for AI coding agents.** Run any test, lint, build or smoke command through it and get ONE JSON
line with the verdict. The full log stays on disk, the same code is never verified twice, and a run that did not prove itself never counts as a pass.

[Polski](README.pl.md) | English

Works with any language and any test tool (it only needs a command that exits with a code). Zero dependencies, Node 18 or newer.
Includes an Agent Skill (`SKILL.md`) so Claude Code, Cursor, Codex and other agents use it correctly.

## Why

AI coding agents verify their own work all day. Three things go wrong again and again:

- **Logs flood the context.** A test run prints thousands of lines; the agent keeps all of them in its context for every following turn.
- **False passes.** A script that crashed halfway, timed out or never printed its summary still exits 0 in some setups, and the agent reports "tests pass".
- **The same suite runs again and again** on code that has not changed, and the agent cannot tell a fresh result from an old one.

`agent-verify` fixes all three with a small, boring, deterministic wrapper.

## What you get

- **One JSON line per run:** verdict, reason, counts, every failing line with its context, the path of the full log.
- **Never a false pass.** A run passes only when nothing contradicts it: no timeout, no kill signal, exit code 0, the required summary line present (when you require one) and zero failing lines.
- **Cache keyed by the exact tree.** The fingerprint covers HEAD, every staged and unstaged change, untracked files and your lock files. Same fingerprint = same code = stored verdict (`cached: true`). Any edit changes it.
- **A gate for pushes and releases:** `agent-verify --status <check>` exits 0 only if the cached PASS is valid for the current tree.
- **Failure evidence is never truncated.** Every failing line carries the lines after it. A crash without failing lines carries the error lines and the tail.
- **Timeouts kill the whole process tree**, so a hung child cannot keep the runner waiting.
- **Works outside git too** (it hashes the file tree instead).

## Quick start

```sh
git clone https://github.com/phanes-ads/agent-verify-runner.git
cd agent-verify-runner
npm link            # puts `agent-verify` on your PATH (or call: node bin/agent-verify.mjs ...)
```

In your project:

```sh
agent-verify "npm test"
```

```json
{"command":"npm test","name":"npm_test","treeHash":"9f2c...","ok":true,"reason":null,"exitCode":0,"counts":{"ok":12,"fail":0},"summary":null,"failures":[],"durationMs":1840,"logPath":".agent-logs/2026-12-22T10-00-00-000Z-npm_test.log","logBytes":2210,"finishedAt":"2026-12-22T10:00:01.900Z","completed":true,"cached":false}
```

Run it again without touching the code and you get the same verdict instantly with `"cached":true`.

A failing run:

```json
{"ok":false,"reason":"exit code 1","exitCode":1,"counts":{"ok":1,"fail":1},"failures":[{"line":"FAIL parses empty input","context":["  expected 1","  received 2"]}],"cached":false}
```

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

## Honest limits

- A failed verdict is cached as well. After you fix the code the tree changes and the check reruns. Use `--force` for flaky tests or for a change outside the tree (a service, an environment variable).
- Two runs of the same command at the same moment can overwrite each other's entry in `last.json`. Run checks one after another.
- Logs contain the complete output of your command. Do not run checks that print secrets.
- The default line patterns match lines that START with `OK`/`PASS` or `FAIL`/`FAILED`. For other formats set `okLine` / `failLine`; the exit code keeps working either way.

## Development

```sh
npm test      # 43 tests, node:test, no dependencies
```

## License

MIT. Made by [Phanes](https://getphanes.com).
