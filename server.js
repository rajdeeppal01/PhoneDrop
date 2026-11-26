const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const WebSocket = require('ws');
const QRCode = require('qrcode');
const notifier = require('node-notifier');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ── Config ────────────────────────────────────────────────────────────────────
const PORT = 7171;
const DROP_DIR = path.join(os.homedir(), 'OneDrive', 'Desktop', 'PhoneDrop');
const TEXTS_FILE = path.join(DROP_DIR, '_texts.json');

// Ensure drop directory exists
fs.mkdirSync(DROP_DIR, { recursive: true });

// ── Helpers ───────────────────────────────────────────────────────────────────
function getLocalIP() {
  const interfaces = os.networkInterfaces();
  let bestIp = null;
  let fallbackIp = 'localhost';

  for (const name of Object.keys(interfaces)) {
    // Skip known virtual machine adapters
    if (name.toLowerCase().includes('vbox') || name.toLowerCase().includes('virtual') || name.toLowerCase().includes('wsl') || name.toLowerCase().includes('vmware')) continue;
    
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        // VirtualBox often uses 192.168.56.x, avoid it
        if (iface.address.startsWith('192.168.56.')) continue;
        
        fallbackIp = iface.address;
        // Prefer standard home network ranges
        if (iface.address.startsWith('192.168.') || iface.address.startsWith('10.')) {
          bestIp = iface.address;
        }
      }
    }
  }
  return bestIp || fallbackIp;
}

function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) client.send(msg);
  });
}

