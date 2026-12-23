import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { cfg, ci, commit, git, happened, LIST, pull, put, refused, review, T } from "./github-mock.mjs";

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
    put(p.d, "test/m.test.mjs", T(0).replace(/assert\.equal.*0\)/, "assert.ok(add)"));
    p.head = commit(p.d);
    const r = await ci(p, { reviews: [review("APPROVED", old)] });
    refused(r, /older commit/);
    const again = r.json.approval.lookAgain;
    assert.equal(again.approved, old);
    assert.deepEqual(again.files, ["test/m.test.mjs"]);
    assert.match(again.findings.join(), /assertion.*on the approved commit/);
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
    refused(await ci(p, { reviews: [review("APPROVED", p.head)] }), /after the checkout.*src\/m\.mjs/);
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

  test("approval: given while the pull request pointed at another branch, it does not count", async () => {
    const p = pull();
    const early = review("APPROVED", p.head);
    refused(await ci(p, { reviews: [early], events: [happened("base_ref_changed")] }), /target branch was changed after/);
    refused(await ci(p, { reviews: [review("APPROVED", p.head)], events: [happened("automatic_base_change_succeeded")] }), /target branch was changed after/);
    const change = happened("base_ref_changed");
    assert.equal((await ci(p, { reviews: [review("APPROVED", p.head)], events: [change, happened("labeled")] })).status, 0);
    refused(await ci(p, { reviews: [review("APPROVED", p.head)], api: { "/repos/o/r/issues/7/events": (_, s) => (s.writeHead(500), s.end()) } }), /500/);
  });

  test("approval: a --base that is behind the target branch cannot bring an old list back", async () => {
    const p = pull({ approval: { people: ["former"] } });
    const reviews = [review("APPROVED", p.head, "former")];
    assert.equal((await ci(p, { reviews })).status, 0);
    refused(await ci(p, { reviews, api: { "/repos/o/r/contents/test-gate.config.json": { sha: "e".repeat(40) } } }), /changed on main/);
    refused(await ci(p, { reviews, api: { "/repos/o/r/contents/test-gate.config.json": undefined } }), /404/);
  });

  test("approval: a branch that is only behind did not change the list", async () => {
    const p = pull({ change: { "test/m.test.mjs": `${T(4)}// more\n`, "src/m.mjs": "export const add = (a, b) => b + a;\n" } });
    git(p.d, "checkout", "-q", "base");
    put(p.d, "test-gate.config.json", cfg({ people: ["owner", "second"] }));
    commit(p.d);
    git(p.d, "checkout", "-q", "-");
    const r = await ci(p);
    assert.equal(r.status, 0, JSON.stringify(r.json.problems));
  });

  test("approval: a request for changes that somebody else dismissed still stands", async () => {
    const p = pull({ approval: { people: ["owner", "second"] } });
    const against = review("DISMISSED", "b".repeat(40), "second");
    const by = (login, state = "changes_requested") => [happened("review_dismissed", login, { dismissed_review: { state, review_id: against.id } })];
    const reviews = [against, review("APPROVED", p.head)];
    refused(await ci(p, { reviews, events: by("agent") }), /second.*dismissed by agent/);
    refused(await ci(p, { reviews, events: [] }), /second/);
    assert.equal((await ci(p, { reviews, events: by("second") })).status, 0);
    assert.equal((await ci(p, { reviews, events: by("owner") })).status, 0);
    // an approval that a push made stale is not an objection
    assert.equal((await ci(p, { reviews, events: by("agent", "approved") })).status, 0);
  });

  test("approval: the first list is not a finding, but it is said loudly", async () => {
    const p = pull({ approval: null, change: { "test-gate.config.json": cfg({ people: ["agent2"] }), "test/m.test.mjs": T(4), "src/m.mjs": "export const add = (a, b) => b + a;\n" } });
    const r = await ci(p);
    assert.equal(r.status, 0);
    assert.match(r.err, /WHO MAY APPROVE.*agent2/i);
    assert.match(r.err, /check these names/);
  });

  test("approval: without a list the tests do not get the token either", async () => {
    const p = pull({ approval: null, change: { "test/m.test.mjs": T(4) + `test("no token", () => assert.equal(process.env.GITHUB_TOKEN, undefined));\n`, "src/m.mjs": "export const add = (a, b) => b + a;\n" } });
    const r = await ci(p, { args: ["--allow-test-changes"] });
    assert.equal(r.status, 0, JSON.stringify(r.json));
  });

  test("base: a tag or a branch that is called like the base does not take its place", async () => {
    const p = pull({ approval: null });
    git(p.d, "update-ref", "refs/remotes/origin/main", "base");
    git(p.d, "tag", "origin/main", p.head);
    git(p.d, "tag", "base", p.head);
    for (const base of ["origin/main", "refs/remotes/origin/main", "base"]) {
      const r = await ci(p, { args: [`--base=${base}`] });
      assert.equal(r.status, 1, base);
      assert.match(r.json.problems.join(), /assertion/, base);
    }
  });

  test("base: a merge that GitHub made for another target is not judged as one for this base", async () => {
    // the other branch has the same change and its revert, so the merge into it hides what the pull request does
    const p = pull({ approval: null });
    git(p.d, "revert", "--no-edit", p.head);
    const evil = git(p.d, "rev-parse", "HEAD");
    git(p.d, "checkout", "-q", "--detach", p.head);
    put(p.d, "b.txt", "b");
    p.head = commit(p.d);
    git(p.d, "checkout", "-q", "--detach", evil);
    git(p.d, "merge", "-q", "--no-ff", "-m", "merge", p.head);
    const r = await ci(p);
    assert.equal(r.status, 1, JSON.stringify(r.json.problems));
    assert.match(r.json.problems.join(), /another target branch/);
    // an accepted change of tests does not excuse it
    assert.equal((await ci(p, { args: ["--allow-test-changes"] })).status, 1);
  });

  test("approval: a dropped connection or one bad answer is asked again, a refusal is not", async () => {
    const p = pull();
    const all = [review("APPROVED", p.head)];
    for (const fail of [(s) => s.destroy(), (s) => (s.writeHead(502), s.end()), (s) => (s.writeHead(200, { "content-length": 999 }), s.write("["), setTimeout(() => s.destroy(), 20))]) {
      let n = 0;
      const r = await ci(p, { api: { "/repos/o/r/pulls/7/reviews": (_, s) => (n++ === 0 ? fail(s) : s.end(JSON.stringify(all))) } });
      assert.equal(r.status, 0, JSON.stringify(r.json?.approval));
      assert.equal(n, 2);
    }
    let asked = 0;
    refused(await ci(p, { api: { "/repos/o/r/pulls/7/reviews": (_, s) => (asked++, s.writeHead(403), s.end(`{"message":"no"}`)) } }), /403/);
    assert.equal(asked, 1);
    refused(await ci(p, { api: { "/repos/o/r/pulls/7/reviews": (_, s) => s.destroy() } }), /could not be read \(.*(ECONNRESET|closed|SOCKET)/i);
  });
});
