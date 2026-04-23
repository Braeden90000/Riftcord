// Creates a Riftcord.lnk on the user's desktop pointing at the .exe that
// was just produced by @electron/packager. Run automatically by the
// postbuild npm script.
const { execFileSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const exePath = path.resolve(__dirname, '..', 'dist', 'Riftcord-win32-x64', 'Riftcord.exe');
if (!fs.existsSync(exePath)) {
  console.error('[shortcut] exe not found at ' + exePath);
  process.exit(1);
}

const desktop = path.join(os.homedir(), 'Desktop');
const shortcutPath = path.join(desktop, 'Riftcord.lnk');

// PowerShell handles .lnk creation via WScript.Shell. Paths are passed as
// powershell args (single-quoted) to avoid escaping hell.
const ps = [
  '$ws = New-Object -ComObject WScript.Shell',
  "$s = $ws.CreateShortcut('" + shortcutPath.replace(/'/g, "''") + "')",
  "$s.TargetPath = '" + exePath.replace(/'/g, "''") + "'",
  "$s.WorkingDirectory = '" + path.dirname(exePath).replace(/'/g, "''") + "'",
  '$s.Save()',
].join('; ');

try {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
  console.log('[shortcut] created: ' + shortcutPath);
  console.log('[shortcut] target:  ' + exePath);
} catch (e) {
  console.error('[shortcut] failed:', e.message);
  process.exit(1);
}
