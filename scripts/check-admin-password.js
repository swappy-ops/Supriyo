// Local diagnostic: checks whether a known/weak admin password is still active.
// Prints only match results, never the hash or password values.
const fs = require('fs');
const path = require('path');
const { verifyPassword } = require('../password');

const envPath = path.join(__dirname, '..', '.env');
const env = fs.readFileSync(envPath, 'utf8');
const hash = (env.match(/^ADMIN_PASSWORD_HASH=(.*)$/m) || [])[1] || '';

const candidates = [
  'change-me', 'change-me-change-me', 'change-me-please', 'changeme12345',
  'admin', 'admin123', 'admin123456', 'password', 'password123',
  'Admin@123', 'Admin@123456', 'saree-store', 'saree store123',
  '123456789012', 'qwerty123456', 'letmein12345',
];

(async () => {
  if (!hash) { console.log('RESULT: no ADMIN_PASSWORD_HASH configured'); return; }
  let matched = null;
  for (const candidate of candidates) {
    if (await verifyPassword(candidate, hash)) { matched = candidate; break; }
  }
  console.log(`RESULT: ${matched ? 'WEAK_KNOWN_PASSWORD_ACTIVE' : 'NO_KNOWN_CANDIDATE_MATCHED'}`);
  console.log(`HASH_FORMAT_OK: ${/^scrypt\$16384\$8\$1\$/.test(hash)}`);
})();
