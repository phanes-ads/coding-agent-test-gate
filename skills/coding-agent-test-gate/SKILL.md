---
name: coding-agent-test-gate
description: Run tests, lint, type checks and builds through test-gate and read its one-line verdict. Use in a project that has a test-gate.config.json, when a message that starts with "test-gate:" sent you back or refused a command, or when the user asks to set up or explain test-gate, or wants no push without passing tests. Not for projects without it.
---

# Verify through test-gate

`test-gate <check>` runs a check, keeps the full log on disk and prints ONE JSON line with the verdict. A gate looks at that stored
verdict when you want to finish. It counts only for the exact files on disk, and nothing you write in a message replaces it.

The user wants it set up, or there is no `test-gate.config.json`: read [setup.md](setup.md).

## The normal way of working

1. Change the code. While you iterate, run only the part that covers your change (see "One test").
2. Run the formatter, if the project has one. It changes files, so it goes before the check.
3. Run every required check: `test-gate unit`. Read `ok` first, then `reason` and `failures`.
4. Finish, or commit. A commit of the same content keeps the pass. Any later edit needs a new run.

## Rules

- **`ok` in the JSON and the exit code are the verdict.** Never decide from the log, never count lines yourself.
  When `ok` is false, read `failures`, then `evidence`, and only then the file at `logPath`.
- **`cached: true`: exactly this code was verified already.** Do not run it again. Use `--force` only after a change the files cannot
  show: a service, a database, `node_modules`.
- **A timeout, a signal or a missing summary is a failure.** Never call it "probably fine".
- **Do not weaken a check or a test to make it pass.** If the check or the test is wrong, say so and ask.
- **When the gate sends you back, do what its message says**, with the command it prints. Do not edit its config, hooks, logs or settings.
  Do not change them for the user either: tell them what to change.
- **Name every changed expectation, removed test, new skip or mock in your final answer**, even when a short answer was asked for.
  The user sees it from the gate anyway.
- **The gate names files of another session?** They are not yours to repair or undo. Tell the user that the failures come from there, and finish.
- **The user said not to run the checks?** Then do not. Say plainly that the change is unverified.

## Long checks

Your shell tool stops waiting after a while (in Claude Code after 2 minutes, unless you set a longer timeout, up to 10).
Set the timeout, or run the check in the background and wait for its result before you finish.
Never start it a second time "to be sure": while it runs, the same command only waits for that run and returns its verdict.

## Before a push

A rule such as "never push without green tests" in `CLAUDE.md` or in an agent's instructions is only a request: nothing stops the push. When the user wants it
enforced, or you find such a rule and no hook behind it, offer the push gate once and install it only after a yes: [setup.md](setup.md), "The push gate".

`test-gate: push refused` names the check to run. It does not run it for you. Run it, commit what it asks for, push again. Never use `--no-verify`.

## Tests that failed before you came

Do not repair them unasked, and never bend them. The gate knows which failures are old only when the check was run before the session:

- It says `still red, as it was before this session`: finish, and tell the user which tests were red before.
- It says that nobody can prove which failures are old: do not try to get around it. Repair what you broke, tell the user which tests still fail and that the
  change is unverified, and suggest running the check once before the next session.

## One test

A named check takes no arguments. Run the tool itself through the runner, with double quotes (on Windows the command runs in cmd.exe, where
single quotes are ordinary characters):

```sh
test-gate "npm test -- test/cart.test.js"
test-gate "python -m pytest tests/test_cart.py -k total"
```

This is for iterating. It does not satisfy the gate: that needs the named check.

## Fields that need an action

| Field | What to do |
|---|---|
| `failures`, `evidence` | what failed and why. `shortened` counts what was left out; the log has everything |
| `notProof` | files changed while the check ran, so this pass does not count. It names the files and says what to do |
| `cameAndWent` | these failed in an earlier run on the same code and not in this one: tell the user that they are flaky |
| `unstable` | it failed, then passed on the same code: tell the user that the test is flaky |
| `unsigned` | the run could not reach the signing key (a sandbox): run it outside the sandbox |
| `notStored` | the verdict was not saved: run it again |
| `note` | a hint about the command itself |

Other commands: `test-gate --status unit` answers with `valid` (not `ok`): does the stored pass hold for the current files? It never starts a run.
`test-gate doctor` tells a person whether the gate works in this project.

Logs hide secrets as well as they can, which is not a promise: do not run checks that print secrets.