function loadTexts() {
  try {
    return JSON.parse(fs.readFileSync(TEXTS_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveText(entry) {
  const texts = loadTexts();
  texts.unshift(entry);
  fs.writeFileSync(TEXTS_FILE, JSON.stringify(texts.slice(0, 100), null, 2));
}

// ── Multer Storage ────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, DROP_DIR),
  filename: (req, file, cb) => {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const ext = path.extname(file.originalname);
    const base = path.basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, '_')
      .slice(0, 40);
    cb(null, `${ts}_${base}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 500 * 1024 * 1024 } });

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json());

// ── Smart Device Routing for "/" ──────────────────────────────────────────────
app.get('/', (req, res, next) => {
  const host = req.headers.host || '';
  const ua = req.headers['user-agent'] || '';
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');

  // If accessed from localhost or any desktop/laptop browser, serve PC Command Center (qr.html)
  if (isLocal || !isMobile) {
    return res.sendFile(path.join(__dirname, 'public', 'qr.html'));
  }
  // Otherwise (phone camera scanning QR code), serve mobile phone interface (index.html)
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Explicit shortcuts
app.get('/pc', (req, res) => res.sendFile(path.join(__dirname, 'public', 'qr.html')));
app.get('/qr', (req, res) => res.sendFile(path.join(__dirname, 'public', 'qr.html')));
app.get('/phone', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use(express.static(path.join(__dirname, 'public')));
// Serve the drop directory so phones can download files
app.use('/downloads', express.static(DROP_DIR));

// Helper: check if request originated from the local PC
function isRequestFromPc(req) {
  const ip = req.ip || req.connection?.remoteAddress || '';
  const host = req.headers.host || '';
  return (
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === '::ffff:127.0.0.1' ||
    host.startsWith('localhost') ||
    host.startsWith('127.0.0.1') ||
    req.body?.from === 'pc'
  );
}

// ── API: Send text ────────────────────────────────────────────────────────────
app.post('/api/text', (req, res) => {
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Empty text' });

  const fromPc = isRequestFromPc(req);
  const entry = {
    id: Date.now(),
    text: text.trim(),
    time: new Date().toISOString(),
    from: fromPc ? 'pc' : 'phone'
  };
  saveText(entry);

  if (fromPc) {
    // Sent from PC ➔ Deliver to Phone!
    pendingPcItems.unshift({ type: 'pc_text', entry, timestamp: Date.now() });
    if (pendingPcItems.length > 30) pendingPcItems.pop();

    broadcast({ type: 'pc_text', entry });
    console.log(`[PC ➔ PHONE TEXT] ${entry.time} — "${text.slice(0, 60)}" (Phones online: ${connectedPhones})`);
    res.json({ ok: true, entry, delivered: connectedPhones > 0, connectedPhones });
  } else {
    // Sent from Phone ➔ Deliver to PC!
    notifier.notify({
      title: '📱 PhoneDrop — Text received',
      message: text.slice(0, 100),
      sound: true,
      appID: 'PhoneDrop'
    });

    broadcast({ type: 'text', entry });
    console.log(`[PHONE ➔ PC TEXT] ${entry.time} — "${text.slice(0, 60)}"`);
    res.json({ ok: true, entry });
  }
});

// ── API: Upload files ─────────────────────────────────────────────────────────
app.post('/api/files', upload.array('files', 50), (req, res) => {
  if (!req.files || req.files.length === 0)
    return res.status(400).json({ error: 'No files received' });

  const fromPc = isRequestFromPc(req);
  const saved = req.files.map(f => ({
    name: f.filename,
    original: f.originalname,
    size: f.size,
    path: f.path,
    url: `/downloads/${encodeURIComponent(f.filename)}`,
    time: new Date().toISOString()
  }));

  if (fromPc) {
    // Uploaded from PC ➔ Queue and send to Phone!
    pendingPcItems.unshift({ type: 'pc_files', files: saved, timestamp: Date.now() });
    if (pendingPcItems.length > 30) pendingPcItems.pop();

    broadcast({ type: 'pc_files', files: saved });
    console.log(`[PC ➔ PHONE FILES] ${saved.length} file(s) (Phones online: ${connectedPhones})`);
    res.json({ ok: true, files: saved, delivered: connectedPhones > 0, connectedPhones });
  } else {
    // Uploaded from Phone ➔ Save to PC!
    saved.forEach(f => {
      console.log(`[FILE] ${f.time} — ${f.original} → ${f.name}`);
    });

    broadcast({ type: 'files', files: saved });

    const count = saved.length;
    const label = count === 1 ? `"${saved[0].original}"` : `${count} files`;
    notifier.notify({
      title: '📁 PhoneDrop — File received',
      message: `${label} saved to PhoneDrop`,
      sound: true,
      appID: 'PhoneDrop'
    });

    res.json({ ok: true, files: saved });
  }
});

// ── Pending Queue for Disconnected Phones ─────────────────────────────────────
let pendingPcItems = [];

// ── API: PC to Phone (Drag or Workstation on QR screen) ───────────────────────
app.post('/api/pc-to-phone', upload.array('files', 50), (req, res) => {
  if (!req.files || req.files.length === 0)
    return res.status(400).json({ error: 'No files received' });

  const saved = req.files.map(f => ({
    name: f.filename,
    original: f.originalname,
    size: f.size,
    url: `/downloads/${encodeURIComponent(f.filename)}`,
    time: new Date().toISOString()
  }));

  // Store in pending queue (keep last 30 items)
  pendingPcItems.unshift({ type: 'pc_files', files: saved, timestamp: Date.now() });
  if (pendingPcItems.length > 30) pendingPcItems.pop();

  // Broadcast to any active phones
  broadcast({ type: 'pc_files', files: saved });

  console.log(`[PC ➔ PHONE FILES] ${saved.length} file(s) — Phones online: ${connectedPhones}`);
  res.json({
    ok: true,
    files: saved,
    delivered: connectedPhones > 0,
    connectedPhones
  });
});

// ── API: PC to Phone Text ────────────────────────────────────────────────────
app.post('/api/pc-to-phone-text', (req, res) => {
  const { text } = req.body;
  if (!text || !text.trim()) return res.status(400).json({ error: 'Empty text' });

  const entry = {
    id: Date.now(),
    text: text.trim(),
    time: new Date().toISOString(),
    from: 'pc'
  };

  saveText(entry);
  
  // Store in pending queue (keep last 30 items)
  pendingPcItems.unshift({ type: 'pc_text', entry, timestamp: Date.now() });
  if (pendingPcItems.length > 30) pendingPcItems.pop();

  broadcast({ type: 'pc_text', entry });
  console.log(`[PC ➔ PHONE TEXT] ${entry.time} — "${text.slice(0, 60)}" (Phones online: ${connectedPhones})`);

  res.json({
    ok: true,
    entry,
    delivered: connectedPhones > 0,
    connectedPhones
  });
});

// ── API: Pending items for phone ──────────────────────────────────────────────
app.get('/api/pending-for-phone', (req, res) => {
  res.json({ items: pendingPcItems });
});

// ── API: Get history ──────────────────────────────────────────────────────────
app.get('/api/history', (req, res) => {
  res.json({ texts: loadTexts() });
});

// ── API: QR Code ──────────────────────────────────────────────────────────────
app.get('/api/qr', async (req, res) => {
  const url = `http://${getLocalIP()}:${PORT}`;
  const qr = await QRCode.toDataURL(url, { errorCorrectionLevel: 'M', width: 300, margin: 2 });
  res.json({ url, qr });
});

// ── API: List dropped files ───────────────────────────────────────────────────
app.get('/api/files', (req, res) => {
  try {
    const files = fs.readdirSync(DROP_DIR)
      .filter(f => !f.startsWith('_'))
      .map(name => {
        const stat = fs.statSync(path.join(DROP_DIR, name));
        return { name, size: stat.size, time: stat.mtime.toISOString() };
      })
      .sort((a, b) => new Date(b.time) - new Date(a.time))
      .slice(0, 50);
    res.json({ files });
  } catch {
    res.json({ files: [] });
  }
});

// ── WebSocket ─────────────────────────────────────────────────────────────────
let connectedPhones = 0;

wss.on('connection', ws => {
  let isPhone = false;

  ws.on('message', raw => {
    try {
      const data = JSON.parse(raw);
      if (data.type === 'identify' && data.role === 'phone') {
        isPhone = true;
        connectedPhones++;
        console.log(`[WS] Phone connected (Active: ${connectedPhones})`);
        broadcast({ type: 'phone_status', count: connectedPhones });

        // Immediately sync recent pending items to this newly connected phone
        if (pendingPcItems.length > 0) {
          ws.send(JSON.stringify({ type: 'sync_pending', items: pendingPcItems }));
        }
      }
    } catch (e) {}
  });

  // Send current status immediately on connection
  ws.send(JSON.stringify({ type: 'phone_status', count: connectedPhones }));

  ws.on('close', () => {
    if (isPhone) {
      connectedPhones = Math.max(0, connectedPhones - 1);
      console.log(`[WS] Phone disconnected (Active: ${connectedPhones})`);
      broadcast({ type: 'phone_status', count: connectedPhones });
    }
  });
});

// ── Start ─────────────────────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', async () => {
  const ip = getLocalIP();
  const url = `http://${ip}:${PORT}`;
  console.log('\n┌──────────────────────────────────────────┐');
  console.log('│          📱  PhoneDrop is running         │');
  console.log('├──────────────────────────────────────────┤');
  console.log(`│  PC URL : http://localhost:${PORT}          │`);
  console.log(`│  Phone  : ${url.padEnd(31)}│`);
  console.log('│  Drop   : Desktop/PhoneDrop               │');
  console.log('└──────────────────────────────────────────┘');
  console.log('\n  Scan the QR code from your phone browser:\n');

  // Print QR to terminal
  const QRCode2 = require('qrcode');
  const qrText = await QRCode2.toString(url, { type: 'terminal', small: true });
  console.log(qrText);
  console.log(`\n  Or go to: ${url}\n`);

  // Open QR page in default browser
  require('child_process').exec(`start http://localhost:${PORT}/qr.html`);
});
