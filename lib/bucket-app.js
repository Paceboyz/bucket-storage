require('dotenv').config();
const express = require('express'), multer = require('multer'), { Pool, types } = require('pg');
const path = require('path'), crypto = require('crypto');
const { put, del } = require('@vercel/blob');

// BIGINT / COUNT dari Postgres dikembalikan sebagai string, ubah jadi number
types.setTypeParser(20, v => parseInt(v, 10));

const app = express();

// ---------- DATABASE (Neon PostgreSQL) ----------
let pool;
const q = async (sql, p = []) => (await pool.query(sql, p)).rows;

async function initDb() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diisi.');
  pool = pool || new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });

  await q(`CREATE TABLE IF NOT EXISTS buckets(
    id SERIAL PRIMARY KEY,
    name VARCHAR(63) NOT NULL UNIQUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await q(`CREATE TABLE IF NOT EXISTS folders(
    id SERIAL PRIMARY KEY,
    bucket_id INT NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    UNIQUE(bucket_id, name))`);
  await q(`CREATE TABLE IF NOT EXISTS files(
    id SERIAL PRIMARY KEY,
    bucket_id INT NOT NULL REFERENCES buckets(id) ON DELETE CASCADE,
    folder_id INT NULL REFERENCES folders(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    stored VARCHAR(100) NOT NULL,
    url VARCHAR(500) NOT NULL,
    size BIGINT DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
  await q('CREATE INDEX IF NOT EXISTS idx_files_name ON files(name)');

  const [{ c }] = await q('SELECT COUNT(*) AS c FROM buckets');
  if (!c) {
    const seed = {
      'bucket-akademik': ['Data_Mahasiswa', 'Data_Nilai', 'Kartu_Rencana_Studi', 'Transkrip_Nilai'],
      'bucket-dosen': ['Data_Dosen', 'RPS', 'Materi_Pengajaran'],
      'bucket-materi': ['Modul', 'Slide_Presentasi', 'Tugas'],
      'bucket-administrasi': ['Surat_Masuk', 'Surat_Keluar', 'Laporan'],
      'bucket-arsip': ['Arsip_2024', 'Arsip_2025', 'Arsip_2026']
    };
    for (const [b, fl] of Object.entries(seed)) {
      const r = await q('INSERT INTO buckets(name) VALUES($1) ON CONFLICT (name) DO NOTHING RETURNING id', [b]);
      if (!r.length) continue;
      for (const f of fl) await q('INSERT INTO folders(bucket_id,name) VALUES($1,$2) ON CONFLICT DO NOTHING', [r[0].id, f]);
    }
  }
}
let ready;
const ensureDb = () => ready || (ready = initDb().catch(e => { ready = null; throw e; }));

// ---------- FILE STORAGE (Vercel Blob) ----------
const rmBlobs = async rows => { const urls = rows.map(r => r.url).filter(Boolean); if (urls.length) await del(urls); };
const ALLOWED = ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.txt', '.csv', '.zip', '.mp4'];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 }, // batas body fungsi Vercel ~4,5 MB
  fileFilter: (r, f, cb) => {
    const ext = path.extname(f.originalname).toLowerCase();
    ALLOWED.includes(ext) ? cb(null, true) : cb(new Error('Format tidak diizinkan: ' + (ext || 'tanpa ekstensi')));
  }
});

app.use(express.json());

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/api', async (req, res, next) => {
  try { await ensureDb(); next(); }
  catch (e) { res.status(500).json({ error: 'Gagal terhubung ke database: ' + e.message }); }
});
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e);
  res.status(400).json({ error: e.code === '23505' ? 'Nama sudah dipakai.' : e.message });
});
// ---------- API ----------
app.get('/api/buckets', wrap(async (req, res) => res.json(await q(`SELECT b.*,
  (SELECT COUNT(*) FROM files WHERE bucket_id=b.id) AS n,
  (SELECT COALESCE(SUM(size),0)::bigint FROM files WHERE bucket_id=b.id) AS size
  FROM buckets b ORDER BY b.id`))));

