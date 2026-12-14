# Tutoriel — installer Farbound Panel sur un nouveau VPS

Ce tutoriel part d'un VPS vierge et va jusqu'à un panel complet (sites, HTTPS, bases, FTP, tâches planifiées, mail). Comptez 15 minutes pour l'installation et 30 minutes pour la configuration.

> Validé sur un vrai VPS **Ubuntu 26.04** (installeur, sites Node/PHP/statiques, HTTPS Cloudflare, MariaDB, FTP, pare-feu, SSH, import SQL, mail avec Dovecot 2.4). Non testés en réel : PostgreSQL, Debian, Ubuntu 22.04/24.04.

---

## 0. Ce qu'il vous faut

| Élément | Détail |
|---|---|
| **Le VPS** | Ubuntu 22.04 / 24.04 / **26.04** ou Debian 12+, **2 Go de RAM** conseillés (1 Go minimum), accès `root` en SSH |
| **Votre PC** | Node.js 22 ou plus (`node -v`) et le dossier du projet Farbound Panel |
| **Un domaine** (facultatif) | Pour un vrai certificat sur le panel : un enregistrement `A` `panel.exemple.com` → IP du VPS |
| **Cloudflare** (facultatif) | Pour le HTTPS des sites : un jeton d'API (étape 6) |

---

> **Raccourci (projet publié sur GitHub avec une release)** : tout ce qui suit (étapes 1 à 3) se résume à une commande sur le VPS —
> `curl -fsSL https://raw.githubusercontent.com/FarboundStudios/farbound-panel/main/get.sh | sudo bash` (options : `-s -- --domain panel.exemple.com --email vous@exemple.com`).
> Elle télécharge la dernière release, vérifie sa somme SHA-256 puis lance l'installeur. Voir le [README](../README.md). Sans dépôt public, suivez les étapes manuelles ci-dessous.

## 1. Fabriquer l'archive (sur votre PC)

Dans le dossier du projet :

```bash
npm install
npm run pack
```

Le dossier `release/` contient `farbound-panel-0.1.0.tar.gz` et son empreinte `.sha256`.
Refaites cette étape à chaque nouvelle version du panel : **la même archive sert pour tous vos VPS**.

## 2. Envoyer l'archive au VPS

```bash
scp release/farbound-panel-0.1.0.tar.gz release/farbound-panel-0.1.0.tar.gz.sha256 root@IP_DU_VPS:/root/
```

(Sous Windows, `scp` est inclus dans PowerShell.)

## 3. Installer (sur le VPS)

```bash
ssh root@IP_DU_VPS
cd /root
sha256sum -c farbound-panel-0.1.0.tar.gz.sha256     # doit finir par : OK
tar -xzf farbound-panel-0.1.0.tar.gz
cd farbound-panel-0.1.0
```

Puis **une** des commandes :

```bash
# A. Sans domaine : accès par https://IP:8443/ (certificat auto-signé)
bash install.sh

# B. Avec domaine : vrai certificat Let's Encrypt (l'enregistrement A doit déjà exister)
bash install.sh --domain panel.exemple.com --email vous@exemple.com
```

L'installeur fait tout : Node.js, nginx, utilisateur système dédié, service `farboundpanel`, HTTPS, assistants root à liste blanche. À la fin il affiche un encadré avec l'**adresse**, l'utilisateur `admin` et un **mot de passe affiché une seule fois** : copiez-le.

| Option utile | Effet |
|---|---|
| `--panel-port 9443` | change le port du panel sans domaine (8443 par défaut) |
| `--no-mail` / `--with-mail --mail-hostname mail.exemple.com` | ancienne option mail : préférez **Système → Serveurs** (étape 8) |
| `-y` | ne pose aucune question |

> Mot de passe perdu : `farboundpanel reset-password`.
> L'installeur peut être relancé sans risque (mise à jour, changement de domaine…) : il garde vos données et vos options.

## 4. Première connexion

### Le compte administrateur : comment il est créé

- L'installeur génère un mot de passe **aléatoire de 20 caractères** (`openssl rand`) et le transmet au panel, qui crée le compte `admin` **au tout premier démarrage** (seulement s'il n'existe aucun administrateur).
- Le mot de passe est **affiché une seule fois**, dans l'encadré de fin d'installation, puis retiré de la configuration (`/etc/farboundpanel/env`). En base, il n'existe que haché (bcrypt).
- **Perdu, ou installé par quelqu'un d'autre ?** Sur le serveur, en root : `sudo farboundpanel reset-password` génère et affiche un nouveau mot de passe (et coupe les sessions ouvertes) ; `sudo farboundpanel list-users` liste les comptes.
- Si des données existent déjà (réinstallation), le compte `admin` est conservé tel quel : l'installeur ne montre alors aucun mot de passe.
- Changez-le dès la première connexion (*Comptes & plans*, 10 caractères minimum).


