// @ts-check
// A change can leave every test alone and swap the tool that runs them. That is compared here, as text: nothing is installed.

/** Packages that run tests or decide what an assertion means. */
const TOOLS =
  "jest|vitest|mocha|jasmine|ava|tap|tape|uvu|karma|chai|sinon|nyc|c8|playwright|cypress|testing-library|supertest|nock|msw|expect|ts-jest|babel-jest|istanbul|" +
  "pytest|nose2?|tox|nox|hypothesis|coverage|unittest2|mock|freezegun|responses|rspec|minitest|phpunit|pest|mockery|junit|testng|mockito|assertj|hamcrest|" +
  "testify|gomock|ginkgo|gomega|gotestsum|rstest|proptest|mockall|insta|nextest|xunit|nunit|moq|test\\.sdk|mstest|fluentassertions";
const TOOL = new RegExp(`(?:^|[^a-z0-9])(?:${TOOLS})(?![a-z0-9])`, "i");
const EXACT = new RegExp(`^(?:@[\\w.-]+/)?(?:${TOOLS})$`, "i");
/** Type declarations do not run. @param {string} s */
const isTool = (s) => TOOL.test(s.replace(/@types\/[\w.-]+/g, ""));

/** Files that decide where packages come from, or change them after the installation. */
const SOURCE = /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.yarn\/releases\/[^/]+|\.pnpmfile\.c?js|bunfig\.toml|pip\.conf|NuGet\.config|\.cargo\/config(\.toml)?|(patches|\.yarn\/patches)\/[^/]+\.patch)$/i;
const BINARY = /(^|\/)bun\.lockb$/;
const NPM_LOCK = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/;
const JSON_LOCK = /(^|\/)(Pipfile\.lock|composer\.(lock|json))$/;
const BLOCKS = /(^|\/)((?!Gemfile|gems)[\w.-]+\.lock|pnpm-lock\.yaml)$/;
const TOML = /(^|\/)(pyproject\.toml|uv\.toml|Pipfile|Cargo\.toml|libs\.versions\.toml)$/;
const LINES = /(^|\/)([\w.-]*requirements[\w.-]*\.(txt|in)|requirements\/[^/]+\.(txt|in)|constraints[\w.-]*\.txt|setup\.(cfg|py)|tox\.ini|noxfile\.py|environment\.ya?ml|go\.(mod|sum|work)|(Gemfile|gems)(\.lock)?|[\w.-]+\.gemfile|[\w.-]+\.gemspec|pom\.xml|(build|settings)\.gradle(\.kts)?|gradle\.lockfile|[\w.-]+\.(cs|fs|vb)proj|Directory\.(Packages|Build)\.(props|targets)|packages\.config|pnpm-workspace\.yaml)$/;
const PACKAGE_JSON = /(^|\/)package\.json$/;
const TSCONFIG = /(^|\/)[jt]sconfig[\w.-]*\.json$/;

/** A file that the runtime finds before, or instead of, the installed tool. @param {string} f */
const covers = (f) =>
  /(^|\/)node_modules\//.test(f) || (/(^|\/)vendor\//.test(f) && !/(^|\/)modules\.txt$/.test(f) && isTool(f)) || /(^|\/)((pytest|_pytest|unittest|hypothesis|nose2?|tox|nox|coverage)(\/.*)?|sitecustomize|usercustomize)\.py$/.test(f);

