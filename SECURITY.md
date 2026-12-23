# Security policy

## Report a vulnerability

Please do not describe a vulnerability in a public issue or pull request.

1. Open the [Security tab](https://github.com/phanes-ads/coding-agent-test-gate/security) of this repository and choose **Report a vulnerability**. Only you and the maintainers can read the report.
2. If you do not see that button, open an issue that says only that you have a security report and need a private way to send it. Leave out every detail.

Helpful in a report: the commit you use, your system and Node version, the agent and its version, the steps, and what happened. Use made-up secrets, never real ones. Logs in `.agent-logs/` can hold private data: look through them before you attach one.

## Supported versions

Fixes go to the `main` branch only. Please check that the problem is still there on its newest commit. [How to update](docs/reference.md#updates-and-removal).

## What counts as a vulnerability

- A stored result is accepted although it was not signed with your key, or was made for other code (outside of the `unsigned` case that the [reference](docs/reference.md#stop-gate-for-codex-gemini-cli-and-cursor) describes for Codex).
- `test-gate ci` accepts an approval that is not valid: from a person who is not on the list, for another commit, or withdrawn.
- A file name, branch name, test output or hook input makes test-gate run a command that is neither in the config nor given on the command line.
- test-gate writes or deletes files outside of the [places it names](README.md#good-to-know) and the temporary folder of the system.
- A secret that the [`redact` setting](docs/reference.md#configuration) should hide ends up in a log or a report.
- test-gate sends anything to a place that the README does not name.

## What does not

- **An agent that sets out to break the gate** on your machine: it reads the signing key, removes the hooks, or writes a script that edits the gate's files. test-gate is not a sandbox.
- Anything else listed under [Limits](docs/reference.md#limits).
- A changed test that the gate does not notice, or a wrong refusal. These are bugs, and we want to know about them: open a normal issue.

## Before you open a project you do not know

test-gate runs the commands in the `test-gate.config.json` of the project, just as `npm test` runs the script in `package.json`. With `"run": true` the hook starts them by itself when the agent wants to stop. Read that file first, as you would read any script from a stranger.