1. Ouvrez l'adresse affichée (sans domaine, acceptez l'avertissement de certificat : il est auto-signé).
2. Connectez-vous avec `admin` et le mot de passe noté.
3. **Comptes & plans** : changez le mot de passe, créez vos plans et vos comptes.

Vérifications rapides sur le VPS :

```bash
farboundpanel status                 # active (running)
ss -ltnp | grep 3000              # le panel n'écoute que sur 127.0.0.1:3000
```

## 5. Sécuriser : pare-feu et SSH (menu Système)

Avant tout le reste, protégez le serveur **depuis le panel**, avec les garde-fous anti-verrouillage :

1. **Système → Serveurs → Pare-feu (ufw) → Installer.**
2. **Système → Pare-feu** : cochez 80, 443 et le port du panel (8443 si pas de domaine), puis *Activer*. SSH est ajouté automatiquement, et **vous avez 5 minutes pour cliquer sur « Confirmer »**, sinon le pare-feu se désactive tout seul. Gardez une seconde connexion SSH ouverte pendant ce test.
3. *(Facultatif)* **Système → SSH** : changez le port. Le nouveau port s'ajoute à côté de l'ancien ; testez `ssh -p NOUVEAU_PORT root@IP` dans un autre terminal, puis confirmez (10 minutes, sinon retour automatique).

⚠️ Si votre hébergeur a un pare-feu externe (panneau « Firewall » du fournisseur), ouvrez-y aussi les mêmes ports, sinon rien ne passe.

## 6. Cloudflare : HTTPS automatique des sites

1. Cloudflare → *Mon profil → Jetons d'API → Créer un jeton* → modèle **« Modifier le DNS de la zone »**.
   Permissions : **Zone → DNS → Modifier** et **Zone → Zone → Lire**, limité à vos domaines.
2. Panel → **Système → Cloudflare** → collez le jeton → *Vérifier et enregistrer*. Les zones visibles s'affichent.
3. Options : « Demander le certificat HTTPS automatiquement » (activé par défaut) ; « Créer l'enregistrement DNS » si vous voulez que le panel pointe aussi le domaine (désactivé par défaut, il n'écrase jamais un enregistrement existant).
4. Dans Cloudflare → *SSL/TLS* : mode **Full (strict)** pour vos domaines.

> ⚠️ Ne mettez **jamais** « Flexible » sur une zone dont d'autres sites (ailleurs) redirigent déjà vers HTTPS : boucle `ERR_TOO_MANY_REDIRECTS` pour tous.

## 7. Installer ce dont vous avez besoin (Système → Serveurs / PHP)

Tout se fait en un clic, avec le journal en direct :

| Besoin | Où | Remarque |
|---|---|---|
| **MariaDB / PostgreSQL** | Système → Serveurs | le serveur apparaît tout seul dans *Bases de données* (compte « panel » créé) |
| **PHP** | *Versions PHP / Node* → onglet PHP | builds statiques, multi-versions, **paquets d'extensions** (Minimal / Standard / Complet) ; ⚙ *Configurer* pour extensions, fonctions interdites (`disable_functions`) et `php.ini`. Choisissez **Complet** pour WordPress (mysqli) |
| **Node.js** | *Versions PHP / Node* → onglet Node | sinon le Node de l'installeur est utilisé |
| **Certbot** | Système → Serveurs | installé automatiquement à la première demande de certificat |

## 8. Créer un site

1. **Sites web → Nouveau site** : nom, domaine, type (Node.js, PHP ou statique), commande de démarrage pour Node.
2. Envoyez vos fichiers : onglet **FTP** du site (créez un compte FTP, port 21 par défaut, changeable dans la page FTP) ou `rsync`/`scp` vers `/srv/farboundpanel/sites/DOMAINE/`.
3. **📦 Dépendances** (onglet Aperçu) : un clic lance `npm install` / `composer install`.
4. Démarrez le site (Node). Carte **HTTPS** dans *Paramètres* : *Activer le HTTPS* (automatique si le jeton Cloudflare est configuré).
5. Page « hors ligne » personnalisable par site (`offline.html`).

Ouvrez les ports FTP dans *Système → Pare-feu* : `21/tcp` et la plage passive `40000:40100/tcp`. Activez « exiger TLS » dans la page FTP.

## 9. Bases de données

