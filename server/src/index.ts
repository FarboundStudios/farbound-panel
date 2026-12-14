import crypto from 'node:crypto';
import fs from 'node:fs';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { HOST, MOCK, NGINX_DIR, PORT, SYSTEM_AVAILABLE, WEB_DIST } from './config.js';
import { refreshCerts, startCertMaintenance } from './services/systemJobs.js';
import { hashPassword, requireAuth } from './auth.js';
import { all, one, run } from './db.js';
import type { Site } from './types.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import siteRoutes from './routes/sites.js';
import databaseRoutes from './routes/databases.js';
import runtimeRoutes from './routes/runtimes.js';
import ftpRoutes from './routes/ftp.js';
import securityRoutes from './routes/security.js';
import mailRoutes from './routes/mail.js';
import systemRoutes from './routes/system.js';
import cronRoutes from './routes/cron.js';
import fileRoutes from './routes/files.js';
import backupRoutes, { notifyResult, setBackupNotifier } from './routes/backups.js';
import monitorRoutes from './routes/monitor.js';
import gitRoutes from './routes/git.js';
import aboutRoutes from './routes/about.js';
import redirectRoutes from './routes/redirects.js';
import diskUsageRoutes from './routes/diskUsage.js';
import moduleRoutes from './routes/modules.js';
import { bootInstances, stopAllInstances } from './services/modules.js';
import siteRuleRoutes from './routes/siteRules.js';
import { notify, startMonitor } from './services/monitor.js';
import { startBackupScheduler } from './services/backup.js';
import activityRoutes from './routes/activity.js';
import { purgeActivity, registerActivityHooks } from './services/activity.js';
import { startScheduler } from './services/cron.js';
import { isGloballyBlocked } from './services/ipRules.js';
import { isIpBanned } from './auth.js';
import * as ftp from './services/ftp.js';
import * as fpm from './services/fpm.js';
import { refreshAll } from './services/runtimes.js';
import { applyAll } from './services/nginx.js';
import { systemInfo } from './services/system.js';
import { edition } from './services/edition.js';
import { brandLogo, getBrand } from './services/brand.js';
import { checkUpdate } from './services/updates.js';
import { requireAdmin } from './auth.js';
import * as pm from './services/processManager.js';

function seed() {
  if (!one('SELECT 1 FROM plans LIMIT 1')) {
    run(`INSERT INTO plans (name, max_sites, max_databases, max_mailboxes, max_ftp, max_ram_mb, allowed_types)
         VALUES ('Starter', 2, 1, 0, 1, 512, 'static,php,node'), ('Pro', 10, 10, 20, 5, 2048, 'static,php,node')`);
  }
  if (!one('SELECT 1 FROM users WHERE role = ?', 'admin')) {
    const password = process.env.ADMIN_PASSWORD ?? crypto.randomBytes(12).toString('base64url');
    run('INSERT INTO users (username, password_hash, role, created_at) VALUES (?,?,?,?)', 'admin', hashPassword(password), 'admin', Date.now());
    console.log('\n================ Compte administrateur créé ================');
    console.log(`  utilisateur : admin`);
    console.log(`  mot de passe : ${password}`);
    console.log('  (affiché une seule fois — changez-le après connexion)');
    console.log('============================================================\n');
  }
}
seed();

// Journal : « warn » par défaut (une ligne par requête à chaque clic remplissait journald pour rien) ; LOG_LEVEL=info pour le détail.
const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' }, trustProxy: process.env.TRUST_PROXY === '1' });
await app.register(cookie);

app.addHook('onSend', async (_req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'same-origin');
});

// Liste de blocage globale et bannissements automatiques : appliqués aussi à l'API du panel.
app.addHook('onRequest', async (req, reply) => {
  if (isGloballyBlocked(req.ip) || isIpBanned(req.ip)) return reply.code(403).send({ error: 'Adresse IP bloquée' });
});

// Protection CSRF : en plus de SameSite=Strict, on refuse les écritures dont l'Origin diffère de l'hôte.
app.addHook('onRequest', async (req, reply) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try {
      ok = new URL(origin).host === req.headers.host;
    } catch {
      /* origine illisible */
    }
    if (!ok) return reply.code(403).send({ error: 'Origine refusée' });
  }
});

