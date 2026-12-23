// @ts-check
// A change can leave every test alone and swap the tool that runs them. That is compared here, as text: nothing is installed.

/** Packages that run tests or decide what an assertion means. */
const TOOLS =
  "jest|vitest|mocha|jasmine|ava|tap|tape|uvu|karma|chai|sinon|nyc|c8|playwright|cypress|testing-library|supertest|nock|msw|expect|ts-jest|babel-jest|istanbul|" +
  "pytest|nose2?|tox|nox|hypothesis|coverage|unittest2|mock|freezegun|responses|rspec|minitest|phpunit|pest|mockery|junit|testng|mockito|assertj|hamcrest|" +
  "testify|gomock|ginkgo|gomega|gotestsum|rstest|proptest|mockall|insta|nextest|xunit|nunit|moq|fluentassertions";
const TOOL = new RegExp(`(?:^|[^a-z0-9])(?:${TOOLS})(?![a-z0-9])`, "i");
/** @param {string} s */
const isTool = (s) => !/@types\//.test(s) && TOOL.test(s);

/** Files that decide where packages come from, or change them after the installation. */
const SOURCE = /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.pnpmfile\.c?js|bunfig\.toml|pip\.conf|\.cargo\/config(\.toml)?|(patches|\.yarn\/patches)\/[^/]+\.patch)$/;
const NPM_LOCK = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/;
const BLOCKS = /(^|\/)([\w.-]+\.lock|pnpm-lock\.yaml)$/;
const LINES = /(^|\/)([\w.-]*requirements[\w.-]*\.(txt|in)|constraints[\w.-]*\.txt|pyproject\.toml|setup\.(cfg|py)|Pipfile|environment\.ya?ml|Cargo\.toml|go\.(mod|sum)|Gemfile|[\w.-]+\.gemspec|composer\.json|pom\.xml|build\.gradle(\.kts)?|libs\.versions\.toml|[\w.-]+\.(cs|fs)proj|Directory\.Packages\.props|pnpm-workspace\.yaml)$/;
const PACKAGE_JSON = /(^|\/)package\.json$/;

/** Whether a file is compared here at all. @param {string} f */
export const isDependencyFile = (f) => [SOURCE, NPM_LOCK, BLOCKS, LINES, PACKAGE_JSON].some((re) => re.test(f)) && !/(^|\/)node_modules\//.test(f);

/** name -> what is asked for, over every place of package.json that can name a package @param {string} text */
function wanted(text) {
  /** @type {Map<string, string>} */
  const out = new Map();
  /** @param {any} o @param {string} under */
  const walk = (o, under) => {
    for (const [k, v] of Object.entries(o && typeof o === "object" ? o : {})) {
      if (v && typeof v === "object") walk(v, `${under}${k} > `);
      else out.set(under + k, String(v));
    }
  };
  const p = JSON.parse(text || "{}");
  for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) walk(p[k], "");
  for (const o of [p.overrides, p.resolutions, p.pnpm?.overrides, p.pnpm?.patchedDependencies, p.patchedDependencies]) walk(o, "override ");
  return out;
}

/** @param {string} was @param {string} now @returns {string[]} */
function packageJson(was, now) {
  const [a, b] = [wanted(was), wanted(now)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k) && isTool(k)).map((k) => `${k} was ${a.get(k) ?? "absent"}, now ${b.get(k) ?? "absent"}`);
}

/** @param {string} was @param {string} now @returns {string[]} */
function npmLock(was, now) {
  /** @param {string} t @returns {Record<string, any>} */
  const read = (t) => {
    const l = JSON.parse(t || "{}");
    return l.packages ?? Object.fromEntries(Object.entries(l.dependencies ?? {}).map(([k, v]) => [`node_modules/${k}`, v]));
  };
  const [a, b] = [read(was), read(now)];
  const out = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const name = k.split("node_modules/").pop() || "";
    const [x, y] = [a[k], b[k]];
    if (!name || !k.includes("node_modules/")) continue;
    if (x && y && x.version === y.version) {
      const other = ["resolved", "integrity"].filter((f) => x[f] && x[f] !== y[f]);
      if (other.length) out.push(`${name} ${x.version} has other content under the same version (${other.join(", ")})`);
    } else if (isTool(name)) out.push(`${name} was ${x?.version ?? "absent"}, now ${y?.version ?? "absent"}`);
  }
  return out;
}

/** The parts of one text that the other one does not have. @param {string[]} was @param {string[]} now @param {(part: string) => string} show */
function parts(was, now, show) {
  const [a, b] = [new Set(was), new Set(now)];
  const gone = [...a].filter((p) => !b.has(p)).map(show);
  const come = [...b].filter((p) => !a.has(p)).map(show);
  const same = gone.filter((g) => come.includes(g));
  return [...same.map((s) => `${s} changed`), ...gone.filter((g) => !same.includes(g)).map((s) => `${s} removed`), ...come.filter((c) => !same.includes(c)).map((s) => `${s} added`)];
}

/**
 * What a change does to the tools behind the tests, one line per file.
 * @param {string[]} files the changed files
 * @param {(f: string) => string | null} before @param {(f: string) => string | null} after
 * @returns {string[]}
 */
export function dependencyChanges(files, before, after) {
  const out = [];
  for (const f of files.filter(isDependencyFile)) {
    const was = (before(f) ?? "").replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
    const now = (after(f) ?? "").replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
    if (was === now) continue;
    /** @type {string[]} */
    let found;
    try {
      // Cargo keeps compiler flags in the same file: only a source, a patch or a program that runs the tests counts
      if (/\.cargo\/config/.test(f) && ![was, now].some((t) => /^\s*\[?(source|patch|registr|paths\b|runner\b)|\.runner\s*=/m.test(t))) found = [];
      else if (SOURCE.test(f)) found = ["where packages come from, or how they are patched, was changed"];
      else if (PACKAGE_JSON.test(f)) found = packageJson(was, now);
      else if (NPM_LOCK.test(f)) found = npmLock(was, now);
      else if (BLOCKS.test(f)) {
        const head = (/** @type {string} */ b) => b.split("\n").slice(0, b.startsWith("[[") ? 2 : 1).join(" ").replace(/\[\[package\]\]|name =|["':]/g, "").trim();
        const blocks = (/** @type {string} */ t) => t.split(/\n\s*\n/).map((b) => b.trim()).filter((b) => isTool(head(b)));
        found = parts(blocks(was), blocks(now), head);
      } else {
        const lines = (/** @type {string} */ t) => t.split("\n").map((l) => l.trim()).filter((l) => l && !/^(#|\/\/)/.test(l) && isTool(l));
        found = parts(lines(was), lines(now), (l) => l.slice(0, 120));
      }
    } catch {
      found = ["it cannot be read, so the tools behind the tests were not compared"];
    }
    if (found.length) out.push(`${f}: ${found.slice(0, 8).join("; ")}${found.length > 8 ? ` and ${found.length - 8} more` : ""}`);
  }
  return out;
}
