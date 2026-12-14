const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { exec } = require("child_process");
const util = require("util");
const pino = require("pino");
const QRCode = require("qrcode");
const multer = require("multer");

const execAsync = util.promisify(exec);

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    generateWAMessageFromContent,
    prepareWAMessageMedia
} = require("@xzips/baileyz");

const app = express();
const server = http.createServer(app);

// Render mendukung WebSocket dan HTTP long-polling
const io = new Server(server, {
    maxHttpBufferSize: 5e7,
    cors: { origin: "*" }
});

// Gunakan /var/data jika Render Persistent Disk diaktifkan, jika tidak fallback ke /tmp
const diskRoot = process.env.RENDER_DISK_PATH || (fs.existsSync("/var/data") ? "/var/data" : os.tmpdir());
const baseWorkDir = path.join(diskRoot, "wa-ptv-render");
const authDir = path.join(baseWorkDir, "auth_info");
const mediaDir = path.join(os.tmpdir(), "wa-ptv-media");

for (const dir of [authDir, mediaDir]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

app.use(express.static(path.join(__dirname, "public")));
app.use(express.json({ limit: "25mb" }));

const upload = multer({
    dest: mediaDir,
    limits: { fileSize: 45 * 1024 * 1024 }
});
const sessionUpload = multer({ storage: multer.memoryStorage() });

let sock = null;
let connectionStatus = "disconnected";
let currentQR = null;
let currentPairingCode = null;
let joinedGroups = [];
let hasFfmpeg = false;

const logger = pino({ level: "silent" });

async function detectFfmpeg() {
    try {
        await execAsync("ffmpeg -version");
        hasFfmpeg = true;
    } catch (e) {
        hasFfmpeg = false;
    }
}

function clearAuthDir() {
    if (fs.existsSync(authDir)) {
        fs.rmSync(authDir, { recursive: true, force: true });
    }
    fs.mkdirSync(authDir, { recursive: true });
}

function packSessionToJson() {
    if (!fs.existsSync(authDir)) return null;
    const files = fs.readdirSync(authDir);
    if (!files.includes("creds.json")) return null;

    const bundle = {
        platform: "render",
        exportedAt: new Date().toISOString(),
        files: {}
    };

    for (const file of files) {
        const fullPath = path.join(authDir, file);
        if (fs.statSync(fullPath).isFile()) {
            bundle.files[file] = fs.readFileSync(fullPath, "utf-8");
        }
    }
    return bundle;
}

function unpackJsonToSession(bundle) {
    if (!bundle || !bundle.files || !bundle.files["creds.json"]) {
        throw new Error("File sesi tidak valid atau creds.json tidak ditemukan.");
    }
    clearAuthDir();
    for (const [filename, content] of Object.entries(bundle.files)) {
        const safeName = path.basename(filename);
        fs.writeFileSync(path.join(authDir, safeName), content, "utf-8");
    }
}

async function fetchUserGroups() {
    if (!sock || connectionStatus !== "connected") return [];
    try {
        const groupsMap = await sock.groupFetchAllParticipating();
        const list = Object.values(groupsMap).map((g) => ({
            id: g.id,
            subject: g.subject || g.id.split("@")[0],
            participantsCount: Array.isArray(g.participants) ? g.participants.length : 0,
            announce: Boolean(g.announce)
        }));
        list.sort((a, b) => a.subject.localeCompare(b.subject));
        joinedGroups = list;
        io.emit("groups-list", joinedGroups);
        return joinedGroups;
    } catch (err) {
        return joinedGroups;
    }
}

async function connectToWhatsApp(phoneNumber = null) {
    currentPairingCode = null;
    if (sock) {
        try {
            sock.ev.removeAllListeners();
            sock.ws?.close();
        } catch (e) {}
    }

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        browser: ["Render PTV Studio", "Chrome", "126.0.0"],
        generateHighQualityLinkPreview: false
    });

    if (phoneNumber && !sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const cleanNumber = phoneNumber.replace(/[^0-9]/g, "");
                const code = await sock.requestPairingCode(cleanNumber);
                currentPairingCode = code;
                io.emit("pairing-code", code);
            } catch (err) {
                io.emit("error-msg", "Gagal meminta Pairing Code: " + err.message);
            }
        }, 3000);
    }

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !phoneNumber) {
            currentQR = await QRCode.toDataURL(qr);
            connectionStatus = "qr";
            io.emit("qr", currentQR);
        }

        if (connection === "close") {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            connectionStatus = "disconnected";
            currentQR = null;
            currentPairingCode = null;
            joinedGroups = [];
            io.emit("status", { status: "disconnected" });

            if (shouldReconnect && fs.existsSync(path.join(authDir, "creds.json"))) {
                setTimeout(() => connectToWhatsApp(), 3000);
            } else {
                clearAuthDir();
            }
        } else if (connection === "open") {
            connectionStatus = "connected";
            currentQR = null;
            currentPairingCode = null;
            io.emit("status", {
                status: "connected",
                user: sock.user
            });
            setTimeout(() => fetchUserGroups(), 1500);
        }
    });
}

// Endpoint status runtime Render
app.get("/api/runtime-info", (req, res) => {
    res.json({
        platform: "render",
        storagePath: baseWorkDir,
        persistentDisk: Boolean(process.env.RENDER_DISK_PATH) || fs.existsSync("/var/data"),
        ffmpegAvailable: hasFfmpeg
    });
});

