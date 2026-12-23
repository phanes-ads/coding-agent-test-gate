// @ts-check
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

/** Environment variable names whose VALUE is treated as a secret when it shows up in a check's output. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_KEY|PASSPHRASE|WEBHOOK(?!_?(PATH|ROUTE|PORT))|CONNECTION_?STRING|(^|_)(KEY|PASS|PAT|DSN|SALT|JWT|COOKIE)$|_PWD$)/i;

/** Variables whose value looks random and is no secret: a commit, a run, a machine. */
const PUBLIC_NAME = /(SHA|COMMIT|REF|REVISION|DIGEST|CHECKSUM|INTEGRITY|VERSION|(^|_|[a-z])ID|UUID|GUID|MODEL|IMAGE|URL|HOST|HOSTNAME|DOMAIN)$|^npm_package_/i;

/**
 * Whether a string looks generated: a long piece without separators in which letters and digits keep changing places.
 * Words, versions, dates, paths and addresses do not look like that.
 * @param {string} v @param {boolean} [strict]  for text nobody vouches for: mixed case as well, and no plain hex
 */
function looksRandom(v, strict = false) {
  if (v.length < 16 || /[\s\\]|:\/\/|^[~/.]|^[A-Za-z]:/.test(v)) return false;
  const piece = v.split(/[^A-Za-z0-9]+/).sort((a, b) => b.length - a.length)[0] ?? "";
  if (piece.length < (strict ? 16 : 12)) return false;
  const turns = (piece.match(/[A-Za-z](?=\d)|\d(?=[A-Za-z])/g) ?? []).length;
  const mixed = /[a-z]/.test(piece) && /[A-Z]/.test(piece) && /\d/.test(piece);
  return strict ? mixed && turns >= 4 : turns >= 3 || (mixed && turns >= 2);
}
/** What "strict" looks at: anything that could be a key. */
const CANDIDATE = /[A-Za-z0-9_+=-]{20,}/g;

/** Well-known secret shapes. Each match is replaced as a whole (the first capture group, when there is one, is kept). */
const SHAPES = [
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI / Anthropic style keys
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bA[KS]IA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google API key
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g,
  /\bdo[opr]_v1_[a-f0-9]{40,}/g, // DigitalOcean
  /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}/g, // Shopify
  /\bpypi-[A-Za-z0-9_-]{40,}/g,
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g, // Google OAuth client
  /\bya29\.[A-Za-z0-9_-]{20,}/g, // Google access token
  /\b\d{8,10}:AA[A-Za-z0-9_-]{33}/g, // Telegram bot
  /\bsbp_[a-f0-9]{40}/g, // Supabase
  /\bntn_[A-Za-z0-9]{40,}/g, // Notion
  /\blin_api_[A-Za-z0-9]{32,}/g, // Linear
  /\bdapi[a-f0-9]{32}/g, // Databricks
  /\bAGE-SECRET-KEY-1[A-Z0-9]{50,}/g,
  /(?<=\bAccountKey=)[A-Za-z0-9+/=]{40,}/g, // Azure storage
  /\beyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWT
  /(?<=:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/g, // user:PASSWORD@host in a URL
  /(?<=\bBearer\s{1,8})[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?<=\bauthorization\s{0,8}[:=]\s{0,8}(?:basic\s{1,8})?["']?)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(?<=\b(?:api[_-]?key|token|secret|passw(?:or)?d)["']?\s{0,8}[:=]\s{0,8}["']?)[^\s"',;&]{8,}/gi,
];

/** A session is a secret although its name ends like a public one. */
const NOT_PUBLIC = /SESSION_?ID$/i;
const ENV_FILE = /^(\.env(\..*)?|\.envrc|\.dev\.vars(\..*)?)$/;

/**
 * The variables in the `.env*` files of the project, and of the folders above it up to the top of the repository: a check
 * that loads them itself can print a secret this process never had. The token in `.npmrc` counts as well.
 * @param {string} root
 * @returns {Record<string, string>}
 */
export function readEnvFiles(root) {
  /** @type {Record<string, string>} */
  const out = {};
  // two files can give one name two values: keep both
  const add = (/** @type {string} */ from, /** @type {string} */ name, /** @type {string} */ value) => {
    let key = name;
    for (let n = 1; Object.hasOwn(out, key) && out[key] !== value; n++) key = `${from}:${n}:${name}`;
    out[key] = value;
  };
  const folders = [path.resolve(root)];
  while (!fs.existsSync(path.join(folders[0], ".git")) && path.dirname(folders[0]) !== folders[0]) folders.unshift(path.dirname(folders[0]));
  // no repository around it: only the folder itself
  const used = fs.existsSync(path.join(folders[0], ".git")) ? folders.reverse() : [path.resolve(root)];
  for (const [i, dir] of used.entries()) {
    /** @type {string[]} */
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      // unreadable: nothing more to hide here
    }
    for (const f of names) {
      const npm = f === ".npmrc";
      if ((!npm && !ENV_FILE.test(f)) || /example|sample|template/i.test(f)) continue;
      let text = "";
      try {
        text = fs.readFileSync(path.join(dir, f), "utf8");
      } catch {
        continue; // ".env" can be a folder: a virtual environment of Python
      }
      const from = i ? path.join(dir, f) : f;
      for (const l of text.split(/\r?\n/)) {
        if (npm) {
          const t = l.match(/(?:^\s*|:)(_authToken|_auth|_password)\s*=\s*"?([^"\s]+)/);
          if (t && !t[2].startsWith("${")) add(from, "NPM_TOKEN", t[2]);
          continue;
        }
        const m = l.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(.*?))\s*(?:\s#.*)?$/);
        if (m) add(from, m[1], m[2] ?? m[3] ?? m[4]);
      }
    }
  }
  return out;
}

