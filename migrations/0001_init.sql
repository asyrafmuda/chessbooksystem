-- Books for sale. Files live in KV under pdf:<id>, epub:<id> and cover:<id>.
CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  has_pdf INTEGER NOT NULL DEFAULT 0,
  has_epub INTEGER NOT NULL DEFAULT 0,
  has_cover INTEGER NOT NULL DEFAULT 0,
  cover_v INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One row per buyer email. code is the access code the seller sends in Shopee Chat.
CREATE TABLE IF NOT EXISTS buyers (
  email TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_login TEXT
);

-- Which buyer may open which book.
CREATE TABLE IF NOT EXISTS access (
  email TEXT NOT NULL,
  book_id TEXT NOT NULL,
  granted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (email, book_id)
);
CREATE INDEX IF NOT EXISTS access_book ON access (book_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value) VALUES ('require_code', '1');
INSERT OR IGNORE INTO books (id, title, subtitle, sort) VALUES
  ('catur-dari-kosong', 'Catur: Dari Kosong ke 1200', 'Panduan lengkap pemula', 1),
  ('jom-main-catur', 'Jom Main Catur!', 'Untuk kanak-kanak 7 hingga 12 tahun', 2),
  ('think-like-a-grandmaster', 'Think Like a Grandmaster', 'Catur lanjutan, 1200 ke 2000', 3);
