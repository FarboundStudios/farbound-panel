# Installer Farbound Panel — pas à pas

Guide court pour installer le panel sur un serveur **Ubuntu 22.04 / 24.04 / 26.04** ou **Debian 12+**.
Pour le plan de validation détaillé, le dépannage et la sécurité : [docs/DEPLOIEMENT.md](docs/DEPLOIEMENT.md).

> ✅ Validé sur un vrai VPS **Ubuntu 26.04** : installeur, sites, HTTPS Cloudflare, PHP, MariaDB, FTP, pare-feu/SSH, import SQL, tâches planifiées et serveur mail (Dovecot 2.4).
> ⚠️ Non testés en réel : PostgreSQL, Debian, Ubuntu 22.04/24.04. Pour un tutoriel complet sur un nouveau VPS (configuration, migration, sauvegardes) : [docs/TUTORIEL_NOUVEAU_VPS.md](docs/TUTORIEL_NOUVEAU_VPS.md).

Le principe : vous **fabriquez une archive sur votre PC**, vous l'**envoyez** au serveur, et **une seule commande** installe tout (Node.js, nginx, service, HTTPS…).

---

## Partie 1 — Sur votre PC (Windows, macOS ou Linux)

**Prérequis :** Node.js 22 ou plus (`node -v`) et ce dossier du projet.

### Étape 1 — Fabriquer l'archive

Dans le dossier du projet :

```bash
npm install
npm run pack
```

Vous obtenez deux fichiers dans le dossier `release/` :

```
farbound-panel-0.1.0.tar.gz
farbound-panel-0.1.0.tar.gz.sha256
```

### Étape 2 — Envoyer l'archive au serveur

Remplacez `IP_DU_SERVEUR` par l'adresse de votre serveur (le compte `root`, ou un compte avec `sudo`) :

```bash
scp release/farbound-panel-0.1.0.tar.gz release/farbound-panel-0.1.0.tar.gz.sha256 root@IP_DU_SERVEUR:/root/
```

> Sous Windows, `scp` est disponible dans PowerShell (OpenSSH est inclus dans Windows 10/11).

---

## Partie 2 — Sur le serveur Ubuntu / Debian

### Étape 3 — Se connecter

```bash
ssh root@IP_DU_SERVEUR
```

*(Si vous utilisez un compte non-root, faites précéder les commandes de `sudo`.)*

### Étape 4 — Vérifier et extraire l'archive

```bash
cd /root
sha256sum -c farbound-panel-0.1.0.tar.gz.sha256      # doit afficher : farbound-panel-0.1.0.tar.gz: OK
tar -xzf farbound-panel-0.1.0.tar.gz
cd farbound-panel-0.1.0
```

Si la ligne ne se termine pas par `OK`, **arrêtez-vous** : l'archive est corrompue, renvoyez-la.

### Étape 5 — Choisir sa commande d'installation

Choisissez **une** des trois variantes.

