// @ts-check

/** Where GitHub looks for the file, in this order; the first one wins. */
const PLACES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/** A pattern of CODEOWNERS as a regular expression, or null for what GitHub does not support. @param {string} p */
function toRegex(p) {
  if (/^!|^\\#|\[/.test(p)) return null;
  const folder = p.endsWith("/");
  const body = p.replace(/^\/|\/$/g, "");
  const anchored = p.startsWith("/") || body.includes("/");
  let re = "";
  for (let i = 0; i < body.length; i++) {
    if (body.startsWith("**/", i)) (re += "(?:.*/)?"), (i += 2);
    else if (body.startsWith("**", i)) (re += ".*"), i++;
    else if (body[i] === "*") re += "[^/]*";
    else if (body[i] === "?") re += "[^/]";
    else re += body[i].replace(/[.+^${}()|\\]/g, "\\$&");
  }
  // "docs/*" means the files directly in docs; "docs" and "docs/" mean everything below it
  const below = folder ? "/.*" : anchored && /\*[^/]*$/.test(body) ? "" : "(?:/.*)?";
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${re}${below}$`);
}

/** The owners of a file: the last matching line decides, also when it names nobody. @param {string} content @param {string} file */
export function ownersOf(content, file) {
  /** @type {string[]} */
  let owners = [];
  for (const raw of content.split(/\r?\n/)) {
    const [pattern, ...who] = raw.replace(/(^|\s)#.*$/, "").trim().split(/\s+/);
    if (pattern && toRegex(pattern)?.test(file)) owners = who;
  }
  return owners;
}

/**
 * Whether a pull request could change its own judge without the review of a person who may approve.
 * @param {string[]} files  the files of the base @param {(file: string) => string | null} read @param {string} config
 * @param {string[]} [people]  who may approve; without the list any owner is good
 * @returns {{problem?: string, unsure?: string}}
 */
export function judgeOwners(files, read, config, people) {
  const place = PLACES.find((p) => files.includes(p));
  const content = place && read(place);
  if (!place || !content) return { problem: "the base has no CODEOWNERS file: a pull request can change the workflow and the gate's config without a special review" };
  if (Buffer.byteLength(content) > 3 * 1024 * 1024) return { problem: "CODEOWNERS is larger than 3 MB, GitHub does not load it" };
  // a workflow that does not exist yet could report the same check; a CODEOWNERS in an earlier place would replace this one
  const judged = [".github/workflows/any-new-file.yml", ".github/workflows/any-new-file.yaml", ...files.filter((f) => f.startsWith(".github/workflows/")), config, ...PLACES.slice(0, PLACES.indexOf(place) + 1)];
  const free = judged.filter((f) => !ownersOf(content, f).length);
  if (free.length) return { problem: `no owner in ${place} for: ${free.slice(0, 6).join(", ")}` };
  if (!people) return {};
  // one owner is enough to approve, so each of them has to be a person who may
  const good = new Set(people.map((p) => `@${p.toLowerCase()}`));
  const others = [...new Set(judged.flatMap((f) => ownersOf(content, f)))].filter((o) => !good.has(o.toLowerCase()));
  const persons = others.filter((o) => /^@[^/]+$/.test(o));
  if (persons.length) return { problem: `${persons.join(", ")} may approve changes of the judge, but is not in approval.people` };
  return others.length ? { unsure: `a job cannot read who stands behind ${others.join(", ")}` } : {};
}
