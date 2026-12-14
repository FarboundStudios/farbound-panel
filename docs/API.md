# Référence de l'API

Toutes les routes sont préfixées par `/api`, répondent en JSON et utilisent un cookie de session (`SameSite=Strict`).
Les requêtes d'écriture (`POST`, `PUT`, `PATCH`, `DELETE`) sont refusées si l'en-tête `Origin` ne correspond pas à l'hôte (protection CSRF). Les erreurs ont la forme `{"error": "message"}`.

**Accès** : *Connecté* = tout compte (limité à ses propres ressources) · *Admin* = administrateur uniquement.

> Un `POST` sans corps ne doit **pas** envoyer `Content-Type: application/json` (Fastify le refuse).

## Authentification
| Route | Accès | Rôle |
|---|---|---|
| `POST /auth/login` `{username, password}` | public | ouvre la session (cookie) |
| `POST /auth/logout` | Connecté | ferme la session |
| `GET /auth/me` | Connecté | compte courant, plan, usage (renvoie `401` sinon) |
| `POST /auth/password` `{current, next}` | Connecté | change son mot de passe |

## Comptes et plans
| Route | Accès |
|---|---|
| `GET/POST /plans`, `PATCH/DELETE /plans/:id` | Admin |
| `GET/POST /users`, `PATCH/DELETE /users/:id` | Admin |

## Sites
| Route | Rôle |
|---|---|
| `GET /sites`, `POST /sites` | liste / création (`name, domain, type, start_command, php_version, node_version…`) |
| `GET /sites/:id`, `PATCH /sites/:id`, `DELETE /sites/:id?deleteFiles=1` | détail / modification / suppression |
| `POST /sites/:id/start` · `stop` · `restart` | processus Node |
| `GET /sites/:id/stats`, `GET /sites/:id/logs` | RAM / CPU / disque ; journaux (flux) |
| `PUT /sites/:id/https` `{enabled?, force?}` | demande / retire le HTTPS ; redirection HTTP→HTTPS |
| `POST /sites/:id/dns` | Admin — crée / remplace l'enregistrement A Cloudflare |
| `GET /sites/:id/deps`, `POST /sites/:id/deps` | détection et lancement de `npm install` / `composer install` |
| `GET/PUT/DELETE /sites/:id/offline-page` | page « hors ligne » du site |
| `GET /offline-page`, `PUT/DELETE /offline-page` | page par défaut du serveur (écriture : Admin) |

## Versions PHP / Node.js (Admin sauf `GET /runtimes/installed`)
| Route | Rôle |
|---|---|
| `GET /runtimes/installed` | versions installées (formulaires de sites) |
| `GET /runtimes`, `POST /runtimes/refresh`, `GET /runtimes/jobs` | état, mises à jour, tâches en cours |
| `POST /runtimes/:kind/install` `{version, flavor?}` | `kind` = `node` \| `php` ; `flavor` = `minimal` \| `common` \| `bulk` |
| `POST /runtimes/:kind/upgrade` `{from, to}`, `DELETE /runtimes/:kind/:version` | mise à jour / suppression |
| `GET /runtimes/php/flavors` | paquets d'extensions et leur contenu |
| `GET/PUT /runtimes/php/:minor/config` | extensions actives, fonctions interdites (`disabled`), réglages `php.ini` |
| `POST /runtimes/php/:version/flavor` `{flavor}` | change de paquet d'extensions |

### Compilation de PHP (Admin)
| Route | Rôle |
|---|---|
| `GET /runtimes/php/build` | outils prêts ?, état et journal de la compilation en cours, extensions proposées, préréglages, dernières versions de php.net, espace libre |
| `POST /runtimes/php/build` `{version, extensions[]}` | lance la compilation (Linux ; outils installés ; 6 Go de disque, 1,5 Go de mémoire) |

### Fichiers : ZIP, propriétaire, consommation
| Route | Rôle |
|---|---|
| `GET /sites/:id/files/zip?path=a&path=b&exclude=1` | ZIP en flux d'un dossier / d'une sélection (sans `path` : tout le projet) |
| `POST /sites/:id/files/extract` `{path}` | extrait `.zip`, `.tar`, `.tar.gz`, `.tgz` |
| `POST /sites/:id/files/chown` `{paths[], owner: panel\|www-data, recursive}` | change le propriétaire (Admin) |
| `GET /sites/usage` | RAM / CPU (sites Node en cours) et espace disque (cache 5 min) de chaque site |

### Redirections d'un site
| Route | Rôle |
|---|---|
| `GET /sites/:id/redirects` | redirections, état du certificat, suggestion `www` |
| `POST /sites/:id/redirects` `{host, target, code, keep_path}` | `target` = `@` (domaine du site) ou `https://…` |
| `POST /sites/:id/redirects/www` | raccourci `www.<domaine>` → `<domaine>` |
| `DELETE /sites/:id/redirects/:rid` | supprime la redirection |

