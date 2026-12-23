// @ts-check
import fs from "node:fs";
import { judgeOwners } from "./codeowners.mjs";

/** The id of the GitHub Actions app: a required check bound to it cannot be reported by a script with a token. */
const ACTIONS_APP = 15368;
const PAGE = 100;
/** The line with which an author who works alone confirms having read the tests. */
export const AUTHOR_COMMENT = "tests-reviewed";

/** @typedef {{granted: boolean, reason: string, by?: string, commit?: string, strength?: "strong" | "weaker", older?: (string | null), lookAgain?: any}} Approval */
/** @typedef {{name: string, state: "ok" | "weak" | "not checked", detail: string}} Setting */

/** @param {unknown} e */
const text = (e) => /** @type {Error} */ (e).message;

/** The pull request that started this job, from the event GitHub wrote for it. @param {NodeJS.ProcessEnv} env @returns {{number: number, head: string, target: string} | null} */
export function pullRequest(env) {
  try {
    const pr = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH || "", "utf8")).pull_request;
    return Number.isInteger(pr?.number) && typeof pr.head?.sha === "string" ? { number: pr.number, head: pr.head.sha, target: String(pr.base?.ref ?? "") } : null;
  } catch {
    return null;
  }
}

/** Opens the connection to GitHub. Throws when something is missing: no data is no approval. @param {NodeJS.ProcessEnv} env */
export function connect(env) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
  if (!token) throw new Error("GITHUB_TOKEN is not set for this step");
  if (!repo) throw new Error("this is not a GitHub job (no GITHUB_REPOSITORY)");
  const pr = pullRequest(env);
  if (!pr) throw new Error("this job was not started by a pull request");
  const api = `${(env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "")}/repos/${repo}`;
  /** @param {string} where @returns {Promise<{body: any, more: boolean}>} */
  const once = async (where) => {
    let res;
    let body;
    try {
      res = await fetch(api + where, {
        // a redirect would send the question somewhere else
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "test-gate" },
      });
      body = await res.text();
    } catch (e) {
      const cause = /** @type {any} */ (e).cause;
      throw Object.assign(new Error(`GitHub's answer could not be read (${[text(e), cause?.code ?? cause?.message].filter(Boolean).join(": ")})`), { again: true });
    }
    /** @type {any} */
    let json;
    try {
      json = JSON.parse(body);
    } catch {
      if (res.ok) throw Object.assign(new Error("GitHub's answer could not be read (cut off, or not JSON)"), { again: true });
    }
    if (!res.ok) throw Object.assign(new Error(`GitHub answered ${res.status}${typeof json?.message === "string" ? `: ${json.message}` : ""}`), { said: json?.message, again: res.status >= 500 });
    return { body: json, more: /rel="?next"?/.test(res.headers.get("link") ?? "") };
  };
  /** Asks again after a dropped connection or an error of the server; a refusal is final. @param {string} where */
  const get = async (where) => {
    for (const wait of [500, 1500]) {
      try {
        return await once(where);
      } catch (e) {
        if (!(/** @type {any} */ (e).again)) throw e;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    return once(where);
  };
  /** Every page, or an error: half a list could miss the withdrawal of an approval. @param {string} where */
  const all = async (where) => {
    /** @type {any[]} */
    const out = [];
    for (let page = 1; page <= 100; page++) {
      const { body, more } = await get(`${where}?per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(body)) throw new Error("GitHub's answer could not be read (not a list)");
      out.push(...body);
      if (body.length < PAGE && !more) return out;
    }
    throw new Error("GitHub's answer could not be read (too many pages)");
  };
  return { number: pr.number, head: pr.head, get, all };
}

/**
 * Has a person approved exactly this commit? The last word of each listed person counts, comments aside; everything
 * unknown, missing or unreadable means no.
 * @param {{github: ReturnType<typeof connect>, rules: import("./config.mjs").ApprovalRules, config: string, blob: string}} args `config`: the file the rules were read from, `blob`: its git id
 * @returns {Promise<Approval>}
 */
export async function readApproval({ github, rules, config, blob }) {
  const { number, head } = github;
  const { body: pr } = await github.get(`/pulls/${number}`);
  const author = pr?.user?.login?.toLowerCase();
  if (!author) return { granted: false, reason: "GitHub does not say who opened this pull request" };
  if (pr.head?.sha !== head) return { granted: false, reason: "the pull request has a newer commit than the one judged here" };
  const target = pr.base?.ref;
  if (typeof target !== "string") return { granted: false, reason: "GitHub does not say what the target branch is" };
  const live = await github.get(`/contents/${config.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(`refs/heads/${target}`)}`);
  if (live.body?.sha !== blob) return { granted: false, reason: `${config} was changed on ${target} since the version read here: compare with the current branch (--base=refs/remotes/origin/${target}) and run the job again` };
  const listed = new Set(rules.people.map((p) => p.toLowerCase()));

  const [found, events] = await Promise.all([github.all(`/pulls/${number}/reviews`), github.all(`/issues/${number}/events`)]);
  const reviews = found.filter((r) => r?.state !== "PENDING");
  for (const r of reviews) if (Number.isNaN(Date.parse(r?.submitted_at)) || !Number.isInteger(r.id)) throw new Error("GitHub's answer could not be read (a review without a date)");
  reviews.sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at) || a.id - b.id);
  /** @type {Map<string, any>} the last verdict of each person */
  const last = new Map();
  for (const r of reviews) if (r.state !== "COMMENTED" && r.user?.type === "User") last.set(r.user.login.toLowerCase(), r);

  const verdicts = [...last].filter(([who]) => listed.has(who));
  const against = verdicts.find(([, r]) => r.state === "CHANGES_REQUESTED");
  if (against) return { granted: false, reason: `${against[1].user.login} has requested changes` };
  // whoever may write can dismiss a review on a branch without protection; that does not settle the objection
  for (const [, r] of verdicts.filter(([who, v]) => v.state === "DISMISSED" && who !== author)) {
    const e = events.find((x) => x?.event === "review_dismissed" && x.dismissed_review?.review_id === r.id);
    if (e?.dismissed_review.state === "approved" || (e && listed.has(e.actor?.login?.toLowerCase()))) continue;
    return { granted: false, reason: `the review of ${r.user.login} was withdrawn: ${e ? `a request for changes, dismissed by ${e.actor?.login ?? "an unknown account"}` : "GitHub does not say by whom"}. ${r.user.login} has to review again` };
  }
  // an approval given while the pull request pointed at another branch was given for another comparison
  const moved = Math.max(0, ...events.filter((e) => /^(automatic_)?base_(ref_changed|change_succeeded)$/.test(e?.event)).map((e) => Date.parse(e.created_at)));
  if (Number.isNaN(moved)) throw new Error("GitHub's answer could not be read (an event without a date)");
  const valid = (/** @type {any} */ r) => r.commit_id === head && Date.parse(r.submitted_at) > moved;
  const approved = verdicts.filter(([who, r]) => r.state === "APPROVED" && who !== author);
  const now = approved.find(([, r]) => valid(r));
  if (now) return { granted: true, by: now[1].user.login, commit: head, strength: "strong", reason: `${now[1].user.login} approved this commit` };

  const said = listed.has(author) && rules.allowAuthorComment ? reviews.filter((r) => r.state === "COMMENTED" && r.user?.type === "User" && r.user.login.toLowerCase() === author && String(r.body ?? "").split(/\r?\n/).some((l) => l.trim() === AUTHOR_COMMENT)) : [];
  if (said.some(valid))
    return { granted: true, by: pr.user.login, commit: head, strength: "weaker", reason: `the author ${pr.user.login} wrote "${AUTHOR_COMMENT}" on this commit. This is weaker than an approval: whoever works under the same account, an agent too, can write it` };

  const before = [...approved.map(([, r]) => r), ...said].find((r) => r.commit_id === head);
  if (before) return { granted: false, reason: `the target branch was changed after the review of ${before.user.login}: it has to be approved again` };
  const older = [...approved.map(([, r]) => r), ...said].sort((a, b) => a.id - b.id).pop();
  if (older) return { granted: false, older: older.commit_id ?? null, reason: `${older.user.login} reviewed an older commit (${older.commit_id ? older.commit_id.slice(0, 12) : "it no longer exists"}); the pull request is now at ${head.slice(0, 12)} and has to be approved again` };
  for (const [who, r] of verdicts) {
    if (r.state === "DISMISSED") return { granted: false, reason: `the review of ${r.user.login} was withdrawn` };
    if (r.state === "APPROVED" && who === author) return { granted: false, reason: `${r.user.login} is the author of this pull request` };
    return { granted: false, reason: `the last review of ${r.user.login} is "${r.state}", which is not an approval` };
  }
  const stranger = [...last].find(([, r]) => r.state === "APPROVED");
  if (stranger) return { granted: false, reason: `${stranger[1].user.login} approved, but is not on the list of the base (approval.people)` };
  if ([...listed].every((p) => p === author)) return { granted: false, reason: `no approval: the only listed person is the author, and GitHub lets nobody approve their own pull request${rules.allowAuthorComment ? ` (a review comment "${AUTHOR_COMMENT}" on this commit is the weaker way)` : ""}` };
  return { granted: false, reason: `no approval of commit ${head.slice(0, 12)} by ${rules.people.filter((p) => p.toLowerCase() !== author).join(" or ")}` };
}

const NAMES = ["required check", "source of the check", "protected files", "code owner review", "approval after a push", "who may bypass the rules"];

/** @param {string} why @returns {Setting[]} */
export const notChecked = (why) => NAMES.map((name) => ({ name, state: "not checked", detail: why }));

/**
 * Looks at the settings without which the check can be avoided. Only warnings: GitHub shows a job's token no more than a part.
 * "not checked" is the answer whenever something could not be read; it is never "ok".
 * @param {{github: ReturnType<typeof connect>, checkName: string, people?: string[], files: string[], read: (file: string) => string | null, config: string}} args `files` and `read`: the base
 * @returns {Promise<Setting[]>}
 */
export async function readSettings({ github, checkName, people, files, read, config }) {
  let branch;
  try {
    branch = (await github.get(`/pulls/${github.number}`)).body?.base?.ref;
    if (typeof branch !== "string") throw new Error("GitHub does not say what the target branch is");
  } catch (e) {
    return notChecked(text(e));
  }
  const at = `/branches/${encodeURIComponent(branch)}`;
  /** @type {string[]} */
  const unread = [];
  /** @template V @param {string} what @param {() => Promise<V>} f @returns {Promise<V | undefined>} */
  const attempt = async (what, f) => {
    try {
      return await f();
    } catch (e) {
      unread.push(`${what}: ${text(e)}`);
      return undefined;
    }
  };
  const [rules, info, classic, errors] = await Promise.all([
    attempt("rules", () => github.all(`/rules/branches/${encodeURIComponent(branch)}`)),
    attempt("branch", async () => {
      const p = (await github.get(at)).body?.protection;
      if (typeof p?.enabled !== "boolean") throw new Error("GitHub does not describe the protection");
      return p;
    }),
    github.get(`${at}/protection`).then((r) => r.body, (e) => (e.said === "Branch not protected" ? null : undefined)),
    attempt("CODEOWNERS errors", async () => {
      const list = (await github.get(`/codeowners/errors?ref=${encodeURIComponent(`refs/heads/${branch}`)}`)).body?.errors;
      if (!Array.isArray(list)) throw new Error("no list of errors");
      return list;
    }),
  ]);
  // GitHub calls a branch "enabled" for a ruleset as well; only "not enabled" says that there is no classic protection
  const old = info?.enabled === false ? null : classic;
  const why = () => unread.filter((u) => !u.startsWith("CODEOWNERS")).join("; ") || "the classic branch protection can be read only with administration rights";
  /** @param {string} name @param {boolean} good @param {boolean} known @param {string} yes @param {string} no @returns {Setting} */
  const judge = (name, good, known, yes, no) => (good ? { name, state: "ok", detail: yes } : known ? { name, state: "weak", detail: no } : { name, state: "not checked", detail: why() });

  /** @type {any[]} */
  const found = (rules ?? []).filter((r) => r?.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []).filter((c) => c?.context === checkName).map((c) => c.integration_id);
  const status = info?.required_status_checks;
  if (status?.contexts?.includes(checkName)) found.push(...(status.checks ?? []).filter((/** @type {any} */ c) => c?.context === checkName).map((/** @type {any} */ c) => c.app_id), ...(status.checks?.length ? [] : [null]));
  const seen = rules !== undefined && info !== undefined;
  const reviews = (rules ?? []).filter((r) => r?.type === "pull_request").map((r) => r.parameters ?? {});
  const older = old?.required_pull_request_reviews;
  const known = rules !== undefined && old !== undefined;
  const fresh = reviews.some((r) => r.dismiss_stale_reviews_on_push === true) || older?.dismiss_stale_reviews === true;

  const { problem, unsure } = judgeOwners(files, read, config, people);
  /** @type {Setting} */
  let owners = { name: "protected files", state: "ok", detail: "the workflows, the gate's config and CODEOWNERS have owners" };
  if (problem) owners = { ...owners, state: "weak", detail: problem };
  else if (errors === undefined) owners = { ...owners, state: "not checked", detail: unread.filter((u) => u.startsWith("CODEOWNERS")).join() };
  else if (unsure && !errors.length) owners = { ...owners, state: "not checked", detail: unsure };
  else if (errors.length) owners = { ...owners, state: "weak", detail: `GitHub finds errors in CODEOWNERS: ${errors.slice(0, 3).map((e) => `line ${e?.line} ${e?.kind}`).join(", ")}` };

  return [
    judge("required check", found.length > 0, seen, `"${checkName}" is required on ${branch}`, `"${checkName}" is not a required check of ${branch}: a pull request can be merged without it`),
    judge("source of the check", found.includes(ACTIONS_APP), seen, "only GitHub Actions can report it", found.length ? "any token with write access can report this check as passed: choose GitHub Actions as its source" : "the check is not required"),
    owners,
    judge("code owner review", reviews.some((r) => r.require_code_owner_review === true) || older?.require_code_owner_reviews === true, known, `required on ${branch}`, `${branch} does not require a review from code owners: a pull request can change its own judge`),
    judge("approval after a push", fresh, known, "a push after an approval needs a new one", "GitHub keeps an old approval after a new push, also that of a code owner: switch on the dismissal of stale approvals (the approval of the last push alone may come from anybody else)"),
    { name: "who may bypass the rules", state: old?.enforce_admins?.enabled === false ? "weak" : "not checked", detail: old?.enforce_admins?.enabled === false ? "administrators are not bound by the branch protection" : "a job cannot read this: look at the bypass list of the ruleset yourself" },
  ];
}
