-- Store: prices, descriptions, Shopee links, bundles, and orders.
ALTER TABLE books ADD COLUMN price_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE books ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN shopee_url TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN visible INTEGER NOT NULL DEFAULT 1;
-- A bundle lists the ids of the books it gives, comma separated. It has no files of its own.
ALTER TABLE books ADD COLUMN bundle TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  book_id TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  method TEXT NOT NULL,              -- manual | toyyibpay
  status TEXT NOT NULL DEFAULT 'pending', -- pending | paid | rejected
  has_receipt INTEGER NOT NULL DEFAULT 0,
  bill_code TEXT,
  new_buyer INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS orders_status ON orders (status, created_at);

UPDATE books SET price_cents = 499 WHERE id IN ('catur-dari-kosong', 'jom-main-catur', 'think-like-a-grandmaster');
UPDATE books SET description = 'Panduan lengkap untuk sesiapa yang baru belajar catur, dari 7 tahun hingga dewasa.

- 17 bab, dari peraturan asas hingga endgame Lucena dan Philidor
- Lebih 180 rajah papan berwarna
- Pembukaan, perangkap, taktik, strategi dan endgame
- Silibus mengajar 12 sesi untuk cikgu dan ibu bapa
- 100 teka-teki dengan jawapan penuh

221 muka surat. PDF dan EPUB.' WHERE id = 'catur-dari-kosong';
UPDATE books SET description = 'Buku pertama untuk anak yang baru kenal catur, umur 7 hingga 12 tahun. Belajar bersama Kiki si Kuda.

- 18 bab pendek, penuh gambar
- Lebih 100 rajah papan berwarna
- Check, checkmate, castling dan en passant
- Taktik mudah: fork, pin dan skewer
- Kisah 18 Juara Dunia Catur
- 40 teka-teki dan sijil untuk anak

117 muka surat. PDF dan EPUB.' WHERE id = 'jom-main-catur';
UPDATE books SET description = 'Cara berfikir, mengira dan merancang seperti pemain catur peringkat tinggi. Untuk pemain sekitar 1200 yang nak naik ke 1500, 1800 dan 2000.

- 21 bab: proses berfikir GM, calon langkah, kiraan dan visualisasi
- Taktik lanjutan, serangan ke atas king dan seni bertahan
- Strategi, struktur pawn, profilaksis dan endgame
- 10 permainan master dengan anotasi penuh
- 217 rajah papan dan 120 teka-teki dengan jawapan

179 muka surat. PDF dan EPUB.' WHERE id = 'think-like-a-grandmaster';

INSERT OR IGNORE INTO books (id, title, subtitle, sort, price_cents, bundle, description) VALUES
  ('pakej-3-catur', 'Pakej 3 E-Book Catur', 'Dari kosong sampai 2000', 0, 1000,
   'jom-main-catur,catur-dari-kosong,think-like-a-grandmaster',
   'Ketiga-tiga e-book catur dalam satu pakej, lebih jimat daripada beli satu-satu.

- Jom Main Catur! untuk kanak-kanak 7 hingga 12 tahun
- Catur: Dari Kosong ke 1200 untuk pemula
- Think Like a Grandmaster untuk 1200 ke 2000

Jumlah 517 muka surat. PDF dan EPUB.');