**A. Rapide, sans nom de domaine** (accès par l'IP, certificat auto-signé) :

```bash
sudo bash install.sh
```

**B. Avec un nom de domaine** (recommandé : vrai certificat HTTPS gratuit Let's Encrypt).
Avant, créez chez votre hébergeur DNS un enregistrement **`A`** : `panel.exemple.com` → `IP_DU_SERVEUR`.

```bash
sudo bash install.sh --domain panel.exemple.com --email vous@exemple.com
```

**C. Avec un serveur mail** en plus (expérimental, voir les prérequis en fin de document) :

```bash
sudo bash install.sh --domain panel.exemple.com --email vous@exemple.com \
                     --with-mail --mail-hostname mail.exemple.com
```

Sans option, le script vous pose quelques questions (domaine, e-mail, mail) : répondez ou appuyez sur Entrée.

L'installation prend **2 à 5 minutes**. Le script affiche chaque étape ; en cas d'erreur, il indique la ligne et les dernières lignes du journal `/var/log/farboundpanel-install.log`.

### Étape 6 — Noter le mot de passe

À la fin, un encadré s'affiche :

```
============================================================
 Farbound Panel est installé.

   Adresse      : https://panel.exemple.com/        (ou https://IP:8443/ sans domaine)
   Utilisateur  : admin
   Mot de passe : xxxxxxxxxxxxxxxxxxxx   (affiché une seule fois)
============================================================
```

**Copiez le mot de passe maintenant** : il n'est affiché qu'une fois. En cas de perte : `sudo farboundpanel reset-password`.

### Étape 7 — Ouvrir le pare-feu (si vous en avez un)

Chez votre hébergeur (panneau « firewall / groupes de sécurité ») **et**, si vous utilisez `ufw` :

```bash
sudo ufw allow OpenSSH          # d'abord SSH, sinon vous perdez l'accès !
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 8443/tcp         # seulement sans nom de domaine (variante A)
sudo ufw enable
```

*(Avec le mail, ouvrir aussi `25/tcp`, `587/tcp` et `993/tcp`.)*

---

## Partie 3 — Premier accès

### Étape 8 — Se connecter au panel

1. Ouvrez l'adresse affichée à l'étape 6 dans votre navigateur.
   *Sans domaine, le navigateur affiche un avertissement de certificat : c'est normal avec un certificat auto-signé, continuez.*
2. Connectez-vous : utilisateur `admin` et le mot de passe noté.
3. Allez dans **Comptes & plans** pour changer le mot de passe et créer vos comptes.

### Étape 9 — Vérifier que tout fonctionne

Sur le serveur :

```bash
sudo farboundpanel status                # doit afficher : active (running)
sudo ss -ltnp | grep 3000             # écoute sur 127.0.0.1:3000 uniquement
curl -sI https://panel.exemple.com/   # (variante B) doit répondre HTTP/2 200 ou 200
```

Dans le panel : créez un site **statique** (`test.exemple.com`, avec un enregistrement DNS `A` vers le serveur), déposez un `index.html` dans `/srv/farboundpanel/sites/test.exemple.com/`, puis ouvrez `http://test.exemple.com/`.

La liste complète des tests (sites Node, PHP, bases de données, FTP, WAF, mail) est dans [docs/DEPLOIEMENT.md](docs/DEPLOIEMENT.md), section 7.

---

## Mise en route des services (après l'installation)

Le panel **gère** les bases de données et le FTP, mais les moteurs de bases de données ne sont pas installés par défaut : on les installe d'abord sur le serveur, puis on les « branche » au panel.

### Installer et lancer MariaDB

Sur le serveur :

```bash
sudo apt install -y mariadb-server
sudo systemctl enable --now mariadb        # lance MariaDB maintenant ET à chaque démarrage du serveur
sudo systemctl status mariadb --no-pager   # doit afficher « active (running) »
sudo ss -ltnp | grep 3306                  # doit montrer 127.0.0.1:3306 (ne l'ouvrez JAMAIS sur Internet)
```

Créez un compte réservé au panel (remplacez le mot de passe par un mot de passe long et unique) :

```bash
sudo mysql <<'SQL'
CREATE USER IF NOT EXISTS 'panel'@'localhost'  IDENTIFIED BY 'UN_MOT_DE_PASSE_LONG_ET_UNIQUE';
CREATE USER IF NOT EXISTS 'panel'@'127.0.0.1' IDENTIFIED BY 'UN_MOT_DE_PASSE_LONG_ET_UNIQUE';
GRANT ALL PRIVILEGES ON *.* TO 'panel'@'localhost'  WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON *.* TO 'panel'@'127.0.0.1' WITH GRANT OPTION;
FLUSH PRIVILEGES;
SQL
```

Puis dans le panel : **Bases de données › onglet Serveurs › Ajouter un serveur** :

| Champ | Valeur |
|---|---|
| Nom | `local` |
| Moteur | MariaDB |
| Hôte / Port | `127.0.0.1` / `3306` |
| Compte administrateur / mot de passe | `panel` / celui choisi ci-dessus |
| Hôte autorisé pour les comptes créés | `localhost` |

Le panel teste la connexion avant d'enregistrer. Ensuite, **Bases › + Nouvelle base** crée la base, un compte propriétaire (mot de passe affiché une seule fois) et un compte en lecture seule pour l'explorateur.

> PostgreSQL : `sudo apt install -y postgresql`, puis `sudo -u postgres psql -c "CREATE ROLE panel LOGIN SUPERUSER PASSWORD '…';"` et ajoutez le serveur (moteur PostgreSQL, port 5432, compte `panel`).
> ⚠️ Seul PostgreSQL a été testé contre un vrai serveur ; le chemin MariaDB/MySQL n'a pas encore été essayé en conditions réelles.

### Lancer le FTP

Le serveur FTP est **intégré au panel** (rien à installer) mais il est **éteint par défaut** :

1. Panel › **FTP** › cochez **« Activer le serveur FTP intégré »**.
2. **Port de contrôle** : `21` (standard, valeur par défaut). Vous pouvez en choisir un autre (ex. `2121`).
3. **Ports passifs** : laissez `40000`–`40100`. **IP publique du serveur** : l'adresse IP de votre VPS (obligatoire pour que les clients puissent transférer des fichiers).
4. Cochez **« Exiger le chiffrement TLS »** (le certificat auto-signé de l'installeur est utilisé), puis **Appliquer**. Le badge passe à « En écoute sur le port 21 ».
5. Ouvrez les ports : chez l'hébergeur **et** sur le serveur, par exemple `sudo ufw allow 21/tcp && sudo ufw allow 40000:40100/tcp`.
6. Créez un compte : page **FTP** (ou onglet FTP d'un site) › **+ Nouveau compte**. L'identifiant ressemble à `p3_dev`, le mot de passe n'est affiché qu'une fois.

Dans FileZilla : protocole **FTP**, chiffrement **« Exiger FTP explicite sur TLS »**, hôte = IP du serveur, port `21`, mode passif ; acceptez le certificat auto-signé à la première connexion.

Le serveur FTP est relancé automatiquement avec le panel (il reste activé après un redémarrage du serveur).

---

## Page « Système » : installer des services, PHP, pare-feu, port SSH

Tout se fait depuis le menu **⚙️ Système** (administrateur). Les installations tournent en tâche de fond et leur journal s'affiche en direct.

- **Serveurs** : MariaDB, PostgreSQL, serveur mail (Postfix + Dovecot + OpenDKIM), ufw, certbot. Pour MariaDB et PostgreSQL, un compte « panel » est créé et le serveur apparaît tout seul dans *Bases de données* (le mot de passe n'est jamais affiché).
- **PHP** : liste des versions disponibles, installation, mise à jour, désinstallation, et **extensions par version** (cases à cocher = paquets `phpX.Y-extension`). Si le dépôt Ondřej Surý publie des paquets pour votre distribution, un bouton l'ajoute (clé vérifiée par empreinte) pour avoir les dernières versions. **Ubuntu 26.04 n'y est pas (encore) pris en charge** : seule la version de la distribution (PHP 8.5) est alors proposée ; les builds statiques de *Versions PHP / Node* restent disponibles pour les autres branches.
- **Pare-feu** : activation d'ufw avec cases à cocher (80, 443, 8443, FTP, mail…). SSH est **toujours** autorisé automatiquement, sa règle ne peut pas être supprimée, et si vous ne cliquez pas sur *Confirmer* sous 5 minutes le pare-feu est désactivé tout seul.
- **SSH** : changement de port en deux temps. Le nouveau port est ajouté *à côté* de l'ancien ; vous testez `ssh -p NOUVEAU_PORT …` dans un autre terminal, puis vous confirmez. Sans confirmation sous 10 minutes, retour automatique. Si votre hébergeur a un pare-feu externe, ouvrez-y le nouveau port avant de tester.
- **Port FTP** : page *FTP* → réglages (21 par défaut, modifiable).

> Ces actions passent par un assistant root (`/usr/local/sbin/farboundpanel-system`) qui n'accepte qu'une liste fermée de commandes aux arguments validés. Le panel n'a jamais de shell root.

## HTTPS par site (Cloudflare)

Par défaut un site est servi en **HTTP (port 80)**. Pour un certificat Let's Encrypt par domaine :

1. Cloudflare → Mon profil → Jetons d'API → modèle « Modifier le DNS de la zone » ; permissions **Zone → DNS → Modifier** et **Zone → Zone → Lire**, limité à votre domaine.
2. Panel → **Système → Cloudflare** → collez le jeton (il est vérifié, puis transmis à l'assistant root ; le panel ne le garde pas).
3. Site → Réglages → carte **HTTPS** → *Activer le HTTPS*. La validation se fait par DNS (le domaine peut encore pointer ailleurs) ; le renouvellement est automatique.
4. Dans Cloudflare, SSL/TLS doit être en **Full (strict)** pour ce domaine. Ne mettez **jamais** « Flexible » sur une zone dont d'autres sites redirigent déjà vers HTTPS : boucle ERR_TOO_MANY_REDIRECTS pour tous.

## Serveur mail complet (réception + envoi) et DNS

Installation : **Système → Serveurs → Serveur mail** (nom d'hôte, ex. `mail.exemple.com`). Postfix + Dovecot (2.3 **ou 2.4**, détecté) + OpenDKIM sont configurés pour la page *Serveurs mail*. Les ports 25, 587 et 993 ne sont **pas** ouverts automatiquement : ouvrez-les dans *Système → Pare-feu* quand vous êtes prêt.

Le panel ne touche jamais au DNS : il vous affiche les enregistrements à publier (page *Serveurs mail → DNS du domaine*). Pour un domaine `D` servi par ce VPS (`IP` = l'IP du serveur) :

| Type | Nom | Valeur |
|---|---|---|
| A | `mail.D` | `IP` — **DNS seul (nuage gris dans Cloudflare, jamais proxifié)** |
| MX | `D` | `mail.D`, priorité 10 |
| TXT (SPF) | `D` | `v=spf1 mx ip4:IP -all` |
| TXT (DKIM) | `<sélecteur>._domainkey.D` | valeur fournie par le panel |
| TXT (DMARC) | `_dmarc.D` | `v=DMARC1; p=none; rua=mailto:postmaster@D` (durcir ensuite en `quarantine`) |
| PTR (DNS inversé) | `IP` | `mail.D` — à régler chez l'hébergeur (Contabo : espace client), pas dans Cloudflare |

**Garder un mail existant (OVH, etc.).** Tant que le MX de `D` pointe chez OVH, la réception reste chez OVH : ne changez pas le MX. Trois façons de cohabiter :
1. *Autres domaines* sur ce serveur (recommandé pour démarrer) : tout est géré ici, `D` n'est pas touché.
2. *Envoi seulement* depuis `D` : ajoutez l'IP au SPF existant — `v=spf1 include:mx.ovh.com ip4:IP -all` — et publiez la clé DKIM ; le MX reste chez OVH.
3. *Bascule complète* : changer le MX (et le SPF) seulement une fois les boîtes recréées ici ; baissez le TTL du MX à l'avance et gardez OVH quelques jours.

Certificat TLS du serveur mail : *Système → Cloudflare* (jeton), puis demandez un certificat pour `mail.D` ; relancez ensuite « Installer » le serveur mail pour qu'il l'utilise. Sans cela un certificat auto-signé est utilisé (avertissement dans les clients).

## Tâches planifiées (cron du panel)

Menu **⏱️ Tâches planifiées**. Trois types : **requête URL** (méthode GET/POST/PUT/PATCH/DELETE/HEAD, en-têtes personnalisés, corps, codes de réponse attendus, redirections, vérification TLS), **commande shell** et **script PHP**, ces deux derniers dans le dossier d'un site. Planification au format cron à 5 champs (`*/5 * * * *`, `0 3 * * *`, `@daily`…) en **heure du serveur**, aperçu des prochaines exécutions, délai maximum (processus arrêté au-delà), historique des 50 dernières exécutions avec la sortie, bouton « Lancer » immédiat. Pas de chevauchement : une tâche encore en cours n'est pas relancée, et une panne du panel ne déclenche pas de rattrapage. Les comptes non administrateurs ne peuvent pas viser le réseau interne du serveur (127.0.0.1, 10.x, 192.168.x…).

## Page « hors ligne » de vos sites

Quand un site **Node.js ou PHP** est arrêté, en plantage ou ne répond pas, nginx affichait un « 502 Bad Gateway » générique. Le panel affiche maintenant **votre page** (code HTTP 503, avec `Retry-After`) :

- **Par site** : Sites › votre site › **Paramètres** › carte **« Page hors ligne »** : collez votre HTML (aperçu en direct), **Enregistrer** — c'est servi immédiatement. Le fichier est `offline.html` à la racine du site : vous pouvez aussi le **déposer par FTP**.
- **Pour tous les sites** : Sites › **« Page hors ligne par défaut »** (administrateur). Utilisée par les sites qui n'ont pas leur propre `offline.html`.
- Le HTML doit être autonome (CSS et images en ligne, par ex. en `data:`), 200 Ko maximum.
- Elle ne remplace **pas** une erreur renvoyée par votre application elle-même (un 500 de votre code reste un 500).

---

## Au quotidien

| Besoin | Commande |
|---|---|
| État du service | `sudo farboundpanel status` |
| Journaux en direct | `sudo farboundpanel logs` |
| Redémarrer | `sudo farboundpanel restart` |
| Mot de passe admin oublié | `sudo farboundpanel reset-password` |
| Mettre à jour | sur votre PC `npm run pack`, envoyez la nouvelle archive, puis `sudo farboundpanel update farbound-panel-X.Y.Z.tar.gz` |
| Ajouter un domaine / le mail plus tard | relancez `sudo bash install.sh --domain … ` : rien n'est perdu, les options précédentes sont mémorisées |
| Désinstaller (garde les données) | `sudo bash /opt/farboundpanel/app/uninstall.sh` |
| Tout effacer | `sudo bash /opt/farboundpanel/app/uninstall.sh --purge-data` |

**Sauvegardez** régulièrement `/var/lib/farboundpanel/` (contient `secret.key` : sans elle, les mots de passe chiffrés sont perdus) et `/srv/farboundpanel/sites/`.

---

## Problèmes fréquents

| Symptôme | Solution |
|---|---|
| `sha256sum` n'affiche pas `OK` | renvoyez l'archive (`scp`), le transfert a été corrompu |
| Let's Encrypt échoue | le DNS du domaine ne pointe pas encore vers le serveur, ou le port 80 est fermé. L'installation continue en auto-signé ; relancez `sudo bash install.sh` plus tard |
| La page du panel ne s'ouvre pas | pare-feu (hébergeur + `ufw`) : ports 80/443 (ou 8443) ; `sudo farboundpanel status` |
| `apt … Could not get lock` | le serveur vient de démarrer et se met à jour tout seul : l'installeur attend jusqu'à 10 minutes, sinon relancez-le plus tard |
| `502 Bad Gateway` | le service est arrêté : `sudo farboundpanel logs` |
| Autre erreur | lisez la fin de `/var/log/farboundpanel-install.log` ; le script est **relançable sans danger** |

---

## Prérequis du serveur mail (option `--with-mail`)

À vérifier **avant** d'installer, sinon les mails seront rejetés ou classés en spam :

- le nom `mail.exemple.com` a un enregistrement `A` vers le serveur ;
- l'hébergeur **autorise le port 25 sortant** (beaucoup de VPS le bloquent : à demander au support) ;
- un enregistrement **PTR** (DNS inverse) de l'IP vers `mail.exemple.com` (à demander à l'hébergeur) ;
- `exim4` n'est pas installé (`sudo apt purge 'exim4*'`) ;
- Dovecot **2.3** (Ubuntu 22.04 / 24.04, Debian 12). Sur Debian 13 (Dovecot 2.4), l'installeur ne configure pas le mail automatiquement.

Ensuite, dans le panel : **Serveurs mail › Serveur** (nom d'hôte et IP), ajoutez votre domaine, **publiez les 4 enregistrements DNS affichés** (MX, SPF, DKIM, DMARC) puis cliquez sur « Vérifier le DNS ».

---

## À savoir avant d'héberger des sites

Tous les sites tournent sous le **même utilisateur système** que le panel : un site Node.js malveillant ou compromis peut lire les données des autres sites et du panel. **N'hébergez que du code de confiance** pour l'instant. Détails dans la section 10 de [docs/DEPLOIEMENT.md](docs/DEPLOIEMENT.md).
