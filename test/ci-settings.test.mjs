import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { BIN } from "./helpers.mjs";
import { ci, pull, review } from "./github-mock.mjs";

// each case waits for a process of its own, so several run at the same time
describe("settings around the check", { concurrency: 4 }, () => {
  const OWNERS = "* @dev\n/.github/ @owner\n/test-gate.config.json @owner\n";
  const RULES = [
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test-gate", integration_id: 15368 }] } },
    { type: "pull_request", parameters: { require_code_owner_review: true, dismiss_stale_reviews_on_push: true, require_last_push_approval: false, required_approving_review_count: 1 } },
  ];
  const BRANCH = { protected: true, protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } };
  const world = (more = {}) => ({ "/repos/o/r/rules/branches/main": RULES, "/repos/o/r/branches/main": BRANCH, "/repos/o/r/codeowners/errors": { errors: [] }, ...more });
  const deny = (_, s) => (s.writeHead(403), s.end(`{"message":"Upgrade to GitHub Pro or make this repository public to enable this feature."}`));
  const states = async (api, files = { ".github/CODEOWNERS": OWNERS, ".github/workflows/test-gate.yml": "name: x\n" }, more = {}) => {
    const r = await ci(pull({ files }), { api, ...more });
    return { ...r, s: Object.fromEntries((r.json.settings ?? []).map((x) => [x.name, x.state])), text: JSON.stringify(r.json.settings) };
  };

  test("settings: a well protected repository is reported as ok, except for what nobody can read", async () => {
    const { s, err } = await states(world());
    assert.deepEqual(s, { "required check": "ok", "source of the check": "ok", "protected files": "ok", "code owner review": "ok", "approval after a push": "ok", "who may bypass the rules": "not checked" });
    assert.match(err, /bypass/);
  });

  test("settings: every gap is named, and is a warning, not a failure", async () => {
    const p = pull({ files: { "a.txt": "a" } });
    const r = await ci(p, { reviews: [review("APPROVED", p.head)], api: world({ "/repos/o/r/rules/branches/main": [] }) });
    assert.equal(r.status, 0);
    const s = Object.fromEntries(r.json.settings.map((x) => [x.name, x.state]));
    assert.deepEqual(Object.values(s), ["weak", "weak", "weak", "weak", "weak", "not checked"]);
    assert.match(r.err, /required check/);
  });

  test("settings: what cannot be read is 'not checked', never ok", async () => {
    const none = await states({});
    assert.deepEqual([...new Set(Object.entries(none.s).map(([, v]) => v))], ["not checked"]);
    const free = await states(world({ "/repos/o/r/rules/branches/main": deny }));
    assert.equal(free.s["required check"], "not checked");
    assert.equal(free.s["code owner review"], "not checked");
    assert.match(free.text, /Upgrade to GitHub Pro/);
    const noErrors = world();
    delete noErrors["/repos/o/r/codeowners/errors"];
    assert.equal((await states(noErrors)).s["protected files"], "not checked");
    const broken = await states(world({ "/repos/o/r/rules/branches/main": (_, s) => s.end("[{]") }));
    assert.equal(broken.s["required check"], "not checked");
    // GitHub has a classic protection there that this token may not read
    const classic = await states(world({ "/repos/o/r/rules/branches/main": [], "/repos/o/r/branches/main": { protected: true, protection: { enabled: true, required_status_checks: { contexts: ["test-gate"], checks: [{ context: "test-gate", app_id: null }] } } } }));
    assert.deepEqual([classic.s["required check"], classic.s["source of the check"], classic.s["code owner review"]], ["ok", "weak", "not checked"]);
  });

  test("settings: a classic protection that can be read counts", async () => {
    const protection = { required_pull_request_reviews: { require_code_owner_reviews: true, dismiss_stale_reviews: true, require_last_push_approval: false }, enforce_admins: { enabled: false } };
    const { s, text } = await states(world({ "/repos/o/r/rules/branches/main": [], "/repos/o/r/branches/main": { protected: true, protection: { enabled: true, required_status_checks: { contexts: ["test-gate"], checks: [{ context: "test-gate", app_id: 15368 }] } } }, "/repos/o/r/branches/main/protection": protection }));
    assert.deepEqual([s["source of the check"], s["code owner review"], s["approval after a push"], s["who may bypass the rules"]], ["ok", "ok", "ok", "weak"], text);
  });

  test("settings: another check's name, and a check that anybody can report, are weak", async () => {
    const rule = (c) => world({ "/repos/o/r/rules/branches/main": [{ type: "required_status_checks", parameters: { required_status_checks: [c] } }] });
    assert.equal((await states(rule({ context: "test", integration_id: 15368 }))).s["required check"], "weak");
    assert.equal((await states(rule({ context: "test-gate" }))).s["source of the check"], "weak");
    assert.equal((await states(rule({ context: "test-gate", integration_id: 99 }))).s["source of the check"], "weak");
  });

  test("settings: CODEOWNERS is read like GitHub reads it, from the base", async () => {
    const wf = { ".github/workflows/test-gate.yml": "name: x\n" };
    const files = async (text, at = ".github/CODEOWNERS", extra = {}) => (await states(world(), { ...wf, ...(text === null ? {} : { [at]: text }), ...extra })).s["protected files"];
    assert.equal(await files(null), "weak");
    assert.equal(await files("* @owner\n"), "ok");
    assert.equal(await files("* @owner\n.github/workflows/\n"), "weak", "the last match has no owner");
    assert.equal(await files("/.github/workflows/test-gate.yml @owner\n/test-gate.config.json @owner\n/.github/CODEOWNERS @owner\n"), "weak", "a second workflow could report the same check");
    assert.equal(await files("/.github/* @owner\n/test-gate.config.json @owner\n"), "weak", "one star does not go into subfolders");
    assert.equal(await files("**/workflows/** @owner # judge\n*.json @owner\nCODEOWNERS @owner\n"), "ok");
    assert.equal(await files("/.GITHUB/ @owner\n/test-gate.config.json @owner\n"), "weak", "case matters");
    assert.equal(await files("* @owner\n", "docs/CODEOWNERS"), "ok");
    assert.equal(await files("/.github/workflows/ @owner\n/test-gate.config.json @owner\n/CODEOWNERS @owner\n", "CODEOWNERS"), "weak", "a new .github/CODEOWNERS would win over this one");
    assert.equal(await files("* @nobody\n", "docs/CODEOWNERS", { ".github/CODEOWNERS": "/src/ @owner\n" }), "weak", "the first file wins");
    const bad = await states(world({ "/repos/o/r/codeowners/errors": { errors: [{ line: 2, kind: "Unknown owner", source: "/.github/ @owner" }] } }));
    assert.equal(bad.s["protected files"], "weak");
    const p = pull({ files: wf, change: { ".github/CODEOWNERS": "* @owner\n" } });
    assert.equal((await ci(p, { api: world() })).json.settings.find((x) => x.name === "protected files").state, "weak", "a CODEOWNERS that only the branch has");
  });

  test("settings: a job with another name can be named in the config; outside GitHub nothing is asked", async () => {
    const p = pull({ approval: { people: ["owner"], checkName: "gate / judge" } });
    const api = world({ "/repos/o/r/rules/branches/main": [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "gate / judge", integration_id: 15368 }] } }] });
    assert.equal((await ci(p, { api })).json.settings[0].state, "ok");
    const r = await ci(pull({ approval: null }), { env: { GITHUB_TOKEN: undefined, GITHUB_REPOSITORY: undefined } });
    assert.equal(r.json.settings, null);
    assert.equal(r.asked.length, 0);
  });

  test("workflows: consent is not a label, and the job runs again when a review changes", () => {
    const here = path.resolve(path.dirname(BIN), "..");
    for (const f of ["examples/github-actions.yml", ".github/workflows/test-gate.yml"]) {
      const y = fs.readFileSync(path.join(here, f), "utf8");
      const code = y.replace(/^\s*#.*$/gm, "");
      assert.doesNotMatch(code, /label|--allow-test-changes|agent-verify/, f);
      assert.match(code, /pull_request_review:\s+types: \[submitted, edited, dismissed\]/, f);
      assert.match(code, /pull-requests: read/, f);
      assert.doesNotMatch(code, /: write|pull_request_target/, f);
      assert.match(code, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/, f);
    }
  });

  test("settings: the approval of the last push alone keeps the old approval of a workflow", async () => {
    const rule = { type: "pull_request", parameters: { require_code_owner_review: true, dismiss_stale_reviews_on_push: false, require_last_push_approval: true } };
    const r = await states(world({ "/repos/o/r/rules/branches/main": [RULES[0], rule] }));
    assert.equal(r.s["approval after a push"], "weak");
  });

  test("settings: a new workflow counts under both endings, and only owners from the list are good owners", async () => {
    const wf = { ".github/workflows/test-gate.yml": "name: x\n" };
    const files = async (text) => (await states(world(), { ...wf, ".github/CODEOWNERS": text }));
    assert.equal((await files("*.yml @owner\n/test-gate.config.json @owner\n/.github/CODEOWNERS @owner\n")).s["protected files"], "weak");
    const agent = await files("* @agent\n");
    assert.equal(agent.s["protected files"], "weak");
    assert.match(agent.text, /@agent/);
    assert.equal((await files("* @owner @agent\n")).s["protected files"], "weak", "one owner is enough to approve");
    assert.equal((await files("* @org/team\n")).s["protected files"], "not checked");
    assert.equal((await files("* @OWNER\n")).s["protected files"], "ok");
  });

  test("workflows: only a pull request into main can be judged green, also after its target was changed", () => {
    const here = path.resolve(path.dirname(BIN), "..");
    for (const f of ["examples/github-actions.yml", ".github/workflows/test-gate.yml"]) {
      const code = fs.readFileSync(path.join(here, f), "utf8").replace(/^\s*#.*$/gm, "");
      assert.match(code, /pull_request:\s+branches: \[main\]\s+types: \[opened, synchronize, reopened, edited\]/, f);
      assert.match(code, /TARGET: \$\{\{ github\.event\.pull_request\.base\.ref \}\}\s+run: .*\[ "\$TARGET" = main \]/, f);
      assert.match(code, /--base=refs\/remotes\/origin\/main/, f);
      assert.doesNotMatch(code, /base\.sha/, f);
    }
  });
});
