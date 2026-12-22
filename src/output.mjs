// @ts-check
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

/** Environment variable names whose VALUE is treated as a secret when it shows up in a check's output. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_KEY|(^|_)KEY$)/i;

/** Well-known secret shapes. Each match is replaced as a whole (the first capture group, when there is one, is kept). */
const SHAPES = [
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI / Anthropic style keys
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google API key
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /(?<=:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/g, // user:PASSWORD@host in a URL
  /(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?<=\bauthorization\s*[:=]\s*(?:basic\s+)?["']?)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?<=\b(?:api[_-]?key|token|secret|passw(?:or)?d)["']?\s*[:=]\s*["']?)[^\s"',;&]{8,}/gi,
];

/**
 * The variables in the project's `.env*` files: a check that loads them itself can print a secret this process never had.
 * @param {string} root
 * @returns {Record<string, string>}
 */
export function readEnvFiles(root) {
  /** @type {Record<string, string>} */
  const out = {};
  try {
    for (const f of fs.readdirSync(root)) {
      if (!/^\.env(\.|$)/.test(f) || /example|sample|template/i.test(f)) continue;
      for (const l of fs.readFileSync(path.join(root, f), "utf8").split(/\r?\n/)) {
        const m = l.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(.*?))\s*(?:\s#.*)?$/);
        // two files can give one name two values: keep both
        if (m) out[Object.hasOwn(out, m[1]) ? `${f}:${m[1]}` : m[1]] = m[2] ?? m[3] ?? m[4];
      }
    }
  } catch {
    // unreadable: nothing more to hide
  }
  return out;
}

/** Longest secret that is guaranteed to be seen whole when an endless line has to be cut. */
const OVERLAP = 16 * 1024;

/**
 * Hides secrets in text that is about to be written to a log or returned to an agent: the values of environment
 * variables that are named like secrets, and well-known token shapes. It is a safety net, not a guarantee.
 */
export class Redactor {
  /** @param {NodeJS.ProcessEnv} env @param {string[]} [patterns] extra regexes from the config */
  constructor(env = process.env, patterns = []) {
    this.shapes = [...SHAPES, ...patterns.map((p) => new RegExp(p, "g"))];
    /** @type {{value: string, name: string}[]} */
    this.values = [];
    for (const [name, value] of Object.entries(env)) {
      if (SECRET_NAME.test(name) && typeof value === "string" && value.length >= 8 && !/^(true|false|null|undefined)$/i.test(value)) {
        // the value itself, line by line when it has several, and the forms it takes in a header, a URL or JSON
        const forms = [...value.split(/\r?\n/), encodeURIComponent(value), Buffer.from(value).toString("base64"), JSON.stringify(value).slice(1, -1)];
        for (const v of new Set(forms)) if (v.length >= 8) this.values.push({ value: v, name });
      }
    }
    // longest first, so a value that contains another one is replaced whole
    this.values.sort((a, b) => b.value.length - a.value.length);
    this.inKey = false;
  }

  /** One line (no line break inside). @param {string} line */
  line(line) {
    if (this.inKey) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) this.inKey = false;
      return "[REDACTED:private-key]";
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line)) {
      this.inKey = !/-----END [A-Z ]*PRIVATE KEY-----/.test(line);
      return "[REDACTED:private-key]";
    }
    let out = line;
    for (const { value, name } of this.values) if (out.includes(value)) out = out.split(value).join(`[REDACTED:${name}]`);
    for (const re of this.shapes) out = out.replace(re, "[REDACTED]");
    return out;
  }

  /**
   * Where an endless line can be cut without cutting through a secret: at `at`, or earlier.
   * @param {string} text @param {number} at
   */
  safeCut(text, at) {
    let cut = at;
    for (let moved = true; moved && cut > 0; ) {
      moved = false;
      /** @param {number} start @param {number} end */
      const avoid = (start, end) => {
        // 64 characters of context stay with the match: some shapes only count after "Bearer " or "token="
        const from = Math.max(0, start - 64);
        if (from < cut && cut < end) {
          cut = from;
          moved = true;
        }
      };
      const base = Math.max(0, cut - OVERLAP);
      const near = text.slice(base, cut + OVERLAP);
      for (const { value } of this.values) for (let i = near.indexOf(value); i >= 0; i = near.indexOf(value, i + 1)) avoid(base + i, base + i + value.length);
      for (const re of this.shapes) for (const m of near.matchAll(re)) avoid(base + m.index, base + m.index + m[0].length);
    }
    // text that is one match from end to end is kept whole rather than split
    return cut;
  }
}

