import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { privateDirectory } from "./private-files.js";

export const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const DAY = 86_400_000;
// Pre-upgrade bindings keep their existing share preference. A new scan starts from zero.
export const identityFor = (role, config) => config.binding ? digest(role, config.appId, config.owner, config.binding) :
  digest(role, config.appId, config.owner);

// The Bridge owns this file. Lobuddy keeps its own memories and the model meter.
export class Book {
  constructor(dir, { readOnly = false } = {}) {
    const path = join(privateDirectory(dir, !readOnly), "friends.sqlite");
    const flags = readOnly ? constants.O_RDONLY : constants.O_CREAT | constants.O_RDWR;
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.uid !== process.getuid()) {
        throw Error("本机存档不可用");
      }
    } finally { closeSync(fd); }
    // Keep Bridge usable on older Node 22 installations with this feature disabled.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    this.db = new DatabaseSync(path, { readOnly });
    if (readOnly) return;
    this.db.exec("PRAGMA busy_timeout=500; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;" +
      "CREATE TABLE IF NOT EXISTS claims(id TEXT PRIMARY KEY, kind TEXT NOT NULL, at INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS notes(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  }

  get(key) {
    const row = this.db.prepare("SELECT value FROM notes WHERE key=?").get(key);
    return row ? JSON.parse(row.value) : null;
  }

  set(key, value) {
    this.db.prepare("INSERT OR REPLACE INTO notes(key,value) VALUES(?,?)").run(key, JSON.stringify(value));
  }

  used(kind, since) {
    return this.db.prepare("SELECT count(*) AS n FROM claims WHERE kind=? AND at>?").get(kind, since).n;
  }

  // Commit before invoking a model, opening an upload or sending a message. No retry on ambiguous completion.
  claim(id, kind, now, max, span = DAY) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM claims WHERE at <= ?").run(now - 2 * DAY);
      const ok = this.used(kind, now - span) < max &&
        this.db.prepare("INSERT OR IGNORE INTO claims VALUES(?,?,?)").run(id, kind, now).changes === 1;
      this.db.exec("COMMIT");
      return ok;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close() { this.db.close(); }
}
