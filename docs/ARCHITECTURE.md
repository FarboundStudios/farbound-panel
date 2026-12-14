# Architecture et sécurité

## Vue d'ensemble

```
Navigateur ──HTTPS──▶ nginx (:443 / :8443) ──▶ Farbound Panel (Node.js, 127.0.0.1:3000, utilisateur « farboundpanel »)
                                                   │
          ┌────────────────────────────────────────┼──────────────────────────────────────────┐
          ▼                                        ▼                                          ▼
   SQLite (panel.db)                     processus des sites Node                     php-fpm, FTP intégré,
   comptes, sites, tâches…               (cwd = dossier du site)                      cron, import SQL…
                                                   │
                           sudo -n  (listes blanches strictes)
                          ┌────────────────────────┴───────────────────────┐
                          ▼                                                ▼
            farboundpanel-nginx-apply (root)                     farboundpanel-system (root)
            valide et publie la config nginx                  installations, ufw, SSH, certificats, DNS
```

- **Le panel ne tourne jamais en root.** C'est un service systemd (`farboundpanel`) sous un utilisateur dédié, avec `ProtectSystem=full`, `ProtectHome`, `PrivateTmp`, et seulement `CAP_NET_BIND_SERVICE` (pour le FTP sur le port 21).
- **Le navigateur ne parle qu'à nginx.** Le panel écoute sur `127.0.0.1`.
- **Tout ce qui demande root passe par deux assistants** appelés avec `sudo -n`, qui n'acceptent qu'une liste fermée d'opérations.

## Emplacements

| Quoi | Où |
|---|---|
| Code | `/opt/farboundpanel/app` (+ `/opt/farboundpanel/node`, le Node.js de l'installeur) |
| Données du panel (SQLite, **clé secrète `secret.key`**, versions PHP/Node, journaux) | `/var/lib/farboundpanel` |
| Configuration (`env`, `install.conf`), certificat du panel, jeton Cloudflare | `/etc/farboundpanel` (root, `0750` pour le groupe du service) |
| Sites | `/srv/farboundpanel/sites/<domaine>` |
| nginx : fichiers écrits par le panel (non fiables) | `/etc/nginx/farboundpanel.d` |
| nginx : copie **validée**, seule incluse par nginx | `/etc/nginx/farboundpanel.live` (propriété de root) |
| Assistants root | `/usr/local/sbin/farboundpanel-nginx-apply`, `/usr/local/sbin/farboundpanel-system` |
| Règles sudo | `/etc/sudoers.d/farboundpanel`, `/etc/sudoers.d/farboundpanel-system` |
| Tâches de fond (journaux des installations) | `/var/lib/farboundpanel-jobs` ; états en attente : `/var/lib/farboundpanel-system` |
| Mail (fichiers générés pour Postfix/Dovecot/OpenDKIM) | `/etc/farboundpanel-mail`, boîtes dans `/var/mail/vhosts` |
| Import SQL (fichiers temporaires) | `/var/lib/farboundpanel/imports` |

## Les deux assistants root

### `farboundpanel-nginx-apply`
Le panel écrit sa configuration nginx dans un dossier qu'il possède (`farboundpanel.d`). L'assistant, lancé par `sudo`, la **valide ligne par ligne** avec une liste blanche de directives (un `awk` strict : pas de `include` arbitraire, pas de `root` hors des sites, pas de chemins avec `..`, etc.), la copie dans `farboundpanel.live` (propriété de root), exécute `nginx -t` puis recharge, et **restaure l'état précédent** si nginx refuse. Si le panel est compromis, il ne peut donc pas faire écrire à nginx une directive dangereuse.

### `farboundpanel-system`
Un script (`helpers/farboundpanel-system.sh`) qui n'exécute que des commandes nommées, dont chaque argument est validé (ports, adresses, noms d'hôte, versions PHP, extensions de la liste blanche…) : `ufw-*`, `ssh-port-*`, `install {mariadb,postgresql,mail,ufw,certbot}`, `php-*`, `cert-issue`, `cf-token-set`, `cf-dns-upsert`, `mail-reload`…

Points de conception :
- **Exécution hors du bac à sable** : le service est en `ProtectSystem=full` (`/etc` et `/usr` en lecture seule) et une commande lancée par `sudo` en hérite. L'assistant relance donc chaque opération via `systemd-run` dans une unité transitoire.
- **Opérations longues en tâche de fond** (`install`, `php-*`, `cert-issue`) : journal dans `/var/lib/farboundpanel-jobs`, une seule à la fois (verrou), suivies par le panel.
- **Anti-verrouillage** : l'activation d'ufw autorise d'abord SSH et se désactive seule si elle n'est pas confirmée sous 5 minutes ; un changement de port SSH ajoute le nouveau port à côté de l'ancien, vérifie qu'il écoute, et revient en arrière sous 10 minutes sans confirmation ; la règle SSH ne peut pas être supprimée quand ufw est actif.
- **Secrets par l'entrée standard** : le jeton Cloudflare n'apparaît jamais dans les arguments (donc pas dans `ps`).
- **Clés de dépôt épinglées** : l'ajout du dépôt PHP vérifie l'empreinte de la clé.