/** A line or a section that says where packages come from. */
const ORIGIN = /^\s*(-i\b|-f\b|--(index-url|extra-index-url|find-links|trusted-host)|(extra-)?index-url\b|find-links\b|source\s*\(?\s*["']|remote:|replace\b|repositories\b|maven\s*[{(]|url\s*[=(]|<(repository|pluginRepository)>|channels:)/i;
const ORIGIN_SECTION = /^\[\[?[^\]]*\b(sources?|index|patch|registr\w*|replace)\b/i;

/** Whether a file is compared here at all. @param {string} f */
export const isDependencyFile = (f) => covers(f) || [SOURCE, BINARY, NPM_LOCK, JSON_LOCK, BLOCKS, TOML, LINES, PACKAGE_JSON, TSCONFIG].some((re) => re.test(f));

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

/** Scripts that a package manager starts by itself. */
const HOOKS = ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "prepublish", "dependencies", "pnpm:devPreinstall"];

/** @param {string} was @param {string} now @returns {string[]} */
function packageJson(was, now) {
  const [a, b] = [wanted(was), wanted(now)];
  const [p, q] = [JSON.parse(was || "{}"), JSON.parse(now || "{}")];
  const out = [];
  // Node resolves an import of the own name to the package itself
  if (p.name !== q.name && EXACT.test(q.name ?? "")) out.push(`the name of this package is now ${q.name}, so an import of ${q.name} can find it`);
  if (p.packageManager !== q.packageManager) out.push(`packageManager was ${p.packageManager ?? "absent"}, now ${q.packageManager ?? "absent"}`);
  for (const k of HOOKS) if (p.scripts?.[k] !== q.scripts?.[k]) out.push(`the install hook ${k} was ${p.scripts?.[k] ?? "absent"}, now ${q.scripts?.[k] ?? "absent"}`);
  return [...out, ...[...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k) && isTool(k)).map((k) => `${k} was ${a.get(k) ?? "absent"}, now ${b.get(k) ?? "absent"}`)];
}

/** Every entry of a JSON lock file that is about a tool, or about a source. @param {string} text */
function jsonEntries(text) {
  /** @type {Map<string, string>} */
  const out = new Map();
  /** @param {any} v @param {string} at */
  const walk = (v, at) => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      const name = Array.isArray(v) ? (typeof x?.name === "string" ? x.name : k) : k;
      if (isTool(name) || /^(sources|repositories)$/.test(name)) out.set(`${at}${name}`, JSON.stringify(x));
      else walk(x, `${at}${name} > `);
    }
  };
  walk(JSON.parse(text || "{}"), "");
  return out;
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

/** Sections of a TOML file that are about a tool or a source, and single lines of the other ones. @param {string} text */
function tomlParts(text) {
  const out = [];
  for (const section of text.split(/^(?=\s*\[)/m).map((x) => x.trim())) {
    const head = section.split("\n")[0];
    if (ORIGIN_SECTION.test(head) || (/dependenc|packages/i.test(head) && isTool(head))) out.push(section);
    else out.push(...toolLines(section));
  }
  return out;
}

/** @param {string} text */
function toolLines(text) {
  const joined = text.replace(/\\\n\s*/g, " ");
  // Maven writes one dependency over several lines
  const blocks = joined.match(/<(dependency|plugin|repository|pluginRepository)>[\s\S]*?<\/\1>/g) ?? [];
  const rest = joined.split("\n").map((l) => l.trim());
  return [...blocks.filter((b) => /^<(repo|pluginRepo)/.test(b) || isTool(b)).map((b) => b.replace(/\s+/g, " ")), ...rest.filter((l) => l && !/^(#|\/\/)/.test(l) && !/^<(artifactId|groupId|repository|pluginRepository)>/.test(l) && (isTool(l) || ORIGIN.test(l)))];
}

/**
 * What a change does to the tools behind the tests, one line per file.
 * @param {string[]} files the changed files
 * @param {(f: string) => string | null} before @param {(f: string) => string | null} after
 * @returns {string[]}
 */
export function dependencyChanges(files, before, after) {
  const out = [];
  /** @type {Map<string, string[]>} */
  const covered = new Map();
  for (const f of files.filter(covers)) {
    const top = f.match(/^.*?(node_modules\/(@[^/]+\/)?[^/]+)/)?.[0] ?? f;
    covered.set(top, [...(covered.get(top) ?? []), f]);
  }
  for (const [top, all] of [...covered].slice(0, 8)) out.push(`${top}: a file of the repository${all.length > 1 ? ` (and ${all.length - 1} more)` : ""} can be used in place of the installed package`);
  if (covered.size > 8) out.push(`${covered.size - 8} more places hold files that can be used in place of installed packages`);

  // a file that an install hook starts changes the installed packages just as well
  /** @param {string} f @returns {Record<string, string>} */
  const scripts = (f) => {
    try {
      return JSON.parse(after(f) || "{}").scripts ?? {};
    } catch {
      return {};
    }
  };
  const code = files.filter((f) => !PACKAGE_JSON.test(f) && !covers(f));
  for (const dir of new Set(code.flatMap((f) => f.split("/").map((_, i, all) => all.slice(0, i).join("/"))))) {
    const own = scripts(dir ? `${dir}/package.json` : "package.json");
    for (const k of HOOKS) {
      const words = String(own[k] ?? "").split(/[\s"'=;&|]+/).map((w) => w.replace(/^\.\//, "")).filter((w) => w.includes("/") || w.includes("."));
      for (const f of code) {
        const rel = dir ? (f.startsWith(`${dir}/`) ? f.slice(dir.length + 1) : "") : f;
        if (rel && words.some((w) => rel === w || rel.replace(/\.[cm]?[jt]s$/, "") === w)) out.push(`${f}: the install hook ${k} starts it`);
      }
    }
  }

  for (const f of files.filter((x) => !covers(x) && isDependencyFile(x))) {
    const was = (before(f) ?? "").replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
    const now = (after(f) ?? "").replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
    if (was === now && !BINARY.test(f)) continue;
    /** @type {string[]} */
    let found;
    try {
      // Cargo keeps compiler flags in the same file: only a source, a patch or a program that builds or runs the tests counts
      if (/\.cargo\/config/.test(f) && ![was, now].some((t) => /^\s*\[?(source|patch|registr|paths\b|runner\b|rustc\b|rustc-w)|\.(runner|rustc[\w-]*)\s*=/m.test(t))) found = [];
      else if (SOURCE.test(f)) found = ["where packages come from, or how they are patched, was changed"];
      else if (BINARY.test(f)) found = ["a binary lock file was changed, so the tools behind the tests were not compared"];
      else if (PACKAGE_JSON.test(f)) found = packageJson(was, now);
      else if (NPM_LOCK.test(f)) found = npmLock(was, now);
      else if (JSON_LOCK.test(f)) {
        const [a, b] = [jsonEntries(was), jsonEntries(now)];
        found = [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).map((k) => `${k} ${!a.has(k) ? "added" : !b.has(k) ? "removed" : "changed"}`);
      } else if (TSCONFIG.test(f)) {
        const paths = (/** @type {string} */ t) => [...t.matchAll(/"([^"\n]+)"\s*:\s*\[[^\]]*\]/g)].filter((m) => isTool(m[1])).map((m) => m[0]);
        found = parts(paths(was), paths(now), (p) => p.replace(/\s+/g, " ").slice(0, 120));
      } else if (BLOCKS.test(f)) {
        // the name only: pnpm lists the peers of a package in brackets behind it
        const head = (/** @type {string} */ b) => b.split("\n").slice(0, b.startsWith("[[") ? 2 : 1).join(" ").replace(/\[\[package\]\]|name =|["':]/g, "").replace(/\(.*$/, "").trim();
        const blocks = (/** @type {string} */ t) => t.split(/\n\s*\n/).map((b) => b.trim()).filter((b) => isTool(head(b)));
        found = parts(blocks(was), blocks(now), head);
      } else {
        const read = TOML.test(f) ? tomlParts : toolLines;
        found = parts(read(was), read(now), (l) => l.split("\n")[0].slice(0, 120));
      }
    } catch {
      found = ["it cannot be read, so the tools behind the tests were not compared"];
    }
    if (found.length) out.push(`${f}: ${found.slice(0, 8).join("; ")}${found.length > 8 ? ` and ${found.length - 8} more` : ""}`);
  }
  return out;
}
