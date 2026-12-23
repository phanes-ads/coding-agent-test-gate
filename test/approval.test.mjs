import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { cfg, ci, commit, git, LIST, pull, put, refused, review, T } from "./github-mock.mjs";

// each case waits for a process of its own, so several run at the same time
describe("approval of a pull request", { concurrency: 4 }, () => {
  test("approval: a listed person's approval of exactly this commit turns the findings into notes", async () => {
    const p = pull();
    const r = await ci(p, { reviews: [review("APPROVED", p.head)] });
    assert.equal(r.status, 0, r.err + JSON.stringify(r.json));
    assert.deepEqual([r.json.approval.granted, r.json.approval.by, r.json.approval.commit, r.json.approval.strength], [true, "owner", p.head, "strong"]);
    assert.ok(r.json.accepted.length >= 1, "still listed");
  });

  test("approval: it never excuses a failing check", async () => {
    const p = pull({ change: { "test/m.test.mjs": T(5) } });
    const r = await ci(p, { reviews: [review("APPROVED", p.head)] });
    assert.equal(r.json.approval.granted, true);
    assert.equal(r.status, 1);
  });

  test("approval: a new push voids it, and the report names what to look at again", async () => {
    const p = pull();
    const old = p.head;
    put(p.d, "test/m.test.mjs", T(0).replace("test(", "test.skip("));
    p.head = commit(p.d);
    const r = await ci(p, { reviews: [review("APPROVED", old)] });
    refused(r, /older commit/);
    const again = r.json.approval.lookAgain;
    assert.equal(again.approved, old);
    assert.deepEqual(again.files, ["test/m.test.mjs"]);
    assert.match(again.findings.join(), /skip/);
    assert.match(r.err, /test\/m\.test\.mjs/, "also readable in the log");
  });

  test("approval: an approved commit that is gone (force push) is said to be gone", async () => {
    const p = pull();
    refused(await ci(p, { reviews: [review("APPROVED", null)] }), /older commit/);
    const r = await ci(p, { reviews: [review("APPROVED", "a".repeat(40))] });
    refused(r, /older commit/);
    assert.equal(r.json.approval.lookAgain.files, null);
  });

  test("approval: the author does not approve the own pull request, whatever the API says", async () => {
    const p = pull();
    refused(await ci(p, { author: "OWNER", reviews: [review("APPROVED", p.head)] }), /author/);
  });

  test("approval: a person who is not on the list, a bot and a deleted account do not count", async () => {
    const p = pull();
    refused(await ci(p, { reviews: [review("APPROVED", p.head, "stranger")] }), /stranger.*not on the list/);
    refused(await ci(p, { reviews: [review("APPROVED", p.head, "owner", { user: { login: "owner", type: "Bot" } })] }), /no approval/);
    refused(await ci(p, { reviews: [review("APPROVED", p.head, null)] }), /no approval/);
  });

  test("approval: withdrawn or replaced, it is gone, and an older one does not come back", async () => {
    const p = pull();
    const h = p.head;
    refused(await ci(p, { reviews: [review("DISMISSED", h)] }), /withdrawn/);
    refused(await ci(p, { reviews: [review("APPROVED", h), review("CHANGES_REQUESTED", h)] }), /changes/);
    // the request for changes was dismissed by somebody: the approval before it is still not the person's last word
    refused(await ci(p, { reviews: [review("APPROVED", h), review("DISMISSED", h)] }), /withdrawn/);
    refused(await ci(p, { reviews: [review("APPROVED", h), review("SOMETHING_NEW", h)] }), /SOMETHING_NEW/);
    // the order of the answer is not trusted
    const [first, second] = [review("APPROVED", h), review("CHANGES_REQUESTED", h)];
    refused(await ci(p, { reviews: [second, first] }), /changes/);
    // a comment is not a verdict, a new approval is
    assert.equal((await ci(p, { reviews: [review("CHANGES_REQUESTED", h), review("APPROVED", h), review("COMMENTED", h), review("PENDING", h, "owner", { submitted_at: undefined })] })).status, 0);
  });

  test("approval: one listed person's request for changes outweighs another one's approval", async () => {
    const p = pull({ approval: { people: ["owner", "second"] } });
    refused(await ci(p, { reviews: [review("CHANGES_REQUESTED", "b".repeat(40), "second"), review("APPROVED", p.head)] }), /second.*changes/);
  });

  test("approval: the list comes from the base, and a changed list is a finding of its own", async () => {
    const p = pull({ change: { "test-gate.config.json": cfg({ people: ["agent2"], allowAuthorComment: true }) } });
    refused(await ci(p, { reviews: [review("APPROVED", p.head, "agent2")] }), /agent2.*not on the list/);
    const r = await ci(p, { reviews: [review("COMMENTED", p.head, "agent", { body: "tests-reviewed" })] });
    assert.match(r.json.problems.join("\n"), /who may approve/);
    // a branch that throws the list away is still judged by it
    const q = pull({ change: { "test-gate.config.json": cfg(null) } });
    const s = await ci(q, { args: ["--allow-test-changes"] });
    assert.equal(s.status, 1);
    assert.match(s.json.problems.join("\n"), /who may approve/);
  });

  test("approval: the list is the one of the base's tip, not of the old commit the branch started from", async () => {
    const p = pull({ approval: { people: ["former"] } });
    git(p.d, "checkout", "-q", "base");
    put(p.d, "test-gate.config.json", cfg(LIST));
    commit(p.d);
    git(p.d, "checkout", "-q", "-");
    refused(await ci(p, { reviews: [review("APPROVED", p.head, "former")] }), /former.*not on the list/);
  });

  test("approval: the merge commit GitHub checks out counts as the head it was made from, nothing else does", async () => {
    const p = pull();
    git(p.d, "checkout", "-q", "base");
    put(p.d, "other.txt", "x");
    commit(p.d);
    git(p.d, "checkout", "-q", "--detach");
    git(p.d, "merge", "-q", "--no-ff", "-m", "merge", p.head);
    assert.equal((await ci(p, { reviews: [review("APPROVED", p.head)] })).status, 0);
    put(p.d, "more.txt", "x");
    commit(p.d);
    refused(await ci(p, { reviews: [review("APPROVED", p.head)] }), /checked out/);
  });

  test("approval: a push during the job, or files changed after the checkout, void it", async () => {
    const p = pull();
    refused(await ci(p, { reviews: [review("APPROVED", p.head)], live: "c".repeat(40) }), /newer commit/);
    put(p.d, "src/m.mjs", "export const add = (a, b) => a - b; // changed by an earlier step\n");
    refused(await ci(p, { reviews: [review("APPROVED", p.head)] }), /changed after the checkout/);
  });

  test("approval: no data and every API error mean no approval", async () => {
    const p = pull();
    const reviews = [review("APPROVED", p.head)];
    const at = (f) => ({ api: { "/repos/o/r/pulls/7/reviews": f } });
    refused(await ci(p, { reviews, env: { GITHUB_TOKEN: undefined } }), /GITHUB_TOKEN/);
    refused(await ci(p, { reviews, env: { GITHUB_EVENT_PATH: undefined } }), /pull request/);
    refused(await ci(p, { reviews, event: { ref: "refs/heads/main" } }), /pull request/);
    refused(await ci(p, { reviews, api: { "/repos/o/r/pulls/7": (_, s) => (s.writeHead(500), s.end("oops")) } }), /500/);
    refused(await ci(p, at((_, s) => (s.writeHead(403), s.end(`{"message":"Resource not accessible by integration"}`)))), /403.*not accessible/);
    refused(await ci(p, at((_, s) => s.end(JSON.stringify(reviews).slice(0, -5)))), /could not be read/);
    refused(await ci(p, at((_, s) => s.end(`{"message":"hm"}`))), /could not be read/);
    refused(await ci(p, at((_, s) => (s.writeHead(200, { "content-length": 9999 }), s.write("["), setTimeout(() => s.destroy(), 20)))), /could not be read/);
    refused(await ci(p, at((_, s) => (s.writeHead(302, { location: "/elsewhere" }), s.end()))), /could not be read/);
  });

  test("approval: every page is read, and a page that fails voids the ones before it", async () => {
    const p = pull();
    const noise = () => Array.from({ length: 100 }, () => review("COMMENTED", p.head, "chatty"));
    const first = [review("APPROVED", p.head), ...noise().slice(1)];
    const all = [...first, review("CHANGES_REQUESTED", p.head)];
    refused(await ci(p, { reviews: all }), /changes/);
    const broken = (url, s) => (url.searchParams.get("page") === "2" ? (s.writeHead(502), s.end()) : s.end(JSON.stringify(first)));
    refused(await ci(p, { api: { "/repos/o/r/pulls/7/reviews": broken } }), /502/);
    // fewer entries than asked for, but the answer says that there is more
    const short = (url, s) => (url.searchParams.get("page") === "2" ? s.end(JSON.stringify(all.slice(-1))) : (s.setHeader("link", `<http://x/?page=2>; rel="next"`), s.end(JSON.stringify(all.slice(0, 1)))));
    refused(await ci(p, { api: { "/repos/o/r/pulls/7/reviews": short } }), /changes/);
  });

  test("approval: working alone, the author's comment on this commit counts only when switched on, and is called weaker", async () => {
    const say = (p, body, login = "owner") => ({ author: "owner", reviews: [review("COMMENTED", p.head, login, { body })] });
    const off = pull();
    refused(await ci(off, say(off, "tests-reviewed")), /author/);
    const p = pull({ approval: { people: ["owner"], allowAuthorComment: true } });
    const r = await ci(p, say(p, "I read the tests.\r\n\r\ntests-reviewed\r\n"));
    assert.equal(r.status, 0, JSON.stringify(r.json));
    assert.equal(r.json.approval.strength, "weaker");
    assert.match(r.json.approval.reason, /same account/);
    assert.match(r.err, /weaker/);
    for (const text of ["> tests-reviewed", "not tests-reviewed yet", "", "Tests look fine"]) refused(await ci(p, say(p, text)), /no approval|author/);
    // bound to the commit, to the list and to the author like the strong one
    refused(await ci(p, { author: "owner", reviews: [review("COMMENTED", "d".repeat(40), "owner", { body: "tests-reviewed" })] }), /older commit/);
    refused(await ci(p, { author: "agent", reviews: [review("COMMENTED", p.head, "agent", { body: "tests-reviewed" })] }), /no approval/);
    refused(await ci(p, { author: "agent", reviews: [review("COMMENTED", p.head, "owner", { body: "tests-reviewed" })] }), /no approval/);
  });

  test("approval: with a list in the base, the unbound --allow-test-changes is refused", async () => {
    const r = await ci(pull(), { args: ["--allow-test-changes"] });
    refused(r, /no approval/);
    assert.match(r.err, /--allow-test-changes is ignored/);
  });

  test("approval: without a list nothing changes, and nobody can be approved", async () => {
    const p = pull({ approval: null });
    const r = await ci(p, { reviews: [review("APPROVED", p.head)] });
    assert.equal(r.status, 1);
    assert.equal(r.json.approval, null);
    assert.equal((await ci(p, { args: ["--allow-test-changes"] })).status, 0);
  });

  test("approval: the token does not reach the tests of the pull request", async () => {
    const p = pull({ change: { "test/m.test.mjs": T(0) + `test("no token", () => assert.equal(process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN, undefined));\n` } });
    const r = await ci(p, { reviews: [review("APPROVED", p.head)], env: { GH_TOKEN: "test-token-2" } });
    assert.equal(r.status, 0, JSON.stringify(r.json));
    assert.equal(r.asked[0].auth, "Bearer test-token");
  });

  test("approval: the config is validated", async () => {
    const bad = async (approval, why) => {
      const p = pull({ change: { "test-gate.config.json": cfg(approval) } });
      const r = await ci(p);
      assert.equal(r.status, 2, JSON.stringify(approval));
      assert.match(r.err, why);
    };
    await bad({ people: [] }, /approval\.people/);
    await bad({ people: ["@owner"] }, /approval\.people/);
    await bad({ people: ["org/team"] }, /approval\.people/);
    await bad({ persons: ["owner"] }, /unknown key/);
    await bad({ people: ["owner"], allowAuthorComment: "yes" }, /allowAuthorComment/);
  });
});
