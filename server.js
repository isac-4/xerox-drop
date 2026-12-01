// Print Counter (QR file drop): zero-dependency Node server.
// Customer (phone) opens /      → uploads files. Same Wi-Fi by default; any network with ONLINE=1 (Cloudflare tunnel).
// Shop (this computer only) opens /shop → previews, prints via CUPS `lp`, files auto-delete.

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// Settings come from flags (work on every OS) or environment variables: --online / ONLINE=1, --dry-run / DRY_RUN=1,
// --ttl=N / TTL_MIN=N, --port=N / PORT=N, --public-url=URL / PUBLIC_URL=URL.
const flag = (name) => process.argv.includes(`--${name}`);
const opt = (name) => { const a = process.argv.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : undefined; };

const PORT = Number(opt('port') || process.env.PORT || 4848);
const TTL_MIN = Number(opt('ttl') || process.env.TTL_MIN || 10);  // unprinted files deleted after this
const KEEP_HISTORY_MIN = 30;                                 // deleted-job cards stay on the dashboard this long
const DRY_RUN = flag('dry-run') || process.env.DRY_RUN === '1';                 // simulate printing (no paper)
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_FILES = 5;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Online mode: customers can upload from any network (mobile data) through a Cloudflare tunnel.
//   ONLINE=1          start a free quick tunnel (random https://….trycloudflare.com address, new on every start)
//   PUBLIC_URL=https://print.example.com   use a fixed address you have set up yourself (a named tunnel)
const ONLINE = flag('online') || process.env.ONLINE === '1';
const PUBLIC_URL = opt('public-url') || process.env.PUBLIC_URL;
let publicUrl = PUBLIC_URL ? PUBLIC_URL.replace(/\/$/, '') : null;
let tunnelState = publicUrl ? 'ready' : ONLINE ? 'starting' : 'off';
let tunnelError = null;

// Limits that matter once the upload page is reachable from the internet.
const LIMITS = {
  perClient: 10,                  // uploads per client …
  perClientWindowMs: 10 * 60_000, // … per 10 minutes
  activeJobs: 40,                 // jobs waiting to be printed
  diskBytes: 300 * 1024 * 1024,   // customer files on disk at once
  concurrentUploads: 4,           // uploads being received at the same moment (each is held in memory)
};
const uploadLog = new Map();      // client → [timestamps]
let uploadsInFlight = 0;

const ALLOWED = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
};

/** @type {Map<string, any>} */
const jobs = new Map();
const sseClients = new Set();

// ---------- helpers ----------
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'cf-connecting-ip', 'cf-ray', 'x-real-ip'];

// The shop dashboard is for this computer only. A tunnel also connects from this computer, so the socket
// address alone is not enough: the request must name localhost as its host and carry no proxy headers.
// The Host check also stops DNS-rebinding pages from reaching the dashboard.
function isShopRequest(req) {
  if (!LOOPBACK.has(req.socket.remoteAddress || '')) return false;
  if (PROXY_HEADERS.some(h => h in req.headers)) return false;
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return false;
  // Writes must come from the dashboard itself, not from another site the shop owner has open.
  if (req.method !== 'GET' && req.headers.origin) {
    const o = String(req.headers.origin).toLowerCase();
    if (!/^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(o)) return false;
  }
  return true;
}

// Who is uploading, for the per-client limit. Through the tunnel every request comes from 127.0.0.1,
// so use the address Cloudflare reports instead.
function clientId(req) {
  const a = req.socket.remoteAddress || '';
  if (LOOPBACK.has(a) && req.headers['cf-connecting-ip']) return String(req.headers['cf-connecting-ip']);
  return a;
}

function rateLimited(id) {
  const now = Date.now();
  const recent = (uploadLog.get(id) || []).filter(t => now - t < LIMITS.perClientWindowMs);
  uploadLog.set(id, recent);
  return recent.length >= LIMITS.perClient;
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body) : body);
}

