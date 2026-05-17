const fs = require('fs');
const required = ['src/server.js', 'public/index.html', 'README.md', 'package.json'];
for (const f of required) {
  if (!fs.existsSync(f)) throw new Error(`Missing ${f}`);
}
console.log('Smoke test OK');
