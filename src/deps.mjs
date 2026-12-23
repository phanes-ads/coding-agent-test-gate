// @ts-check
import path from "node:path";

// A change can leave every test alone and swap the tool that runs them. That is compared here, as text: nothing is installed.

/** Packages that run tests or decide what an assertion means. */
const TOOLS =
  "jest|vitest|mocha|jasmine|ava|tap|tape|uvu|karma|chai|sinon|nyc|c8|playwright|cypress|testing-library|supertest|nock|msw|expect|ts-jest|babel-jest|istanbul|" +
  "pytest|nose2?|tox|nox|hypothesis|coverage|unittest2|mock|freezegun|responses|rspec|minitest|phpunit|pest|mockery|junit|testng|mockito|assertj|hamcrest|" +
  "testify|gomock|ginkgo|gomega|gotestsum|rstest|proptest|mockall|insta|nextest|xunit|nunit|moq|test\\.sdk|mstest|fluentassertions";
const TOOL = new RegExp(`(?:^|[^a-z0-9])(?:${TOOLS})(?![a-z0-9])`, "i");
const EXACT = new RegExp(`^(?:(?:${TOOLS})|@(?:${TOOLS})/.+)$`, "i");
/**
 * Type declarations do not run, and a hash can spell anything.
 * @param {string} s @param {boolean} [camel] "junitVersion" names a tool too
 */
const isTool = (s, camel = false) => {
  const t = s.replace(/@types\/[\w.-]+/g, "").replace(/\b(h1:|sha\d{3}[-:=]|md5[-:=])[A-Za-z0-9+/=]+/g, "");
  return TOOL.test(t) || (camel && TOOL.test(t.replace(/([a-z0-9])(?=[A-Z])/g, "$1 ")));
};
/** Files in which people name the version of a tool in a variable. */
const CAMEL = /(\.properties|\.gradle(\.kts)?|\.toml|\.xml|\.props|\.targets)$/;

/** Files that decide where packages come from, or change them after the installation. */
const SOURCE = /(^|\/)(\.npmrc|\.yarnrc(\.yml)?|\.yarn\/releases\/[^/]+|\.pnpmfile\.[cm]?js|bunfig\.toml|pip\.conf|NuGet\.config|\.cargo\/config(\.toml)?|(patches|\.yarn\/patches)\/[^/]+\.patch)$/i;
const BINARY = /(^|\/)bun\.lockb$/;
const NPM_LOCK = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/;
const JSON_LOCK = /(^|\/)(Pipfile\.lock|packages\.lock\.json|composer\.(lock|json))$/;
const BLOCKS = /(^|\/)((?!Gemfile|gems|bun\.)[\w.-]+\.lock|pnpm-lock\.yaml)$/;
const TOML = /(^|\/)(pyproject\.toml|uv\.toml|Pipfile|Cargo\.toml|libs\.versions\.toml)$/;
const LINES = /(^|\/)([\w.-]*requirements[\w.-]*\.(txt|in)|requirements\/.+\.(txt|in)|constraints[\w.-]*\.txt|setup\.(cfg|py)|tox\.ini|noxfile\.py|environment[\w.-]*\.ya?ml|bun\.lock|gradle(-wrapper)?\.properties|go\.(mod|sum|work)|(Gemfile|gems)(\.lock)?|[\w.-]+\.gemfile|[\w.-]+\.gemspec|pom\.xml|(build|settings)\.gradle(\.kts)?|gradle\.lockfile|[\w.-]+\.(cs|fs|vb)proj|Directory\.(Packages|Build)\.(props|targets)|packages\.config|pnpm-workspace\.yaml)$/;
const PACKAGE_JSON = /(^|\/)package\.json$/;
const TSCONFIG = /(^|\/)[jt]sconfig[\w.-]*\.json$/;