## Bases de données
| Route | Accès | Rôle |
|---|---|---|
| `GET /db-servers` | Connecté | serveurs (détails réservés à Admin) |
| `POST /db-servers`, `POST /db-servers/:id/test`, `DELETE /db-servers/:id` | Admin | gérer les serveurs |
| `GET/POST /databases`, `DELETE /databases/:id`, `POST /databases/:id/reset-password` | Connecté | bases (mot de passe affiché une fois) |
| `GET /databases/:id/tables`, `GET /databases/:id/table?schema&name&page&size` | Connecté | explorateur (lecture seule) |
| `POST /databases/:id/query` `{sql}` | Connecté | requête `SELECT` |
| `PATCH/POST/DELETE /databases/:id/row` `{schema, name, pk?, values?}` | Connecté | modifier / ajouter / supprimer une ligne (clé primaire requise) |
| `POST /databases/:id/import[?continue=1]` | Connecté | corps **brut** `Content-Type: application/x-sql-upload` (`.sql` ou `.sql.gz`, 1 Go max) → `202` |
| `GET /databases/:id/import` | Connecté | état et journal de l'import |

## FTP
`GET/PUT /ftp/server` (écriture : Admin) · `GET/POST /ftp/accounts` · `PATCH/DELETE /ftp/accounts/:id`

## Mail
| Route | Accès |
|---|---|
| `GET/PUT /mail/server`, `GET /mail/server/hostname-check` | Admin |
| `GET/POST /mail/domains`, `PATCH/DELETE /mail/domains/:id`, `GET /mail/domains/:id/dns`, `POST /mail/domains/:id/verify`, `POST /mail/domains/:id/dkim/rotate` | Connecté |
| `GET/POST /mail/mailboxes`, `PATCH/DELETE /mail/mailboxes/:id` | Connecté |
| `GET/POST /mail/aliases`, `DELETE /mail/aliases/:id` | Connecté |

