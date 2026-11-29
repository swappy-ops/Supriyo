// Local configuration script: sets the seller WhatsApp number and rotates the
// admin password. Prints status only — never the password or the hash.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashPassword } = require('../password');

const root = path.join(__dirname, '..');
const envPath = path.join(root, '.env');
const credsPath = path.join(root, 'ADMIN_LOGIN.local.txt');

function replaceEnvValue(text, key, value) {
  const line = new RegExp(`^${key}=.*$`, 'm');
  return line.test(text) ? text.replace(line, `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
}

(async () => {
  let text = fs.readFileSync(envPath, 'utf8');

  const seller = '917982523582';
  const before = (text.match(/^SELLER_WHATSAPP_NUMBER=(.*)$/m) || [])[1] ?? null;
  text = replaceEnvValue(text, 'SELLER_WHATSAPP_NUMBER', seller);
  console.log(`SELLER_WHATSAPP_NUMBER: ${before === seller ? 'already correct' : 'set to configured number (length ' + seller.length + ')'}`);

  const password = `Store-${crypto.randomBytes(15).toString('base64url')}`;
  const hash = await hashPassword(password);
  text = replaceEnvValue(text, 'ADMIN_PASSWORD_HASH', hash);
  fs.writeFileSync(envPath, text, { encoding: 'utf8', mode: 0o600 });

  fs.writeFileSync(credsPath,
    `Saree Store admin login (rotated ${new Date().toISOString()})\r\n` +
    `URL: /admin.html\r\nUsername: admin\r\nPassword: ${password}\r\n\r\n` +
    `Keep this file private (gitignored). To change it: npm run admin:hash, then replace ADMIN_PASSWORD_HASH in .env and restart.\r\n`,
    { encoding: 'utf8', mode: 0o600 });
  console.log(`ADMIN_PASSWORD_HASH: rotated (new scrypt hash written to .env)`);
  console.log(`Admin credentials written to ${path.basename(credsPath)} (gitignored local file).`);
})().catch((error) => { console.error('CONFIG_FAILED: ' + error.message); process.exitCode = 1; });