// Download Sesi JSON
app.get("/api/session/download", (req, res) => {
    const bundle = packSessionToJson();
    if (!bundle) {
        return res.status(404).json({ error: "Belum ada sesi aktif yang bisa diunduh." });
    }
    const phone = sock?.user?.id?.split(":")[0] || "whatsapp";
    res.setHeader("Content-Disposition", `attachment; filename="session-render-${phone}.json"`);
    res.setHeader("Content-Type", "application/json");
    res.send(JSON.stringify(bundle, null, 2));
});

// Upload Sesi JSON
app.post("/api/session/upload", sessionUpload.single("sessionFile"), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: "Pilih file session .json terlebih dahulu." });
        }
        const rawText = req.file.buffer.toString("utf-8");
        const parsed = JSON.parse(rawText);

        unpackJsonToSession(parsed);
        await connectToWhatsApp(null);

        res.json({ success: true, message: "Sesi dimuat, menghubungkan ke WhatsApp..." });
    } catch (err) {
        res.status(400).json({ error: "Gagal memuat file sesi: " + err.message });
    }
});

// Refresh & Ambil Daftar Grup yang Diikuti
app.get("/api/groups", async (req, res) => {
    if (!sock || connectionStatus !== "connected") {
        return res.status(400).json({ error: "WhatsApp belum terhubung." });
    }
    const groups = await fetchUserGroups();
    res.json({ groups });
});

// Kirim Catatan Video Bulat (PTV) ke Nomor atau Grup
app.post("/api/send-ptv", upload.single("video"), async (req, res) => {
    let filePath = req.file?.path;
    const convertedPath = filePath ? `${filePath}-ptv.mp4` : null;

    try {
        if (!sock || connectionStatus !== "connected") {
            return res.status(400).json({ error: "WhatsApp belum terhubung!" });
        }
        if (!req.file) {
            return res.status(400).json({ error: "Pilih file video terlebih dahulu!" });
        }

        const { targetType, phoneNumber, groupJid, useXzSelf } = req.body;
        let targetJid = "";

        if (targetType === "group") {
            if (!groupJid || !groupJid.endsWith("@g.us")) {
                return res.status(400).json({ error: "Pilih grup tujuan terlebih dahulu!" });
            }
            targetJid = groupJid;
        } else {
            const cleanPhone = (phoneNumber || "").replace(/[^0-9]/g, "");
            if (!cleanPhone || cleanPhone.length < 8) {
                return res.status(400).json({ error: "Masukkan nomor WhatsApp tujuan yang valid (contoh: 62812xxx)!" });
            }
            targetJid = `${cleanPhone}@s.whatsapp.net`;
        }

        let finalBuffer = fs.readFileSync(filePath);

        if (hasFfmpeg) {
            try {
                await execAsync(
                    `ffmpeg -y -i "${filePath}" -vf "crop='min(iw,ih)':'min(iw,ih)',scale=480:480" -c:v libx264 -preset veryfast -crf 27 -c:a aac -b:a 128k -movflags +faststart "${convertedPath}"`
                );
                if (fs.existsSync(convertedPath)) {
                    finalBuffer = fs.readFileSync(convertedPath);
                }
            } catch (e) {
                // Gunakan file asli jika konversi gagal
            }
        }

        const media = await prepareWAMessageMedia(
            { video: finalBuffer },
            { upload: sock.waUploadToServer }
        );

        media.videoMessage.ptv = true;
        delete media.videoMessage.caption;

        const waMsg = generateWAMessageFromContent(
            targetJid,
            { ptvMessage: media.videoMessage },
            useXzSelf === "true" ? { XzSelf: true } : {}
        );

        await sock.relayMessage(targetJid, waMsg.message, {
            messageId: waMsg.key.id,
            ...(useXzSelf === "true" ? { XzSelf: true } : {})
        });

        res.json({
            success: true,
            target: targetJid,
            messageId: waMsg.key.id
        });
    } catch (err) {
        res.status(500).json({ error: "Gagal mengirim catatan video: " + err.message });
    } finally {
        try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) {}
        try { if (convertedPath && fs.existsSync(convertedPath)) fs.unlinkSync(convertedPath); } catch (e) {}
    }
});

// Keep-alive / Health check untuk Render
app.get("/health", (req, res) => res.status(200).send("OK"));

io.on("connection", (socket) => {
    socket.emit("init", {
        status: connectionStatus,
        qr: currentQR,
        pairingCode: currentPairingCode,
        user: sock?.user || null,
        groups: joinedGroups
    });

    socket.on("start-qr", () => {
        clearAuthDir();
        connectToWhatsApp(null);
    });

    socket.on("start-pairing", (phoneNumber) => {
        clearAuthDir();
        connectToWhatsApp(phoneNumber);
    });

    socket.on("refresh-groups", async () => {
        await fetchUserGroups();
    });

    socket.on("logout", async () => {
        try { if (sock) await sock.logout(); } catch (e) {}
        clearAuthDir();
        joinedGroups = [];
        connectionStatus = "disconnected";
        io.emit("status", { status: "disconnected" });
    });
});

detectFfmpeg().then(() => {
    if (fs.existsSync(path.join(authDir, "creds.json"))) {
        connectToWhatsApp();
    }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, "0.0.0.0", () => {
    console.log(`Render PTV Sender berjalan di port ${PORT}`);
});
