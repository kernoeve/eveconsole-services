// The database, as the server's code asks for it: the few calls of Cloudflare's D1 it uses, on a
// SQLite file. A server on Cloudflare and one in a container run the same code on the same tables.

import { DatabaseSync } from "node:sqlite";

export class Database {
  #db;
  #kept = new Map();   // SQL → the statement made of it: there are only as many as the code has.

  constructor(path) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  }

  prepare(sql) { return new Statement(this, sql, []); }

  /** All of them or none, in order, as D1 does it. */
  async batch(statements) {
    return this.#whole(() => statements.map((s) => this.run(s.sql, s.values)));
  }

  /** Runs the changes to the tables this file has not had.
   *
   *  ⚠️ Written down in the table wrangler keeps for it on D1, so a database can be moved here from
   *  Cloudflare, or back, and no change is run twice. */
  migrate(migrations) {
    this.#db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
    const had = this.#db.prepare("SELECT name FROM d1_migrations").all().map((r) => r.name);
    const unknown = had.filter((name) => !migrations.some((m) => m.name === name));
    if (unknown.length > 0) throw new Error(`This database was made by a newer server (${unknown.join(", ")}). Use that version or a later one.`);

    const missing = migrations.filter((m) => !had.includes(m.name));
    for (const { name, sql } of missing)
      this.#whole(() => {
        this.#db.exec(sql);
        this.#db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
      });
    return missing.map((m) => m.name);
  }

  close() {
    this.#kept.clear();
    this.#db.close();
  }

  /** @internal */
  run(sql, values) {
    let statement = this.#kept.get(sql);
    if (!statement) this.#kept.set(sql, statement = this.#db.prepare(sql));
    const given = Object.fromEntries(values.map((v, i) => [`?${i + 1}`, v]));
    // One that answers with rows says nothing about how many it changed.
    if (statement.columns().length > 0) return { success: true, results: statement.all(given), meta: { changes: 0 } };
    return { success: true, results: [], meta: { changes: Number(statement.run(given).changes) } };
  }

  #whole(work) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const made = work();
      this.#db.exec("COMMIT");
      return made;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
}

class Statement {
  constructor(db, sql, values) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }

  bind(...values) {
    // ⚠️ As D1: something left undefined is a mistake, never an empty value.
    if (values.includes(undefined)) throw new TypeError(`Nothing given for value ${values.indexOf(undefined) + 1} of: ${this.sql}`);
    return new Statement(this.db, this.sql, values.map((v) => (typeof v === "boolean" ? Number(v) : v)));
  }

  async all() { return this.db.run(this.sql, this.values); }
  async run() { return this.db.run(this.sql, this.values); }
  async first(column) {
    const row = this.db.run(this.sql, this.values).results[0] ?? null;
    return row && column !== undefined ? row[column] : row;
  }
}
