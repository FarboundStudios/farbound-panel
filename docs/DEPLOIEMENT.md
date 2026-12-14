# Déploiement de Farbound Panel sur un serveur Linux

Ce guide installe Farbound Panel **en une commande** (`install.sh`) puis vous donne un **plan de validation** pour vérifier chaque module sur un vrai serveur.

> **État de la validation.** Le panel a été développé sous Windows, puis installé et testé sur un vrai VPS **Ubuntu 26.04 LTS** (x86_64).
>
> - ✅ **Validé sur ce VPS** : installeur (installation, reprise après échec, mise à jour), service systemd durci, `sudo` + assistant root nginx (config piégée refusée), HTTPS auto-signé, connexion et cookie `Secure`, protection CSRF, sites statiques et Node.js, reverse proxy, WAF en blocage, limitation de débit, journal WAF, détection des ports, commande `farboundpanel`.
> - ⚠️ **Jamais exécuté sur Linux** : PHP-FPM (builds statiques), FTP (et FTP chiffré), bases MariaDB/MySQL, pile mail (Postfix / Dovecot / OpenDKIM), Let's Encrypt.
>
> Utilisez un serveur de test jetable pour ces modules et notez ce qui échoue (section 9).
>
> **Ubuntu 25.10 et plus récents utilisent `sudo-rs`** (réécriture de `sudo` en Rust) : l'installeur n'emploie que la syntaxe commune aux deux implémentations (l'option `requiretty` y est inconnue et inutile).

---

## 1. Ce que fait l'installeur

| Étape | Action |
|---|---|
| Vérifications | root, Debian 12+ / Ubuntu 22.04+, x86_64 ou arm64, systemd, RAM / disque, ports 80/443 libres |
| Paquets | `nginx`, `curl`, `openssl`, `sudo`, `xz-utils`, `ca-certificates` (+ `certbot` si domaine, + Postfix/Dovecot/OpenDKIM si mail) |
| Node.js | dernière **LTS** téléchargée depuis nodejs.org, **SHA-256 vérifié**, installée dans `/opt/farboundpanel/node` (le Node du système n'est pas touché) |
| Utilisateur | compte système `farboundpanel` (sans shell). Le panel ne tourne **pas en root** |
| Application | `/opt/farboundpanel/app` (propriété de root, en lecture seule pour le service) |
| Données | `/var/lib/farboundpanel` (**privé**, 0750 : base, clés), sites dans `/srv/farboundpanel/sites` |
| Service | `farboundpanel.service` (systemd), écoute **127.0.0.1:3000 uniquement**, redémarrage automatique |
| nginx | `/etc/nginx/conf.d/00-farboundpanel.conf` n'inclut que `/etc/nginx/farboundpanel.live` (propriété de **root**). Le panel dépose sa configuration dans `/etc/nginx/farboundpanel.d` ; l'assistant `/usr/local/sbin/farboundpanel-nginx-apply` la **valide directive par directive**, la copie dans `live`, teste (`nginx -t`) et recharge. Vhost HTTPS du panel |
| HTTPS | **avec domaine** : Let's Encrypt (renouvellement automatique) · **sans domaine** : certificat auto-signé sur le port 8443 |
| sudo | `/etc/sudoers.d/farboundpanel` : **uniquement** l'assistant nginx (sans argument) et, avec le mail, `postfix reload`, `doveadm reload`, `systemctl reload opendkim`. Plus aucun `nginx` direct |
| Mail (option) | Postfix + Dovecot + OpenDKIM configurés pour les fichiers générés par le panel |
| Commande | `farboundpanel` (statut, journaux, mot de passe oublié, mise à jour) |

**Idempotence.** Le script peut être relancé à tout moment : toutes les étapes sont rejouées sans danger, les **options déjà utilisées sont mémorisées** (`/etc/farboundpanel/install.conf`) et les données sont conservées. Relancer avec `--domain …` après un premier essai en auto-signé obtient donc le certificat sans tout répéter ; `sudo farboundpanel update <archive>` reprend les mêmes options. Node.js n'est **pas** mis à jour automatiquement (pas de changement de version majeure par surprise) : utilisez `--node-version X.Y.Z`.

---

## 2. Prérequis

- Un serveur **Debian 12 / Ubuntu 22.04, 24.04 ou 26.04** (26.04 : validé) neuf (1 Go de RAM minimum, 2 Go conseillés), accès root par SSH.
- *(Recommandé)* un **nom de domaine** avec un enregistrement `A` vers l'IP du serveur, par exemple `panel.exemple.com`.
- Ports à ouvrir chez l'hébergeur / dans le pare-feu : **80, 443** (et **8443** sans domaine).
- *Pour le mail uniquement* :
  - un nom d'hôte dédié (`mail.exemple.com`) avec un enregistrement `A` vers le serveur ;
  - **le port 25 sortant autorisé par l'hébergeur** (beaucoup de VPS le bloquent par défaut : à demander au support) ;
  - un **enregistrement PTR** (DNS inverse) de l'IP vers `mail.exemple.com` (à demander à l'hébergeur) ;
  - ports 25, 587, 993 ouverts ;
  - **pas d'`exim4`** installé (`apt purge 'exim4*'`) ;
  - **Dovecot 2.3** (Debian 12, Ubuntu 22.04 / 24.04). Debian 13 fournit Dovecot 2.4 dont la syntaxe diffère : l'installeur le détecte et ne configure alors pas le mail (voir §7.3).

---

## 3. Créer l'archive (sur votre ordinateur)

```bash
npm install
npm run pack
```

Résultat dans `release/` :

```
farbound-panel-0.1.0.tar.gz
farbound-panel-0.1.0.tar.gz.sha256
```

L'archive contient le code compilé, `install.sh`, `uninstall.sh` et cette documentation. Les dépendances sont installées sur le serveur.

## 4. Envoyer l'archive sur le serveur

```bash
scp release/farbound-panel-0.1.0.tar.gz* root@IP_DU_SERVEUR:/root/
ssh root@IP_DU_SERVEUR
cd /root
sha256sum -c farbound-panel-0.1.0.tar.gz.sha256     # doit afficher : OK
tar -xzf farbound-panel-0.1.0.tar.gz
cd farbound-panel-0.1.0
```

## 5. Installer

**Cas A — le plus simple (sans domaine)** : panel en HTTPS auto-signé.

```bash
sudo bash install.sh
```

**Cas B — avec domaine** (recommandé) : vrai certificat Let's Encrypt.

```bash
sudo bash install.sh --domain panel.exemple.com --email vous@exemple.com
```

**Cas C — avec le mail** :

```bash
sudo bash install.sh --domain panel.exemple.com --email vous@exemple.com \
                     --with-mail --mail-hostname mail.exemple.com
```

Sans option, le script pose quelques questions (domaine, e-mail, mail). Options :

| Option | Effet |
|---|---|
| `--domain NOM` | HTTPS Let's Encrypt sur 443 (le DNS doit déjà pointer vers le serveur) |
| `--email ADRESSE` | e-mail Let's Encrypt (alertes d'expiration) |
| `--panel-port N` | port HTTPS sans domaine (défaut 8443) |
| `--with-mail` / `--mail-hostname H` | installe et configure le mail (expérimental) ; `--no-mail` l'oublie lors d'une relance |
| `--ftp-le-cert` | le FTP utilise le certificat Let's Encrypt. **Déconseillé** : la clé privée est copiée dans un dossier lisible par le code des sites (voir §10). Par défaut, le FTP utilise un certificat auto-signé |
| `--no-nginx` | panel seul, sans nginx (ne peut pas publier de sites) |
| `--node-version X.Y.Z` | version de Node.js (défaut : dernière LTS) |
| `-y` | aucune question |

