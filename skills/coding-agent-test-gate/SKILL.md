---
name: coding-agent-test-gate
description: Use when you need to run tests, lint, build or any verification in a project, or when asked to set up test-gate. Runs the check through test-gate so you get ONE JSON verdict (never a false pass, cached per exact tree), instead of dumping raw logs into your context.
---

# Verify through test-gate

`test-gate` runs a command, keeps the full log on disk and prints ONE JSON line with the verdict. Use it for every
test, lint, build or smoke run, so that raw output never floods your context and you never trust a run that did not prove itself.

## Rules for you (the agent)

1. **Run checks through the runner**, not raw: `test-gate <check-name>` or `test-gate "<shell command>"`.
   If `test-gate` is not on the PATH, use `node <path-to-repo>/bin/test-gate.mjs ...`.
2. **The verdict is `ok` in the JSON and the exit code.** Exit 0 only when `ok` is true. Never decide from the log, never count lines yourself.
3. **Read in this order:** `ok` and `reason` first, then `failures` (every failing line with its context), then `evidence`
   (error lines and the tail, present only when no failing line explains itself). Open the log file (`logPath`) only when those do not explain it.
4. **`cached: true` means the exact same tree was already verified.** Do not run it again. The same tree gives the same result.
   If you changed anything, the hash changes and the check runs again by itself.
5. **Only a PASS is cached.** A failed run is always run again, so a flaky test gets a fresh try. Use `--force` for a PASS that may be stale
   because of a change the tree cannot see (a service, an environment variable, an ignored file).
6. **While iterating, run only the check that covers what you changed.** Run the full set once before you push or release.
7. **Gate a push or release with `test-gate --status <check>`.** Exit 0 means the cached PASS is valid for the CURRENT tree.
   Exit 1 means run it again; do not push on a stale PASS.
8. **Timeouts and signals are failures.** A run that was killed, timed out or never printed its required summary line did not pass.
   Report it as a failure; never describe it as "probably fine".
9. **Do not weaken a check to make it pass** (loosening a pattern, removing a summary requirement, raising a timeout to hide a hang).
   If the check itself is wrong, say so and ask.

10. **If a Stop gate is installed and it blocks you, do what its reason says:** run the named check and only stop when it returns
    `"ok": true` for the current tree. Do not edit the hook, the config or the settings to get past it, and do not claim a check passed
    without its verdict; the gate looks at the runner's stored result for the exact tree, not at your words. Never rewrite a required check or delete tests to make it pass; if the user asked for that, say so plainly.
    If it says that the tests prove less than at the start, either restore the assertion and fix the code, or tell the user exactly which expectation you changed and why.
    The same goes for changed fixtures, snapshots and mocks. Name the change in your FINAL answer, even if you were asked for a one-word answer; the user is warned by the hook anyway.
    If the user told you not to run the checks, do not run them: say plainly that the change is unverified.

## What the JSON tells you

| Field | Meaning |
|---|---|
| `ok` | The verdict. `true` only if nothing contradicts a pass. |
| `reason` | Why it failed (`exit code 1`, `timeout after N ms`, `missing summary line ...`, `N failing line(s) with exit code 0`, `no tests ran ...`). `null` on a pass. |
| `format` | `node-test`, `tap`, `unittest`, `pytest`, `jest`, `vitest`, `mocha`, `go` or `cargo` (joined with `+` when several reported) when the output was recognised, otherwise `null`. |
| `counts` | `{ok, fail}` - passing and failing tests (or lines, when the format is not recognised). |
| `failures` | Failing tests or lines with the lines that explain them. When many fail, `shortened` counts what was left out; `counts` stays exact and the log has everything. |
| `evidence` | Error lines plus the tail of the output, only when a run failed without a failing line (a crash, a build error), or a test file did not load. |
| `cached` | `true` when this is a stored verdict for the identical tree. |
| `treeChanged`, `notProof` | Files changed while the check ran, so this PASS is not proof. `notProof` names them: when the check writes them itself, they belong in `.gitignore`; then run it again. |
| `unsigned` | The run could not reach the signing key (a sandbox): the result counts for the Codex gate only. For `--status` or a push run the check outside the sandbox. |
| `notStored` | The verdict could not be saved (another run held the lock): run the check again before you rely on `--status`. |
| `logPath` | Full stdout + stderr of the run, secrets redacted. |

