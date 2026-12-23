// @ts-check
// Expected values that stand outside an assertion: the rows of a table-driven test and `expected = ...` variables.
// `assert clamp(value) == expected` stays the same while the row behind it changes from 1 to -1.

const OPEN = "([{";
const CLOSE = ")]}";

/** Index just after the string that starts at i. @param {string} t @param {number} i */
function skipString(t, i) {
  const q = t[i];
  if (q !== "`" && t.startsWith(q.repeat(3), i)) {
    const end = t.indexOf(q.repeat(3), i + 3);
    return end < 0 ? t.length : end + 3;
  }
  for (let j = i + 1; j < t.length; j++) {
    if (t[j] === "\\") j++;
    else if (t[j] === q || (t[j] === "\n" && q !== "`")) return j + 1;
  }
  return t.length;
}

/** The text whose brackets were matched last. @type {{text: string, pairs: Map<number, number>}} */
let matched = { text: "", pairs: new Map() };

/**
 * Every bracket of a text with the one that closes it (-1: none), found in one pass. A bracket inside a regex often has no
 * partner; searching for it from each of them again took minutes in a large file.
 * @param {string} t
 */
function pairsOf(t) {
  if (matched.text === t) return matched.pairs;
  /** @type {Map<number, number>} */
  const pairs = new Map();
  /** @type {number[]} */
  const open = [];
  for (let j = 0; j < t.length; j++) {
    const c = t[j];
    if (c === '"' || c === "'" || c === "`") j = skipString(t, j) - 1;
    else if (OPEN.includes(c)) {
      pairs.set(j, -1);
      open.push(j);
    } else if (CLOSE.includes(c)) {
      const from = open.pop();
      if (from !== undefined) pairs.set(from, j);
    }
  }
  matched = { text: t, pairs };
  return pairs;
}

/** Index of the bracket that closes the one at i, or -1. @param {string} t @param {number} i */
export function closing(t, i) {
  let end = t.length;
  if (t.length > 20000) {
    const known = pairsOf(t).get(i);
    if (known !== undefined) return known;
    // a quote inside a regex can hide a part of the file from the single pass: look from here, but not forever
    end = Math.min(end, i + 20000);
  }
  let depth = 0;
  for (let j = i; j < end; j++) {
    const c = t[j];
    if (c === '"' || c === "'" || c === "`") j = skipString(t, j) - 1;
    else if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c) && --depth === 0) return j;
  }
  return -1;
}

/** Splits at the commas of the outermost level. @param {string} t */
function elements(t) {
  const out = [];
  let from = 0;
  for (let j = 0; j < t.length; j++) {
    const c = t[j];
    if (c === '"' || c === "'" || c === "`") j = skipString(t, j) - 1;
    else if (OPEN.includes(c)) {
      const end = closing(t, j);
      if (end < 0) break;
      j = end;
    } else if (c === ",") {
      out.push(t.slice(from, j));
      from = j + 1;
    }
  }
  out.push(t.slice(from));
  return out.map((e) => e.trim()).filter(Boolean);
}

/** One spelling for the same code, whatever the line breaks and trailing commas. @param {string} s */
const flat = (s) => s.replace(/\s+/g, " ").replace(/\s*([(),;:{}[\]])\s*/g, "$1").replace(/,([)\]}])/g, "$1").trim().slice(0, 400);