À la fin, le script affiche l'adresse, l'utilisateur `admin` et un **mot de passe affiché une seule fois**. Journal complet : `/var/log/farboundpanel-install.log`.

> Si Let's Encrypt échoue (DNS pas encore propagé, port 80 fermé…), l'installation se termine quand même avec un certificat auto-signé et un avertissement. Relancez simplement `sudo bash install.sh --domain … --email …` une fois le DNS prêt.

---

## 6. Premier accès

1. Ouvrez l'adresse affichée (`https://panel.exemple.com/` ou `https://IP:8443/` : avertissement de certificat normal en auto-signé).
2. Connectez-vous avec `admin` et le mot de passe affiché. **Changez-le** (ou régénérez-en un : `sudo farboundpanel reset-password`).
3. *Sans accès public souhaité* : n'ouvrez pas 8443 et passez par un tunnel SSH : `ssh -L 3000:127.0.0.1:3000 root@IP` puis `http://127.0.0.1:3000`.

Commandes utiles :

```bash
sudo farboundpanel status            # état du service
sudo farboundpanel logs              # journal en direct
sudo farboundpanel restart
sudo farboundpanel reset-password    # nouveau mot de passe admin
sudo farboundpanel update farbound-panel-0.2.0.tar.gz   # mise à jour (données conservées)
```