*Bases de données → Nouvelle base* : le mot de passe propriétaire n'est affiché qu'une fois. L'explorateur permet de parcourir, de lancer des SELECT, de **modifier les lignes** (✏ Modifier, clé primaire requise) et d'**importer un `.sql` / `.sql.gz`** (⬆ Importer un .sql, 1 Go max).

## 10. Tâches planifiées

Menu **⏱️ Tâches planifiées** : requêtes URL (méthode, en-têtes, corps), commandes et scripts PHP, au format cron, avec historique. Heure du serveur.

## 11. Serveur mail (facultatif)

1. **Système → Serveurs → Serveur mail** (nom d'hôte, ex. `mail.exemple.com`).
2. Ouvrez `25`, `587` et `993` dans *Système → Pare-feu*.
3. Page **Serveurs mail** : ajoutez le domaine et les boîtes ; le panel affiche les enregistrements DNS à publier (A `mail`, MX, SPF, DKIM, DMARC).
4. Chez l'hébergeur : **DNS inversé (PTR)** de l'IP → `mail.exemple.com`. Vérifiez que le port 25 sortant est autorisé.
5. Dans Cloudflare, l'enregistrement `A mail` doit être en **nuage gris** (non proxifié).

Si un mail existe déjà chez un autre fournisseur (OVH, Google…), **ne changez pas le MX** tant que vous n'avez pas recréé les boîtes ici. Voir `HOW_TO_INSTALL.md`, section « Serveur mail complet ».

---

## 12. Migrer des sites depuis un autre VPS (sans coupure)

1. Sur le nouveau VPS : créez le site avec le **même domaine** ; copiez les fichiers (`rsync -az ancien:/chemin/ /srv/farboundpanel/sites/DOMAINE/`) ; créez la base et **importez le dump** (`mysqldump` sur l'ancien serveur, puis ⬆ Importer).
2. Obtenez le certificat **avant** de basculer : la validation par l'API Cloudflare ne demande pas que le domaine pointe déjà ici.
3. Testez en forçant l'IP : `curl --resolve domaine.com:443:IP_NOUVEAU_VPS https://domaine.com/`.
4. Basculez : changez l'enregistrement `A` vers le nouveau VPS (idéalement avec un TTL bas la veille). Gardez l'ancien serveur quelques jours.

## 13. Mises à jour, sauvegardes, désinstallation

**Mettre à jour** (nouvelle archive envoyée sur le VPS) :

```bash
farboundpanel update /root/farbound-panel-0.1.0.tar.gz
```

**À sauvegarder régulièrement :**

| Quoi | Où |
|---|---|
| Données du panel (comptes, sites, bases enregistrées) **et clé secrète `secret.key`** | `/var/lib/farboundpanel` |
| Configuration et clés | `/etc/farboundpanel` |
| Sites | `/srv/farboundpanel/sites` |
| Certificats | `/etc/letsencrypt` |
| Mail (si utilisé) | `/etc/farboundpanel-mail`, `/var/mail/vhosts` |
| Bases de données | `mysqldump` / `pg_dump` (le panel ne les sauvegarde pas) |

**Désinstaller :** `bash uninstall.sh` (garde vos données) ou `bash uninstall.sh --purge-data` (efface tout).

## 14. Dépannage

| Problème | Piste |
|---|---|
| Le panel ne répond pas | `farboundpanel status` puis `farboundpanel logs` ; journal d'installation : `/var/log/farboundpanel-install.log` |
| Impossible de joindre le panel de l'extérieur | pare-feu du VPS **et** de l'hébergeur ; `ss -ltn \| grep 8443` |
| Mot de passe admin perdu | `farboundpanel reset-password` |
| Erreur 521 (Cloudflare) | rien n'écoute en 443 : activez le HTTPS du site, mode Full (strict) |
| `ERR_TOO_MANY_REDIRECTS` | Cloudflare en « Flexible » : repassez en Full (strict) |
| Le FTP se connecte mais ne liste pas | ouvrez la plage passive `40000:40100/tcp` |
| Un site Node affiche la page « hors ligne » | il est arrêté : démarrez-le (onglet Console pour la sortie) |
| Une installation (Système) échoue | le journal est affiché en direct ; fichiers dans `/var/lib/farboundpanel-jobs/` |
| Verrouillé hors du serveur après un changement SSH/pare-feu | attendez le retour automatique (5 à 10 min) ou utilisez la console de secours de l'hébergeur |

Documentation détaillée : `docs/DEPLOIEMENT.md` (plan de validation, sécurité) et `HOW_TO_INSTALL.md`.
