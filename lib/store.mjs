import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Settings and the record of swaps, in one private folder.
 *
 * Every write goes to a second file that is flushed and then renamed over the
 * first, so a crash leaves the old record or the new one and never half of one.
 * The record is what stops a deposit being paid twice.
 */
export const home = () => process.env.CRYPTO_TRAIN_AGENT_HOME || path.join(os.homedir(), ".crypto-train-agent");
const file = (name) => path.join(home(), name);

function write(name, data) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  const tmp = file(`${name}.${process.pid}.tmp`);
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file(name));
}

export function readConfig() {
  if (!fs.existsSync(file("config.json"))) throw new Error("Not set up yet. Run: crypto-train-agent init");
  const mode = fs.statSync(file("config.json")).mode & 0o077;
  if (mode && process.platform !== "win32") throw new Error(`Other users can read ${file("config.json")}. Run: chmod 600 on it.`);
  return JSON.parse(fs.readFileSync(file("config.json"), "utf8"));
}
export const writeConfig = (c) => write("config.json", c);
export const isSetUp = () => fs.existsSync(file("config.json"));

/** A record that exists but cannot be read stops everything: treating it as empty would forget payments. */
export function readSwaps() {
  if (!fs.existsSync(file("swaps.json"))) return {};
  return JSON.parse(fs.readFileSync(file("swaps.json"), "utf8"));
}
export function saveSwap(swap) {
  const all = readSwaps();
  all[swap.id] = swap;
  write("swaps.json", all);
}

export const isStopped = () => fs.existsSync(file("STOP"));
export function setStopped(on) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  if (on) fs.writeFileSync(file("STOP"), new Date().toISOString());
  else fs.rmSync(file("STOP"), { force: true });
}

/** One process at a time may change a swap or pay. */
export async function locked(fn) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  const lock = file("lock");
  for (let i = 0; ; i++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      // A lock is never broken automatically: guessing wrong could pay twice.
      if (i >= 40) throw new Error(`Another payment may be in progress. If none is, delete ${lock} and try again.`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function hashPassphrase(text) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(text, salt, 32).toString("hex")}`;
}
export function checkPassphrase(text, stored) {
  const [salt, want] = String(stored).split(":");
  const got = scryptSync(text, Buffer.from(salt, "hex"), 32);
  const w = Buffer.from(want, "hex");
  return w.length === got.length && timingSafeEqual(w, got);
}