---

## 7. Plan de validation, module par module

Cochez au fur et à mesure et notez les écarts. Les modules marqués ⚠ n'ont **jamais été exécutés sur Linux**.

### 7.1 Panel, HTTPS, service

- [ ] `systemctl is-active farboundpanel` → `active`
- [ ] `ss -ltnp | grep 3000` → écoute sur **127.0.0.1** uniquement (pas `0.0.0.0`)
- [ ] connexion depuis le navigateur ; le cadenas HTTPS est valide (avec domaine)
- [ ] `curl -sI https://panel.exemple.com/ | grep -i strict-transport` → en-tête HSTS
- [ ] `sudo systemctl restart farboundpanel` puis reconnexion : les comptes persistent
- [ ] `sudo -u farboundpanel sudo -n /usr/local/sbin/farboundpanel-nginx-apply` → code de sortie `0`, aucune sortie (sudo + assistant fonctionnels)
- [ ] `sudo -u farboundpanel sudo -n nginx -t` → **refusé** (`a password is required`) : le panel n'a plus de droit direct sur nginx
- [ ] test de l'assistant : `echo 'server { access_log /etc/cron.d/x; }' | sudo -u farboundpanel tee /etc/nginx/farboundpanel.d/sites/piege.conf` puis `sudo -u farboundpanel sudo -n /usr/local/sbin/farboundpanel-nginx-apply` → **refusé** (« directive non autorisée »), et `ls /etc/nginx/farboundpanel.live/sites/` ne contient pas `piege.conf`. Supprimez ensuite `/etc/nginx/farboundpanel.d/sites/piege.conf`
- [ ] relancez `sudo bash install.sh` : aucun changement, aucune erreur (idempotence)

### 7.2 Sites web (nginx, Node.js, statique)

1. Créez un site **statique** `test.exemple.com` (DNS `A` vers le serveur), déposez un `index.html` dans `/srv/farboundpanel/sites/test.exemple.com/`.
   - [ ] `curl -s http://test.exemple.com/` renvoie votre page
2. Créez un site **Node.js** avec une petite app qui écoute sur `process.env.PORT`, commande `node server.js`.
   - [ ] bouton Démarrer → statut « En ligne », la console affiche la sortie
   - [ ] `curl http://app.exemple.com/` répond **sans** `:port`
   - [ ] RAM / CPU / disque s'affichent dans l'aperçu
3. Page **Versions PHP / Node** : installez Node (LTS) puis choisissez cette version pour le site, redémarrez.
   - [ ] la console indique la version choisie ; `process.version` correspond
4. ⚠ **PHP** : installez PHP 8.3, créez un site PHP avec un `index.php` (`<?php phpinfo();`).
   - [ ] la page s'affiche ; `ls -l /run/farboundpanel/` montre `php-8.3.sock` (groupe `www-data`)
   - [ ] `journalctl -u farboundpanel` ne montre pas d'erreur `php-fpm`
5. HTTPS des sites : le panel génère des vhosts HTTP (port 80). Pour le HTTPS d'un site, utilisez `certbot --nginx` ou ajoutez votre propre bloc 443 — **non automatisé** pour l'instant.

### 7.3 Bases de données

Installez un moteur : `apt install mariadb-server` (ou `postgresql`). Créez un compte administrateur pour le panel :

```sql
-- MariaDB
CREATE USER 'panel'@'localhost' IDENTIFIED BY 'mot-de-passe-long';
GRANT ALL PRIVILEGES ON *.* TO 'panel'@'localhost' WITH GRANT OPTION;
```

- [ ] Bases de données › Serveurs › Ajouter (127.0.0.1:3306) → « Ajouter » réussit
- [ ] Créer une base → identifiants affichés une fois ; `mysql -u <user> -p` fonctionne
- [ ] l'explorateur liste les tables ; une requête `DROP TABLE x` est refusée
- [ ] ⚠ MariaDB/MySQL : le code n'a jamais été exécuté contre un vrai serveur (seul PostgreSQL a été testé)

### 7.4 FTP

1. Page FTP › activez le serveur, port **21**, IP publique du serveur, plage passive `40000-40100`.
   - Le service peut lier le port 21 (capacité `CAP_NET_BIND_SERVICE`).