app.post('/api/buckets', wrap(async (req, res) => {
  const name = (req.body.name || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(name)) throw new Error('Nama bucket: 3-63 karakter, huruf kecil, angka, tanda minus.');
  const r = await q('INSERT INTO buckets(name) VALUES($1) RETURNING id', [name]);
  res.json({ id: r[0].id });
}));

app.delete('/api/buckets/:id', wrap(async (req, res) => {
  await rmBlobs(await q('SELECT url FROM files WHERE bucket_id=$1', [req.params.id]));
  await q('DELETE FROM buckets WHERE id=$1', [req.params.id]); res.json({ ok: true });
}));

app.get('/api/buckets/:id/items', wrap(async (req, res) => {
  const b = req.params.id, s = (req.query.q || '').trim(), f = req.query.folder ? +req.query.folder : null;
  if (s) return res.json({ folders: [], files: await q(`SELECT files.*, folders.name AS folder FROM files LEFT JOIN folders ON folders.id=files.folder_id
    WHERE files.bucket_id=$1 AND files.name ILIKE $2 ORDER BY files.name`, [b, `%${s}%`]) });
  res.json({
    folders: f ? [] : await q('SELECT * FROM folders WHERE bucket_id=$1 ORDER BY name', [b]),
    files: f ? await q('SELECT * FROM files WHERE bucket_id=$1 AND folder_id=$2 ORDER BY name', [b, f])
             : await q('SELECT * FROM files WHERE bucket_id=$1 AND folder_id IS NULL ORDER BY name', [b])
  });
}));

app.post('/api/buckets/:id/folders', wrap(async (req, res) => {
  const name = (req.body.name || '').trim().replace(/[^\w\- ]/g, '');
  if (!name) throw new Error('Nama folder tidak valid.');
  const r = await q('INSERT INTO folders(bucket_id,name) VALUES($1,$2) RETURNING id', [req.params.id, name]);
  res.json({ id: r[0].id });
}));

app.delete('/api/folders/:id', wrap(async (req, res) => {
  await rmBlobs(await q('SELECT url FROM files WHERE folder_id=$1', [req.params.id]));
  await q('DELETE FROM folders WHERE id=$1', [req.params.id]); res.json({ ok: true });
}));

app.post('/api/buckets/:id/upload', upload.array('files', 20), wrap(async (req, res) => {
  const folder = req.query.folder ? +req.query.folder : null;
  for (const f of req.files || []) {
    const key = 'uploads/' + crypto.randomUUID() + path.extname(f.originalname).toLowerCase();
const blobToken = process.env.BLOB_READ_WRITE_TOKEN;
const blob = await put(key, f.buffer, {
  access: 'public',
  addRandomSuffix: false,
  contentType: f.mimetype,
  ...(blobToken ? { token: blobToken } : {})
});
    await q('INSERT INTO files(bucket_id,folder_id,name,stored,url,size) VALUES($1,$2,$3,$4,$5,$6)',
      [req.params.id, folder, Buffer.from(f.originalname, 'latin1').toString('utf8'), key, blob.url, f.size]);
  }
  res.json({ uploaded: (req.files || []).length });
}));

app.get('/api/files/:id/download', wrap(async (req, res) => {
  const f = (await q('SELECT * FROM files WHERE id=$1', [req.params.id]))[0];
  if (!f) return res.status(404).end();
  const r = await fetch(f.url);
  if (!r.ok) return res.status(502).json({ error: 'File tidak ditemukan di storage.' });
  res.attachment(f.name);
  res.send(Buffer.from(await r.arrayBuffer()));
}));

app.delete('/api/files/:id', wrap(async (req, res) => {
  await rmBlobs(await q('SELECT url FROM files WHERE id=$1', [req.params.id]));
  await q('DELETE FROM files WHERE id=$1', [req.params.id]); res.json({ ok: true });
}));

// error handler (mis. file terlalu besar)
app.use((err, req, res, next) => res.status(400).json({
  error: err.code === 'LIMIT_FILE_SIZE' ? 'Ukuran file maksimal 4 MB.' : err.message
}));

module.exports = app;
