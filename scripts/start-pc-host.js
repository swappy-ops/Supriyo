const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { hashPassword } = require('../password');

const root = path.resolve(__dirname, '..');
const envPath = path.join(root, '.env');

function replaceEnvValue(text, key, value) {
  const line = new RegExp(`^${key}=.*$`, 'm');
  return line.test(text) ? text.replace(line, `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
}

async function ensureEnvFile() {
  if (!fs.existsSync(envPath)) {
    const examplePath = path.join(root, '.env.example');
    if (!fs.existsSync(examplePath)) throw new Error('Missing both .env and .env.example; cannot start safely.');
    const password = `Dev-${crypto.randomBytes(18).toString('base64url')}`;
    let contents = fs.readFileSync(examplePath, 'utf8');
    contents = replaceEnvValue(contents, 'SESSION_SECRET', crypto.randomBytes(48).toString('hex'));
    contents = replaceEnvValue(contents, 'ADMIN_PASSWORD_HASH', await hashPassword(password));
    fs.writeFileSync(envPath, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    console.warn('\n⚠️  No .env file was found. Created one from .env.example with a fresh session secret.');
    console.warn('⚠️  Temporary development admin login — username: admin');
    console.warn(`⚠️  Temporary development admin password: ${password}`);
    console.warn('⚠️  This password is for local setup only. Change it before sharing the tunnel or using real payments.\n');
  }
  let contents = fs.readFileSync(envPath, 'utf8');
  if (!/^SESSION_SECRET=.+$/m.test(contents)) {
    contents = replaceEnvValue(contents, 'SESSION_SECRET', crypto.randomBytes(48).toString('hex'));
    fs.writeFileSync(envPath, contents, { encoding: 'utf8', mode: 0o600 });
    console.warn('⚠️  Generated SESSION_SECRET in the existing .env file.');
  }
}

function tunnelUrlFrom(text) {
  return String(text || '').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)?.[0] || null;
}

async function main() {
  await ensureEnvFile();
  require('dotenv').config({ path: envPath });
  process.env.PORT = String(Number(process.env.PORT) || 3000);
  process.env.DATABASE_PATH ||= './data/store.sqlite';
  process.env.PUBLIC_URL ||= `http://localhost:${process.env.PORT}`;

  const { startServer, setPublicUrl } = require('../server');
  const { createStartupBackup } = require('../db');
  const backup = await createStartupBackup();
  if (backup) console.log(`SQLite startup backup created: ${path.relative(root, backup)}`);
  const server = startServer(Number(process.env.PORT));
  const local = `http://localhost:${process.env.PORT}`;
  let tunnelProcess = null;

  const version = spawnSync('cloudflared', ['--version'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (version.error || version.status !== 0) {
    console.log(`\nStorefront: ${local}`);
    console.log(`Admin:      ${local}/admin.html`);
    console.warn('\n⚠️  cloudflared is not installed; the local server will keep running without a public tunnel.');
    if (process.platform === 'win32') console.warn('Install command: winget install --id Cloudflare.cloudflared');
    else if (process.platform === 'darwin') console.warn('Install command: brew install cloudflared');
    else console.warn('Install cloudflared: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    console.warn('Cashfree webhooks require a publicly reachable HTTPS URL. Do not use localhost for Cashfree.\n');
  } else {
    console.log(`cloudflared: ${String(version.stdout || version.stderr).trim()}`);
    tunnelProcess = spawn('cloudflared', ['tunnel', '--url', local], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let found = false;
    const consume = (chunk) => {
      const text = chunk.toString();
      process.stdout.write(text);
      const url = tunnelUrlFrom(text);
      if (url && !found) {
        found = true;
        setPublicUrl(url);
        console.log('\nPublic tunnel is live:');
        console.log(`Storefront:          ${url}`);
        console.log(`Admin:               ${url}/admin.html`);
        console.log(`Cashfree Webhook URL: ${url}/api/webhooks/cashfree`);
        console.log('Runtime PUBLIC_URL updated; new Cashfree checkouts will use this tunnel URL.\n');
      }
    };
    tunnelProcess.stdout.on('data', consume);
    tunnelProcess.stderr.on('data', consume);
    tunnelProcess.on('error', (error) => console.error(`cloudflared failed to start: ${error.message}. Local server remains available at ${local}`));
    tunnelProcess.on('exit', (code) => {
      console.warn(`cloudflared exited (${code}); local server remains available at ${local}`);
    });
  }

  console.log(`Local server: ${local}`);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    tunnelProcess?.kill();
    server.close(() => {
      require('../db').db.close();
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (require.main === module) main().catch((error) => {
  console.error(`PC host startup failed: ${error.message}`);
  process.exitCode = 1;
});

module.exports = { ensureEnvFile, tunnelUrlFrom };