/**
 * Collects the output of a running check: every line goes (redacted) to the log, and a bounded copy is kept in memory
 * for the analysis. When the output is larger than `limitBytes`, the beginning and the end are kept and the middle is
 * dropped from memory (it is still in the log); `omittedBytes` says how much.
 */
export class Capture {
  /**
   * @param {{write: (s: string) => any}} log
   * @param {{limitBytes: number, redact: boolean, env?: NodeJS.ProcessEnv, patterns?: string[]}} opts
   */
  constructor(log, { limitBytes, redact, env, patterns }) {
    this.log = log;
    this.redactor = redact ? new Redactor(env, patterns) : null;
    this.decoder = new StringDecoder("utf8");
    this.pending = "";
    this.logBytes = 0;
    this.headLimit = Math.floor(limitBytes / 8);
    this.tailLimit = limitBytes - this.headLimit;
    /** @type {string[]} */ this.head = [];
    this.headBytes = 0;
    /** @type {string[]} */ this.tail = [];
    this.tailBytes = 0;
    this.omittedBytes = 0;
  }

  /** @param {string} s */
  _emit(s) {
    if (!s) return;
    const bytes = Buffer.byteLength(s);
    this.logBytes += bytes;
    this.log.write(s);
    if (this.headBytes < this.headLimit) {
      this.head.push(s);
      this.headBytes += bytes;
      return;
    }
    this.tail.push(s);
    this.tailBytes += bytes;
    while (this.tailBytes > this.tailLimit && this.tail.length > 1) {
      const dropped = /** @type {string} */ (this.tail.shift());
      const n = Buffer.byteLength(dropped);
      this.tailBytes -= n;
      this.omittedBytes += n;
    }
  }

  /** @param {string} complete text that ends at a line break (or the very end) */
  _flush(complete) {
    if (!this.redactor) return this._emit(complete);
    const parts = complete.split("\n");
    const last = parts.pop();
    const out = parts.map((l) => this._redactLine(l) + "\n");
    if (last) out.push(this._redactLine(last));
    this._emit(out.join(""));
  }

  /** @param {string} l */
  _redactLine(l) {
    const cr = l.endsWith("\r");
    const r = /** @type {Redactor} */ (this.redactor).line(cr ? l.slice(0, -1) : l);
    return cr ? r + "\r" : r;
  }

  /** @param {Buffer|string} chunk */
  write(chunk) {
    this.pending += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const cut = this.pending.lastIndexOf("\n");
    if (cut >= 0) {
      this._flush(this.pending.slice(0, cut + 1));
      this.pending = this.pending.slice(cut + 1);
    }
    // a single endless line must not grow without bound
    if (this.pending.length > 1024 * 1024) {
      const cut = (this.redactor ? this.redactor.safeCut(this.pending, this.pending.length - OVERLAP) : 0) || this.pending.length;
      this._flush(this.pending.slice(0, cut));
      this.pending = this.pending.slice(cut);
    }
  }

  end() {
    this.pending += this.decoder.end();
    if (this.pending) this._flush(this.pending);
    this.pending = "";
  }

  /** The text for the analysis: head, a marker when the middle was dropped, tail. */
  text() {
    const marker = this.omittedBytes ? `\n[agent-verify] ${this.omittedBytes} bytes of output were dropped here (the full output is in the log)\n` : "";
    return this.head.join("") + marker + this.tail.join("");
  }
}