const VALUE = /["'`\d]|\b(true|false|null|none|nil|undefined)\b/i;
const TABLE_CALL = /\bparametrize\s*\(|\bparameterized(?:\.expand)?\s*\(|\.(?:each|for)\s*(?=[(`])/g;
const LOOP = /([\])\w])\s*\.forEach\s*\(/g;
const ROW = /#\[(?:test_)?case\b|@(?:CsvSource|ValueSource|MethodSource)\s*\(|\[(?:InlineData|TestCase|DataRow)\s*\(|^[ \t]*pytest\.param\s*\(/gm;
const GO_TABLE = /:?=\s*(?:\[\]|map\[\w+\])(?:struct\s*(?=\{)|\w+\s*(?=\{))/g;
const EXPECTED = /^[ \t]*(?:(?:const|let|var|final|auto|static)\s+)?(?:[\w<>[\]]+\s+)?(?:\w*_)?(?:expected|want(?:ed)?|golden)\w*(?:\s*:\s*[\w<>[\], |]+)?\s*:?=(?![=>])\s*/gim;

/** The value that starts at i: to the end of its line, or as far as its brackets reach. @param {string} t @param {number} i */
function valueAt(t, i) {
  for (let j = i; j < t.length; j++) {
    const c = t[j];
    if (c === "\n" || c === ";") return t.slice(i, j);
    if (c === '"' || c === "'" || c === "`") j = skipString(t, j) - 1;
    else if (OPEN.includes(c)) {
      const end = closing(t, j);
      if (end < 0) return t.slice(i, j);
      j = end;
    } else if (CLOSE.includes(c)) return t.slice(i, j);
  }
  return t.slice(i);
}

/**
 * The rows and expected values of a test file.
 * @param {string} text source without comments
 * @returns {Record<string, number>} normalised row -> how many times it occurs
 */
export function readCases(text) {
  /** @type {Record<string, number>} */
  const cases = {};
  const add = (/** @type {string} */ s) => {
    const key = flat(s);
    if (VALUE.test(key)) cases[key] = (Object.hasOwn(cases, key) ? cases[key] : 0) + 1;
  };
  const seen = new Set();
  // a table: the list itself, or the name of one that is defined in this file
  const table = (/** @type {string} */ value) => {
    const v = value.trim();
    if (/^[[({]/.test(v) && closing(v, 0) > 0) elements(v.slice(1, closing(v, 0))).forEach(add);
    else if (/^\w+$/.test(v) && !seen.has(v)) {
      seen.add(v);
      const def = new RegExp(`^[ \\t]*(?:(?:export|const|let|var|static|final)\\s+)*${v}(?:\\s*:[^=\\n]+)?\\s*=\\s*`, "m").exec(text);
      if (def) {
        const d = valueAt(text, def.index + def[0].length).trim();
        if (/^[[({]/.test(d)) table(d);
      }
    }
  };

  for (const m of text.matchAll(TABLE_CALL)) {
    const at = m.index + m[0].length;
    if (m[0].startsWith(".")) {
      if (text[at] === "`") text.slice(at + 1, skipString(text, at) - 1).split("\n").slice(1).forEach(add);
      else {
        const end = closing(text, at);
        if (end > 0) table(elements(text.slice(at + 1, end))[0] ?? "");
      }
      continue;
    }
    const end = closing(text, at - 1);
    if (end < 0) continue;
    const args = elements(text.slice(at, end)).map((a) => a.replace(/^(argvalues|input)\s*=\s*/, ""));
    table((m[0].startsWith("parametrize") ? args[1] : args[0]) ?? "");
  }
  for (const m of text.matchAll(LOOP)) {
    const at = m.index;
    if (m[1] === "]") {
      // back to the bracket that opens this list
      let depth = 0;
      for (let j = at; j >= 0 && at - j < 20000; j--) {
        if (text[j] === "]") depth++;
        else if (text[j] === "[" && --depth === 0) {
          if (closing(text, j) === at) table(text.slice(j, at + 1));
          break;
        }
      }
    } else if (m[1] !== ")") {
      const name = /(^|[^.\w])(\w+)$/.exec(text.slice(Math.max(0, at - 80), at + 1));
      if (name) table(name[2]);
    }
  }
  for (const m of text.matchAll(ROW)) {
    const at = text.indexOf("(", m.index);
    const end = at < 0 ? -1 : closing(text, at);
    if (end > 0) add(text.slice(m.index, end + 1));
  }
  for (const m of text.matchAll(GO_TABLE)) {
    let at = m.index + m[0].length;
    // []struct{ fields }{ rows }
    if (/struct\s*$/.test(m[0])) at = text.indexOf("{", closing(text, at) + 1);
    const end = at > 0 ? closing(text, at) : -1;
    if (end > 0) table(text.slice(at, end + 1));
  }
  for (const m of text.matchAll(EXPECTED)) add(m[0] + valueAt(text, m.index + m[0].length));
  return cases;
}
