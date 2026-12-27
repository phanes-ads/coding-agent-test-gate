# Set up test-gate in a project

First find out which of the two you have. This skill is called `coding-agent-test-gate:coding-agent-test-gate`, with a prefix: it came with the
**Claude Code plugin**. The gate and the guard are installed already, although no settings file shows them, and `test-gate` is a command
in your Bash tool. Otherwise you are **without the plugin**.

## 1. Write the config

At the root of the project (in a monorepo: in the folder of the project that is worked on):

```sh
test-gate init --check=unit
```

It finds scripts in `package.json` (npm, pnpm, yarn, bun) and the standard command for pytest, Go, Cargo, Maven, Gradle, .NET, RSpec, Composer, PHPUnit, Deno and
make. It does not run them. `--check` names what has to pass before an agent may finish: the check that proves the code is good and takes a few
minutes at most. If it finds nothing, write `test-gate.config.json` by hand:

```json
{
  "checks": {
    "unit":  { "cmd": "npm test" },
    "lint":  { "cmd": "npm run lint" },
    "smoke": { "cmd": "node scripts/smoke.mjs", "expectSummary": "^ALL TESTS OK$" }
  },
  "stopGate": { "checks": ["unit"] },
  "ignoreFiles": ["*.md", "docs/**"]
}
```

- `expectSummary`: a line that has to appear. A script that breaks off early then fails, even with exit code 0.
- `ignoreFiles`: files no check depends on. Editing them needs no new run. Leave it out when a test reads them. Ask the user before you add it.
- `files` in a check: the part of the project it judges, for example `["panel/**"]`. Only for a suite that is too slow to run on every change. A file no required check names counts for all of them. Name shared code a check depends on in it as well.
- A long suite: put a fast check into `stopGate.checks` and the full one into `test-gate hook install git --check=full` or CI.
- The command has to end by itself: no watch mode.

## 2. Try it

Run `test-gate unit` once. If tests are red, do not repair them: tell the user which ones. A session that starts on exactly this state can then tell old failures from new ones.

## 3. Switch the gate on

**With the plugin:** nothing to do for the gate at "done". Do not offer `hook install claude`. A push is not covered: see "The push gate".

**Without it** (`test-gate` missing? Clone the repository and run `npm link` in it, Node 18 or newer):

```sh
test-gate hook install claude --check=unit --protect     # or: codex, gemini, cursor
test-gate hook install git --check=unit                  # any other agent, and people: no push without a pass
```

`--dry-run` shows what it would write. In Codex the user has to trust the hooks once in `/hooks`.

### The push gate

```sh
test-gate hook install git --check=unit     # name every check that has to pass before a push
```

`git push` is then refused unless each named check has a pass for exactly the files on disk, and those files are committed. The hook starts no checks.
Tell the user before you install it:

- `git push --no-verify` skips it. With the plugin or `--protect` the agent is refused that command; a person is not. Only a required check in CI also holds then.
- It works in this clone and its worktrees, not in other clones: the hook is not committed. A branch without the check in its `test-gate.config.json` cannot be pushed.
- **People need the command too.** The plugin puts `test-gate` only on the PATH of your shell. In the user's own terminal every push then fails with
  `test-gate: not found`, also with green tests. They need a clone of the repository with `npm link`: ask before you install anything.
- **"already exists and is not ours"** (husky, lefthook, git-lfs): a repository has one pre-push hook. Do not use `--force`, it replaces theirs. Add this line to the
  project's own hook instead, `.husky/pre-push` with husky: `test-gate hook pre-push --check=unit </dev/null || exit 1`. Written so, it does not
  notice uncommitted files or a branch that is not checked out. Is the config in a folder below the top of the repository? Add `--cwd="packages/a"`.

For an agent without a hook add this to `AGENTS.md` or `CLAUDE.md`:

```markdown
## Verification
- Run every test, lint and build through `test-gate <check>` (see test-gate.config.json). Its JSON line is the verdict.
- `cached: true` = this exact code was already verified; do not rerun.
```

## 4. Tell the user

- Show them `test-gate.config.json`. From now on only they can change it.
- The gate judges fully from the next session on. `test-gate doctor` shows whether it works.
- For pull requests there is `test-gate ci --base=<ref>`: it runs the old tests on the new code, and changed tests need the approval of a person. Never give that
  approval yourself, never merge, never change who may approve.