## Sécurité
`GET /security/ports` · `GET /security/audit` · `GET/PUT /security/waf` · `GET /security/waf/events` · `GET /security/bans` · `DELETE /security/bans/:ip` (Admin) ;
`GET/POST /security/ip-rules`, `DELETE /security/ip-rules/:id` (règles globales : Admin ; règles d'un site : propriétaire).

## Tâches planifiées
| Route | Rôle |
|---|---|
| `GET /cron/tasks`, `POST /cron/tasks`, `PUT /cron/tasks/:id`, `DELETE /cron/tasks/:id` | CRUD |
| `POST /cron/tasks/:id/toggle`, `POST /cron/tasks/:id/run` | activer / désactiver ; lancer maintenant |
| `GET /cron/tasks/:id/runs` | 50 dernières exécutions |
| `POST /cron/preview` `{schedule}` | cinq prochaines exécutions |

Corps d'une tâche : `{name, kind: "url"|"command"|"php", site_id, schedule, timeout_s, enabled, url:{url, method, headers:[{name,value}], body, expect, follow_redirects, verify_tls} | command | php:{script,args}}`.

## Système (Admin)
Disponible seulement si l'assistant root est installé (sinon `503`).

| Route | Rôle |
|---|---|
| `GET /sys/status` | assistant disponible, composants installés |
| `POST /sys/install` `{component, hostname?}` | `mariadb` \| `postgresql` \| `mail` \| `ufw` \| `certbot` \| `git` \| `buildtools` → `{job}` |
| `GET /sys/jobs`, `GET /sys/jobs/:id` | tâches de fond et leur journal |
| `GET /sys/firewall`, `POST /sys/firewall/enable` `{targets[]}`, `…/confirm`, `…/disable`, `POST/DELETE /sys/firewall/rules` `{target, from?}` | pare-feu ufw |
| `GET /sys/panel`, `POST /sys/panel/port` `{port}`, `…/confirm`, `…/revert` | port d'accès au panel en deux temps (accès par IP) |
| `GET /sys/ssh`, `POST /sys/ssh/port` `{port}`, `…/confirm`, `…/revert` | port SSH en deux temps |
| `GET /sys/php`, `POST /sys/php/{repo,install,upgrade,uninstall,extension}` | PHP via apt |
| `GET/PUT/DELETE /sys/cloudflare`, `PUT /sys/cloudflare/options`, `POST /sys/cloudflare/enable-all` | jeton, automatisation, HTTPS en masse |

## Double authentification
| Route | Rôle |
|---|---|
| `POST /auth/login` | renvoie `{needs_2fa: true, ticket}` si le compte a la 2FA (pas de session à ce stade) |
| `POST /auth/login/2fa` `{ticket, code}` | code TOTP à 6 chiffres ou code de secours → ouvre la session |
| `GET /auth/2fa` | état (`enabled`, `recoveryLeft`) |
| `POST /auth/2fa/setup` | secret, URI `otpauth://` et QR code (SVG) |
| `POST /auth/2fa/enable` `{code}` | active et retourne les 10 codes de secours (une seule fois) |
| `POST /auth/2fa/disable` `{password, code}` | désactive |
| `POST /users/:id/2fa-reset` | Admin — réinitialise la 2FA d'un compte |

## Journal d'activité
`GET /activity?limit=100&before=<id>&q=<texte>` — Connecté (un utilisateur ne voit que ses actions).

## Fichiers d'un site
| Route | Rôle |
|---|---|
| `GET /sites/:id/files?path=` | contenu d'un dossier |
| `GET /sites/:id/files/content?path=` · `PUT /sites/:id/files/content` `{path, content}` | lire / enregistrer un fichier texte (2 Mo max) |
| `POST /sites/:id/files/mkdir` `{path}` · `POST …/rename` `{from, to}` · `DELETE /sites/:id/files` `{path}` | dossier, renommer, supprimer |
| `POST /sites/:id/files/upload?path=&name=` | corps **brut** `Content-Type: application/x-file-upload` (512 Mo max) |
| `GET /sites/:id/files/download?path=` · `POST …/extract` `{path}` | télécharger ; extraire `.tar` / `.tar.gz` / `.tgz` |

## Déploiement Git
| Route | Rôle |
|---|---|
| `GET/PUT/DELETE /sites/:id/git` | configuration (dépôt, branche, accès `none`/`token`/`key`, commande, options) |
| `POST /sites/:id/git/deploy` · `POST …/regenerate-secret` | déployer ; nouveau secret du webhook |
| `POST /hooks/git/:id/:secret` | **public** — webhook (GitHub / GitLab / Gitea…) ; ignore `ping` et les autres branches |

## Sauvegardes (Admin)
| Route | Rôle |
|---|---|
| `GET /backups`, `GET /backups/state` | liste, état, réglages, espace libre |
| `POST /backups` `{panel, sites, databases}` | lance une sauvegarde (`sites` / `databases` = `"all"` ou liste d'identifiants) |
| `PUT /backups/settings` | planification automatique (`enabled, schedule, keep, panel, sites, databases`) |
| `GET /backups/:name/download` · `DELETE /backups/:name` | télécharger / supprimer |
| `POST /backups/:name/restore` `{type: "site", domain}` ou `{type: "database", database_id}` | restaurer |

## Surveillance (Admin)
`GET /monitor/overview?hours=24` · `PUT /monitor/config` (alertes) · `PUT /monitor/sites/:id` `{enabled, path, expect}` · `POST /monitor/test`.

### Surveillance détaillée (Admin)
`GET /monitor/detail?hours=24` : `{host[], panel[], sites[], services[], top[], panelNow}` · `GET /monitor/sites/:id/series?hours=24`.

## Espace disque d'un site
`GET /sites/:id/heavy[?refresh=1]` (propriétaire ou admin) : `{total, files, truncated, excluded[], topFiles[{path,size,mtime}], topDirs[{path,size}]}`. `PUT /sites/:id/heavy/exclusions` `{list}` : dossiers ignorés (nom seul = à toute profondeur, `a/b` = ce chemin). La suppression passe par `DELETE /sites/:id/files`.

## Bases de données (création)
`POST /databases` `{server_id, name, user?, prefix?: boolean, password?}` : `user` facultatif ; `prefix: false` (noms exacts) et `password` (mot de passe imposé, ex. migration) sont **réservés aux administrateurs**.

## Certificats (Admin)
`GET /about` inclut `certs` et `siteCerts` · `POST /certs/maintain` lance la maintenance (renouvellements + certificat auto-signé du panel) : `{job}`.

## Modules (Admin, édition communautaire — 404 sinon)
`GET /modules` · `POST /modules/install-bundled` `{id}` · `POST /modules/install-url` `{url, sha256?}` · `DELETE /modules/:id` · `GET|POST /modules/instances` · `GET|PATCH|DELETE /modules/instances/:id` · `POST /modules/instances/:id/(start|stop|restart|input)` · `GET /modules/instances/:id/logs` (SSE) · `GET|PUT|DELETE /modules/instances/:id/files[/content]`. Voir [MODULES.md](MODULES.md).

## Édition et mises à jour
`GET /edition` (**public**) : `{edition, donate, repo, version}` · `GET /update[?force=1]` (Admin) : nouvelle version disponible sur GitHub (édition communautaire uniquement).

## Informations serveur
`GET /system` (Connecté) : nom d'hôte, CPU, mémoire, disque.

## Clés SSH (Admin)
`GET /sys/ssh/keys` : clés autorisées (compte root) · `POST /sys/ssh/keys` `{key}` : ajoute une clé publique · `POST /sys/ssh/keys/generate` `{comment}` : génère une paire ed25519, autorise la publique, renvoie la privée **une seule fois** · `DELETE /sys/ssh/keys` `{fingerprint}` : retire une clé (refusé si c'est la dernière et que le mot de passe SSH est désactivé).
