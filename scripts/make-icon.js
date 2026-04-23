// Convert build/icon.png into a multi-resolution build/icon.ico for
// Windows. Run automatically before packaging (see package.json prebuild).
const pngToIco = require('png-to-ico').default;
const fs = require('fs');
const path = require('path');

const pngPath = path.resolve(__dirname, '..', 'src', 'icon.png');
const buildDir = path.resolve(__dirname, '..', 'build');
const icoPath = path.join(buildDir, 'icon.ico');

if (!fs.existsSync(pngPath)) {
  console.error('[icon] source PNG not found at', pngPath);
  process.exit(1);
}
if (!fs.existsSync(buildDir)) fs.mkdirSync(buildDir, { recursive: true });

pngToIco(pngPath)
  .then((buf) => {
    fs.writeFileSync(icoPath, buf);
    console.log('[icon] wrote', icoPath, '(' + (buf.length / 1024).toFixed(1) + ' KB)');
  })
  .catch((err) => {
    console.error('[icon] failed:', err.message);
    process.exit(1);
  });