// Trust the file's bytes, not the browser's label.
function sniffType(buf) {
  if (buf.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

function pickupCode() {
  const used = new Set([...jobs.values()].filter(j => j.status !== 'deleted').map(j => j.code));
  let c;
  do { c = String(crypto.randomInt(1000, 10000)); } while (used.has(c));
  return c;
}

function publicJob(j, forShop) {
  const base = {
    id: forShop ? j.id : undefined,
    code: j.code,
    status: j.status,
    createdAt: j.createdAt,
    expiresAt: j.expiresAt,
    printedAt: j.printedAt,
    deletedAt: j.deletedAt,
    deleteReason: j.deleteReason,
    error: j.error,
    options: j.options,
    files: j.files.map((f, i) => ({ i, name: f.name, size: f.size, type: f.type, onDisk: f.onDisk })),
  };
  if (forShop) base.name = j.name;
  return base;
}

async function filesOnDisk() {
  try { return (await fsp.readdir(UPLOAD_DIR)).filter(n => !n.startsWith('.')).length; }
  catch { return 0; }
}

async function broadcast() {
  const payload = JSON.stringify({
    jobs: [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).map(j => publicJob(j, true)),
    filesOnDisk: await filesOnDisk(),
    online: { state: tunnelState, url: publicUrl, error: tunnelError },
    now: Date.now(),
  });
  for (const res of sseClients) res.write(`data: ${payload}\n\n`);
}

async function deleteJobFiles(job, reason) {
  if (job.status === 'deleted') return;
  for (const f of job.files) {
    try { await fsp.rm(f.path, { force: true }); } catch {}
    f.onDisk = fs.existsSync(f.path);
  }
  job.status = 'deleted';
  job.deleteReason = reason;
  job.deletedAt = Date.now();
  console.log(`[delete] job ${job.code} (${reason}) — ${job.files.length} file(s) removed`);
  broadcast();
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30000 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout.trim()));
  });
}

// Stand-in for paper when there's no printer: the "printout" lands in a Desktop folder and opens in Preview.
const DEMO_PRINTER = 'Demo printer (Desktop › Print Tray)';
const TRAY_DIR = path.join(os.homedir(), 'Desktop', 'Print Tray');

async function listPrinters() {
  if (DRY_RUN) return { printers: ['Simulated printer (DRY_RUN)'], default: 'Simulated printer (DRY_RUN)', dryRun: true };
  let printers = [], def = null;
  try { printers = (await run('lpstat', ['-e'])).split('\n').filter(Boolean); } catch {}
  try { const m = (await run('lpstat', ['-d'])).match(/destination:\s*(\S+)/); if (m) def = m[1]; } catch {}
  printers.push(DEMO_PRINTER);
  return { printers, default: def || DEMO_PRINTER, dryRun: false, demoTray: TRAY_DIR };
}

async function printToTray(job, f) {
  await fsp.mkdir(TRAY_DIR, { recursive: true });
  const safe = f.name.replace(/[/\\:]/g, '-');
  const dest = path.join(TRAY_DIR, `${job.code} · ${job.options.copies}x · ${safe}`);
  await fsp.copyFile(f.path, dest);
  await new Promise(r => setTimeout(r, 1500));   // feels like a printer warming up
  console.log('[demo print]', dest);
  return dest;
}

async function readBody(req, limit) {
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Upload too large (max 25 MB total)'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const bytesOnDisk = () => [...jobs.values()].reduce((s, j) => s + j.files.reduce((t, f) => t + (f.onDisk ? f.size : 0), 0), 0);
const activeJobs = () => [...jobs.values()].filter(j => j.status === 'waiting' || j.status === 'printing').length;

// ---------- route handlers ----------
async function handleUpload(req, res) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > MAX_BYTES + 64 * 1024) return send(res, 413, { error: 'Upload too large (max 25 MB total)' });
  const who = clientId(req);
  if (rateLimited(who)) return send(res, 429, { error: 'Too many uploads from this phone. Please wait a few minutes.' });
  if (activeJobs() >= LIMITS.activeJobs || bytesOnDisk() + len > LIMITS.diskBytes) {
    return send(res, 503, { error: 'The shop queue is full right now. Please try again in a few minutes.' });
  }
  if (uploadsInFlight >= LIMITS.concurrentUploads) return send(res, 503, { error: 'The shop is busy. Please try again in a moment.' });
  uploadsInFlight++;
  try {
    const ok = await receiveUpload(req, res);
    if (ok) uploadLog.get(who).push(Date.now());
  } finally {
    uploadsInFlight--;
  }
}

