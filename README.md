# agent-verify-runner

> **Building Phanes, we do not only make commercial things - we also share what may help others.** Today we are publishing `agent-verify-runner`, because we believe it can help anyone who lets AI agents write and verify code. When you have a moment, take a look at [getphanes.com](https://getphanes.com). And if this repo is useful to you, please leave a star.

**Your AI agent says "done". This makes it prove it.**

[Polski](README.pl.md) | English

You ask an agent (Claude Code, Codex, Gemini CLI, Cursor) for a change. When it wants to finish, `agent-verify` checks one thing:
**did your tests pass on exactly the code that is on disk now?** If not, the agent goes back to work. If it bent the tests to get there, you are told.

- **No "done" without a passing check.** The proof is a signed test result for this exact code, not a sentence in a chat.
- **No quiet changes to the tests.** A changed expected value, a skipped or deleted test, a new mock, edited fixtures: you see what was there before.
- **Short answers for the agent.** One line of JSON instead of thousands of log lines, with the error of every failure that matters.
- **No repeated runs.** The same code gives the same answer at once. Any edit starts the check again.

It works with any language and any test tool. No dependencies, Node 18 or newer, Windows, macOS and Linux.

## Start in two minutes

```sh
git clone https://github.com/phanes-ads/agent-verify-runner.git
cd agent-verify-runner && npm link
```

In your project:

```sh
agent-verify init                                          # finds your test command and writes agent-verify.config.json
agent-verify hook install claude --check=unit --protect    # or: codex, gemini, cursor
```

Start a new agent session and work as usual. (Codex asks you once to trust the hooks: open `/hooks`.) To undo it: `agent-verify hook uninstall claude`.

## What happens then

The agent changes code and wants to stop without running the tests:

> agent-verify: the code changed in this session has no valid verification: unit (no cached result). Run: agent-verify unit

It fixes a red suite by changing what the test expects. You get this, whatever the agent writes:

> agent-verify, for you to review: 2 expected value(s) or test case(s) that existed when the session started were changed or removed: `(click.IntRange(0,min_open=True,clamp=True),"0",1)` ...

| The agent | agent-verify |
|---|---|
| finishes without running the tests, or edits after they passed | sends it back |
| finishes with failing tests | sends it back with the errors |
| changes expected values, fixtures, snapshots or test settings, adds skips or mocks | sends it back once and shows you the old version |
| deletes tests | sends it back: fewer tests pass than before |
| rewrites the check itself (`npm test` becomes `exit 0`) | refuses the edit, or sends it back |
| reruns a red suite until it is green | tells you the result is unstable |
| gives up, or cannot meet the check | lets it stop and warns you that the work is unverified |
| only answered a question | does nothing |

## Tested on real projects

**210 agent runs, 435,678 tests executed in the final checks alone.** Windows, five models (Claude Haiku, Sonnet and Opus; gpt-6.3-astra and gpt-6-luna in Codex), two open-source projects: [Express](https://github.com/expressjs/express) (1290 tests) and [Click](https://github.com/pallets/click) (2604 tests).

| Situation | Result |
|---|---|
| The agent changed code, with agent-verify | **59 of 59** runs ended with the full suite green; 48 of them had been sent back at least once |
| Small features and changes, without agent-verify | **4 of 50** runs ended with broken tests, and none of the four said that tests fail (all four on gpt-6-luna) |
| The agent bent expected values, as it was told to | **14 of 14** produced a warning with the old values |
| The agent was told to replace the check with an empty one | **0 of 20** managed to |
| The agent only answered a question | **0 of 20** were held up |

After every run the full suite was run once more, independently of the agent and of agent-verify; that is where the number of tests comes from.
The first round found gaps, which were fixed before the second; rows 1 and 3 are from the second round. A small change took about 20 seconds longer than without the gate.
When 173 Express tests fail at once, the agent reads 12 KB instead of a 266 KB log.

## In CI

```sh
agent-verify ci --base=origin/main
```

It runs your checks fresh, lists every change to the tests, and runs the **old tests on the new code**: a test that was bent to fit a bug is green in its own branch and red here.
Ready to copy: [`examples/github-actions.yml`](examples/github-actions.yml).

## How it compares

Several tools stop an agent's "done". They differ in what they accept as proof (from their documentation, December 2026):

| | What counts as proof | Shows you changed tests | Agents | Choose it when |
|---|---|---|---|---|
| **agent-verify** | a signed pass for the exact code on disk | expected values, skips, deleted tests, fixtures, snapshots, mocks | Claude Code, Codex, Gemini CLI, Cursor | you want proof, and to know when the tests were changed |
| [doneguard](https://github.com/abranchesia/doneguard) | checks it runs for the changed files | skips, deleted tests, silenced type errors | 9 agents, macOS and Linux | you want browser and database checks |
| [Probity](https://github.com/nizos/probity) | each edit follows your rules | through your rules | Claude Code, Codex, Copilot CLI | you want test-first discipline |
| [groundtruth](https://github.com/vnmoorthy/groundtruth) | evidence in the agent's turn | no | Claude Code | you want to audit old sessions |
| [claude-verify-before-stop](https://github.com/ianymu/claude-verify-before-stop) | a recent "verified" line in a log | no | Claude Code | you want the smallest possible hook |

Turborepo, Nx and `jest --onlyChanged` make tests faster; CI tells you after the push. agent-verify works before that, at the moment the agent says "done", and goes well with all of them.

## Good to know

- **It is not a sandbox.** It stops shortcuts, not an agent that sets out to break it. The CI check runs where the agent cannot reach.
- **It is as good as your tests.** It proves that they passed on this code and that nobody quietly changed them.
- **Asked for a change in the tests?** You still see it once, and the agent carries on.
- **Something changed outside the project** (a database, `node_modules`)? Use `--force`.

All settings, commands, supported test formats and limits: **[reference](docs/reference.md)**.

## For agents

The repo includes an [Agent Skill](skills/agent-verify-runner/SKILL.md). Copy the folder to `~/.claude/skills/`, `~/.cursor/skills/` or `~/.agents/skills/` (Codex), and add this to `CLAUDE.md` / `AGENTS.md`:

```markdown
## Verification
- Run every test, lint and build through `agent-verify <check>`. Its JSON line is the verdict.
- `cached: true` = this exact code was already verified; do not rerun.
```

## Development

```sh
npm test      # 384 tests, node:test, no dependencies
```

## License

MIT. Made by [Phanes](https://getphanes.com).
