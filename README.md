# chessbooksystem

Kedai e-book Asyraf Muda. Pelawat tengok katalog, pilih e-book dan bayar. Lepas bayar, pembeli log masuk dengan email + kod akses, kemudian baca buku terus dalam browser atau muat turun PDF/EPUB.

Tiga cara bayar, setiap satu dihidupkan dalam **Admin → Tetapan**:

| Butang | Cara | Akses |
|---|---|---|
| A | DuitNow QR / pindahan bank, pembeli muat naik resit | Admin tekan **Lulus** |
| B | FPX melalui ToyyibPay | Auto, Worker semak bil dengan API ToyyibPay |
| C | Beli di Shopee (link setiap buku) | Admin bagi akses manual |

Semua berjalan atas Cloudflare (free plan):

| Bahagian | Guna |
|---|---|
| Laman + API | Cloudflare Worker `bukucatur` (`src/index.js`) |
| Pembeli, buku, akses, pesanan | D1 `bukucatur-db` (`migrations/`) |
| Fail PDF, EPUB, kulit, resit, QR | KV `bukucatur-files`, kunci `pdf:<id>`, `epub:<id>`, `cover:<id>`, `receipt:<order>`, `site:qr` |
| Rahsia | `ADMIN_PASSWORD`, `SESSION_SECRET` (Worker secrets) |

## Halaman

| URL | Untuk |
|---|---|
| `/` | Katalog e-book (kongsi link ini di Threads) |
| `/e/<id>` | Halaman satu e-book dengan butang bayar |
| `/beli/<id>/manual` | Bayar DuitNow/bank + muat naik resit |
| `/beli/<id>/fpx` | Ke ToyyibPay |
| `/order/<id>?t=<token>` | Status pesanan; bila lulus, kod akses ditunjuk dan pembeli terus log masuk |
| `/api/toyyibpay/callback` | Callback ToyyibPay (bayaran disahkan semula dengan API) |
| `/masuk` | Log masuk pembeli |
| `/buku` | Senarai buku pembeli |
| `/baca/<id>` | Baca PDF dalam browser (pdf.js) |
| `/fail/<id>/pdf?dl=1`, `/fail/<id>/epub?dl=1` | Muat turun |
| `/admin` | Admin: pesanan, pembeli, akses, buku, tetapan bayaran |

## Tetapan bayaran

**A. DuitNow / bank**: Admin → Tetapan, muat naik gambar QR DuitNow, isi nama bank dan nombor akaun, tick **Hidupkan A**. Pesanan baru keluar di **Pesanan**, tekan **Resit** untuk tengok, kemudian **Lulus** atau **Tolak**.

**B. ToyyibPay (FPX)**:

1. Daftar di https://dev.toyyibpay.com (sandbox) dulu untuk cuba, kemudian https://toyyibpay.com untuk betul.
2. Ambil **User Secret Key** dan buat satu **Category**, salin **Category Code**.
3. Admin → Tetapan: isi kedua-dua, tick **Sandbox** kalau guna dev, tick **Hidupkan B**.
4. Bila pembeli bayar, ToyyibPay panggil `/api/toyyibpay/callback`. Worker tak percaya isi callback; ia tanya `getBillTransactions` sendiri, semak jumlah dan rujukan, baru bagi akses.
5. Kalau callback tak sampai, tekan **Semak FPX** pada pesanan itu.

**C. Shopee**: tick **Hidupkan C**, kemudian tampal link produk Shopee dalam borang setiap buku.

Pakej: buku dengan medan `bundle` (senarai id dipisah koma). Bila pakej dibayar, semua buku di dalamnya diberi akses.

## Cara guna (admin)

1. Buka `/admin`, masuk dengan `ADMIN_PASSWORD`.
2. Masukkan email pembeli, tick buku yang dibeli, tekan **Simpan akses**. Kod akses dibuat sendiri.
3. Tekan **Salin mesej** dan tampal dalam Shopee Chat.
4. Pembeli beli buku lain nanti: masukkan email yang sama (buku lama auto-tick), tick buku baru, **Simpan akses**. Kod tak berubah.
5. Kod bocor: tekan **Kod baru**. Sesi lama pembeli itu terus tamat.

Tambah buku baru: **Tambah atau ubah buku**, kemudian muat naik PDF, EPUB dan kulit (JPG) di jadual Buku.

## Import fail dari link (cron)

Fail besar boleh ditarik terus dari link awam (contoh Google Drive) oleh Worker sendiri:

1. Simpan senarai kerja dalam D1, `settings.import_queue`, contoh
   `[{"book":"jom-main-catur","type":"pdf","url":"https://drive.usercontent.google.com/download?id=FILE_ID&export=download&confirm=t"}]`.
2. Hidupkan cron Worker (contoh `* * * * *`). Setiap jalan, Worker ambil fail, semak jenisnya dan simpan dalam KV.
3. Keputusan ada dalam `settings.import_log`. Matikan semula cron bila siap.

## Pembangunan

```bash
npm install
cp .dev.vars.example .dev.vars        # isi kata laluan admin dan rahsia sesi
npx wrangler d1 migrations apply bukucatur-db --local
npx wrangler dev
```

## Deploy

```bash
npx wrangler login
npx wrangler deploy
npx wrangler d1 migrations apply bukucatur-db --remote   # hanya bila ada migration baru
```

Tukar kata laluan admin:

```bash
npx wrangler secret put ADMIN_PASSWORD
```

## Had free plan yang berkaitan

- Workers: 100,000 request sehari, 10 ms CPU setiap request.
- KV: 100,000 bacaan sehari, 1 GB, 25 MiB setiap fail.
- D1: 5 juta baris dibaca dan 100,000 baris ditulis sehari.
