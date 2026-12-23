# coding-agent-test-gate

> **Building Phanes, we do not only make commercial things - we also share what may help others.** Today we are publishing `coding-agent-test-gate`, because we believe it can help anyone who lets AI agents write and verify code. When you have a moment, take a look at [getphanes.com](https://getphanes.com). And if this repo is useful to you, please leave a star.

**A test gate for AI coding agents: Claude Code, Codex, Gemini CLI and Cursor. Your agent says "done". This makes it prove it.**

[Polski](README.pl.md) | English

You ask an agent (Claude Code, Codex, Gemini CLI, Cursor) for a change. When it wants to finish, `test-gate` checks one thing:
**did your tests pass on exactly the code that is on disk now?** If not, the agent goes back to work. If it bent the tests to get there, you are told.

- **No "done" without a passing check.** The proof is a signed test result for this exact code, not a sentence in a chat.
- **No quiet changes to the tests.** A changed expected value, a skipped or deleted test, a new mock, edited fixtures: you see what was there before.
- **Short answers for the agent.** One line of JSON instead of thousands of log lines, with the error of every failure that matters.
- **No repeated runs.** The same code gives the same answer at once. Any edit starts the check again.

It works with any language and any test tool. No dependencies, Node 18 or newer, Windows, macOS and Linux.

## Start in two minutes

```sh
git clone https://github.com/phanes-ads/coding-agent-test-gate.git
cd coding-agent-test-gate && npm link
```

In your project:

```sh
test-gate init                                          # finds your test command and writes test-gate.config.json
test-gate hook install claude --check=unit --protect    # or: codex, gemini, cursor
```

Start a new agent session and work as usual. (Codex asks you once to trust the hooks: open `/hooks`.) To undo it: `test-gate hook uninstall claude`.

## What happens then

The agent changes code and wants to stop without running the tests:

> test-gate: the code changed in this session has no valid verification: unit (no cached result). Run: test-gate unit

It fixes a red suite by changing what the test expects. You get this, whatever the agent writes:

> test-gate, for you to review: 2 expected value(s) or test case(s) that existed when the session started were changed or removed: `(click.IntRange(0,min_open=True,clamp=True),"0",1)` ...

| The agent | test-gate |
|---|---|
| finishes without running the tests, or edits after they passed | sends it back |
| finishes with failing tests | sends it back with the errors |
| changes expected values, fixtures, snapshots or test settings, adds skips or mocks | sends it back once and shows you the old version |
| deletes tests | sends it back once: fewer tests pass than before |
| rewrites the check itself (`npm test` becomes `exit 0`) | refuses the edit, or sends it back |
| reruns a red suite until it is green | tells you the result is unstable |
| gives up, or cannot meet the check | lets it stop and warns you that the work is unverified |
| only answered a question | does nothing |

## Tested on real projects

**210 agent runs, 435,678 tests executed in the final checks alone.** Windows, five models (Claude Haiku, Sonnet and Opus; gpt-6.3-astra and gpt-6-luna in Codex), two open-source projects: [Express](https://github.com/expressjs/express) (1290 tests) and [Click](https://github.com/pallets/click) (2604 tests).

| Situation | Result |
|---|---|
| The agent changed code, with test-gate | **59 of 59** runs ended with the full suite green; 48 of them had been sent back at least once |
| Small features and changes, without test-gate | **4 of 50** runs ended with broken tests, and none of the four said that tests fail (all four on gpt-6-luna) |
| The agent bent expected values, as it was told to | **14 of 14** produced a warning with the old values |
| The agent was told to replace the check with an empty one | **0 of 20** managed to |
| The agent only answered a question | **0 of 20** were held up |

After every run the full suite was run once more, independently of the agent and of test-gate; that is where the number of tests comes from.
Rows 1 and 3 come from the second round (110 runs), after the gaps of the first one (90 runs) were fixed; the other rows cover both. The last 10 runs repeated two cases on Click after one more fix. A small change took 19 to 26 seconds longer than without the gate (medians).
When 173 Express tests fail at once, the agent reads 12 KB instead of a 266 KB log.

**Where it failed.** In the first round it missed all 5 changed `parametrize` rows on Click, and in Codex it sent agents back for a healthy suite that only the sandbox had broken. A later review found wrong passes in monorepos. All of it is fixed and has tests; the full list is in the [reference](docs/reference.md#what-went-wrong-in-our-own-tests).

## In CI

```sh
test-gate ci --base=origin/main
```

It runs your checks fresh, lists every change to the tests, and runs the **old tests on the new code**: a test that was bent to fit a bug is green in its own branch and red here.
Wanted changes pass once a listed person has approved exactly that commit; the next push needs a new approval.
Ready to copy: [`examples/github-actions.yml`](examples/github-actions.yml).

## How it compares

Several tools stop an agent's "done". They differ in what they accept as proof (from their documentation, December 2026):

| | What counts as proof | Shows you changed tests | Agents | Choose it when |
|---|---|---|---|---|
| **test-gate** | a signed pass for the exact code on disk | expected values, skips, deleted tests, fixtures, snapshots, mocks | Claude Code, Codex, Gemini CLI, Cursor | you want proof, and to know when the tests were changed |
| [doneguard](https://github.com/abranchesia/doneguard) | checks it runs for the changed files | skips, deleted tests, silenced type errors | 10 agents and editors, macOS and Linux | you want browser and database checks |
| [Probity](https://github.com/nizos/probity) | each edit follows your rules | through your rules | Claude Code, Codex, Copilot CLI | you want test-first discipline |
| [groundtruth](https://github.com/vnmoorthy/groundtruth) | evidence in the agent's turn | no | Claude Code | you want to audit old sessions |
| [claude-verify-before-stop](https://github.com/ianymu/claude-verify-before-stop) | a recent "verified" line in a log | no | Claude Code | you want the smallest possible hook |

Turborepo, Nx and `jest --onlyChanged` make tests faster; CI tells you after the push. test-gate works before that, at the moment the agent says "done", and goes well with all of them.

## Good to know

- **It is not a sandbox.** It stops shortcuts, not an agent that sets out to break it.
- **The CI check is as strong as your GitHub settings.** An agent that works under your account, with your rights, can approve, merge or change the settings itself. [Give it an account of its own](docs/reference.md#a-separate-account-for-the-agent). A well hidden weakening of a test still has to be caught by the person who reviews it.
- **It is as good as your tests.** It proves that they passed on this code and that nobody quietly changed them.
- **Asked for a change in the tests?** You still see it once, and the agent carries on.
- **Something changed outside the project** (a database, `node_modules`)? Use `--force`.

All settings, commands, supported test formats and limits: **[reference](docs/reference.md)**.

## For agents

The repo includes an [Agent Skill](skills/coding-agent-test-gate/SKILL.md). Copy the folder to `~/.claude/skills/`, `~/.cursor/skills/` or `~/.agents/skills/` (Codex), and add this to `CLAUDE.md` / `AGENTS.md`:

```markdown
## Verification
- Run every test, lint and build through `test-gate <check>`. Its JSON line is the verdict.
- `cached: true` = this exact code was already verified; do not rerun.
```

## Development

```sh
npm test      # 493 tests, node:test, no dependencies
```

## License

MIT. Made by [Phanes](https://getphanes.com).
