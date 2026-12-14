# Guide d'utilisation

Ce guide décrit chaque module du panel. Pour l'installation, voir le [tutoriel](TUTORIEL_NOUVEAU_VPS.md).

Deux types de comptes : **administrateur** (tout) et **utilisateur** (ses propres sites, bases, FTP, tâches, domaines mail, dans les limites de son **plan**).

## Navigation
Le menu latéral est classé par **catégories** repliables : *Web* (sites, fichiers, FTP, versions PHP/Node, tâches planifiées), *Bases de données*, *Mail*, *Sécurité* (sécurité & WAF, journal d'activité), *Serveur* (système, surveillance, sauvegardes) et *Administration* (comptes & plans, et **À propos** : version du panel, environnement d'exécution, composants installés et chiffres clés). Les catégories sont mémorisées par navigateur. Le gestionnaire de fichiers est accessible **soit** depuis le menu **🗂️ Fichiers** (choix du site en haut de la page), **soit** depuis l'onglet *Fichiers* d'un site.

## Tableau de bord
Informations du serveur (CPU, mémoire, disque) et liste de vos sites.

## Sites web

**Créer un site** : nom, domaine, type.
- **Node.js** : une commande de démarrage (`node index.js`, `npm start`…), un port interne attribué automatiquement (variable `PORT`), éventuellement une version de Node précise. nginx publie le site sur son domaine, **sans `:port`**.
- **PHP** : version choisie parmi celles installées ; servi par PHP-FPM.
- **Statique** : fichiers servis directement par nginx.

Les fichiers du site sont dans `/srv/farboundpanel/sites/<domaine>`. Pour les envoyer : onglet **FTP**, `scp`, `rsync`…

**Onglets d'un site**
| Onglet | Contenu |
|---|---|
| Aperçu | état, RAM / CPU / stockage, **📦 Dépendances** : détecte `package.json` / `composer.json` et lance `npm install` / `composer install` en un clic, sortie en direct |
| Console (Node) | sortie du processus en direct, démarrer / arrêter / redémarrer |
| FTP | comptes FTP du site (identifiants affichés une seule fois) |
| Sécurité | mode WAF (off / détection / blocage), limite de débit, règles IP du site |
| Paramètres | nom, commande, port, variables d'environnement (`CLE=valeur`, une par ligne), démarrage automatique, versions, **HTTPS**, page hors ligne |