## Séparation des privilèges, en résumé

| Acteur | Peut | Ne peut pas |
|---|---|---|
| Visiteur d'un site | atteindre nginx | atteindre le panel (autre port, authentification) |
| Compte utilisateur du panel | gérer **ses** sites, bases, FTP, tâches | voir ceux des autres, les pages d'administration |
| Panel (utilisateur `farboundpanel`) | écrire dans son dossier de données et les sites, appeler les deux assistants | écrire hors de `ReadWritePaths`, lancer autre chose que les commandes autorisées par sudo |
| Assistants root | agir sur le système dans leur liste blanche | exécuter une commande libre, accepter un argument non validé |

## Sécurité applicative

- **Authentification** : sessions en base, cookie `SameSite=Strict`, **contrôle d'Origin** sur toute écriture (anti-CSRF), limitation des tentatives de connexion par compte et par IP, bannissement automatique (panel et FTP).
- **Mots de passe** : bcrypt. Les secrets stockés (mots de passe de comptes SQL en lecture seule, clés DKIM) sont chiffrés en AES-256-GCM avec une clé stockée dans `/var/lib/farboundpanel/secret.key` (ou `PANEL_SECRET_KEY`) : **sauvegardez-la avec la base**, sinon ces secrets deviennent illisibles.
- **Bases de données** : l'explorateur utilise un compte SQL en `SELECT` uniquement dans une transaction `READ ONLY` ; la modification de lignes génère elle-même le SQL (colonnes vérifiées dans le catalogue, valeurs en paramètres, clé primaire obligatoire) ; l'import tourne avec un compte temporaire limité à la base.
- **Tâches planifiées** : les comptes non administrateurs ne peuvent pas viser le réseau interne (protection SSRF) ; pas de chevauchement ; délai maximum ; `Host` et en-têtes dangereux refusés.
- **nginx** : WAF (catégories activables par site), limitation de débit, règles IP globales/par site, fichiers cachés (`.env`) refusés, `disable_symlinks`.

## Deux éditions, un seul code

