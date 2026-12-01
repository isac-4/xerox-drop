// Downloads Cloudflare's official cloudflared into ./bin for online mode (`npm run online`).
// Not needed for Wi-Fi-only use. Skips the download when cloudflared is already in ./bin or on PATH.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
const ASSETS = {
  'darwin-arm64': { file: 'cloudflared-darwin-arm64.tgz', tgz: true },
  'darwin-x64': { file: 'cloudflared-darwin-amd64.tgz', tgz: true },
  'linux-x64': { file: 'cloudflared-linux-amd64' },
  'linux-arm64': { file: 'cloudflared-linux-arm64' },
  'linux-arm': { file: 'cloudflared-linux-arm' },
  'win32-x64': { file: 'cloudflared-windows-amd64.exe' },
};

const isWin = process.platform === 'win32';
const binDir = path.join(__dirname, '..', 'bin');
const target = path.join(binDir, isWin ? 'cloudflared.exe' : 'cloudflared');

function onPath() {
  try { execFileSync(isWin ? 'where' : 'which', ['cloudflared'], { stdio: 'ignore' }); return true; } catch { return false; }
}

async function main() {
  if (fs.existsSync(target)) return console.log(`cloudflared is already in ${path.relative(process.cwd(), target)}`);
  if (onPath()) return console.log('cloudflared is already installed on this computer.');

  const asset = ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) {
    console.error(`No cloudflared download for ${process.platform}-${process.arch}. Install it from`);
    console.error('https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    process.exit(1);
  }

  console.log(`Downloading ${asset.file} from github.com/cloudflare/cloudflared …`);
  const res = await fetch(BASE + asset.file);
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.mkdirSync(binDir, { recursive: true });

  if (asset.tgz) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-'));
    const archive = path.join(tmp, asset.file);
    fs.writeFileSync(archive, buf);
    execFileSync('tar', ['-xzf', archive, '-C', tmp]);
    fs.copyFileSync(path.join(tmp, 'cloudflared'), target);
    fs.rmSync(tmp, { recursive: true, force: true });
  } else {
    fs.writeFileSync(target, buf);
  }
  if (!isWin) fs.chmodSync(target, 0o755);

  const version = execFileSync(target, ['--version']).toString().trim();
  console.log(`Installed ${version} → ${path.relative(process.cwd(), target)}`);
}

main().catch((e) => { console.error(`setup: ${e.message}`); process.exit(1); });
