const crypto = require('crypto');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) throw new Error('Admin password must be 12–256 characters.');
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password, encoded) {
  try {
    const [scheme, n, r, p, saltHex, keyHex] = String(encoded).split('$');
    if (scheme !== 'scrypt' || Number(n) !== 16384 || Number(r) !== 8 || Number(p) !== 1 || !/^[a-f0-9]{32}$/i.test(saltHex) || !/^[a-f0-9]{128}$/i.test(keyHex) || typeof password !== 'string' || password.length > 256) return false;
    const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), 64, { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
    const expected = Buffer.from(keyHex, 'hex');
    return crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}

module.exports = { hashPassword, verifyPassword };