**HTTPS** (carte dans Paramètres) : *Activer le HTTPS* demande un certificat Let's Encrypt (jeton Cloudflare requis, voir *Système → Cloudflare*). Une fois actif : case « Rediriger HTTP vers HTTPS », date d'expiration, et bouton « Pointer le DNS Cloudflare vers ce serveur » (administrateur : écrase l'enregistrement A, avec confirmation).

**Page « hors ligne »** : si le site est arrêté ou plante, nginx affiche votre `offline.html` (par site, ou la page par défaut du serveur) au lieu d'une erreur 502. Éditeur avec aperçu intégré, 200 Ko maximum, fichier autonome (CSS et images en ligne).

## Versions PHP / Node.js
- **Node.js** : installation d'une branche (LTS / Current), mise à jour du correctif avec bascule des sites, suppression si plus utilisée.
- **PHP** : builds statiques multi-versions. Trois **paquets d'extensions** :
  - *Minimal* : scripts simples ;
  - *Standard* : PDO MySQL/PostgreSQL/SQLite, GD, cURL, Redis, zip, SOAP… (pas de `mysqli` ni d'`opcache`) ;
  - *Complet* : tout le standard + `mysqli` (WordPress), `opcache`, `intl`, `imagick`, `apcu`, `sodium`…

  Le bouton **⚙ Configurer** d'une version ouvre :
  - *Extensions* : liste réelle des extensions actives, changement de paquet (retéléchargement du même build) ;
  - *Fonctions* : cases à cocher (cochée = autorisée) classées par risque, préréglages **Permissif / Équilibré / Strict**, champ pour d'autres fonctions. Si un site affiche « Call to undefined function », recochez la fonction ;
  - *Réglages* : `memory_limit`, taille d'envoi, durée d'exécution, fuseau horaire, affichage des erreurs.

  Un enregistrement vérifie la validité du `php.ini` puis relance php-fpm. Les réglages valent pour **tous les sites** d'une même version.

### Compiler PHP depuis les sources
Quand une version vient de sortir sur php.net (correctif de sécurité…) mais que le build téléchargeable n'existe pas encore — ce qu'indique « build en retard sur X » —, la carte **🛠 Compiler PHP depuis les sources** (page *Versions PHP / Node*, onglet PHP) permet de la fabriquer sur le serveur :
1. *Une seule fois* : **Installer les outils de compilation** (compilateur, static-php-cli, toolchain ; environ 5 minutes, 1 Go de disque).
2. Choisissez la **version** (les dernières de chaque branche sont proposées) et les **extensions** (préréglages Minimal / Standard / Complet / « Recommandé », ou cases à cocher).
3. **Compiler** : le journal défile en direct. Étapes : téléchargement des sources sur php.net → **vérification de leur SHA-256 contre la somme publiée par php.net** (si elle ne correspond pas, rien n'est compilé) → compilation (priorité basse, vos sites continuent de répondre) → installation → relance de php-fpm.
La version compilée apparaît avec le paquet « Compilé » et remplace automatiquement la version précédente de sa branche pour les sites. Comptez 5 à 15 minutes selon les extensions et le processeur ; il faut **6 Go de disque libres** et **1,5 Go de mémoire (RAM + swap)**.

## Fichiers : ZIP et propriétaire
Dans le gestionnaire de fichiers (menu **Fichiers** ou onglet *Fichiers* d'un site) :
- **🗜 Projet en .zip** (à la racine) ou **Dossier en .zip** : télécharge tout le projet ; la case « Exclure node_modules, .git et .next » allège l'archive. Cochez des lignes pour zipper seulement une sélection, ou cliquez sur 🗜 à côté d'un dossier. Les liens symboliques ne sont pas inclus ; un fichier illisible est listé dans `_ERREURS.txt` à l'intérieur du ZIP.
- **Extraire** fonctionne sur `.zip`, `.tar`, `.tar.gz` et `.tgz` (les archives contenant des liens ou des chemins dangereux sont refusées).
- La colonne **Propriétaire** affiche `utilisateur:groupe` ; en orange, un fichier qui n'appartient pas à l'utilisateur du panel (créé en `root` en SSH, par exemple) : le panel ne peut alors pas le modifier ni le sauvegarder. Cochez-le puis **Propriétaire → farboundpanel** (administrateur uniquement ; case « appliquer au contenu » pour les dossiers). L'opération est effectuée par l'assistant système, limitée au dossier du site.

## Mises à jour automatiques
Activées par défaut à l'installation (`--no-auto-update` pour refuser). Un minuteur passe chaque nuit vers 04h30 :
- **Node.js du panel** : passage à la dernière version **LTS** (somme SHA-256 vérifiée ; si le panel ne redémarre pas avec la nouvelle version, retour automatique à l'ancienne). Le panel redémarre brièvement, donc **les sites à démarrage automatique redémarrent**. Les sites qui utilisent « Node.js par défaut du serveur » suivent cette version ; ceux dont vous avez choisi une version restent dessus.
- **Correctifs de sécurité du système** (nginx, MariaDB, openssl…) via `unattended-upgrades`, **sans redémarrage automatique** : un nouveau noyau demande un `reboot` manuel.

Commande sur le serveur : `farboundpanel auto-update on|off|status|check|now` (journal : `/var/log/farboundpanel-autoupdate.log`). Une mise à jour du panel lui-même (`farboundpanel upgrade` / nouvelle archive) passe aussi à la dernière LTS ; `--keep-node` fige la version installée. Les binaires PHP restent gérés dans *Versions PHP / Node*.

## Redirections (www, anciens noms…)
À la création d'un site sur un domaine « nu » (`monsite.com`), la case **Rediriger www.monsite.com vers monsite.com** est cochée par défaut. Pour un site existant, ou pour d'autres noms, ouvrez le site → onglet **Redirections** :
- bouton « Rediriger www.… » en un clic ;
- ou **Ajouter une redirection** : un nom → le domaine du site, ou → une autre adresse `https://…` (301/302/307/308, chemin conservé ou non).

Le chemin est conservé : `www.monsite.com/page?a=1` → `monsite.com/page?a=1`. Si le site est en HTTPS et que le nom est dans une zone Cloudflare du jeton, le **certificat est étendu** à ce nom automatiquement (la redirection HTTPS s'active quand le certificat est prêt ; d'ici là elle fonctionne en HTTP). L'enregistrement DNS du nom redirigé (type A vers le serveur) est créé si « DNS automatique » est actif dans Système → Cloudflare ; sinon, ajoutez-le chez votre hébergeur DNS.

## Bases de données
1. Un serveur de bases doit exister : *Système → Serveurs → MariaDB / PostgreSQL → Installer* (le serveur est ajouté tout seul), ou *Bases de données → Serveurs → Ajouter* pour un serveur existant.
2. **Nouvelle base** : nom, serveur. Identifiants affichés **une seule fois** (reset possible).
3. **Explorateur** (clic sur la base) :
   - liste filtrable des tables à gauche, contenu de la table sélectionnée à droite ; onglets *Données* / *Structure* ;
   - **Requête SQL** : `SELECT` uniquement, 500 lignes max, 8 s max ;
   - **✏ Modifier** : cliquez une cellule pour la changer (Entrée enregistre), 🗑 supprime une ligne, **+ Ajouter une ligne**. Une clé primaire est nécessaire ; vues et colonnes binaires sont en lecture seule ;
   - **⬆ Importer un .sql** : `.sql` ou `.sql.gz`, 1 Go max, avec progression puis journal d'exécution. L'import s'exécute avec un compte temporaire limité à la base ; les clauses `DEFINER` sont retirées. Cochez « continuer malgré les erreurs » pour ignorer les instructions refusées. Les tables existantes ne sont pas supprimées sauf si le dump contient `DROP TABLE`.

Sauvegarde des bases : à faire vous-même (`mysqldump` / `pg_dump`).

## FTP
Serveur FTP intégré (FTPS explicite). *FTP → Réglages* : activer, **port** (21 par défaut), plage passive (40000–40100 par défaut), « exiger TLS ». Un compte par site, limité au dossier du site (ou à un sous-dossier), lecture seule possible. Ouvrez le port de contrôle **et** la plage passive dans le pare-feu.

## Serveurs mail
1. *Système → Serveurs → Serveur mail* (nom d'hôte, ex. `mail.exemple.com`) : installe Postfix, Dovecot (2.3 ou 2.4) et OpenDKIM.
2. *Serveurs mail → Domaines* : ajoutez un domaine (les comptes non administrateurs doivent prouver la propriété par un enregistrement TXT `_farboundpanel.<domaine>`), puis ses boîtes (mot de passe, quota), alias et redirections.
3. L'**assistant DNS** affiche les enregistrements à publier (A, MX, SPF, DKIM, DMARC) et les vérifie en direct.
4. Ouvrez `25`, `587`, `993` dans le pare-feu et réglez le DNS inversé (PTR) chez l'hébergeur.

Clients : IMAP `mail.exemple.com:993` (SSL/TLS), envoi SMTP `587` (STARTTLS) avec l'adresse complète comme identifiant. Pas de webmail ni d'antispam intégrés.

## Fichiers (onglet d'un site)
Gestionnaire de fichiers du dossier du site : navigation par dossiers, **glisser-déposer** pour envoyer (512 Mo par fichier), création de fichiers et de dossiers, **éditeur** intégré (fichiers texte jusqu'à 2 Mo, `Ctrl+S` pour enregistrer), renommer, supprimer, télécharger, **extraire** une archive `.tar`, `.tar.gz` ou `.tgz`. Le panel ne sort jamais du dossier du site : les chemins avec `..` et les liens symboliques pointant à l'extérieur sont refusés, et une archive contenant des liens est refusée.

## Déploiement Git (onglet d'un site)
1. Installez Git : *Système → Serveurs → Git*.
2. Onglet **Déploiement** : adresse du dépôt, branche, et l'accès : *public*, *jeton d'accès* (HTTPS, dépôt privé) ou *clé de déploiement* (SSH : le panel génère une clé, ajoutez sa partie publique dans *Settings → Deploy keys* du dépôt).
3. **🚀 Déployer maintenant** récupère la branche dans le dossier du site : les fichiers suivis par Git sont remplacés, les autres (`.env`, uploads, `node_modules`) sont conservés. Puis : installation des dépendances (npm / Composer), commande personnalisée (ex. `npm run build`), redémarrage d'un site Node.
4. **Webhook** : copiez l'adresse affichée dans *GitHub → Settings → Webhooks* (`application/json`, événement « push »). Chaque push sur la branche configurée déclenche un déploiement. L'adresse contient un secret propre au site (régénérable).
5. L'historique garde les 30 derniers déploiements avec leur journal.

## Sauvegardes (administrateur)
Menu **💾 Sauvegardes**. *Sauvegarder maintenant* crée une archive contenant les **données du panel** (comptes, réglages, clé secrète), les **fichiers de chaque site** et un **dump de chaque base** (cochez ce que vous voulez pour la sauvegarde automatique). Planification en cron (défaut : tous les jours à 3 h) avec nombre d'archives conservées.
- **Télécharger** une archive pour en garder une copie hors du serveur (indispensable : une sauvegarde sur le même disque ne protège pas d'une panne du serveur).
- **Restaurer** : fichiers d'un site (le site doit exister dans le panel) ou une base (elle doit exister) ; l'import passe par le même circuit sécurisé que l'import SQL. Les données du panel se restaurent en ligne de commande : `sudo farboundpanel restore-panel <archive.tar>`.
- Les archives contiennent des secrets : dossier `0700`, fichiers `0600`.

## Surveillance (administrateur)
Menu **📈 Surveillance** : courbes CPU / mémoire / disque (1 h à 7 jours, une mesure par minute) et état de chaque site : le panel interroge nginx localement toutes les minutes ; **deux échecs consécutifs** déclenchent l'alerte « hors ligne », puis « de retour ». Un site Node arrêté volontairement (sans démarrage automatique) n'est pas une panne. Par site : chemin testé et codes attendus modifiables, ou « ne plus surveiller ».
**Alertes** : webhook **Discord** (adresse `https://discord.com/api/webhooks/…`), **Slack** ou JSON générique, et/ou e-mail (nécessite le serveur mail du panel). Événements : site hors ligne / rétabli, disque et mémoire au-dessus des seuils, certificat qui approche de l'expiration, sauvegarde échouée. Bouton « Envoyer un test ».

## Mon compte : mot de passe et double authentification
Cliquez sur votre nom en bas de la barre latérale. **Double authentification (TOTP)** : *Activer* → scannez le QR code avec Google Authenticator, Authy, 1Password, Bitwarden… → entrez le code à 6 chiffres → **notez les 10 codes de secours** (affichés une seule fois, chacun sert une fois). À la connexion, un second écran demande le code. Téléphone perdu : un code de secours, ou un administrateur (*Comptes & plans → 🔐 Réinit. 2FA*), ou en ligne de commande `sudo farboundpanel reset-2fa <compte>`.

## Journal d'activité
Menu **📜 Journal d'activité** : date, compte, action, cible et adresse IP de chaque action (connexions et refus, 2FA, création / suppression de sites, bases, comptes, déploiements, sauvegardes, règles de pare-feu…). L'administrateur voit tout, un utilisateur ses propres actions. Recherche libre. Conservé 90 jours. **Aucun mot de passe, jeton ni contenu de fichier n'est enregistré.**

## Tâches planifiées
*Créer* : choisissez le type puis la planification.
- **Requête URL** : méthode, URL, en-têtes personnalisés, corps, codes de réponse attendus (`200,204`, `2xx`, `200-299`), suivi des redirections, vérification TLS.
- **Commande shell** ou **script PHP** : s'exécutent dans le dossier d'un site, avec un délai maximum.

Planification : cron à 5 champs (`*/5 * * * *`, `0 3 * * 1-5`, `@daily`…), **heure du serveur**, aperçu des cinq prochaines exécutions. Boutons *Lancer*, *Historique* (50 dernières exécutions avec leur sortie), *Désactiver*. Une tâche déjà en cours n'est pas relancée en double.

## Sécurité
- **Ports ouverts** : ce qui écoute sur le serveur, avec les risques signalés.
- **Audit** : constats (panel exposé, FTP sans TLS, sites sans WAF…).
- **Règles IP** : autoriser / bloquer une adresse ou un réseau, globalement ou par site.
- **Bannissements** : adresses bloquées automatiquement après des échecs de connexion (levée possible).
- **WAF** : catégories activables (injection SQL, XSS, traversée de chemins…), événements récents.

## Système (administrateur)
| Onglet | Fonction |
|---|---|
| Serveurs | installer MariaDB, PostgreSQL, serveur mail, ufw, certbot (journal en direct) |
| PHP | PHP de la distribution via apt (et le dépôt Ondřej Surý quand il publie pour votre distribution), extensions par version |
| Pare-feu | activer ufw (SSH toujours autorisé, **confirmer sous 5 min**), règles par port/plage/IP |
| SSH | changer le port en deux temps (**confirmer sous 10 min**) |
| Port du panel | changer le port d'accès au panel (au lieu de 8443) en deux temps, **confirmation sous 10 min** |
| Cloudflare | jeton d'API, options d'automatisation (HTTPS automatique, DNS automatique, nuage orange), « Activer le HTTPS sur tous les sites » |

## Comptes & plans (administrateur)
Un **plan** fixe : nombre de sites, de bases, de comptes FTP, de boîtes mail, RAM, et les types de services autorisés (Node / PHP / statique). Un compte sans plan ne peut rien créer. L'administrateur n'a pas de limite.

## Espace disque d'un site

Onglet **Espace disque** d'un site : les 15 dossiers et les 100 fichiers les plus lourds (cumul jusqu'à 3 niveaux), avec un bouton *Supprimer* pour libérer de la place (journaux, caches, vieilles sauvegardes). L'analyse ne suit aucun lien symbolique ; sur un très gros site elle est partielle (indiqué). Résultat gardé 1 minute, bouton *Réanalyser*. **Dossiers ignorés** : ajoutez par exemple `node_modules` (tous les dossiers de ce nom) ou `storage/cache` (ce chemin précis) ; ils ne sont ni parcourus ni comptés, la liste est mémorisée par site.

## Bases de données : noms et utilisateur au choix

À la création d'une base, le champ **Utilisateur** est facultatif (sinon : identique au nom de la base). Par défaut les noms sont préfixés `u<id>_` pour éviter les collisions entre comptes. Un **administrateur** peut cocher *Noms exacts, sans préfixe* : la base et l'utilisateur portent alors exactement les noms saisis (jusqu'à 32 caractères ; `_ro` est ajouté au compte en lecture seule). Les noms réservés au serveur (`root`, `mysql`, `postgres`, `panel`, `information_schema`…) et les doublons sont refusés.

## Certificats SSL : renouvellement automatique

Chaque jour (et 3 minutes après le démarrage), le panel lance une maintenance en root : `certbot renew` (tous les certificats Let's Encrypt à moins de 30 jours de l'expiration : sites, panel, mail), activation de la minuterie `certbot.timer` comme filet de sécurité, et **régénération du certificat auto-signé du panel** s'il expire dans moins de 30 jours ou si l'adresse IP du serveur a changé (le navigateur redemande alors une fois l'exception). Un échec envoie une alerte (Surveillance → Alertes → « Certificat »). **Administration → À propos → Certificats SSL** montre les échéances et le bouton *Vérifier / renouveler maintenant*.

## Surveillance détaillée

**Serveur → Surveillance** (en plus des courbes CPU / mémoire / disque et de la disponibilité des sites) :

- **Serveur** : débit réseau, charge 5/15 min, swap, état des services système (nginx, MariaDB, PostgreSQL, postfix, dovecot, ssh, ufw, fail2ban…) avec alerte quand un service qui tournait s'arrête, processus les plus gourmands.
- **Panel** : mémoire (RSS / tas), processeur, retard de la boucle d'événements.
- **Projets** : par site, CPU et mémoire moyens / pics (sites Node.js), requêtes, erreurs 4xx / 5xx et trafic sortant (journaux nginx, relevé toutes les 5 minutes) ; clic sur un site pour ses courbes. Mesure chaque minute, conservée 7 jours.

## Modules (édition communautaire)

Serveurs de jeu et applications installables par la communauté : voir [MODULES.md](MODULES.md).

## Ligne de commande
```bash
farboundpanel status | start | stop | restart | logs | info
farboundpanel reset-password [utilisateur]     # nouveau mot de passe (défaut : admin)
farboundpanel list-users
farboundpanel update <archive.tar.gz>          # mise à jour depuis une archive
farboundpanel upgrade                          # mise à jour depuis GitHub (édition communautaire)
farboundpanel reset-2fa [utilisateur]          # désactive la double authentification d'un compte
farboundpanel restore-panel <sauvegarde.tar>   # restaure les données du panel
```

## Chemins : bloquer des dossiers, transmettre des chemins à un autre site

Onglet **Chemins** d'un site. Deux types de règles, sans saisir de configuration nginx :

- **Bloquer** des dossiers ou fichiers (réponse 404 ou 403, **même pour les fichiers .php**) : indiquez des noms simples séparés par des espaces
  (`app vendor writable spark composer.json`). `app` couvre `/app` et `/app/…`. Le bouton « Projet CodeIgniter / Laravel » remplit la liste habituelle : utile
  quand un projet est servi depuis sa racine (le panel sert le dossier du site tel quel).
- **Transmettre** des chemins (`api auth logout update cover`) à un autre site du panel : vers un site **PHP** (servi par son `index.php` à la racine,
  ex. CodeIgniter) ou un site **Node.js** (proxy vers son port). Permet par exemple de servir `launcher.exemple.com` avec Next.js et de renvoyer `/api` vers le site PHP `api.exemple.com`.

Ces règles ne sont pas du texte libre : chaque nom est limité à `[A-Za-z0-9._-]` et l'assistant root (`farboundpanel-nginx-apply`) valide chaque ligne générée. Après une
mise à jour du panel, relancez `sudo farboundpanel update …` pour que l'assistant accepte ces modèles (voir *Architecture*).
