import { DatabaseSync } from 'node:sqlite';

const defaultDbFile = process.env.VERCEL ? '/tmp/krikbuzz.db' : 'krikbuzz.db';
export const db = new DatabaseSync(process.env.DB_FILE || defaultDbFile);

db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA busy_timeout=5000;

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'fan'
  );

  CREATE TABLE IF NOT EXISTS balls (
    seq INTEGER PRIMARY KEY,
    innings INT NOT NULL,
    over INT NOT NULL,
    data TEXT NOT NULL,
    commentary TEXT
  );
  CREATE INDEX IF NOT EXISTS bi ON balls(innings, over);

  CREATE TABLE IF NOT EXISTS preds (
    user INT NOT NULL,
    innings INT NOT NULL,
    over INT NOT NULL,
    bucket TEXT NOT NULL,
    points INT,
    created_at INT,
    PRIMARY KEY(user, innings, over)
  );

  CREATE TABLE IF NOT EXISTS chat (
    id INTEGER PRIMARY KEY,
    user INT NOT NULL,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    at INT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS summaries (
    innings INTEGER PRIMARY KEY,
    data TEXT NOT NULL,
    created_at INT NOT NULL
  );
`);

function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

ensureColumn('balls', 'commentary', 'TEXT');
ensureColumn('preds', 'created_at', 'INT');

export const q = (sql, ...args) => db.prepare(sql).all(...args);
export const run = (sql, ...args) => db.prepare(sql).run(...args);
