// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where per-user state lives (baselines, the signing key). `TEST_GATE_STATE_DIR` overrides it (used by the tests). */
export function stateDir() {
  return process.env.TEST_GATE_STATE_DIR ? path.resolve(process.env.TEST_GATE_STATE_DIR) : path.join(os.homedir(), ".test-gate");
}

/** @returns {Buffer|null} the signing key, created on first use; null when the state folder cannot be written */
function key() {
  const file = path.join(stateDir(), "seal.key");
  try {
    return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
  } catch {
    // not there yet
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch {
    // another process created it first, or the folder is read-only: read again below
  }
  try {
    return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
  } catch {
    return null;
  }
}

/** Creates the key if there is none. The session-start hook calls it, because the check itself may run in a sandbox that cannot. */
export function ensureKey() {
  return key() !== null;
}

/** The fields a verdict is trusted for. @param {any} e */
const payload = (e) => JSON.stringify([...(e.failing ? [e.failing] : []), ...(e.doubts ? [{ doubts: e.doubts }] : []), ...(e.head ? [{ head: e.head }] : []), e.command, e.treeHash, e.ok, e.reason ?? null, e.exitCode ?? null, e.counts?.ok ?? null, e.counts?.fail ?? null, e.completed, e.treeChanged ?? null, e.finishedAt, e.rule ?? null]);

/**
 * Signs a stored result with a key that lives outside the project (in the state folder). It stops a PASS that was
 * typed into `last.json` by hand, a copied file or a corrupted one from being served as proof. It is not a security
 * boundary: whoever can read the key file can sign.
 * @param {any} entry @returns {string|undefined}
 */
export function sign(entry) {
  const k = key();
  return k ? crypto.createHmac("sha256", k).update(payload(entry)).digest("hex") : undefined;
}

/**
 * @param {any} entry
 * @param {boolean} [allowUnsigned]  accept a result that says it could not be signed (a sandbox that hides the key); a wrong signature never passes
 * @returns {boolean} true when the signature matches. When there is no key to check against (read-only home), true: the cache is then no worse than before signing existed.
 */
export function verify(entry, allowUnsigned = false) {
  const k = key();
  if (!k) return true;
  if (entry && entry.sig === undefined && entry.unsigned === true) return allowUnsigned;
  if (!entry || typeof entry.sig !== "string") return false;
  const want = crypto.createHmac("sha256", k).update(payload(entry)).digest();
  const got = Buffer.from(entry.sig, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