/** A folder that Python searches first belongs to a project: the top of the repository, or a folder with one of these. */
const PROJECT = /(^|\/)(pyproject\.toml|setup\.(py|cfg)|requirements[\w.-]*\.txt|requirements\/[^/]+\.txt|manage\.py|tox\.ini|Pipfile|test-gate\.config\.json)$/;
const PYTHON = /^(?:(.*)\/)?(?:(?:pytest|_pytest|unittest|hypothesis|nose2?|tox|nox|coverage)(?:\/__init__)?|(sitecustomize|usercustomize))\.py$/;

/** Tells whether the runtime finds a file before, or instead of, the installed tool. @param {string[]} all the files of the repository @returns {(f: string) => boolean} */
function covering(all) {
  const projects = new Set(["", ...all.filter((f) => PROJECT.test(f)).map((f) => f.replace(PROJECT, ""))]);
  return (f) => {
    if (/(^|\/)node_modules(\/|$)/.test(f)) return true;
    if (/(^|\/)vendor\//.test(f)) return !/(^|\/)modules\.txt$/.test(f) && isTool(f);
    const py = f.match(PYTHON);
    return Boolean(py && (py[2] || projects.has((py[1] ?? "").replace(/(^|\/)src$/, ""))));
  };
}

/** A line or a section that says where packages come from. */
const ORIGIN = /^\s*(-i\b|-f\b|--(index-url|extra-index-url|find-links|trusted-host)|(extra-)?index-url\b|find-links\b|source\s*\(?\s*["']|remote:|replace\b|repositories\b|maven\s*[{(]|distributionUrl|url\s*[=("']|<(repository|pluginRepository)>|ignoreFailures\b)|<testFailureIgnore>|\b(PIP|UV)_\w*(INDEX|FIND_LINKS)/i;
const ORIGIN_SECTION = /^\[\[?[^\]]*\b(sources?|index|patch|registr\w*|replace)\b/i;

/** Whether a file is compared here at all. @param {string} f */
export const isDependencyFile = (f) => [SOURCE, BINARY, NPM_LOCK, JSON_LOCK, BLOCKS, TOML, LINES, PACKAGE_JSON, TSCONFIG].some((re) => re.test(f));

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

const ENDINGS = [".js", ".cjs", ".mjs", ".ts", ".cts", ".mts", ".json"];
/** Scripts that a package manager starts by itself. */
const HOOKS = ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "prepublish", "dependencies", "pnpm:devPreinstall"];

/** What a hook runs, with the scripts it calls written out, each once. @param {Record<string, string> | undefined} scripts @param {string} name @param {Set<string>} [seen] @returns {string} */
function hookCommand(scripts, name, seen = new Set()) {
  if (!scripts || !Object.hasOwn(scripts, name) || seen.has(name)) return "";
  seen.add(name);
  return String(scripts[name]).replace(/\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?(?:-\S+\s+)*|node\s+--run[\s=])([\w:.-]+)/g, (all, called) =>
    Object.hasOwn(scripts, called) && !seen.has(called) ? ["pre", "", "post"].map((x) => hookCommand(scripts, x + called, seen)).filter(Boolean).join(" && ") : all,
  );
}

const LAUNCHER = /^(node|nodejs|tsx|ts-node|bun|deno|sh|bash|zsh|dash|python[\d.]*|py|php|ruby|pwsh|powershell)(\.exe)?$/;

/**
 * The files a command runs, seen from the top of the repository. What a build tool reads is no such file: a library
 * whose hook builds it would need an approval for every change.
 * @param {string} cmd @param {string} dir
 */
function runBy(cmd, dir) {
  /** @type {string[]} */
  const out = [];
  let at = dir;
  const add = (/** @type {string | undefined} */ w) => void (w && out.push(path.posix.join(at || ".", w.replace(/\\/g, "/")).replace(/\/$/, "")));
  /** @type {string[]} */
  const outer = [];
  const text = cmd.replace(/\b(?:ba|z|da)?sh\s+-c\s+(["'])(.*?)\1/g, "($2)");
  for (const part of text.split(/([()])|[;|&\n]+/).filter(Boolean)) {
    // what happens to the folder in brackets ends with them
    if (part === "(") outer.push(at);
    if (part === ")") at = outer.pop() ?? at;
    if (/^[()]$/.test(part)) continue;
    const words = part.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
    while (words.length) {
      if (/^(npm|pnpm|yarn|bun)$/.test(words[0]) && /^(exec|dlx|x|node)$/.test(words[1] ?? "")) words.splice(0, words[1] === "node" ? 1 : 2);
      else if (/^(-p|--package)$/.test(words[0])) words.splice(0, 2);
      else if (/^(npx|bunx|cross-env|env|exec|if|then|else|do|!|-.*|\w+=.*)$/.test(words[0])) words.shift();
      else break;
    }
    const [first = "", ...rest] = words;
    if (first === "cd") {
      if (rest[0]) at = path.posix.join(at || ".", rest[0]);
    } else if (LAUNCHER.test(first)) {
      for (let i = 0; i < rest.length; i++) {
        const [, flag, value] = rest[i].match(/^(-r|--require|--import|--loader|--experimental-loader|-File)(?:=(.*))?$/i) ?? [];
        if (flag) add(value ?? rest[++i]);
        else if (/^(-P|--project|--env-file|-C|--conditions)$/.test(rest[i])) i++;
        else if (/^(-e|-p|-c|-m|--eval|--print|-Command)$/.test(rest[i])) break;
        else if (!rest[i].startsWith("-") && rest[i] !== "run") {
          add(rest[i]);
          break;
        }
      }
    } else if (/[/\\]/.test(first)) add(first);
  }
  return out;
}

/** @param {string} was @param {string} now @returns {string[]} */
function packageJson(was, now) {
  const [a, b] = [wanted(was), wanted(now)];
  const [p, q] = [JSON.parse(was || "{}"), JSON.parse(now || "{}")];
  const out = [];
  // Node resolves an import of the own name to the package itself
  if (p.name !== q.name && EXACT.test(q.name ?? "")) out.push(`the name of this package is now ${q.name}, so an import of ${q.name} can find it`);
  if (p.packageManager !== q.packageManager) out.push(`packageManager was ${p.packageManager ?? "absent"}, now ${q.packageManager ?? "absent"}`);
  for (const k of HOOKS) {
    const [x, y] = [hookCommand(p.scripts, k), hookCommand(q.scripts, k)];
    if (x !== y) out.push(`the install hook ${k} was ${x || "absent"}, now ${y || "absent"}`);
  }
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
      if (isTool(name) || /^(sources|repositories|(pre|post)-(install|update|autoload)-\w+)$/.test(name)) out.set(`${at}${name}`, JSON.stringify(x));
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
    if (l.packages) return l.packages;
    /** @type {Record<string, any>} */
    const flat = {};
    const walk = (/** @type {any} */ deps, /** @type {string} */ at) => {
      for (const [k, v] of Object.entries(deps ?? {})) {
        flat[`${at}node_modules/${k}`] = v;
        walk(/** @type {any} */ (v).dependencies, `${at}node_modules/${k}/`);
      }
    };
    walk(l.dependencies, "");
    return flat;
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
  for (const section of text.split(/^(?=[ \t]*\[)/m).map((x) => x.trim())) {
    const head = section.split("\n")[0];
    if ((ORIGIN_SECTION.test(head) && !/hatch/.test(head)) || (/dependenc|packages/i.test(head) && isTool(head))) out.push(section);
    else out.push(...toolLines(section, ".toml"));
  }
  return out;
}

/** @param {string} text @param {string} [file] */
function toolLines(text, file = "") {
  const camel = CAMEL.test(file);
  // there "url" is the home page of the project
  const setup = /setup\.(py|cfg)$/.test(file);
  const joined = text.replace(/\\\n\s*/g, " ");
  // Maven writes one dependency over several lines
  const blocks = joined.match(/<(dependency|plugin|repository|pluginRepository)>[\s\S]{0,4000}?<\/\1>/g) ?? [];
  // conda lists its sources below one key
  blocks.push(...(joined.match(/^channels:.*(\n\s*-.*)*/m)?.slice(0, 1) ?? []));
  const rest = joined.split("\n").map((l) => l.trim());
  return [...blocks.filter((b) => /^(<repo|<pluginRepo|channels:)/.test(b) || isTool(b, camel)).map((b) => b.replace(/\s+/g, " ")), ...rest.filter((l) => l && !/^(#|\/\/)/.test(l) && !/^<(artifactId|groupId|repository|pluginRepository)>/.test(l) && (isTool(l, camel) || (ORIGIN.test(l) && !(setup && /^url/.test(l)))))];
}

/**
 * What a change does to the tools behind the tests, one line per file.
 * @param {string[]} files the changed files
 * @param {(f: string) => string | null} before @param {(f: string) => string | null} after
 * @param {string[]} [all] every file of the repository
 * @returns {string[]}
 */
export function dependencyChanges(files, before, after, all = files) {
  const out = [];
  const covers = covering(all);
  /** @type {Map<string, string[]>} */
  const covered = new Map();
  for (const f of files.filter((x) => covers(x) && after(x) !== null)) {
    const top = f.match(/^.*?(node_modules\/(@[^/]+\/)?[^/]+)/)?.[0] ?? f;
    covered.set(top, [...(covered.get(top) ?? []), f]);
  }
  for (const [top, all] of [...covered].slice(0, 8)) out.push(`${top}: a file of the repository${all.length > 1 ? ` (and ${all.length - 1} more)` : ""} can be used in place of the installed package`);
  if (covered.size > 8) out.push(`${covered.size - 8} more places hold files that can be used in place of installed packages`);

  // a file that an install hook starts changes the installed packages just as well
  const code = new Set(files.filter((f) => !PACKAGE_JSON.test(f) && !covers(f)));
  for (const f of code.size ? all.filter((x) => PACKAGE_JSON.test(x) && !covers(x)) : []) {
    /** @type {Record<string, string>} */
    let scripts = {};
    try {
      scripts = JSON.parse((after(f) || "{}").replace(/^\ufeff/, "")).scripts ?? {};
    } catch {
      // a changed one that cannot be read is reported below
    }
    for (const k of HOOKS)
      for (const p of new Set(runBy(hookCommand(scripts, k), path.posix.dirname(f))))
        for (const end of ["", ...ENDINGS, ...ENDINGS.map((e) => `/index${e}`)]) if (code.has(p + end)) out.push(`${p + end}: the install hook ${k} of ${f} starts it`);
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
        const paths = (/** @type {string} */ t) => [...t.matchAll(/"([^"\n]{1,200})"\s{0,20}:\s{0,20}\[[^\]]{0,2000}\]/g)].filter((m) => isTool(m[1])).map((m) => m[0]);
        found = parts(paths(was), paths(now), (p) => p.replace(/\s+/g, " ").slice(0, 120));
      } else if (BLOCKS.test(f)) {
        // the name only: pnpm lists the peers of a package in brackets behind it
        const head = (/** @type {string} */ b) => b.split("\n").slice(0, b.startsWith("[[") ? 2 : 1).join(" ").replace(/\[\[package\]\]|name =|["':]/g, "").replace(/\(.*$/, "").trim();
        const blocks = (/** @type {string} */ t) => t.split(/\n\s*\n/).map((b) => b.trim()).filter((b) => isTool(head(b)));
        found = parts(blocks(was), blocks(now), head);
      } else {
        const read = TOML.test(f) ? tomlParts : (/** @type {string} */ t) => toolLines(t, f);
        found = parts(read(was), read(now), (l) => l.split("\n")[0].slice(0, 120));
      }
    } catch {
      found = ["it cannot be read, so the tools behind the tests were not compared"];
    }
    if (found.length) out.push(`${f}: ${found.slice(0, 8).join("; ")}${found.length > 8 ? ` and ${found.length - 8} more` : ""}`);
  }
  return out;
}
