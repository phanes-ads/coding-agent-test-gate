// @ts-check

/** Inside quotes a ">" or "|" does nothing for the shell, but awk acts on it: they stay recognisable. */
export const QUOTED_WRITE = "\u0001";
/** Marks what a command substitution was about, so that `rm $(ls logs)` still reads as a command on the logs. */
const CARRY = "\u0003";

/** @param {string} text what stands between quotes: nothing in it separates commands or redirects */
const inert = (text) => text.replace(/[>|]/g, QUOTED_WRITE).replace(/[;&<\r\n]/g, " ");

/**
 * Splits a command line into the single commands it runs, with quotes and escapes removed. Commands inside `$( )`,
 * backticks and parentheses are returned on their own; the text of a here-document only when something can run it.
 * It is a reader for the guard's string check, not a shell.
 * @param {string} s @param {boolean} powershell @param {(command: string) => string | undefined} mention what a command says about the watched files
 * @returns {string[]}
 */
export function commandsIn(s, powershell, mention) {
  /** @type {string[]} */
  const out = [];
  const escape = powershell ? "`" : "\\";
  /** @param {number} from @param {string} close @returns {{at: number, about: string}} */
  const read = (from, close) => {
    let cur = "";
    let about = "";
    /** @type {{word: string, quoted: boolean}[]} */
    let docs = [];
    const flush = () => {
      const alone = new RegExp(`^\\s*${CARRY}[^${CARRY}]*${CARRY}\\s*$`).test(cur);
      const text = cur.replaceAll(CARRY, "").replace(/\^/g, "");
      if (text.trim() && !alone) out.push(text);
      about ||= mention(text) ?? "";
      cur = "";
    };
    /** @param {number} at @param {string} end */
    const nested = (at, end) => {
      const r = read(at, end);
      cur += r.about ? CARRY + r.about + CARRY : " ";
      return r.at;
    };
    let i = from;
    while (i < s.length) {
      const c = s[i];
      if (c === close) break;
      if (c === escape && i + 1 < s.length) {
        const next = s[i + 1];
        if (next === "\n" || next === "\r") {
          cur += " ";
          i += s.startsWith("\r\n", i + 1) ? 3 : 2;
        } else {
          // a backslash before a letter is a Windows path more often than an escape
          cur += powershell || !/[\w.*-]/.test(next) ? inert(next) : c + next;
          i += 2;
        }
      } else if (powershell && /^@['"]\r?\n/.test(s.slice(i, i + 4))) {
        const end = s.indexOf(`\n${s[i + 1]}@`, i);
        cur += inert(s.slice(i + 2, end < 0 ? s.length : end));
        i = end < 0 ? s.length : end + 3;
      } else if (c === "'") {
        const end = s.indexOf("'", i + 1);
        if (end > 0) cur += inert(s.slice(i + 1, end));
        i = end < 0 ? i + 1 : end + 1;
      } else if (c === '"') {
        if (s.indexOf('"', i + 1) < 0) {
          i++;
          continue;
        }
        i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === escape && i + 1 < s.length) {
            cur += /["$`\\]/.test(s[i + 1]) ? s[i + 1] : inert(s.slice(i, i + 2));
            i += 2;
          } else if (s.startsWith("$(", i)) i = nested(i + 2, ")");
          else if (s[i] === "`" && !powershell) i = nested(i + 1, "`");
          else cur += inert(s[i++]);
        }
        i++;
      } else if (s.startsWith("$(", i) || c === "(") i = nested(i + (c === "$" ? 2 : 1), ")");
      else if (c === "`") i = nested(i + 1, "`");
      else if (!powershell && s.startsWith("<<", i) && s[i + 2] !== "<" && s[i - 1] !== "<") {
        const m = s.slice(i).match(/^<<-?[ \t]*(['"\\]?)([\w.-]+)['"]?/);
        if (m) docs.push({ word: m[2], quoted: m[1] !== "" });
        i += m ? m[0].length : 2;
      } else if (c === "\n" && docs.length) {
        // cat prints the text and git commit stores it; anything else (a shell, node, a redirect) may act on it
        const data = /^\s*(cat|git\s+commit\b[^>|]*)\s*$/.test(cur);
        flush();
        i++;
        for (const { word, quoted } of docs) {
          const end = s.slice(i).match(new RegExp(`^[ \\t]*${word.replace(/[.-]/g, "\\$&")}[ \\t]*\\r?$`, "m"));
          const body = s.slice(i, end ? i + /** @type {number} */ (end.index) : s.length);
          if (!data) out.push(...commandsIn(body, powershell, mention));
          else if (!quoted) for (const m of body.matchAll(/\$\([^)]*\)|`[^`]*`/g)) out.push(...commandsIn(m[0], powershell, mention));
          i += body.length + (end ? end[0].length : 0);
        }
        docs = [];
      } else if (c === ";" || c === "\n") {
        flush();
        i++;
      } else if (c === "&" && s[i + 1] !== ">" && s[i - 1] !== ">" && s[i - 1] !== "|") {
        flush();
        i += s[i + 1] === "&" ? 2 : 1;
      } else if (c === "|" && s[i + 1] === "|") {
        flush();
        i += 2;
      } else {
        cur += c;
        i++;
      }
    }
    flush();
    return { at: i + 1, about };
  };
  for (let at = 0; at < s.length; ) at = read(at, "").at;
  return out;
}
