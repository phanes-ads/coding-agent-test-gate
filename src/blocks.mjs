// @ts-check
// Which test a line belongs to, and which functions of a test suite are assertions of its own (`checkTotal(cart, 4)`).
import { closing } from "./cases.mjs";

const JS_TEST = /^\s*(?:await\s+)?(?:test|it|describe|suite|context|specify)(?:\.\w+)*\s*\(\s*(["'`])(.*?)\1/;
const JS_EACH = /^\s*(?:(?:test|it|describe)(?:\.\w+)*\.each\b.*|[\])`].*\(\s*["'`].*)/;
const FUNCTION = /^\s*(?:(?:export|default|async|static|pub)\s+)*(?:function\s*\*?\s*([\w$]+)|(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)|(?:def|class)\s+(\w+)|func\s+(?:\([^)]*\)\s*)?(\w+)|fn\s+(\w+))/;

/** @param {string} line */
function blockName(line) {
  const t = JS_TEST.exec(line);
  if (t) return t[2];
  const f = FUNCTION.exec(line);
  if (f) return f.slice(1).find(Boolean) ?? "";
  return JS_EACH.test(line) ? line.trim() : "";
}

/**
 * The block each line stands in, as "group > test"; "" is the file itself. Indentation decides, as in a formatted file.
 * @param {string[]} lines source without comments
 * @returns {string[]}
 */
export function blocksOf(lines) {
  /** @type {{indent: number, name: string}[]} */
  const stack = [];
  const path = (/** @type {string[]} */ ...more) => [...stack.map((b) => b.name), ...more].join(" > ");
  /** @type {string[]} */
  const out = [];
  let decorators = 0;
  let autouse = false;
  for (const line of lines) {
    if (!line.trim()) {
      out.push(path());
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const name = blockName(line);
    // a closing bracket still belongs to what it closes: `):` ends a list of parameters, not the function
    if (name || !/^\s*[)\]}]/.test(line)) while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (/^\s*@\w/.test(line)) {
      decorators++;
      autouse ||= /\bautouse\s*=\s*True/.test(line);
      out.push(path());
      continue;
    }
    if (name) {
      // a decorator belongs to what it decorates
      for (let i = 1; i <= decorators; i++) out[out.length - i] = path(...(autouse ? [] : [name]));
      // a fixture that runs for every test is part of all of them
      if (!autouse) stack.push({ indent, name });
    }
    decorators = 0;
    autouse = false;
    out.push(path());
  }
  return out;
}

/** @param {string} code @param {number} at index of the line that defines a function */
function bodyOf(code, at) {
  const eol = code.indexOf("\n", at);
  const head = code.slice(at, eol < 0 ? undefined : eol);
  const params = code.indexOf("(", at);
  const end = params < 0 ? -1 : closing(code, params);
  if (/^\s*(?:async\s+)?def\b/.test(head)) {
    const indent = head.length - head.trimStart().length;
    const from = end < 0 ? at + head.length : end;
    // to the next line that is not indented deeper than the definition
    const next = new RegExp(`\\n[ \\t]{0,${indent}}(?=[^ \\t\\r\\n])`, "g");
    next.lastIndex = from;
    return code.slice(from, next.exec(code)?.index);
  }
  const arrow = head.indexOf("=>");
  const from = arrow >= 0 && !/\bfunction\b/.test(head) ? at + arrow + 2 : end + 1;
  const open = code.indexOf("{", from);
  if (arrow >= 0 && code.slice(from, open < 0 ? undefined : open).trim()) return head.slice(arrow + 2);
  const close = open < 0 ? -1 : closing(code, open);
  return close < 0 ? "" : code.slice(open, close);
}

/**
 * Does this function compare something with one of its arguments and throw? `if (sum(a, b) !== want) throw ...` is an
 * assertion written by hand; `if (res.status !== 200) throw ...` or a check of the argument itself is preparation.
 * @param {string} code @param {number} at @param {string} body
 */
function throwsOnMismatch(code, at, body) {
  if (!/\b(throw|raise)\b/.test(body)) return false;
  const open = code.indexOf("(", at);
  const end = open < 0 ? -1 : closing(code, open);
  if (end < 0) return false;
  const names = code.slice(open + 1, end).split(",").map((p) => /^\s*(?:\.\.\.)?([\w$]+)/.exec(p)?.[1]).filter((n) => n && n !== "self");
  if (!names.length) return false;
  const arg = `(?:${names.map((n) => /** @type {string} */ (n).replace(/\$/g, "\\$")).join("|")})(?![\\w$])`;
  const operator = "(?:[!=]==?|\\bis not\\b)";
  const fixed = "(?:null|undefined|None|true|false|[\"'`\\d])";
  const compares = [`[\\w$)\\]]\\s*${operator}\\s*${arg}`, `(?<!typeof\\s)(?<![\\w$.])${arg}\\s*${operator}(?![=\\s]*${fixed})`, `(?:isDeepStrictEqual|isEqual|deepEqual|equals?)\\([^\\n]*(?<![\\w$.])${arg}`];
  return new RegExp(`\\bif\\b[^\\n]*(?:${compares.join("|")})[^]{0,200}?\\b(?:throw|raise)\\b`).test(body);
}

/**
 * The functions one source file defines, and which of them assert something.
 * @param {string} code source without comments @param {RegExp} assertion
 * @returns {{defined: Set<string>, asserting: Set<string>}}
 */
export function functionsOf(code, assertion) {
  const defined = new Set();
  const asserting = new Set();
  let at = 0;
  for (const line of code.split("\n")) {
    const name = /^\s*class\b/.test(line) ? "" : FUNCTION.exec(line)?.slice(1).find(Boolean);
    if (name) {
      defined.add(name);
      const body = /^(test|Test)/.test(name) ? "" : bodyOf(code, at);
      if (assertion.test(body) || throwsOnMismatch(code, at, body)) asserting.add(name);
    }
    at += line.length + 1;
  }
  return { defined, asserting };
}

/**
 * Finds a call that stands on its own. `const x = helper(4)` uses a value; it claims nothing by itself.
 * @param {Iterable<string>} names @returns {RegExp | null}
 */
export function callOf(names) {
  const list = [...names].map((n) => n.replace(/\$/g, "\\$"));
  return list.length ? new RegExp(`(?:^|[;{]|=>)\\s*(?:(?:await|with|defer)\\s+)?(?:[\\w$]+\\.)*(?:${list.join("|")})\\s*\\(`) : null;
}
