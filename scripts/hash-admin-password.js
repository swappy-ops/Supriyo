const { hashPassword } = require('../password');

if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
  console.error('Run this command in an interactive terminal so the password is not echoed.');
  process.exit(1);
}

process.stdout.write('Admin password (minimum 12 characters): ');
process.stdin.setRawMode(true);
process.stdin.resume();
let password = '';
process.stdin.on('data', async (chunk) => {
  for (const char of chunk.toString()) {
    if (char === '\u0003') { process.stdout.write('\nCancelled.\n'); process.exit(1); }
    if (char === '\r' || char === '\n') {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
      try {
        const result = await hashPassword(password);
        process.stdout.write(`ADMIN_PASSWORD_HASH=${result}\nCopy this value to your hosting environment; do not commit it.\n`);
      } catch (error) { console.error(error.message); process.exitCode = 1; }
      password = '';
      return;
    }
    if (char === '\u007f' || char === '\b') { password = password.slice(0, -1); continue; }
    if (char >= ' ' && char !== '\u007f') password += char;
  }
});
