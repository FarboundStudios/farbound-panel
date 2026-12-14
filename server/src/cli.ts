/**
 * Outils d'administration en ligne de commande (utilisés par la commande `farboundpanel`) :
 *   node dist/cli.js reset-password [utilisateur]   génère un nouveau mot de passe (défaut : admin)
 *   node dist/cli.js list-users
 */
import crypto from 'node:crypto';
import { destroyUserSessions, hashPassword } from './auth.js';
import { all, one, run } from './db.js';
import type { User } from './types.js';

const [cmd, arg] = process.argv.slice(2);

switch (cmd) {
  case 'reset-password': {
    const username = (arg ?? 'admin').toLowerCase();
    const user = one<User>('SELECT * FROM users WHERE username = ?', username);
    if (!user) {
      console.error(`Utilisateur « ${username} » introuvable.`);
      process.exit(1);
    }
    const password = crypto.randomBytes(15).toString('base64url');
    run('UPDATE users SET password_hash = ?, enabled = 1 WHERE id = ?', hashPassword(password), user.id);
    destroyUserSessions(user.id);
    console.log(`Nouveau mot de passe pour « ${username} » : ${password}`);
    break;
  }
  case 'reset-2fa': {
    const username = (arg ?? 'admin').toLowerCase();
    const user = one<User>('SELECT * FROM users WHERE username = ?', username);
    if (!user) { console.error(`Utilisateur « ${username} » introuvable.`); process.exit(1); }
    run("UPDATE users SET totp_secret_enc = NULL, totp_enabled = 0, totp_recovery = '[]' WHERE id = ?", user.id);
    destroyUserSessions(user.id);
    console.log(`Double authentification désactivée pour « ${username} ».`);
    break;
  }
  case 'list-users':
    for (const u of all<User>('SELECT * FROM users ORDER BY id')) console.log(`${u.username}\t${u.role}\t${u.enabled ? 'actif' : 'désactivé'}\t${u.totp_enabled ? '2FA' : '-'}`);
    break;
  default:
    console.error('Usage : cli.js reset-password [utilisateur] | reset-2fa [utilisateur] | list-users');
    process.exit(cmd ? 1 : 0);
}
