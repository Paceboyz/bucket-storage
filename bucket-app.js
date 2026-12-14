require('dotenv').config();
const express = require('express'), multer = require('multer'), mysql = require('mysql2/promise');
const path = require('path'), crypto = require('crypto');
const { put, del } = require('@vercel/blob');

const app = express();

// ---------- DATABASE (MySQL eksternal) ----------
const cfg = {
  host: process.env.DB_HOST || 'localhost',
  port: +process.env.DB_PORT || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  ...(process.env.DB_SSL === 'true' ? { ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true } } : {})
};
const DBNAME = process.env.DB_NAME || 'bucket_storage';
let pool;
const q = async (sql, p = []) => (await pool.query(sql, p))[0];

async function initDb() {
  // Coba buat database; di MySQL terkelola biasanya database sudah disediakan, jadi error diabaikan.
  try {
    const c = await mysql.createConnection(cfg);
    await c.query(`CREATE DATABASE IF NOT EXISTS \`${DBNAME}\` CHARACTER SET utf8mb4`);
    await c.end();
  } catch (e) { /* abaikan */ }
  pool = mysql.createPool({ ...cfg, database: DBNAME, waitForConnections: true, connectionLimit: 5 });
  await q(`CREATE TABLE IF NOT EXISTS buckets(id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(63) NOT NULL UNIQUE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
  await q(`CREATE TABLE IF NOT EXISTS folders(id INT AUTO_INCREMENT PRIMARY KEY, bucket_id INT NOT NULL, name VARCHAR(100) NOT NULL, UNIQUE KEY uq_folder(bucket_id,name), FOREIGN KEY(bucket_id) REFERENCES buckets(id) ON DELETE CASCADE) ENGINE=InnoDB`);
  await q(`CREATE TABLE IF NOT EXISTS files(id INT AUTO_INCREMENT PRIMARY KEY, bucket_id INT NOT NULL, folder_id INT NULL, name VARCHAR(255) NOT NULL, stored VARCHAR(100) NOT NULL, url VARCHAR(500) NOT NULL, size BIGINT DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, INDEX idx_name(name), FOREIGN KEY(bucket_id) REFERENCES buckets(id) ON DELETE CASCADE, FOREIGN KEY(folder_id) REFERENCES folders(id) ON DELETE CASCADE) ENGINE=InnoDB`);
  try {
    if (!(await q('SELECT COUNT(*) c FROM buckets'))[0].c) {
      const seed = {
        'bucket-akademik': ['Data_Mahasiswa', 'Data_Nilai', 'Kartu_Rencana_Studi', 'Transkrip_Nilai'],
        'bucket-dosen': ['Data_Dosen', 'RPS', 'Materi_Pengajaran'],
        'bucket-materi': ['Modul', 'Slide_Presentasi', 'Tugas'],
        'bucket-administrasi': ['Surat_Masuk', 'Surat_Keluar', 'Laporan'],
        'bucket-arsip': ['Arsip_2024', 'Arsip_2025', 'Arsip_2026']
      };
      for (const [b, fl] of Object.entries(seed)) {
        const id = (await pool.query('INSERT INTO buckets(name) VALUES(?)', [b]))[0].insertId;
        for (const f of fl) await q('INSERT INTO folders(bucket_id,name) VALUES(?,?)', [id, f]);
      }
    }
  } catch (e) { if (e.code !== 'ER_DUP_ENTRY') throw e; }
}
let ready;
const ensureDb = () => ready || (ready = initDb().catch(e => { ready = null; throw e; }));

// ---------- FILE STORAGE (Vercel Blob) ----------
const rmBlobs = async rows => { const urls = rows.map(r => r.url).filter(Boolean); if (urls.length) await del(urls); };

const ALLOWED = ['.pdf', '.docx', '.xlsx', '.jpg', '.jpeg'];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 }, // batas body fungsi Vercel ~4,5 MB
  fileFilter: (r, f, cb) => cb(null, ALLOWED.includes(path.extname(f.originalname).toLowerCase()))
});

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/api', async (req, res, next) => {
  try { await ensureDb(); next(); }
  catch (e) { res.status(500).json({ error: 'Gagal terhubung ke database: ' + e.message }); }
});
const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(400).json({ error: e.code === 'ER_DUP_ENTRY' ? 'Nama sudah dipakai.' : e.message }));

// ---------- API ----------
app.get('/api/buckets', wrap(async (req, res) => res.json(await q(`SELECT b.*, (SELECT COUNT(*) FROM files WHERE bucket_id=b.id) n,
  (SELECT CAST(IFNULL(SUM(size),0) AS UNSIGNED) FROM files WHERE bucket_id=b.id) size FROM buckets b ORDER BY b.id`))));

app.post('/api/buckets', wrap(async (req, res) => {
  const name = (req.body.name || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(name)) throw new Error('Nama bucket: 3-63 karakter, huruf kecil, angka, tanda minus.');
  res.json({ id: (await pool.query('INSERT INTO buckets(name) VALUES(?)', [name]))[0].insertId });
}));

app.delete('/api/buckets/:id', wrap(async (req, res) => {
  await rmBlobs(await q('SELECT url FROM files WHERE bucket_id=?', [req.params.id]));
  await q('DELETE FROM buckets WHERE id=?', [req.params.id]); res.json({ ok: true });
}));

app.get('/api/buckets/:id/items', wrap(async (req, res) => {
  const b = req.params.id, s = (req.query.q || '').trim(), f = req.query.folder ? +req.query.folder : null;
  if (s) return res.json({ folders: [], files: await q(`SELECT files.*, folders.name folder FROM files LEFT JOIN folders ON folders.id=files.folder_id
    WHERE files.bucket_id=? AND files.name LIKE ? ORDER BY files.name`, [b, `%${s}%`]) });
  res.json({
    folders: f ? [] : await q('SELECT * FROM folders WHERE bucket_id=? ORDER BY name', [b]),
    files: f ? await q('SELECT * FROM files WHERE bucket_id=? AND folder_id=? ORDER BY name', [b, f])
             : await q('SELECT * FROM files WHERE bucket_id=? AND folder_id IS NULL ORDER BY name', [b])
  });
}));

app.post('/api/buckets/:id/folders', wrap(async (req, res) => {
  const name = (req.body.name || '').trim().replace(/[^\w\- ]/g, '');
  if (!name) throw new Error('Nama folder tidak valid.');
  res.json({ id: (await pool.query('INSERT INTO folders(bucket_id,name) VALUES(?,?)', [req.params.id, name]))[0].insertId });
}));

app.delete('/api/folders/:id', wrap(async (req, res) => {
  await rmBlobs(await q('SELECT url FROM files WHERE folder_id=?', [req.params.id]));
  await q('DELETE FROM folders WHERE id=?', [req.params.id]); res.json({ ok: true });
}));

app.post('/api/buckets/:id/upload', upload.array('files', 20), wrap(async (req, res) => {
  const folder = req.query.folder ? +req.query.folder : null;
  for (const f of req.files || []) {
    const key = 'uploads/' + crypto.randomUUID() + path.extname(f.originalname).toLowerCase();
    const blob = await put(key, f.buffer, { access: 'public', addRandomSuffix: false, contentType: f.mimetype });
    await q('INSERT INTO files(bucket_id,folder_id,name,stored,url,size) VALUES(?,?,?,?,?,?)',
      [req.params.id, folder, Buffer.from(f.originalname, 'latin1').toString('utf8'), key, blob.url, f.size]);
  }
  res.json({ uploaded: (req.files || []).length });
}));

app.get('/api/files/:id/download', wrap(async (req, res) => {
  const f = (await q('SELECT * FROM files WHERE id=?', [req.params.id]))[0];
  if (!f) return res.status(404).end();
  const r = await fetch(f.url);
  if (!r.ok) return res.status(502).json({ error: 'File tidak ditemukan di storage.' });
  res.attachment(f.name);
  res.send(Buffer.from(await r.arrayBuffer()));
}));

app.delete('/api/files/:id', wrap(async (req, res) => {
  await rmBlobs(await q('SELECT url FROM files WHERE id=?', [req.params.id]));
  await q('DELETE FROM files WHERE id=?', [req.params.id]); res.json({ ok: true });
}));

// error handler (mis. file terlalu besar)
app.use((err, req, res, next) => res.status(400).json({
  error: err.code === 'LIMIT_FILE_SIZE' ? 'Ukuran file maksimal 4 MB.' : err.message
}));

module.exports = app;
