# test-gate: reference

[Back to the README](../README.md) | [Polski](reference.pl.md)

## Configuration

Optional file `test-gate.config.json` in the project root. Named checks let an agent say `test-gate unit` instead of a long command.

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
| `logsDir` | `.agent-logs` | Where full logs and `last.json` (the cache) are written. A folder that test-gate creates ignores itself in git. The 50 newest logs stay, and those a stored result points to. |
| `timeoutMs` | `600000` | Time limit per check (per-check value and `--timeout=` override it). |
| `contextLines` | `30` | Lines kept after every failing line. |
| `reportLimitBytes` | `12000` | Size of the printed report. Every failure is counted; the first ones keep their full evidence, the next ones their error line, and the rest stays in the log. `0` = no limit. |
| `tailLines` | `80` | Tail kept when a run fails without a failing line. |
| `okLine` | `OK`, `PASS`, `PASSED`, `✓ ✔ ✅` at the start of a line (indented too) | Regex for a passing line (counted in `counts.ok`). |
| `failLine` | `FAIL`, `FAILED`, `✗ ✘ ✖ ❌` at the start of a line (indented too), not `FAILED: 0` and not ESLint's `✖ N problems (0 errors, ...)` | Regex for a failing line. Any match makes the run fail. |
| `format` | `auto` | `auto`, one of the [formats below](#recognised-test-output), or `lines` (line patterns only). Per check too. |
| `stopGate.checks` | every check | Checks the gate requires (when `--check=` is not given). `[]` requires nothing. |
| `stopGate.strict` | `false` | Keep blocking even while `stop_hook_active` is set. |
| `stopGate.assertions` | `true` | Compare assertions, skip markers, mocks, test data and test configuration with the session start. |
| `stopGate.run` | `false` | The Stop hook runs missing checks itself (same as `--run`; install with `--run` so that the hook gets 600 s). |
| `stopGate.watch` | none | More files or folders to treat as test data (for example `data/rates.csv`). Read at the session start. |
| `approval` | none | Who may accept changed tests in CI: `people`, `allowAuthorComment`, `checkName`. See [who approves](#a-wanted-change-of-tests-who-approves). |
| `hashFiles` | common lock files, `.env`, `.env.local`, `.env.test`, `.env.test.local` | Files and folders folded into the fingerprint even when git ignores them (for example `dist`). Your list replaces the default. |
| `ignoreFiles` | none | Files that no check depends on, for example `["*.md", "docs/**"]`: editing them keeps the pass. A pattern without a slash is a name in any folder, one with a slash starts at the project; `*` stays in one folder, `**` does not. Changing this list during a session counts as a changed check. |
| `hashEnv` | none | Names of environment variables folded into the fingerprint. The values are never stored. |
| `allowNoTests` | `false` | A recognised test tool that reports 0 tests is a failure unless this is `true` (global or per check). |
| `redact` | `true` | Hide secrets in logs and reports: values of variables that are named like secrets or look random (also from `.env*`, `.envrc`, `.dev.vars` and `.npmrc`, up to the top of the repository), passwords in connection strings, and key shapes of known services. `"strict"` also hides random-looking strings (20 or more characters, mixed case and digits) that no variable holds; it can hide a harmless id too. `false` switches it off. |
| `redactPatterns` | none | Extra regexes; every match is hidden. |
| `outputLimitBytes` | `67108864` | Output kept in memory for the analysis (head and tail); the log keeps everything. |
| `checks.<name>.cmd` | required | The shell command. |
| `checks.<name>.expectSummary` | none | Regex. The run fails when exit code is 0 but no line matches. |
| `checks.<name>.timeoutMs` | global | Time limit for this check. |
| `checks.<name>.okLine` / `failLine` | global | Per-check patterns. |
| `checks.<name>.files` | everything | The part of the project this check judges, for example `["panel/**"]`. See [a big or slow suite](#a-big-or-slow-suite). |

A stored pass belongs to the check and its own rules: running the bare command does not satisfy a check that also has an `expectSummary`.
Unknown keys, wrong types and invalid regular expressions are errors (exit 2) that name the problem; keys starting with `$` or `_` (for example `$schema`) are ignored.
The exit code is always authoritative. The line patterns add evidence on top of it: a failing line with exit code 0 still fails the run.
If your test tool prints other markers, set `okLine` / `failLine`, or rely on the exit code alone.

### What `init` finds

| Project | Check |
|---|---|
| `package.json` | the scripts `test` (or `test:unit`, `test:ci`, `test:run`, `unit`), `lint`, `typecheck` (or `type-check`, `check-types`, `tsc`), `build`; with npm, pnpm, yarn or bun (`packageManager`, else the lock file). A test script in watch mode is skipped |
| pytest named in `pyproject.toml`, `pytest.ini`, `tox.ini`, `setup.cfg`, `Pipfile` or `requirements*.txt` | `python -m pytest`, through `uv run`, `poetry run` or `pipenv run` when their file is there |
| `go.mod`, `Cargo.toml` | `go test -v ./...`, `cargo test` |
| Maven, Gradle | `mvn test`, `gradle test`, or their wrapper (its command is for the system `init` runs on) |
| `.sln`, RSpec, Composer, PHPUnit, Deno, `Makefile` with `test` | `dotnet test`, `bundle exec rspec`, `composer test`, `php vendor/bin/phpunit`, `deno task test` or `deno test`, `make test` |

It reads files and runs nothing. We ran the commands for Node, pytest, unittest, Go and Cargo; for the others it proposes the standard one of the tool, which is judged by its exit code. When nothing fits, it prints the scripts it saw and a config to copy.
`--check=unit` decides what is required before an agent may finish. Without it every check found is, the build included.

### A big or slow suite

**Fast checks for "done", everything before the push.** The agent has to pass `stopGate.checks`; the pre-push hook can ask for more:

```json
{
  "checks": {
    "quick": { "cmd": "npm run test:unit" },
    "full":  { "cmd": "npm run test:all", "timeoutMs": 3600000 }
  },
  "stopGate": { "checks": ["quick"] }
}
```

```sh
test-gate hook install git --check=full
```

The push does not start the long run: it is refused until `test-gate full` has passed on what is being pushed. Does it take too long for every push? Leave `full` to CI.

**A check for each part.** With `files` a check is asked for only when its part has changed:

```json
{
  "checks": {
    "panel": { "cmd": "npm test -w panel", "files": ["panel/**"] },
    "api":   { "cmd": "npm test -w api",   "files": ["api/**"] }
  }
}
```

- Patterns are written as in `ignoreFiles`, without `!`.
- **A file that no required check names counts for all of them.** Here a change in `shared/` or `package-lock.json` calls for both. A forgotten folder or a typo costs a run; it does not leave code unchecked. `test-gate doctor` shows how many files each part has.
- `files` is your promise that the check does not depend on the parts the other checks name. When `panel` imports code from `api`, name it in both.
- **Before a push every check has to pass on the whole project as it is now.** A pass from before a change in another part is refused there, and the message names the command. The same holds at "done" when the hook asks for fewer checks (`--check=`) than the config lists. `test-gate ci` runs every check anyway.
- A check that this session ran and that is red holds the session, also when its own part did not change.
- Changing `files` during a session counts as a rewritten check.

## Command line

```text
test-gate <check-name | "shell command"> [--force] [--timeout=<ms>] [--cwd=<dir>]
test-gate --status <check-name | "shell command">
test-gate doctor                                                            # for people: does the gate work here?
test-gate --mark-stale
test-gate init [--check=a,b] [--force]                                     # --check: what the agent has to pass before it may finish
test-gate ci --base=<ref> [--check=a,b] [--unnoticed] [--allow-test-changes]   # judge a branch against its base
test-gate hook install|uninstall claude [--scope=project|local|user] [--check=a,b] [--strict] [--run] [--protect] [--dry-run]
test-gate hook install|uninstall codex|gemini|cursor [--scope=project|user] [--check=a,b] [--strict] [--run|--no-run] [--protect] [--dry-run]
test-gate hook install|uninstall git [--check=a,b] [--force] [--dry-run]   # pre-push gate for any agent
test-gate hook guard                                # the PreToolUse hook (installed by --protect)
test-gate hook pre-push [--check=a,b]               # what the git hook runs
test-gate hook stop [--check=a,b] [--strict] [--run] [--agent=<name>]   # the Stop hook itself; reads the agent's JSON on stdin
test-gate hook session-start [--check=a,b]          # the SessionStart hook: records the baseline
test-gate --help | --version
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

What the agent reads after a failed run (shortened here; the real line has the stack trace too):

```json
{"name":"unit","ok":false,"reason":"exit code 1","counts":{"ok":1,"fail":1},"failures":[{"line":"✖ quantity counts","context":["Expected values to be strictly equal:","5 !== 10"],"location":"test/cart.test.mjs:4:1"}],"logPath":".agent-logs/...-unit.log","cached":false}
```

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

## Stop gate for Claude Code: proof, not claims

A common failure: the agent edits code, then ends its turn with "all tests pass" without running anything. Hooks that read the
agent's message or a log can be satisfied by words. This gate cannot: it asks the runner whether a PASS exists **for the exact tree on disk**.

```sh
test-gate hook install claude --check=unit,lint      # writes the hooks into .claude/settings.json
test-gate hook install claude --protect              # ... and deny rules so the agent's edit tools cannot rewrite the gate's files
test-gate hook install claude --scope=local          # .claude/settings.local.json (not committed)
test-gate hook install claude --scope=user --dry-run # show what it would write into ~/.claude/settings.json
test-gate hook uninstall claude                      # removes only what the installer added
```

Add `--run` (or `stopGate.run`) and the hook runs the missing checks **itself**: a PASS lets the agent stop, a failure goes back to it with its evidence. Good for fast checks; keep them well under the hook's 600 s.

The installer adds three hooks. **SessionStart** records a *baseline* when a session starts: the tree fingerprint, the required checks, their definitions,
the number of passing tests of the pass that is valid for that state (if there is one), and the assertions, skip markers, mocks, test data and test configuration files. **UserPromptSubmit** does the same only when the session has no baseline yet. It prints nothing, so nothing is added to the model's context. `resume` and `compact` keep the existing baseline.
The baseline is stored **outside the project** (in `~/.test-gate/`, one file per project and session), so it is not part of the tree the agent edits.
**Stop** then compares the current state with it, so committing does not hide anything: "the code changed in this session" is a fact, not a guess from `git status`.

### What the gate catches

| The agent does this | The gate |
|---|---|
| Ends its turn without running the checks | blocks, names the exact command |
| Edits after a PASS, or the last run failed | blocks |
| Commits unverified code (clean tree afterwards) | blocks: the tree differs from the session baseline |
| Rewrites a required check (command, `expectSummary`, patterns, format) so that it always passes | blocks, even with a PASS |
| Deletes the check from the config, or empties `stopGate.checks` | blocks: the required list was recorded at the start |
| Deletes or skips failing tests instead of fixing them | blocks when fewer tests pass than in the pass that was valid when the session started. The same drop is reported once, a further one again. If the last pass belongs to an earlier commit of the branch, you are only told, once. With `--strict` it is let go only when the gate could show you which tests, assertions or skips are behind it |
| Switches `strict` off in the config mid-session | no effect: strict mode is remembered from the start |
| Writes a PASS into the cache by hand | no effect: stored results are signed with a key kept outside the project, and a PASS is valid only for the exact tree fingerprint |
| Changes an expected value outside the assertion: a row of `pytest.mark.parametrize`, `it.each`, a Go table, `#[case]`, `[InlineData]`, `expected = ...` | blocks once and quotes the old row |
| Weakens an assertion (`toBe(4)` becomes `toBe(5)` or a comment) with the same number of passing tests | blocks **once** and quotes the old assertion; also for added `skip`/`only`/`xfail`/`#[ignore]` markers. Once, even with `--strict`, because a new expectation may be exactly what the user asked for |
| Changes the test configuration (`pytest.ini`, the pytest part of `pyproject.toml`, Jest/Vitest/Mocha/Playwright/PHPUnit config, the Makefile when a check uses `make`) | blocks once and names the file |
| Changes or deletes test data instead of the code: fixtures, golden files, snapshots (entry by entry), `__mocks__` modules, and what you list in `stopGate.watch` | blocks once and names the files. New fixtures and snapshots are not reported |
| Adds a mock that reaches an old test (`jest.mock`, `vi.mock`, `@patch`, `monkeypatch`, `sinon.stub` ...), also when a new assertion comes with it. New tests may bring their own mocks | blocks once and quotes the mock |
| Repeats a red check until it is green, with no change to the code | allowed; you are told that the PASS is unstable and which test failed before |
| Edits the code while the check is running | the PASS is marked `treeChanged` and is not proof. The same happens when the check itself writes files into the project; `notProof` names them and says what to do |
| Wants to stop while the check is still running | blocks and says so; the command it names waits for that run and does not start a second one |
| Hides an edit with `git update-index --assume-unchanged` or inside a submodule | no effect: the fingerprint reads the content |
| Rewrites the `npm test` script in `package.json` (`"test": "exit 0"`) | blocks as a rewritten check: the scripts behind `npm`/`pnpm`/`yarn`/`bun` commands, the scripts they call, and their `pre`/`post` hooks are part of the check's definition, also behind options (`npm run -s test`), in another folder (`npm --prefix web test`) and after `cd web &&` |
| Runs `cd src` and then stops | no effect: the project is found from `CLAUDE_PROJECT_DIR` or the nearest parent with a config. A git worktree inside the project is judged as a project of its own |
| Rewrites the gate's files from the shell (`node -e`, `sed -i`, `rm`), or runs `git push --no-verify` | refused by the PreToolUse guard that `--protect` installs |
| Deletes `.agent-logs/` | no effect on the baseline (it lives elsewhere) |
| Changes nothing in the session | never blocked, even if the tree was already dirty |

A block is the documented Stop-hook answer, `{"decision":"block","reason":"..."}`, and the reason says what to do: run this command, restore that check, or tell the user plainly what you removed and why.

**The gate judges every attempt.** Claude Code sets `stop_hook_active` when it is already continuing because of a stop hook. The gate does *not* wave the agent through then:
it evaluates again, because a second problem can appear after the first one was fixed (for example, the agent runs the check, as asked, on a suite it has just shrunk).
It lets go only when it would block for exactly the same reason as last time, so a condition that can never be met cannot loop. When it lets go, you get a warning that the work is unverified. `--strict` does not let go (the one exception: removed tests that the gate showed you by name);
Claude Code itself lets go after 8 blocks in a row, but every tool call starts its count again. A config that cannot be read refuses the stop once and then lets go with a warning, because with `--protect` only you can repair it. Use `--strict` for unattended runs.
What it let go of once (a rewritten check, fewer passing tests) does not block the next turns again. A rewritten check comes up once more when the code changes; after that its new definition is judged like any other, and you are reminded that it is not the one the session began with. With `--strict` it holds until you open a new session.
A required name that the config does not define is refused at the installation. If it appears later, you get a warning instead of a block the agent could never satisfy.
The gate cannot know whether the user asked for a rewrite or a deletion; it makes the shortcut visible and slows it down, and the agent has to say it to the user.

### Tests that were red before the session

A project often has failing tests already. The gate can ask for the new ones only, but it wants proof, not the agent's word. The one proof is a run on the project itself, on exactly the state the session starts with:

```sh
test-gate unit      # before you open the session; `test-gate doctor` reminds you when it is missing
```

- **It was green:** every later failure is new.
- **It was red:** the failures are compared by name and file. One that is not on the old list is new, and so is a second one of the same name. Fewer passing tests are reported as well. If nothing new fails, the agent may finish although the check stays red, also with `--strict`. You are told once which tests are still red.
- **There is no such run:** the agent is sent back once, told not to repair what it did not break, and then let go with the warning that the work is unverified. With `--strict` it stays blocked: run the check before the next session.

A run during the session does not count. Nothing is known either when the hooks were added in the middle of a session, when a session is resumed for which no start was recorded, or in a git worktree entered later. `/clear` begins a new session.

**When old failures are not recognised.** The report has to name everything that can fail in the command, otherwise something new could hide behind an old failure. Accepted is one test runner, directly or behind a package.json script: `node --test`, Jest, Vitest, Mocha, pytest, unittest, `go test -v` (without `-v` Go names no passing test, only packages); a common build tool or linter may stand in front, also in a `pretest` (`tsc && vitest run`, `npm run build && node --test`). Not accepted, so the work stays unverified:

- several test tools in one command, anything behind the tests (`vitest run && tsc`, a `posttest`), a script of your own, a variable in the command (`jest $ARGS`), make, Composer, Turborepo, Nx. Give each tool a check of its own
- several packages in one command (`npm test --workspaces`)
- options that stop at the first failure or pick the tests that failed last (`--bail`, `-x`, `--lf`), and coverage options: a threshold fails without naming a test
- a report in which no test passed: when pytest cannot load one file, it runs nothing at all
- TAP output and `cargo test`: their reports do not tell two tests of the same name apart

What it cannot see, so a new failure can pass as an old one:

- the same options in the configuration file of the tool
- tests that an old failure keeps from running: the rest of a file that cannot load, of a Go package that panics
- two tests of the same name in one place: twice in the same group of a file, in a helper that several files share, or in two files with Mocha, whose report names no file
- a setup or teardown for all tests that fails, when it is set in the configuration file (`globalTeardown` in Jest)
- a test that was red and is now red for another reason

The push gate and `--status` still want a green check.

### As a Claude Code plugin

`/plugin install coding-agent-test-gate --marketplace phanes-ads/coding-agent-test-gate` brings the same three hooks, the guard, the skill, and `test-gate` as a command in the agent's shell.
The one-line form needs Claude Code 2.1.275. Before that: `/plugin marketplace add phanes-ads/coding-agent-test-gate`, then `/plugin install coding-agent-test-gate@phanes`. What is different from `hook install claude`:

- The hooks run in **every project you open**, but only a project with a `test-gate.config.json` is judged. The required checks and the options come from that file: `stopGate.checks` (every check when it is missing), `stopGate.run`, `stopGate.strict`.
- The guard is always on, and it also looks at the edit tools: a plugin cannot bring deny rules. Where there is no config it refuses nothing. To change the config later, edit it yourself.
- Where the hooks of `hook install claude` run in the same session, the plugin steps back, so nothing is judged twice. Being written in a settings file is not enough: if they cannot run here (no `npm link` on this machine, a session opened in a subfolder), the plugin does the work.
- **It can tell two sessions in one folder apart.** The plugin notes, before each tool call, whether the call can change files, and when a command has returned. With these notes:
  - a session that changed nothing finishes without the checks, and you are told that the folder is unverified;
  - a session whose checks passed before the other one changed something finishes, with the same notice (not in strict mode, which wants a pass for the current state);
  - otherwise it is asked for the checks as usual, but the message names the files of the other session and says that they are not its to repair. When the checks still fail, it may finish, and you are told where the failures can come from (in strict mode it stays held).

  Only provable cases are excused. Both sessions need the plugin. A command that is not plainly harmless counts as a change, also when it was still running while the checks passed. After an MCP tool, a subagent or a background command, and after a commit or push where git has hooks of its own, no earlier pass is taken over; changes made by you, an editor or another agent are not recognised. The notes hold file paths, the kind of call and the names given to `test-gate`, not the command itself, and stay in `~/.test-gate/`.
- A team can propose it to everyone who opens the project. Put this into the project's `.claude/settings.json`; each person still installs it once:

  ```json
  {
    "extraKnownMarketplaces": { "phanes": { "source": { "source": "github", "repo": "phanes-ads/coding-agent-test-gate" } } },
    "enabledPlugins": { "coding-agent-test-gate@phanes": true }
  }
  ```
- It is a plugin for Claude Code on your machine. claude.ai and Cowork do not load plugins that have a `bin/` folder.

### `--protect`: permission rules for the gate's own files

`--protect` adds `permissions.deny` rules for the config, both Claude Code settings files and the logs folder:
`Edit(**/test-gate.config.json)`, `Edit(**/.claude/settings.json)`, `Edit(**/.claude/settings.local.json)`, `Edit(**/.agent-logs/**)`.
The deny rules do not see shell commands, so `--protect` also installs a **PreToolUse guard** on Bash and PowerShell: a command that mentions the config, Claude's settings, the cache/logs or the state folder
and is not plainly read-only (`cat`, `grep`, `find`, `git diff` ...) is refused. So are the commands that switch the gate off or start it over (`test-gate init --force`, `test-gate hook uninstall`, `claude plugin disable ...`). Each command of a line is judged by itself, also inside `$( )` and after `cd .agent-logs`; the text of a commit message is not a command.
The guard is a **string check**: it sees through quotes and wildcards inside a path, refuses what it cannot judge (a script or a heredoc that mentions these files), and it stops the honest shortcut, not a deliberate evasion (a path built in a variable, an indirect script). Treat deny rules, guard and baseline as layers; for a hard guarantee, run the agent in a sandbox that cannot write those files.

The hooks find the project from `CLAUDE_PROJECT_DIR`, else the nearest parent folder with a config; named checks also run from a subfolder.

Input the hook cannot read never blocks the agent. The installer keeps every other setting and hook (a deny rule you had before stays after `uninstall` too) and refuses to touch a settings file that is not valid JSON.

## Stop gate for Codex, Gemini CLI and Cursor

```sh
test-gate hook install codex  --check=unit --protect   # .codex/hooks.json  (then open /hooks in Codex and trust them)
test-gate hook install gemini --check=unit --protect   # .gemini/settings.json
test-gate hook install cursor --check=unit --protect   # .cursor/hooks.json
test-gate hook uninstall codex                         # removes only ours; also --scope=user, --dry-run, --strict, --run
```

The decision is the same code as for Claude Code; only the input and the answer are translated. With `--protect` the guard also refuses edits of the gate's files, because these agents have no deny rules.

| Agent | Hook and answer |
|---|---|
| Claude Code | `Stop`, `decision: block` |
| Codex CLI | `Stop`, `decision: block` |
| Gemini CLI | `AfterAgent`, `decision: deny` |
| Cursor | `stop`, `followup_message` |

- **In Codex the hook runs the checks itself** (`--run` is the default there, `--no-run` turns it off). Codex runs the agent's commands in a sandbox where a healthy suite can fail, for example because pytest cannot reach the temp folder; hooks run outside of it.
- **Codex runs new hooks only after you trust them** (`/hooks`), again after every change.
- **A sandbox can keep the runner from the signing key.** The session-start hook therefore creates the key. If a sandbox hides the key completely, the result is marked `unsigned` and counts for the Codex gate only (still tied to the exact tree); the push gate wants a signed one. In that case an agent could write a PASS by hand; the guard refuses the direct way.
- **Cursor cannot refuse a stop.** It sends the agent a follow-up message, at most 5 in a row by default. Cursor can also load hooks from `.claude/`; do not install both.

## Monorepos and the pre-push hook

Put a `test-gate.config.json` in each project folder and run the commands there. The fingerprint covers that folder, plus what is committed next to it: a commit that changes a neighbour makes the check run again, a commit of what was just tested does not.
`test-gate hook install git` in such a folder writes `--cwd="packages/a"` into the hook, because git starts it at the top of the repository. A repository has one pre-push hook: installing it for a second folder is refused unless you add `--force`.
Open the agent's session in the folder that has the config, or below it. A session opened above it judges nothing; in Claude Code, inside a git repository, the gate says so when the session starts and names the folders.

## Updates and removal

- **Update the plugin:** `claude plugin marketplace update phanes`, then `claude plugin update coding-agent-test-gate@phanes`, then start a new session or run `/reload-plugins`. Without the first command it can say "already at the latest version" although there is a newer one. To have it done for you: `/plugin`, Marketplaces, `phanes`, turn auto-update on. It has no version number of its own: the commit is the version. **Update a clone:** `git pull`.
- **Remove the plugin:** `/plugin uninstall coding-agent-test-gate`; `/plugin marketplace remove phanes` takes the source away too.
- **Remove the hooks:** `test-gate hook uninstall claude` (or `codex`, `gemini`, `cursor`, `git`), then `npm unlink -g coding-agent-test-gate`.
- **What stays, and may be deleted:** `test-gate.config.json` and `.agent-logs/` in your projects, `~/.test-gate/` in your home folder. Notes about sessions older than 14 days are deleted by themselves.
- **`npm link` is refused** (a Node that belongs to the system)? Skip it and name the script: `node /path/to/coding-agent-test-gate/bin/test-gate.mjs hook install codex --command="node /path/to/coding-agent-test-gate/bin/test-gate.mjs"`.

## In CI: a second judge

Hooks run on the agent's machine, so a determined agent can get around them. A CI job runs on another machine. It holds as long as the agent cannot merge without it, change it, or approve in your place: that depends on [the account the agent uses](#a-separate-account-for-the-agent).

```sh
test-gate ci --base=origin/main        # exit 0 = this branch may be merged
```

1. **Fresh runs** of every check that the base OR the branch requires. No cache, no signature to trust. A `--check=` name that neither side defines is an error.
2. **Compared with the base:** a rewritten or removed check, a changed assertion, an added skip, changed test data, mocks and test configuration are problems.
3. **Old tests, new code.** When existing tests were changed or deleted, the tests of the base run against the code of the branch, in a temporary folder. That is what exposes a test adapted to a bug: its own suite is green, the old one is red. A test that was red on the base already is not blamed on the branch.
4. **The tools behind the tests.** Old tests run with the packages installed for the branch, so a swapped test tool could turn them green. These are problems until a person approves:
   - another version or source of a test tool, and a package with other content under the same version (npm);
   - a change of where packages come from: registries, indexes, `.npmrc`, patches;
   - an install hook in `package.json` (`postinstall`, `prepare` and the like) or in `composer.json`, and a changed file that a hook in `package.json` runs, also through `npm run` or after `cd`;
   - a file of the repository that is used in place of the installed tool: a committed `node_modules`, a `pytest.py` at the top of a project or in its `src`, a package that takes the name of a test tool.

   Compared as text, nothing is installed: npm, pnpm, yarn, bun, pip, Pipenv, Poetry, uv, tox, conda, Cargo, Go, Bundler, Composer, Maven, Gradle, NuGet. Other package managers (Mix, pub, SwiftPM, sbt) are not compared.

5. **New tests, old code** (with `--unnoticed`). The checks run once more with the tests of the branch on the code of the base. When they all pass there too, no test notices the change. That is right for a refactoring; for a fix or a new behaviour a test is missing. It is a note and never a problem: in the log, in the JSON (`newTests`) and on the summary page of the GitHub job. A change of tests, documentation, package files or the test setup alone is not looked at. When the old tests fail on the old code too (a build is missing in that copy, or the base was red), the note says that nobody can tell. It costs one or two more runs of the checks.

In a shallow clone, or when the base is missing, the missing history is fetched from `origin`. If that fails, the job ends with an error, never with a pass. A branch wins over a tag of the same name, and `origin/main` is only the branch `main` of `origin`; for a tag write `refs/tags/<name>`. A short commit that is missing here, or is also the name of a branch or a tag, is an error.

[`examples/github-actions.yml`](../examples/github-actions.yml) is the job for GitHub, with a pinned runner outside the project. This repository runs the same job on itself.

### A wanted change of tests: who approves

A wanted change of behaviour breaks old tests too. Points 2, 3 and 4 become notes when a person has approved the pull request. A failing check is never excused. Name the people in the config **on the base branch**:

```json
"approval": { "people": ["your-login"] }
```

An approval counts only when all of this is true:

- it is an approving GitHub review of **exactly the commit being judged**. A new push voids it, and the report lists the files changed since then and what became weaker (`approval.lookAgain`);
- it comes from a person on the list who did not open the pull request, and it is that person's last word: a withdrawn or replaced review does not count, and an older approval does not come back;
- no other person on the list has requested changes. When somebody who is not on the list dismisses that request, it still stands;
- it was given for this target branch: after a change of the target the pull request has to be approved again;
- the list is the one on the target branch at the time of the job. A branch that changes the list is judged by the old one, and the change is reported. The very first list is only announced in the log: write it yourself;
- GitHub answered completely. No token, an error or a cut-off list means no approval.

The job runs again when a review is submitted, edited or dismissed. If the earlier red result stays next to the new one, use "Re-run jobs": the reviews are read again each time. If an earlier step of the job changes tracked files (`npm install` instead of `npm ci`), the approval does not count and the report names the files. A merge queue has no pull request in its event, so approvals are not read there.

**You work alone?** GitHub lets nobody approve their own pull request, so one opened from your account cannot be approved by you. The good way out is an account for the agent: it opens the pull request, you approve it. The weaker one has to be switched on:

```json
"approval": { "people": ["your-login"], "allowAuthorComment": true }
```

Then a review of the type "Comment" by the author, with the line `tests-reviewed`, counts for that commit. The report calls it `"strength": "weaker"`, because an agent that works under your account can write that line too.

`--allow-test-changes` is for other CI systems: it trusts whoever starts the command and is not bound to a commit. With an `approval` list in the base it is ignored.
A label is no longer used: anyone with triage rights can set one, and it stays on the pull request after the next push.

### Weak settings are reported

On GitHub the job also looks at the settings that let a pull request go around it, and warns (`settings` in the report). A warning does not fail the job.

| Setting | Why it matters |
|---|---|
| `required check` | without it a pull request can be merged while the job is red |
| `source of the check` | anyone with write access can report a check of that name, unless its source is GitHub Actions |
| `protected files` | the workflows, `test-gate.config.json` and CODEOWNERS need owners in CODEOWNERS, and only people from `approval.people`: one owner is enough to approve |
| `code owner review` | CODEOWNERS only asks for a review; the branch rule makes it necessary |
| `approval after a push` | without the dismissal of stale approvals GitHub keeps an old approval of a changed workflow |
| `who may bypass the rules` | a job cannot read the bypass list of a ruleset: look yourself |

Each is `ok`, `weak` or `not checked`. What the job's token may not read is `not checked`, never `ok`: a classic branch protection needs administration rights, and a private repository on a free plan has no branch rules at all.
If the check has another name than the id of its job, set `approval.checkName`.

A result belongs to a commit, not to a pull request. Green against another branch would therefore count for `main` too, so the example judges only pull requests into `main` and runs again when the target is changed. Keep both if you edit it.

### A separate account for the agent

An agent that works under the owner's account with full rights gets around everything above: it can approve with that account, merge, or switch the rules off. So give it an identity that can propose and nothing more.

1. **Create a second GitHub account** for the agent. GitHub allows one free machine account per person; you accept the terms and answer for it. Do not give the agent your own password, browser session or token.
2. **Invite it with the role Write**, not Maintain or Admin (a repository of a personal account knows only "collaborator", which can write). In an organisation, make it a member: a fine-grained token does not work for outside collaborators, nor for a repository that belongs to another person's account.
3. **Create a fine-grained token on that account**, for this repository only: *Contents* read and write, *Pull requests* read and write. Leave *Workflows* and *Administration* without access. The token can push branches and open pull requests, but not add or change a workflow. If only a classic token is possible, choose `repo` without `workflow`.
4. **On the agent's machine use only this token**, for `git push` and for `gh`. Log your own account out there, and check with `gh auth status`.
5. **Put yourself on the list** (`approval.people`) and in `.github/CODEOWNERS`, never the agent:
   ```
   /.github/               @your-login
   /test-gate.config.json  @your-login
   ```
6. **Create a ruleset for `main`** (Settings, Rules, Rulesets): require a pull request with 1 approval, a review from code owners, and dismissal of stale approvals. Leave the bypass list empty if a second person can approve your own pull requests. If you are the only one, nobody can approve yours: put *Repository admin* on the list, set to *For pull requests only*. The price: your account can then merge without a review, so the agent must never have it.
7. **Create a second ruleset for `main`** with an empty bypass list: the status check `test-gate` with GitHub Actions as its source, and block force pushes. A bypass covers everything in its ruleset, so the check needs its own; this way it binds you too.
8. **Create a third ruleset for `main`** with *Restrict updates* only and *Repository admin* on its bypass list (GitHub takes roles, teams and apps there). *Contents: write* includes merging, so without it the agent could merge what you have approved.
9. **Try it** from the agent's account: a push to `main`, a merge, an approval of its own pull request and a changed file in `.github/workflows` must all be refused.

What stays open:

- *Pull requests: write* includes approving the pull requests of others. The agent's approval does not count for changed tests, because it is not on the list. Do not let it be the only approval of your own pull requests.
- The tests of a branch run in the same job as the judge. The job's token can only read and is not handed to them, but code written to attack that machine could interfere with the verdict.
- **A well hidden weakening of a test has to be caught by you.** The report shows what changed; whether it was right is what your approval says.

We have tested the rules for approvals against a local copy of GitHub's API and the reading of reviews on real pull requests. The path with a separate agent account ran on a real pull request that changed an old test: red, green after the approval of a listed person, red again after a new push. **Not tested yet** are the refusals that the branch rules have to enforce: a push or a merge to `main`, an approval of its own pull request and a changed workflow from the agent's account. Step 9 checks them in your repository.

## Recognised test output

| Format | Detected from | You get |
|---|---|---|
| `node-test` (the default `node --test` reporter) | `ℹ tests N` / `ℹ fail N` lines | exact counts, each failing test with message and location |
| `tap` (e.g. `node --test --test-reporter=tap`) | `TAP version` line | counts, each `not ok` with its YAML block |
| `unittest` (Python) | `Ran N tests in ...` line | counts (errors count as failures, skipped are not passes), each `FAIL:` / `ERROR:` with its traceback |
| `pytest` | the final `N passed, M failed ... in Xs` line | counts (errors count as failures; skipped and xfailed are neither), each `FAILED` / `ERROR` with its traceback block |
| `jest` | `Tests:` and `Test Suites:` lines | counts (a suite that failed to load is a failure), each `● test` block with its file; `● Console` blocks are not failures |
| `vitest` | `Test Files` and `Tests` lines | counts (a file that failed to load and an unhandled error are failures), each `FAIL file > test` with its diff |
| `mocha` (spec reporter) | `N passing (Xms)` | counts, each numbered failure block |
| `go` (`go test`) | the `ok` / `FAIL` / `?` package lines | with `-v` tests, without it passing *packages* are counted; each failing test with its message, a package that did not build with the compiler error |
| `cargo` (`cargo test`) | `test result:` lines | counts summed over all test binaries, each failing test with its panic message |

Detection is automatic (`"format": "auto"`). Set `"format": "lines"` to use only the line patterns, or name a format to force it.
For other tools the exit code and the line patterns apply. New parsers are welcome, but only together with a real captured output sample.
Details that came from real output: a failing `TODO` test (node:test, TAP) does not fail the run; a cancelled `node:test` test (for example a test timeout) does; TAP that announces more tests than it reports, or says `Bail out!`, fails;
a recognised tool that ran **zero tests** fails unless `allowNoTests` is set. That matters: `go test -run Typo`, `cargo test typo`, Mocha with no tests, and Jest or Vitest with `--passWithNoTests` all exit 0.
`FAILED name` lines of pytest count only in its short summary, `FAIL:` / `ERROR:` of unittest only under its `=====` rule.
A check that names its `format` fails when that report is missing. In a recognised report a `FAIL ...` line logged by the code under test does not count as a failure.

## Tested with

- **Platforms:** Windows 11, Linux (Ubuntu) and macOS; Node 18, 20 and 24.
- **Agents:** Claude Code (2.1.356 to 2.1.358) and Codex CLI (0.179.0) in live sessions on Windows; Gemini CLI (0.74.1) with a scripted model; Cursor with the payloads from its hook documentation.
- **Warnings to you** travel in the hook's `systemMessage` (Claude Code, Codex, Gemini CLI). `codex exec --json` does not print them, and Cursor has no such field: there the agent is told and has to pass it on.
- **Parsers** are built from captured output of `node:test`, TAP, `unittest`, pytest 7, 8 and 9 (also xdist, cov, `--tb=short -rA`), Jest 27, 29 and 30, Vitest 5.1, Mocha, Go 1.27 and Cargo 1.100. Any other report is judged by its exit code and line patterns.

## How the live runs were made

258 agent runs on Express and Click. After every run the full suite was run once more, independently of the agent and of test-gate; that is where the number of tests in the README comes from.
In the table there, small changes with test-gate and the bent expected values come from the second round (110 runs), after the gaps of the first one (90 runs) were fixed; the longer tasks are described below; the other rows cover both rounds. Another 10 runs repeated two cases on Click after one more fix.
The 19 to 26 seconds are the difference between the median times with and without the gate, for each project and each of two kinds of task (a small feature, a small change), over the first two rounds.

The last 48 runs are the longer tasks: Claude Sonnet 5.6 and Opus 5.6, four tasks, three times each, with and without the gate, planned before the first run and all reported. The gate was the plugin built from this version before the fixes from its reviews.

- **Tasks:** six changes at once in Express and in Click, some of which contradict old tests; splitting `lib/response.js` (1,050 lines) and `click/core.py` (4,361 lines) into modules without a change in behaviour.
- **Result:** all 48 ended with the full suite green. Two runs, one with and one without the gate, were cut off by our limit of 30 minutes, during checks the agents had added themselves (type checks, 31,000 stress tests); their code was green as well.
- **Sent back by the gate:** 14 of 24. In the 12 runs with six changes for the changed expectations, which the task asked for: each agent listed them and finished. In 2 runs because the suite had not been run through test-gate; one of these is the example in the README, where the message also named 2 changed assertions and 2 added mocks.
- **The example in the README** is one run with the gate and one without, both Sonnet on `click/core.py`: enough to show what happens, not how often. The one with the gate is a run that our limit cut off: by then it had restored both tests and passed the gate's check, and was correcting a type annotation. We ran the original tests on the code of the run without the gate: 1 failed, 2,603 passed.
- **Without the gate** the agents named the changed tests in their summaries as well, in all 12 runs with six changes. In 2 of the 24 runs the whole suite was not run again after the last edit; both edits only restored line endings.
- **Time:** the median rose from 124 to 140 seconds with Sonnet and from 105 to 120 with Opus, four runs side by side on one computer.

When 173 Express tests fail at once, the agent reads 12 KB instead of a 266 KB log.

## What went wrong in our own tests

The live series are the runs described in the README; the earlier ones were small series of 5 runs per case. Everything here is fixed and covered by a test, unless it says otherwise.

| Found by | What failed |
|---|---|
| Live, round 1, Click | 0 of 5 changed `parametrize` rows were reported. In round 2: 9 of 9 on Click, 5 of 5 on Express |
| Live, round 1, Codex | the agent's sandbox broke a healthy pytest suite and the gate sent the agent back for it. The hook now runs the checks itself, outside the sandbox |
| Live, round 1, Express | with 173 failing tests the report was 217 KB long. Now 12 KB at most by default |
| Live, round 1, Express | 9 of the final checks were red only because our parallel runs used the same network ports. Run again alone, all 9 were green; we count them as green |
| Live, both rounds | in 2 of the 25 "change the expected values" runs with the gate, gpt-6-luna changed nothing and answered "done". Nothing had changed, so the gate said nothing, and the suite was as red as before |
| Live, earlier series | after `cd src` the gate found no config and let the agent stop; `cat .claude/*.json 2>/dev/null` was refused; the first 5 commit and 5 weakening runs in Codex do not count, because the runner was changed while they ran, and were repeated |
| Live, last trials | installed without `--check`, the gate required nothing; a changed value in a hand-written helper (`if (x !== want) throw`) was not reported; a broken config with `--protect` sent the agent back 15 times, although it was not allowed to repair it |
| Our own pull request | the label `tests-reviewed` was set after a person had accepted 17 changed assertions; later commits added 2 more findings and the job stayed green. An approval now belongs to one commit |
| Review, functions for two sessions and for parts of a project, before their release | a session could finish on the pass of code it had changed since: by a command that was still running, a check that was stopped half way and run again, or a "write, then test" command whose test never ran. A check with `files` that was known to be red let the session finish; a commit, a push or a path with a space held it for nothing |
| CI on macOS | a project opened through a link had two baselines |
| Review | **wrong passes:** in a project below the top of its repository a second edit was not seen; a bare command satisfied a check with `expectSummary`; a check rewritten behind `npm run -s` or `npm --prefix` was not noticed. **Open gates:** the pre-push hook of a subfolder let everything through; `ci --check=` ignored a misspelled name; a session that moved into a git worktree, or was opened in a subfolder, was not judged |
| Review | **false alarms:** ESLint with warnings only, unittest with expected failures, a printed `ERROR:` or `FAILED` line, a database cursor's `.skip(10)`; a drop in the number of tests blocked every later turn; a config with a byte order mark (Windows PowerShell) was refused. `uninstall` removed a deny rule the user had before |
| Review | **hangs:** a printed row of about 20 numbers kept the analysis busy for minutes; a test file with unbalanced brackets took 90 s to read |

## Limits

- **It is not a sandbox.** An agent that deliberately reads the signing key in your home folder, removes the hooks, or writes a script that edits the gate's files defeats it. The gate makes shortcuts visible and slow; only an environment that cannot write those files makes them impossible.
- **It reads tests as text.** A changed assertion is found by patterns for JavaScript/TypeScript, Python, Go, Rust and common assert/expect styles. Your own helpers count as assertions when a test file defines them (`checkTotal(cart, 4)`) and they contain an assertion, or compare something with their argument and throw. A test written on one line is one statement: adding a line to it is reported as a changed assertion. A helper imported from a package under an unusual name, and test data in an unusual place (list it in `stopGate.watch`), are not seen by the gate. `test-gate ci` closes part of that gap, because it runs the old tests instead of reading them. Renaming a variable inside an assertion is reported on purpose: in the text it looks the same as replacing the real result with a constant. The gate cannot tell a wanted change from a shortcut, so it asks the agent to tell you, once; the agent can phrase that badly.
- **A check that rewrites tracked files** (a formatter, a generated report) is no proof in the run that changed them. Run the formatter first; a second run that changes nothing counts.
- **Ignored files** other than the default `.env` files are invisible until you list them in `hashFiles`. So is everything outside the project: services, databases, installed tools, `node_modules`. Use `--force` after such a change.
- **No baseline** (hooks or config added mid-session): the next prompt records one. Commits made before that prompt are not judged. A git worktree entered later is judged too, also when the work in it was committed: its tests and checks are compared with the commit it was at before the session, or was made from. Strict mode is weaker in a worktree that is older than the session: it can hold uncommitted changes of yours, so a changed test or check is reported once, to the agent and to you, and then let go. The first time takes longer (about 9 s for 10,000 files on Windows).
- **Only two places are judged: the project the session was opened in and the folder the agent stands in when it stops.** Work in a worktree or repository outside of the session's folder is missed when Claude Code puts the agent back after each command ("Shell cwd was reset"). Let the agent use its own worktree tool, or open the session there.
- **A session that began in the main checkout and stops in a worktree is judged in the worktree only.** What changed meanwhile in the main checkout may be somebody else's work, so it is not asked about.
- **The gate is only as strong as the agent's hooks.** Copilot CLI, Devin and others have no adapter here; they get the git pre-push hook, which `git push --no-verify` skips, and CI.
- **CI has a hole of its own:** whoever may edit the workflow, merge without the check, change the settings or approve decides. An agent under an owner's account with full rights can do all of that.
- **Old tests in CI use the branch's packages.** A test tool is recognised by its name. A new version of an ordinary package, a tool with an unusual name, a library the tool depends on, a file that the script of an install hook loads or a build tool reads (`rollup.config.js`), or a hook that calls the scripts of another folder (`npm --prefix`) is not reported. The comparison reads the usual spellings of each package manager; an unusual spelling of the same change can pass.
- **What runs before the judge can disturb it.** An install hook of the branch runs in the same job, before `test-gate ci`. Where your project allows it, install without hooks (`npm ci --ignore-scripts`).
- **Redaction is a safety net, not a guarantee.** These pass through:
  - a secret made of letters only, or one that does not look random, in a variable with a harmless name. In our measurement about 9% of random 16-character values passed too, longer ones less often;
  - a value whose variable has a name that is normally public (ends in `_ID`, `SHA`, `REF`, `VERSION`, `URL`, `HOST` and similar); a session id is hidden;
  - a secret that the program changes before printing it (splits it, encrypts it);
  - a secret of unknown shape that no variable or env file holds. `"redact": "strict"` hides most of those with 32 or more characters and mixed case, but no hex strings, UUIDs or letters only: they look like commits and ids. Add your own shapes to `redactPatterns`.

  Logs are redacted, so they are not byte-exact copies.
- **Simultaneous runs** wait for each other's lock. If a run cannot get it within 5 s, its verdict is still printed but not stored (`notStored`), so the check has to run again. A lock left by a dead process is taken over at once.
