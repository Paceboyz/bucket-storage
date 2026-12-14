// Untuk menjalankan di komputer sendiri: npm start
const app = require('./lib/bucket-app');
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Bucket Storage berjalan di http://localhost:' + PORT));