async function receiveUpload(req, res) {

  const body = await readBody(req, MAX_BYTES + 64 * 1024);
  const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] || '' }, body })
    .formData()
    .catch(() => null);
  if (!form) return send(res, 400, { error: 'Could not read the upload' });

  const uploads = form.getAll('file').filter(f => typeof f === 'object' && f.size > 0);
  if (!uploads.length) return send(res, 400, { error: 'Choose at least one file' });
  if (uploads.length > MAX_FILES) return send(res, 400, { error: `Up to ${MAX_FILES} files at a time` });

  const copies = Math.min(20, Math.max(1, parseInt(form.get('copies'), 10) || 1));
  const color = form.get('color') === 'color' ? 'color' : 'mono';
  const sides = form.get('sides') === 'two' ? 'two' : 'one';
  const name = String(form.get('name') || '').trim().slice(0, 40) || 'Customer';

  const id = crypto.randomBytes(16).toString('hex');
  const files = [];
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  for (const [i, f] of uploads.entries()) {
    const buf = Buffer.from(await f.arrayBuffer());
    const type = sniffType(buf);
    if (!type) {
      for (const done of files) await fsp.rm(done.path, { force: true });
      return send(res, 415, { error: `"${f.name}" isn't a PDF, JPG or PNG` });
    }
    const p = path.join(UPLOAD_DIR, `${id}-${i}${ALLOWED[type]}`);
    await fsp.writeFile(p, buf, { mode: 0o600 });
    files.push({ name: String(f.name).slice(0, 120), size: buf.length, type, path: p, onDisk: true });
  }

  const now = Date.now();
  const job = {
    id, code: pickupCode(), name, files,
    options: { copies, color, sides },
    status: 'waiting', createdAt: now, expiresAt: now + TTL_MIN * 60_000,
  };
  jobs.set(id, job);
  console.log(`[upload] job ${job.code} from ${name}: ${files.map(f => f.name).join(', ')}`);
  broadcast();
  send(res, 201, { id, code: job.code, expiresAt: job.expiresAt });
  return true;
}

async function handlePrint(job, printer, res) {
  if (job.status !== 'waiting') return send(res, 409, { error: `Job is ${job.status}` });
  job.status = 'printing'; job.error = undefined; broadcast();
  const { copies, color, sides } = job.options;
  try {
    if (printer === DEMO_PRINTER) {
      const outs = [];
      for (const f of job.files) outs.push(await printToTray(job, f));
      run('open', ['-g', ...outs]).catch(() => {});   // show the "printout" in Preview
      job.status = 'printed'; job.printedAt = Date.now(); broadcast();
      await deleteJobFiles(job, 'printed');
      return send(res, 200, { ok: true });
    }
    for (const f of job.files) {
      const args = ['-n', String(copies), '-t', `Drop ${job.code} — ${f.name}`,
        '-o', `print-color-mode=${color === 'color' ? 'color' : 'monochrome'}`,
        '-o', `sides=${sides === 'two' ? 'two-sided-long-edge' : 'one-sided'}`];
      if (f.type.startsWith('image/')) args.push('-o', 'fit-to-page');
      if (printer) args.push('-d', printer);
      args.push(f.path);
      if (DRY_RUN) { await new Promise(r => setTimeout(r, 1200)); console.log('[dry-run] lp', args.join(' ')); }
      else console.log('[print]', await run('lp', args));
    }
    // lp hands CUPS its own spool copy, so our copy can go right away.
    job.status = 'printed'; job.printedAt = Date.now(); broadcast();
    await deleteJobFiles(job, 'printed');
    send(res, 200, { ok: true });
  } catch (e) {
    job.status = 'waiting';
    job.error = /No default destination|does not exist|Unknown/i.test(e.message)
      ? 'No printer found. Add one in System Settings → Printers & Scanners.' : e.message;
    broadcast();
    send(res, 500, { error: job.error });
  }
}

