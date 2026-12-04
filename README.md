# chessbooksystem

Laman e-book catur Asyraf Muda. Pembeli log masuk dengan email + kod akses, kemudian baca buku terus dalam browser atau muat turun PDF/EPUB. Admin daftar pembeli dan pilih buku yang mereka beli.

Semua berjalan atas Cloudflare (free plan):

| Bahagian | Guna |
|---|---|
| Laman + API | Cloudflare Worker `bukucatur` (`src/index.js`) |
| Pembeli, buku, akses | D1 `bukucatur-db` (`migrations/0001_init.sql`) |
| Fail PDF, EPUB, kulit | KV `bukucatur-files`, kunci `pdf:<id>`, `epub:<id>`, `cover:<id>` |
| Rahsia | `ADMIN_PASSWORD`, `SESSION_SECRET` (Worker secrets) |

## Halaman

| URL | Untuk |
|---|---|
| `/` | Log masuk pembeli |
| `/buku` | Senarai buku pembeli |
| `/baca/<id>` | Baca PDF dalam browser (pdf.js) |
| `/fail/<id>/pdf?dl=1`, `/fail/<id>/epub?dl=1` | Muat turun |
| `/admin` | Admin: pembeli, akses, fail buku, tetapan |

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
