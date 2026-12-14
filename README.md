# WA Video Note Studio • Render Edition

Versi siap deploy untuk **Render.com** (`render.yaml`, `/health` check, fallback otomatis ke `/var/data` jika menggunakan Persistent Disk atau `os.tmpdir()` pada paket gratis, serta dukungan ekspor/impor sesi `.json`).

## Cara Deploy di Render
1. Ekstrak file ZIP dan unggah isinya ke repository GitHub baru.
2. Buka dashboard **Render.com** -> **New +** -> **Blueprint** atau **Web Service**.
3. Pilih repository tersebut (`render.yaml` akan otomatis membaca `buildCommand` dan `startCommand`).
4. Setelah aktif, buka URL Render kamu, hubungkan WhatsApp, lalu klik **Simpan Sesi (.json)** agar mudah diunggah ulang bila instance gratis mengalami restart.