async function serveStatic(res, file) {
  try {
    const data = await fsp.readFile(path.join(PUBLIC_DIR, file));
    send(res, 200, data, { 'Content-Type': 'text/html; charset=utf-8' });
  } catch { send(res, 404, 'Not found'); }
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // Customer-facing (any device on the Wi-Fi, or anyone with the tunnel address)
    if (req.method === 'GET' && (p === '/' || p === '/drop')) return serveStatic(res, 'drop.html');
    if (req.method === 'POST' && p === '/api/upload') return await handleUpload(req, res);
    if (req.method === 'GET' && p.startsWith('/api/status/')) {
      const job = jobs.get(p.split('/')[3]);
      return job ? send(res, 200, publicJob(job, false)) : send(res, 404, { error: 'Not found — it may have been cleared' });
    }

    // Shop-only (this computer)
    if (p === '/shop' || p.startsWith('/api/shop/')) {
      // Same answer as an unknown page, so the public address doesn't reveal that a dashboard exists.
      if (!isShopRequest(req)) return send(res, 404, 'Not found');
      if (req.method === 'GET' && p === '/shop') return serveStatic(res, 'shop.html');
      if (req.method === 'GET' && p === '/api/shop/info') {
        return send(res, 200, {
          lan: lanAddresses(), port: PORT, ttlMin: TTL_MIN,
          online: { state: tunnelState, url: publicUrl, error: tunnelError },
          ...(await listPrinters()),
        });
      }
      if (req.method === 'GET' && p === '/api/shop/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return broadcast();
      }
      const m = p.match(/^\/api\/shop\/jobs\/([0-9a-f]{32})(?:\/(print|delete|file\/(\d+)))?$/);
      const job = m && jobs.get(m[1]);
      if (!job) return send(res, 404, { error: 'Unknown job' });
      if (req.method === 'POST' && m[2] === 'print') {
        const body = JSON.parse((await readBody(req, 4096)).toString() || '{}');
        return await handlePrint(job, body.printer, res);
      }
      if (req.method === 'POST' && m[2] === 'delete') { await deleteJobFiles(job, 'shop'); return send(res, 200, { ok: true }); }
      if (req.method === 'GET' && m[2]?.startsWith('file/')) {
        const f = job.files[Number(m[3])];
        if (!f || !fs.existsSync(f.path)) return send(res, 410, 'This file has been deleted.');
        return send(res, 200, await fsp.readFile(f.path), { 'Content-Type': f.type, 'Content-Disposition': 'inline' });
      }
    }
    send(res, 404, 'Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong' });
  }
});

// Sweeper: expire unprinted jobs, forget old history.
setInterval(() => {
  const now = Date.now();
  for (const job of jobs.values()) {
    if (job.status === 'waiting' && now >= job.expiresAt) deleteJobFiles(job, 'expired');
    if (job.status === 'deleted' && now - job.deletedAt > KEEP_HISTORY_MIN * 60_000) jobs.delete(job.id);
  }
}, 1000);


// ---------- online mode (Cloudflare quick tunnel) ----------
let tunnel = null;
function findCloudflared() {
  const local = path.join(__dirname, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  if (process.env.CLOUDFLARED) return process.env.CLOUDFLARED;
  if (fs.existsSync(local)) return local;
  return 'cloudflared'; // on PATH
}

function startTunnel() {
  const bin = findCloudflared();
  tunnel = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const onLine = (buf) => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !publicUrl) {
      publicUrl = m[0]; tunnelState = 'ready'; tunnelError = null;
      console.log(`  Online:          ${publicUrl}/   (works from any network)\n`);
      broadcast();
    }
  };
  tunnel.stdout.on('data', onLine);
  tunnel.stderr.on('data', onLine);
  tunnel.on('error', (e) => {
    tunnelState = 'error';
    tunnelError = e.code === 'ENOENT'
      ? 'cloudflared is not installed (run: npm run setup), so the shop is reachable on this Wi-Fi only.'
      : `The tunnel could not start: ${e.message}`;
    console.error(`  ${tunnelError}`);
    broadcast();
  });
  tunnel.on('exit', (code) => {
    if (tunnelState === 'error') return;
    publicUrl = null; tunnelState = 'error';
    tunnelError = `The tunnel stopped (code ${code}). Restart the server to go online again.`;
    console.error(`  ${tunnelError}`);
    broadcast();
  });
}

const shutdown = () => {
  if (tunnel) tunnel.kill();
  fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use. Another copy of this server is probably running.`);
    console.error(`  Stop it (Ctrl+C in its window), or find it with: lsof -i :${PORT}\n`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, '0.0.0.0', () => {
  // Start clean (only once we own the port, so a duplicate launch can't wipe a running server's queue).
  fs.rmSync(UPLOAD_DIR, { recursive: true, force: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
  const lan = lanAddresses();
  console.log(`\n  Print Counter${DRY_RUN ? '  (DRY_RUN: printing is simulated)' : ''}`);
  console.log(`  Shop dashboard:  http://localhost:${PORT}/shop`);
  for (const ip of lan) console.log(`  Same Wi-Fi:      http://${ip}:${PORT}/`);
  if (publicUrl) console.log(`  Online:          ${publicUrl}/`);
  console.log(`  Unprinted files auto-delete after ${TTL_MIN} min.\n`);
  if (ONLINE && !publicUrl) { console.log('  Starting the online link…'); startTunnel(); }
});
