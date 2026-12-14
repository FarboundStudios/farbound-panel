# Développement

## Prérequis
Node.js **22+** (le projet utilise `node:sqlite`) et npm. Windows, macOS ou Linux : hors Linux, le panel démarre en **mode simulation** (`MOCK`) — la configuration nginx est écrite mais pas rechargée, et les fonctions système (PHP, FTP réel, pare-feu…) sont limitées.

## Lancer en local
```bash
git clone https://github.com/FarboundStudios/farbound-panel.git && cd farbound-panel
npm install
ADMIN_PASSWORD=dev-123 npm run dev      # API sur :3000, interface (Vite, rechargement à chaud) sur http://localhost:5173
```
Sous PowerShell : `$env:ADMIN_PASSWORD="dev-123"; npm run dev`. Identifiants : `admin` / le mot de passe donné. Les données de développement sont dans `server/data/` (ignoré par git).

Production locale : `npm run build && npm start`.

## Structure
```
install.sh  uninstall.sh  get.sh     installeur (tout-en-un), désinstalleur, bootstrap « curl | bash »
helpers/farboundpanel-system.sh         assistant root du module Système (rendu par install.sh)
scripts/pack.mjs                     fabrique release/farbound-panel-<version>.tar.gz
server/src/
  index.ts  config.ts  db.ts  auth.ts  secrets.ts  cli.ts
  routes/      une route Fastify par module (sites, databases, ftp, mail, runtimes, security, system, cron, users, auth)
  services/    logique métier : nginx, fpm, processManager, runtimes, phpConfig, dbEngines, dbImport, ftp, mail,
               cron/cronExpr, deps, siteHttps, systemOps/systemJobs, ipRules, waf, ports, dnsCheck…
web/src/
  App.tsx  api.ts  styles.css          coque, client d'API typé, thème (variables CSS, sombre par défaut)
  pages/       une page par module + composants (PhpConfig, SqlImport, TableEditor, SiteHttps, SiteDeps…)
tests/                               tests de l'installeur, de l'assistant root, des tâches planifiées
docs/                                documentation
```

Pile : Fastify 5 + TypeScript (ESM) + zod · SQLite natif · React 18 + Vite · CSS pur (variables) · `ftp-srv`, `mysql2`, `pg`, `bcryptjs`, `pidusage`.

## Variables d'environnement (serveur)
Lues par `server/src/config.ts` ; en production elles viennent de `/etc/farboundpanel/env`.

| Variable | Rôle |
|---|---|
| `PORT`, `HOST` | écoute du panel (défaut `3000`, `127.0.0.1`) |
| `DATA_DIR`, `SITES_DIR`, `RUNTIMES_DIR`, `RUN_DIR`, `LOG_DIR` | emplacements des données |
| `ADMIN_PASSWORD` | mot de passe du compte `admin` créé au premier démarrage |
| `PANEL_SECRET_KEY` | clé AES-256 des secrets (64 caractères hexadécimaux) ; sinon fichier `DATA_DIR/secret.key` créé au premier lancement |
| `TRUST_PROXY=1` | faire confiance à `X-Forwarded-For` (derrière nginx) |
| `FARBOUND_MOCK=1` | mode simulation (forcé hors Linux) |
| `NGINX_DIR`, `NGINX_LIVE_DIR`, `NGINX_SUDO`, `NGINX_APPLY_BIN`, `NGINX_IPV6` | publication nginx (voir ARCHITECTURE) |
| `SYSTEM_SUDO`, `SYSTEM_HELPER`, `SYSTEM_RUNNER`, `SYSTEM_JOBS_DIR` | assistant du module Système (`SYSTEM_RUNNER=bash` pour tester le script sans sudo) |
| `FPM_SOCKET_GROUP`, `APT_PHP_SOCK_DIR`, `APT_PHP_ETC` | PHP-FPM |
| `FTP_HOST`, `FTP_TLS_CERT`, `FTP_TLS_KEY` | FTP intégré |
| `MAIL_DIR`, `MAIL_VMAIL_BASE`, `MAIL_SUDO`, `MAIL_DNS_SERVERS` | mail |
| `WAF_LOG` | journal du WAF nginx |
| `LOG_LEVEL` | niveau du journal (`warn` par défaut ; `info` = une ligne par requête) |
| `SPC_BIN` | chemin de static-php-cli (`/usr/local/lib/farboundpanel/spc`) |
| `NODE_DIST_URL`, `PHP_DIST_BASE`, `PHP_RELEASES_URL` | sources de téléchargement des runtimes (miroirs) |