Le fichier `edition.json` (racine de l'application) est la **seule** différence entre les versions du projet :

| Édition | `edition.json` | Effet |
|---|---|---|
| **officielle** | `{"edition": "official"}` | aucun lien de don, aucune vérification de version : le panel ne contacte personne |
| **communautaire** (GitHub) | `{"edition": "community", "repo": "proprio/depot", "donate": "https://…"}` | lien « ❤ Soutenir le projet » dans la barre latérale, bannière « nouvelle version disponible » pour l'administrateur (interroge `api.github.com`, cache 6 h), commande `farboundpanel upgrade` |

L'interface lit l'édition à l'exécution (`GET /api/edition`) : aucune différence dans le code compilé.

## Où vont les données des nouveaux modules

| Module | Stockage |
|---|---|
| Sauvegardes | `/var/lib/farboundpanel/backups/*.tar` (+ `.json` : manifeste) ; réglages dans la table `settings` |
| Journal d'activité | table `activity` (SQLite), purge à 90 jours / 50 000 lignes |
| Surveillance | tables `metrics` (7 jours), `monitor_sites`, `monitor_events` ; réglages d'alerte dans `settings` |
| Déploiement Git | tables `site_git`, `git_deploys` ; clés SSH de déploiement dans `/var/lib/farboundpanel/gitkeys` (`0700`) ; jetons chiffrés (AES-256-GCM) |
| 2FA | colonnes `totp_*` de `users` : secret **chiffré**, codes de secours **hachés** (SHA-256) |

## Points de sécurité des modules ajoutés

- **Fichiers** : chaque chemin est normalisé, `..` refusé, le dossier parent résolu avec `realpath` doit rester dans le site, un lien pointant à l'extérieur n'est jamais suivi ; suppression d'un lien = suppression du lien ; archives contenant des liens refusées.
- **Git** : seules les adresses `https://` et SSH sont acceptées (jamais `file://`, `ext::`, options déguisées) ; `core.hooksPath=/dev/null` ; le jeton passe par variable d'environnement (invisible dans `ps`) ; webhook protégé par un secret dans l'URL, comparaison à temps constant, limite de fréquence.
- **Sauvegardes** : dossier `0700`, fichiers `0600` ; la base du panel est copiée par `VACUUM INTO` (copie cohérente même en cours d'écriture) ; restauration d'une base via le compte temporaire restreint.
- **2FA** : TOTP RFC 6238 (HMAC-SHA1, 30 s, ±1 pas), un code ne sert qu'une fois (anti-rejeu), limitation des tentatives par compte + IP, étape intermédiaire par ticket (5 min, 5 essais) : aucune session n'existe avant le second facteur.
- **Journal** : jamais de corps de requête, uniquement méthode, route, cible lisible et adresse IP.

## Compilation de PHP

Le panel pilote [static-php-cli](https://github.com/crazywhalecc/static-php-cli) (`spc`) pour compiler `php` et `php-fpm` en binaires statiques (musl). Répartition des rôles :

| Étape | Qui | Détail |
|---|---|---|
| Préparation (une fois) | **root**, via l'assistant | `install buildtools` : paquets de compilation (apt), téléchargement de `spc` dans `/usr/local/lib/farboundpanel/spc` (**propriété de root** : le panel ne peut pas le remplacer), `spc doctor --auto-fix` (toolchain musl dans `/usr/local/musl`) |
| Téléchargement, **vérification SHA-256**, compilation, installation | **utilisateur du panel**, sans privilège | dossier de travail `/var/lib/farboundpanel/build`, `nice -n 15`, délai 3 h, une seule compilation à la fois |

Les sources de PHP viennent de `www.php.net/distributions/php-X.Y.Z.tar.xz` ; leur somme est comparée à celle de `php.net/releases/?json&version=X.Y.Z` avant tout `make`. Les bibliothèques (openssl, curl, icu…) sont récupérées par `spc` en version précompilée (`--prefer-pre-built`, plus rapide) : leur confiance repose sur le même fournisseur que les builds téléchargeables.

## Mémoire (petits serveurs)

L'installeur règle l'unité systemd selon la RAM : `--max-old-space-size` (128 Mo sous 1 Go, 160 Mo dès 1 Go, 256 Mo dès 2 Go, 384 Mo dès 4 Go, 512 Mo dès 8 Go), `--max-semi-space-size=1`, `UV_THREADPOOL_SIZE=2` et `LOG_LEVEL=warn`. **Aucune limite de cgroup** (`MemoryHigh` / `MemoryMax`) n'est posée sur le service : les sites en sont des enfants et Node ≥ 22 déduit son tas par défaut de cette limite (un plafond de 768 Mo donnait 408 Mo de tas aux sites et faisait échouer un `next build`). Le plafond `--max-old-space-size` ne s'applique qu'au processus du panel : les sites n'héritent pas de `NODE_OPTIONS`. Les modules lourds (`ftp-srv`, `mysql2`, `pg`, `qrcode`) ne sont chargés qu'à la première utilisation. PHP-FPM tourne `pm = ondemand`, avec au plus `RAM / 96 Mo` processus (2 à 20). Mesures sur un VPS Ubuntu 26.04 : 144 Mo → 119 Mo pour le panel en service (8 Go de RAM, plafond 384 Mo) ; instance neuve au repos : 100 Mo → 85 Mo (dont ≈ 55 Mo de fichier exécutable Node.js partagé).

## Limites assumées (à lire)

1. **Pas d'isolation entre les sites.** Tous les sites (Node, PHP) tournent sous l'utilisateur du panel : un site compromis peut lire les autres. Réservez une instance à des sites de confiance.
2. **Les commandes de site sont des commandes de l'utilisateur.** La commande de démarrage, la console et les tâches `command` s'exécutent dans le dossier du site avec les droits du panel (mais sans root).
3. **Builds PHP statiques** : le fournisseur ne publie pas de somme de contrôle ; l'intégrité repose sur HTTPS.
4. **Le FTP accepte le clair** tant que « exiger TLS » est désactivé.
5. **Mail** : pas d'antispam ni d'antivirus intégrés ; la suppression d'une boîte laisse les messages sur disque.

## Flux : HTTPS d'un site

1. Vous activez le HTTPS (ou il se déclenche à la création du site si le jeton Cloudflare existe).
2. Le panel met l'émission en file ; l'assistant lance `certbot` avec le plugin `dns-cloudflare` (validation DNS-01, jeton lu dans `/etc/farboundpanel/cloudflare.ini`, `0600` root).
3. Le certificat obtenu, le panel mémorise sa date d'expiration et régénère la configuration : nginx n'écoute en 443 pour ce site **que si** le certificat existe (sinon `nginx -t` échouerait).
4. Le renouvellement est fait par `certbot` (hook : rechargement nginx) ; le panel relit les dates chaque jour.