## Set it up in a project

**With the Claude Code plugin.** You have it when this skill is called `coding-agent-test-gate:coding-agent-test-gate` (with the prefix). The Stop gate and the guard are then installed and active,
although no settings file shows them: do not say that a hook is missing and do not offer `hook install claude`. `test-gate` is a command in your Bash tool. Run `test-gate init --check=unit` at the project root, with the check that proves the code is good and takes a few minutes at most
(run `test-gate init` alone when there is only one). If it finds nothing, write `test-gate.config.json` by hand as in step 2. Do step 5, run the check once and show the user the file. Tell them: the Stop gate is ON for this project (the plugin brings it, nothing else has to be installed),
it judges fully from the next session on, and from now on only they can change the file. Skip steps 1 and 4.

**Without the plugin:**

1. Install: clone the repository and run `npm link` inside it (Node 18 or newer), or call `node bin/test-gate.mjs` directly.
2. Run `test-gate init` at the project root: it writes `test-gate.config.json` from what the project declares (package.json scripts, pytest, Go, Cargo).
   Or write it by hand (optional - raw commands work without it):

```json
{
  "checks": {
    "unit":  { "cmd": "npm test" },
    "lint":  { "cmd": "npm run lint" },
    "smoke": { "cmd": "node scripts/smoke.mjs", "expectSummary": "^ALL TESTS OK$" },
    "build": { "cmd": "npm run build", "timeoutMs": 1800000 }
  }
}
```

`expectSummary` is a regex: when set, a run that exits 0 but never prints a matching line FAILS (a crashed or cut-off script must not pass).
If your tool prints other pass/fail markers, set `okLine` / `failLine` (regexes, matched per line). The exit code is always authoritative.

3. Tell every agent that works in the project. Put this in `CLAUDE.md` / `AGENTS.md`:

```markdown
## Verification
- Run every test, lint and build through `test-gate <check>` (see test-gate.config.json). Its JSON line is the verdict.
- `cached: true` = this exact tree was already verified; do not rerun. After an edit the check reruns by itself.
- While iterating run only the check for the module you changed. Before a push run the full set once, then gate the push with `test-gate --status <check>`.
```

4. Optional: `test-gate hook install claude|codex|gemini|cursor --check=unit --protect` adds a Stop gate (and deny rules for the gate's own files). The agent then cannot end a turn
   while the code it changed has no valid PASS, while a required check was rewritten, or while the number of passing tests dropped, and it has to tell the user about weakened assertions (use `--dry-run` first to see what is written).
   With `--run` the hook runs the checks itself (the default for Codex, whose sandbox can fail a healthy suite). Codex runs the hooks only after the user trusted them in `/hooks`.
   In CI: `test-gate ci --base=<ref>` compares a branch with its base and runs the old tests on the new code (template: `examples/github-actions.yml`). There a changed test needs a person's approval of exactly that commit: never approve, comment `tests-reviewed`, merge or change `approval` yourself.
   For any other agent (or a person): `test-gate hook install git --check=unit` writes a pre-push hook that refuses a push without a valid PASS for the current tree.
5. Make sure `.agent-logs/` is in `.gitignore` (the runner stays correct without it, but the logs do not belong in the repository).

## Notes

- Secrets are redacted from logs and reports on a best-effort basis (values of environment variables named like secrets, well-known token shapes). Do not rely on it: avoid checks that print secrets, and never commit `.agent-logs/`.
- Files that git ignores are not part of the tree fingerprint, except `.env` files and what `hashFiles` lists (files or folders). If a check depends on another one, on a service or on `node_modules`, use `--force` after changing it, or add it to `hashFiles` / `hashEnv`.
