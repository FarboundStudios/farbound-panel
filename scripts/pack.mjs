// Construit l'archive de déploiement : release/farbound-panel-<version>.tar.gz (+ somme SHA-256).
// Elle contient le code compilé, l'installeur et la documentation ; les dépendances de
// production sont installées sur le serveur par install.sh (npm ci --omit=dev).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const name = `farbound-panel-${version}`;
const out = path.join(root, 'release');
const stage = path.join(out, name);

console.log('→ compilation…');
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit', shell: true });

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
const items = [
  'package.json', 'package-lock.json', 'edition.json', 'README.md', 'LICENSE', 'HOW_TO_INSTALL.md', 'install.sh', 'uninstall.sh', 'docs', 'helpers', 'modules',
  'server/package.json', 'server/dist', 'web/package.json', 'web/dist',
];
for (const item of items) {
  const src = path.join(root, item);
  if (!existsSync(src)) { console.error(`Fichier manquant : ${item}`); process.exit(1); }
  cpSync(src, path.join(stage, item), { recursive: true });
}

// Les scripts shell doivent être en LF : un CRLF (éditeur ou outil Windows) casse bash sous Linux (« pipefail\r »).
for (const f of ['install.sh', 'uninstall.sh']) {
  const p = path.join(stage, f);
  const txt = readFileSync(p, 'utf8');
  if (txt.includes('\r')) {
    writeFileSync(p, txt.replace(/\r\n?/g, '\n'));
    console.log(`→ fins de ligne converties en LF : ${f}`);
  }
}

const archive = path.join(out, `${name}.tar.gz`);
rmSync(archive, { force: true });
// Chemins relatifs + cwd : GNU tar prendrait « C:\… » pour un hôte distant (host:fichier).
execFileSync('tar', ['-czf', `${name}.tar.gz`, name], { cwd: out, stdio: 'inherit' });
rmSync(stage, { recursive: true, force: true });

const sha = crypto.createHash('sha256').update(readFileSync(archive)).digest('hex');
writeFileSync(`${archive}.sha256`, `${sha}  ${name}.tar.gz\n`);
console.log(`\n✔ ${archive}\n  sha256 : ${sha}`);