/**
 * Every value a check could print: the environment, and what the files say when they say something else.
 * @param {string} root @param {NodeJS.ProcessEnv} env @returns {NodeJS.ProcessEnv}
 */
export function knownValues(root, env) {
  const out = { ...env };
  for (const [name, value] of Object.entries(readEnvFiles(root))) out[Object.hasOwn(env, name) && env[name] !== value ? `file:${name}` : name] = value;
  return out;
}

/** Longest secret that is guaranteed to be seen whole when an endless line has to be cut. */
const OVERLAP = 16 * 1024;

/**
 * Hides secrets in text that is about to be written to a log or returned to an agent: the values of environment
 * variables that are named like secrets or look random, and well-known token shapes. `strict` also hides every
 * random-looking string that nobody knows. It is a safety net, not a guarantee.
 */
export class Redactor {
  /** @param {NodeJS.ProcessEnv} env @param {string[]} [patterns] extra regexes from the config @param {boolean} [strict] */
  constructor(env = process.env, patterns = [], strict = false) {
    this.strict = strict;
    this.shapes = [...SHAPES, ...patterns.map((p) => new RegExp(p, "g"))];
    /** @type {{value: string, name: string}[]} */
    this.values = [];
    /** @type {[string, string][]} */
    const pairs = [];
    for (const [name, value] of Object.entries(env)) {
      if (typeof value !== "string") continue;
      // a name that was read from a second file is written "file:NAME"
      const short = name.slice(name.lastIndexOf(":") + 1);
      if (SECRET_NAME.test(short) || ((!PUBLIC_NAME.test(short) || NOT_PUBLIC.test(short)) && looksRandom(value))) pairs.push([name, value]);
      const inUrl = value.match(/:\/\/[^\s:/@]*:([^\s@/]+)@/)?.[1];
      if (inUrl) {
        pairs.push([name, inUrl]);
        try {
          pairs.push([name, decodeURIComponent(inUrl)]);
        } catch {
          // a lone percent sign: the raw form is known already
        }
      }
    }
    for (const [name, value] of pairs) {
      if (value.length >= 8 && !/^(true|false|null|undefined)$/i.test(value)) {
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
    if (this.strict) out = out.replace(CANDIDATE, (m) => (looksRandom(m, true) ? "[REDACTED:random]" : m));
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
      if (this.strict) for (const m of near.matchAll(CANDIDATE)) if (looksRandom(m[0], true)) avoid(base + m.index, base + m.index + m[0].length);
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
   * @param {{limitBytes: number, redact: boolean | "strict", env?: NodeJS.ProcessEnv, patterns?: string[]}} opts
   */
  constructor(log, { limitBytes, redact, env, patterns }) {
    this.log = log;
    this.redactor = redact ? new Redactor(env, patterns, redact === "strict") : null;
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
    const marker = this.omittedBytes ? `\n[test-gate] ${this.omittedBytes} bytes of output were dropped here (the full output is in the log)\n` : "";
    return this.head.join("") + marker + this.tail.join("");
  }
}
