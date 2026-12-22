// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";

/** @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** @param {string} p @returns {string | null} null when it cannot be read */
function read(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** Windows can refuse to delete a file that another process is just reading. @param {string} p */
function remove(p) {
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(p, { force: true });
      return;
    } catch {
      sleepSync(5);
    }
  }
}

/**
 * Is the owner of this lock gone? The lock holds "<pid> <token>". A dead process cannot come back, so its lock is free at once.
 * A lock without a readable pid gets 10 s; a lock of a live process 60 s (the pid may have been reused, and the work under the
 * lock takes milliseconds).
 * @param {string} lock @param {string} content
 */
function abandoned(lock, content) {
  const pid = Number(content.match(/^(\d+) /)?.[1]);
  let limit = 10_000;
  if (pid) {
    try {
      process.kill(pid, 0);
      limit = 60_000;
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EPERM") return true;
      limit = 60_000;
    }
  }
  try {
    return Date.now() - fs.statSync(lock).mtimeMs > limit;
  } catch {
    return false;
  }
}

/** Removes an abandoned lock. Only one process does this at a time, and only if the lock is still the one it judged. @param {string} lock @param {string} content */
function takeOver(lock, content) {
  const guard = lock + ".takeover";
  try {
    fs.closeSync(fs.openSync(guard, "wx"));
  } catch {
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > 10_000) remove(guard);
    } catch {
      // finished meanwhile
    }
    return;
  }
  try {
    if (read(lock) === content) remove(lock);
  } finally {
    remove(guard);
  }
}

/**
 * Runs `fn` while holding `<file>.lock`, so that runs that finish at the same moment do not overwrite each other's entry.
 * When the lock cannot be had in time, `fn` is NOT run: a result that is not stored costs another run, a lost or
 * overwritten one costs a wrong answer.
 * @template T @param {string} file @param {() => T} fn @param {number} [waitMs]
 * @returns {{locked: true, value: T} | {locked: false}}
 */
export function withLock(file, fn, waitMs = 5000) {
  const lock = file + ".lock";
  const mine = `${process.pid} ${crypto.randomUUID()}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(lock, mine, { flag: "wx" });
      break;
    } catch (e) {
      // Windows reports a lock file that another process is just deleting as EPERM/EBUSY/EACCES, not EEXIST
      if (!["EEXIST", "EPERM", "EBUSY", "EACCES"].includes(/** @type {NodeJS.ErrnoException} */ (e).code ?? "")) return { locked: false };
      const content = read(lock);
      if (content !== null && abandoned(lock, content)) takeOver(lock, content);
      if (Date.now() > deadline) return { locked: false };
      sleepSync(5 + Math.random() * 15);
    }
  }
  try {
    return { locked: true, value: fn() };
  } finally {
    if (read(lock) === mine) remove(lock);
  }
}