2. Ouvrez les ports : `ufw allow 21/tcp && ufw allow 40000:40100/tcp`.
3. Créez un compte FTP sur un site.
   - [ ] `lftp -u p1_dev,MOT_DE_PASSE -e "set ftp:ssl-allow no; ls; bye" IP_DU_SERVEUR` liste le dossier du site
   - [ ] un envoi (`put`) apparaît bien dans `/srv/farboundpanel/sites/<domaine>/`
4. ⚠ **FTP chiffré** : l'installeur renseigne `FTP_TLS_CERT/KEY`. Dans la page FTP, cochez « Exiger TLS ».
   - [ ] `lftp -u … -e "set ftp:ssl-force true; set ssl:verify-certificate no; ls; bye" IP` fonctionne
   - [ ] sans TLS (`ssl-allow no`) la connexion est refusée
   - [ ] après renouvellement du certificat (`certbot renew --force-renewal`), le FTP continue de fonctionner (rechargement par SIGHUP)

### 7.5 Sécurité et WAF

Sur un site, onglet Sécurité › WAF en **Blocage** :

```bash
curl -s -o /dev/null -w '%{http_code}\n' 'http://test.exemple.com/'                              # 200
curl -s -o /dev/null -w '%{http_code}\n' 'http://test.exemple.com/?id=1%20UNION%20SELECT%201,2'  # 403
curl -s -o /dev/null -w '%{http_code}\n' 'http://test.exemple.com/.env'                          # 403
curl -s -o /dev/null -w '%{http_code}\n' -A 'sqlmap/1.7' 'http://test.exemple.com/'              # 403
```

- [ ] les trois requêtes d'attaque renvoient **403**, la légitime **200**
- [ ] en mode « Détection seule » elles passent mais apparaissent dans Sécurité › WAF › Derniers événements
- [ ] si la liste d'événements est vide malgré des blocages : `ls -l /var/log/nginx/farbound-waf.log` — l'utilisateur `farboundpanel` est dans le groupe `adm` (redémarrez le service après `usermod`)
- [ ] limite de débit à 2 req/s puis `for i in $(seq 30); do curl -s -o /dev/null -w '%{http_code} ' URL; done` → des **429**
- [ ] règle IP : bloquez l'IP d'une 2ᵉ machine ; elle reçoit 403 sur tous les sites
- [ ] Sécurité › Ports ouverts : seuls 22, 80, 443 (et 8443 / FTP / mail si activés) sont « Public » ; `3000` est « Local uniquement »

### 7.6 Mail ⚠ (le plus risqué)

**a) Avant d'installer** : les prérequis du §2 (port 25, PTR, DNS de `mail.exemple.com`).

**b) Dans le panel** : Serveurs mail › Serveur → renseignez le nom d'hôte (`mail.exemple.com`) et l'IP publique, puis « Vérifier le DNS de l'hôte » → *OK*.

**c) Domaine** : ajoutez `exemple.com`, publiez les 4 enregistrements affichés (MX, SPF, DKIM, DMARC) chez votre hébergeur DNS, puis « Vérifier le DNS ».

- [ ] les cinq lignes passent à **OK**
- [ ] sur le serveur : `opendkim-testkey -d exemple.com -s <sélecteur> -vvv` → `key OK`

**d) Boîte** : créez `contact@exemple.com`.

- [ ] `postfix check` et `doveconf -n` sans erreur ; `systemctl is-active postfix dovecot opendkim` → `active`
- [ ] `ss -ltnp | grep -E ':(25|587|993) '` → les trois ports écoutent
- [ ] connexion IMAP : `openssl s_client -connect mail.exemple.com:993 -quiet` puis `a login contact@exemple.com MOT_DE_PASSE`
- [ ] **réception** : envoyez un message depuis Gmail → il arrive ; `tail /var/log/mail.log` montre la livraison `lmtp`
- [ ] **envoi** : `swaks --to vous@gmail.com --from contact@exemple.com --server mail.exemple.com:587 --tls --auth LOGIN --auth-user contact@exemple.com --auth-password '…'` → message reçu, **non classé en spam**
- [ ] dans Gmail › « Afficher l'original » : `SPF: PASS`, `DKIM: PASS`, `DMARC: PASS`
- [ ] score sur <https://www.mail-tester.com> ≥ 8/10
- [ ] **pas de relais ouvert** : `swaks --to quelquun@gmail.com --from x@exemple.com --server mail.exemple.com:25` **sans** authentification doit être **rejeté** (`Relay access denied`)