## Tests
```bash
bash tests/installer-unit-test.sh      # fonctions de install.sh (sourcé, rien n'est exécuté sur le système)
bash tests/system-test.sh              # assistant root avec de fausses commandes ufw / systemctl / apt…
npm run build && node tests/features-test.mjs   # 2FA, journal, fichiers, sauvegardes, surveillance, Git (API)
npm run build && node tests/cron-test.mjs   # tâches planifiées de bout en bout (démarre un panel temporaire)
npx tsc --noEmit -p server && npx tsc --noEmit -p web
```
La CI (`.github/workflows/ci.yml`) les exécute à chaque push. Les parties qui touchent vraiment le système (apt, ufw, SSH, nginx, certificats) se valident sur un **VPS jetable** : voir le plan de test dans [DEPLOIEMENT.md](DEPLOIEMENT.md).

## Deux dépôts : édition officielle et communautaire

Le développement se fait dans **un seul dossier** (l'édition officielle). `node scripts/sync-github.mjs [dossier-github]` recopie le code partagé (`server/`, `web/`, `helpers/`, `scripts/`, `tests/`, `docs/`, `install.sh`, `uninstall.sh`, `package*.json`, `README.md`…) vers le dossier du dépôt GitHub **sans toucher** à ce qui lui est propre : `edition.json`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `.github/`, `site/`, `get.sh`, `.gitignore`, `.gitattributes`. Voir « Deux éditions, un seul code » dans ARCHITECTURE.md.

## Conventions
- Scripts shell en **LF** (imposé par `.gitattributes`) ; un CRLF casse `bash` sous Linux.
- Les assistants root n'acceptent **que** des arguments validés ; ajouter une commande = l'ajouter à `validate`, à `dispatch` et écrire un test dans `tests/system-test.sh`.
- Toute directive nginx nouvelle générée par le panel doit être ajoutée à la liste blanche de `farboundpanel-nginx-apply` (dans `install.sh`, fonction `render_nginx_apply`), sinon la publication est refusée.
- Les messages utilisateur sont en français.
- Jamais de secret dans une ligne de commande : passez-le par l'entrée standard.

## Page de présentation (GitHub Pages) et dons

- `site/index.html` est une page statique autonome (aucune dépendance) : présentation, commande d'installation avec bouton *Copier* (onglets curl / wget / avec domaine), FAQ, section « Soutenir ».
- Le workflow `.github/workflows/pages.yml` la publie sur `https://<propriétaire>.github.io/<dépôt>/` et y copie `get.sh` **en remplaçant `FarboundStudios/farbound-panel` par le dépôt réel** : la commande affichée fonctionne sans modification. Réglage unique : *Settings → Pages → Source : GitHub Actions*. La page détecte elle-même le dépôt à partir de son adresse.
- **Liens de don** : trois endroits, tous facultatifs :
  1. `.github/FUNDING.yml` (bouton *Sponsor* du dépôt) ;
  2. le tableau `DONATE` en haut du script de `site/index.html` ;
  3. `edition.json` (champ `donate`) : lien « ❤ Soutenir le projet » dans la barre latérale du panel (absent de l'édition officielle).

## Publier une version
1. Mettre à jour `version` dans `package.json`.
2. `git tag vX.Y.Z && git push --tags` : le workflow **Release** construit l'archive et publie `farbound-panel.tar.gz` + `farbound-panel.tar.gz.sha256` (noms stables utilisés par `get.sh` via `releases/latest/download/`).
3. Sans GitHub : `npm run pack`, puis héberger les deux fichiers n'importe où en HTTPS et utiliser `HP_URL=https://miroir/ bash get.sh`.

Dans `get.sh`, remplacez `FarboundStudios/farbound-panel` par votre dépôt (ou documentez `HP_REPO=…`).