await app.register(
  async (api) => {
    registerActivityHooks(api);
    await api.register(authRoutes);
    await api.register(activityRoutes);
    await api.register(userRoutes);
    await api.register(siteRoutes);
    await api.register(databaseRoutes);
    await api.register(runtimeRoutes);
    await api.register(ftpRoutes);
    await api.register(securityRoutes);
    await api.register(mailRoutes);
    await api.register(systemRoutes);
    await api.register(cronRoutes);
    await api.register(fileRoutes);
    await api.register(backupRoutes);
    await api.register(monitorRoutes);
    await api.register(gitRoutes);
    await api.register(aboutRoutes);
    await api.register(redirectRoutes);
    await api.register(diskUsageRoutes);
    await api.register(moduleRoutes);
    await api.register(siteRuleRoutes);
    // Public : permet à l'interface (même avant connexion) de savoir s'il faut afficher le lien de don.
    api.get('/edition', async () => { const e = edition(); return { edition: e.edition, donate: e.donate, repo: e.repo, version: e.version, brand: getBrand() }; });
    // Logo de l'installation (public : affiché sur la page de connexion). Un SVG est servi sans script possible.
    api.get('/brand/logo', async (_req, reply) => {
      const l = brandLogo();
      if (!l) return reply.code(404).send({ error: 'Pas de logo' });
      return reply.header('Content-Type', l.type).header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox").send(fs.createReadStream(l.file));
    });
    api.get('/update', { preHandler: requireAdmin }, async (req) => checkUpdate((req.query as { force?: string }).force === '1'));
    api.get('/system', { preHandler: requireAuth }, async () => ({ ...(await systemInfo()), mock: MOCK, nginxDir: NGINX_DIR }));
  },
  { prefix: '/api' },
);

if (fs.existsSync(WEB_DIST)) {
  await app.register(fastifyStatic, { root: WEB_DIST });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Introuvable' });
    return reply.sendFile('index.html');
  });
}

// Relance des sites marqués « démarrage automatique ».
for (const s of all<Site>('SELECT * FROM sites WHERE autostart = 1 AND type = ?', 'node')) {
  try {
    pm.startSite(s);
  } catch (e) {
    app.log.warn(`Autostart ${s.domain} : ${(e as Error).message}`);
  }
}

if (edition().edition === 'community') bootInstances();   // modules : instances à démarrage automatique
void fpm.reconcile();
// Régénère la configuration nginx de tous les sites au démarrage : après une mise à jour du panel, les sites existants
// reçoivent ainsi les correctifs du gabarit (ordre des règles, page hors ligne…) sans qu'on ait à les modifier un par un.
void applyAll().catch((e: Error) => app.log.warn(`Régénération nginx au démarrage : ${e.message}`));
void ftp.boot();
startScheduler();
setBackupNotifier((ok, summary) => { if (!ok) void notify('Sauvegarde échouée', summary, 'error', { category: 'backups' }); });
startBackupScheduler((ok, summary) => notifyResult(ok, summary));
startMonitor();
purgeActivity();
setInterval(() => purgeActivity(), 24 * 3600_000).unref();
// Certificats HTTPS : la date d'expiration affichée suit les renouvellements automatiques de certbot.
if (SYSTEM_AVAILABLE) {
  setInterval(() => void refreshCerts().catch(() => undefined), 24 * 3600_000).unref();
  setTimeout(() => void refreshCerts().catch(() => undefined), 30_000).unref();
  startCertMaintenance();   // renouvellements Let's Encrypt + certificat auto-signé du panel, chaque jour
}
// Vérification périodique des mises à jour de versions (6 h).
setInterval(() => void refreshAll(), 6 * 3600_000).unref();

async function shutdown() {
  await pm.stopAll();
  await stopAllInstances().catch(() => undefined);
  await fpm.stopAll();
  await ftp.stop().catch(() => {});
  await app.close();
  process.exit(0);
}
// SIGHUP (hook de renouvellement du certificat) : relit le certificat TLS du FTP sans toucher aux sites.
process.on('SIGHUP', () => void ftp.boot());
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: PORT, host: HOST });