**Configuration manuelle (Dovecot 2.4 ou installation sans `--with-mail`)** : le panel affiche les extraits à coller dans *Serveurs mail › Serveur*. Pour Dovecot 2.4 la syntaxe est différente (`passdb passwd-file { … }`, `ssl_server_cert_file`…) : adaptez-les à la documentation Dovecot 2.4.

---

### 7.7 Module Système ⚠ (modifie le serveur : à tester avec une console de secours)

L'installeur dépose `/usr/local/sbin/farboundpanel-system` (root, validé par `bash -n`) et `/etc/sudoers.d/farboundpanel-system`. Vérifications :

```bash
sudo -u farboundpanel sudo -n /usr/local/sbin/farboundpanel-system ssh-info   # doit afficher ports=…
sudo -u farboundpanel sudo -n /usr/local/sbin/farboundpanel-system "rm -rf /"   # doit être REFUSÉ
```

Puis, depuis la page **Système** : installer ufw ; activer le pare-feu **avec la console de secours de l'hébergeur ouverte** ; ajouter un port SSH, tester dans un second terminal, confirmer. PHP : sur Ubuntu 26.04 seule la version de la distribution (8.5) est disponible via apt ; pour d'autres branches, utiliser les builds statiques.

Sandbox : le service du panel est en `ProtectSystem=full` (/etc et /usr en lecture seule) ; l'assistant relance donc chaque opération via `systemd-run` dans une unité transitoire, hors de ce bac à sable. Journaux : `/var/lib/farboundpanel-jobs/*.log`.

## 8. Exploitation

**Sauvegardes** — à copier régulièrement hors du serveur :

| Quoi | Chemin | Remarque |
|---|---|---|
| Base du panel + clés | `/var/lib/farboundpanel/` | contient `secret.key` : **sans elle, les mots de passe chiffrés (serveurs de bases, clés DKIM) sont perdus** |
| Fichiers des sites | `/srv/farboundpanel/sites/` | |
| Configuration | `/etc/farboundpanel/`, `/etc/nginx/farboundpanel.d/`, `/etc/farboundpanel-mail/` | |
| Courriers | `/var/mail/vhosts/` | |
| Certificats | `/etc/letsencrypt/` | |

**Mise à jour** : `npm run pack` sur votre poste, envoyez l'archive, puis `sudo farboundpanel update farbound-panel-X.Y.Z.tar.gz`. En cas d'échec au démarrage, l'ancienne version est restaurée automatiquement.

**Désinstallation** : `sudo bash /opt/farboundpanel/app/uninstall.sh` (garde les données) ou `… --purge-data` (efface tout, confirmation demandée).

**Renouvellement des certificats** : automatique (minuteur `certbot.timer`). Vérifiez avec `certbot renew --dry-run`.

---

## 9. Dépannage

| Symptôme | Piste |
|---|---|
| Le script s'arrête | lire la fin de `/var/log/farboundpanel-install.log` ; le script est relançable |
| `502 Bad Gateway` sur le panel | `farboundpanel status` / `farboundpanel logs` ; le service est-il démarré ? |
| « nginx a refusé la configuration » à la création d'un site | le message contient la sortie de `nginx -t` ; l'ancienne configuration est restaurée automatiquement |
| `sudo: a password is required` dans `farboundpanel logs` | `/etc/sudoers.d/farboundpanel` absent ou modifié : relancez `sudo bash install.sh` ; vérifiez `ls -l /usr/local/sbin/farboundpanel-nginx-apply` (propriétaire root) |
| « configuration refusée (directive non autorisée) » à la création d'un site | l'assistant n'accepte que les directives que le panel sait générer ; le message indique fichier, ligne et directive. Un cas légitime refusé est un bogue du panel : signalez-le avec ce message |
| `apt` : « Could not get lock » | un autre processus apt tourne (mises à jour automatiques d'un serveur neuf) : l'installeur attend jusqu'à 10 minutes ; sinon relancez-le plus tard |
| nginx ne démarre pas après l'installation (`Address family not supported`) | serveur sans IPv6 : relancez `sudo bash install.sh` (détection automatique, `NGINX_IPV6=0`) |
| Let's Encrypt échoue | DNS non propagé, port 80 fermé ou occupé par Apache ; détails dans le journal d'installation |
| Site PHP en 502 | `ls -l /run/farboundpanel/php-*.sock` ; `journalctl -u farboundpanel` ; l'utilisateur `farboundpanel` est-il dans le groupe `www-data` ? |
| FTP : la connexion passe mais `LIST` se bloque | mode passif : IP publique renseignée dans la page FTP, plage `40000-40100` ouverte dans le pare-feu **et** chez l'hébergeur |
| Mails jamais reçus | `dig MX exemple.com` ; ports 25 ouverts ; `tail -f /var/log/mail.log` |
| Mails envoyés en spam / rejetés | PTR manquant, SPF/DKIM/DMARC non publiés, IP sur liste noire (<https://mxtoolbox.com/blacklists.aspx>) |
| Postfix `warning: ... texthash ... No such file` | les fichiers de `/etc/farboundpanel-mail/postfix/` doivent exister (créés par l'installeur) et être lisibles par le groupe `farboundmail` |
| `permission denied` sur `/etc/farboundpanel-mail` | `ls -ld /etc/farboundpanel-mail` : propriétaire `farboundpanel`, groupe `farboundmail`, mode `2770` |

---

## 10. Sécurité : ce que l'installeur ne fait PAS

- Durcissement SSH (clés uniquement, root désactivé), `fail2ban` sur SSH, mises à jour automatiques (`unattended-upgrades`).
- Pare-feu : `ufw` n'est pas activé automatiquement (risque de vous bloquer). Si `ufw` est déjà actif, les ports nécessaires sont ajoutés.
- **Isolation entre sites : aucune.** Tous les sites tournent sous le même utilisateur `farboundpanel` que le panel. Conséquences à bien comprendre :
  - un site Node.js compromis (ou malveillant) peut lire les fichiers des autres sites, **la base du panel et `secret.key`** (donc les mots de passe chiffrés des serveurs de bases et les clés DKIM), piloter le FTP et écrire dans les fichiers du mail ;
  - en revanche il **ne peut pas devenir root via nginx** : il peut déposer des fichiers dans `/etc/nginx/farboundpanel.d`, mais seul l'assistant root les applique, après validation stricte (pas de `access_log` hors `/var/log/nginx`, pas d'`include`, de `root`, d'`alias`, de `proxy_pass` ou de socket arbitraires) ;
  - ne l'utilisez donc **que pour du code de confiance** tant qu'un utilisateur système par site n'est pas implémenté ;
  - `AmbientCapabilities=CAP_NET_BIND_SERVICE` (pour le FTP sur le port 21) est hérité par les sites : un site pourrait écouter sur un port < 1024 libre. Si vous préférez, choisissez un port élevé (ex. 2121) dans la page FTP.
- Clé TLS : par défaut, la clé Let's Encrypt reste lisible par root seul. Avec `--ftp-le-cert`, une copie est lisible par `farboundpanel` (donc par le code des sites).
- Le WAF n'inspecte ni le corps des requêtes POST ni le trafic HTTPS des sites (les vhosts générés sont en HTTP).
- Pas d'antispam ni d'antivirus pour le mail (rspamd / SpamAssassin / ClamAV à ajouter).

---

## 11. Installation manuelle (pour comprendre le script)

Résumé de ce que fait `install.sh`, dans l'ordre :

```bash
apt install nginx curl openssl sudo xz-utils ca-certificates certbot
# Node LTS : téléchargement + sha256sum -c, extraction dans /opt/farboundpanel/node
useradd --system --home-dir /var/lib/farboundpanel --shell /usr/sbin/nologin --user-group farboundpanel
usermod -aG adm,www-data farboundpanel
# code dans /opt/farboundpanel/app puis : npm ci --omit=dev --workspace=server
# /etc/farboundpanel/env  (HOST=127.0.0.1, PORT=3000, TRUST_PROXY=1, NGINX_SUDO=1, …)
# /etc/systemd/system/farboundpanel.service puis systemctl enable --now farboundpanel
printf 'include /etc/nginx/farboundpanel.live/base/*.conf;\ninclude /etc/nginx/farboundpanel.live/sites/*.conf;\n' > /etc/nginx/conf.d/00-farboundpanel.conf
# /usr/local/sbin/farboundpanel-nginx-apply (assistant root : valide farboundpanel.d → copie dans farboundpanel.live → nginx -t → reload)
# /etc/sudoers.d/farboundpanel (validé par visudo -cf) ; vhost du panel ; certbot certonly --webroot
```

Tous les fichiers sont des gabarits lisibles dans `install.sh` (fonctions `render_*`).
