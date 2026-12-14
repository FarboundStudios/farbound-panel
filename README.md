# Farbound Panel

Panel d'hébergement **auto-hébergé**, moderne et léger, pour gérer un serveur Linux depuis le navigateur : sites Node.js / PHP / statiques, bases de données, FTP, mail, HTTPS, pare-feu, tâches planifiées. Thème sombre par défaut (et clair), comptes multi-utilisateurs avec plans.

Node.js + TypeScript · React · SQLite · nginx · aucune dépendance à un service externe (hors Let's Encrypt / Cloudflare si vous les activez).

## Installation en une commande

Sur un VPS **Ubuntu 22.04 / 24.04 / 26.04 ou Debian 12+**, en root :

```bash
curl -fsSL https://raw.githubusercontent.com/FarboundStudios/farbound-panel/main/get.sh | sudo bash
```

Avec un nom de domaine (certificat Let's Encrypt pour le panel) :

```bash
curl -fsSL https://raw.githubusercontent.com/FarboundStudios/farbound-panel/main/get.sh | sudo bash -s -- --domain panel.exemple.com --email vous@exemple.com
```

> Vous avez forké le projet ? Remplacez `FarboundStudios/farbound-panel` par votre dépôt (ou exportez `HP_REPO=propriétaire/nom`). Lisez [`get.sh`](get.sh) avant de l'exécuter : il télécharge la dernière release, **vérifie sa somme SHA-256**, puis lance `install.sh`.

À la fin, l'installeur affiche l'adresse du panel et un mot de passe `admin` (une seule fois). Autres façons d'installer : [archive manuelle](docs/TUTORIEL_NOUVEAU_VPS.md), [depuis les sources](#depuis-les-sources).

## Le compte administrateur : comment il est créé

- L'installeur génère un mot de passe **aléatoire de 20 caractères** (`openssl rand`) et le transmet au panel, qui crée le compte `admin` **au tout premier démarrage** (seulement s'il n'existe aucun administrateur).
- Le mot de passe est **affiché une seule fois**, dans l'encadré de fin d'installation, puis retiré de la configuration (`/etc/farboundpanel/env`). En base, il n'existe que haché (bcrypt).
- **Perdu, ou installé par quelqu'un d'autre ?** Sur le serveur, en root : `sudo farboundpanel reset-password` génère et affiche un nouveau mot de passe (et coupe les sessions ouvertes) ; `sudo farboundpanel list-users` liste les comptes.
- Si des données existent déjà (réinstallation), le compte `admin` est conservé tel quel : l'installeur ne montre alors aucun mot de passe.
- Changez-le dès la première connexion (*Comptes & plans*, 10 caractères minimum).

## Fonctionnalités

| Module | Ce que ça fait |
|---|---|
| **Sites web** | Node.js (commande de démarrage, console en direct, RAM/CPU/disque), PHP-FPM, statique ; reverse proxy nginx sans `:port` ; page « hors ligne » personnalisable ; **installation des dépendances en un clic** (npm / Composer) |
| **HTTPS** | Certificat Let's Encrypt par site, validation DNS via l'API Cloudflare (sans port à ouvrir), renouvellement automatique, redirection HTTP→HTTPS, création optionnelle de l'enregistrement DNS |
| **PHP & Node** | Installation de plusieurs versions en parallèle, détection des mises à jour, **paquets d'extensions** (Minimal / Standard / Complet), `disable_functions` en cases à cocher, réglages `php.ini`, et **compilation de PHP depuis les sources** (n'importe quelle version de php.net, extensions au choix, sources vérifiées par SHA-256) |
| **Bases de données** | MariaDB / MySQL / PostgreSQL : création en un clic, explorateur, requêtes SELECT, **édition des lignes**, **import `.sql` / `.sql.gz`** avec compte temporaire restreint |
| **FTP** | Serveur FTP intégré (FTPS explicite), un compte par site, port et plage passive réglables |
| **Mail** | Postfix + Dovecot (2.3 **et 2.4**) + OpenDKIM gérés par domaine : boîtes, quotas, alias, DKIM, assistant DNS (MX/SPF/DKIM/DMARC) |
| **Sécurité** | Ports ouverts, règles IP globales et par site, WAF nginx, limitation de débit, bannissement automatique, audit |
| **Système** | Installation de MariaDB / PostgreSQL / mail / ufw / certbot / Git en un clic, **pare-feu ufw, port SSH et port du panel avec protection anti-verrouillage** (confirmation + retour automatique) |
| **Léger** | Réglé pour les petits serveurs : tas Node plafonné selon la RAM, modules lourds chargés à la demande, processus PHP à la demande en nombre adapté (≈ 85 à 120 Mo de RAM au repos) |
| **Tâches planifiées** | Cron intégré : requêtes URL (méthode, en-têtes, corps), commandes, scripts PHP ; historique et exécution immédiate |
| **Fichiers** | Gestionnaire de fichiers dans le navigateur : parcourir, envoyer (glisser-déposer), éditer, renommer, supprimer, télécharger, extraire une archive |
| **Déploiement Git** | Dépôt GitHub / GitLab (public, jeton ou clé de déploiement), déploiement manuel ou **automatique à chaque push (webhook)**, dépendances et commande après déploiement, historique |
| **Sauvegardes** | Sites, bases et données du panel : manuelles ou planifiées, rétention, téléchargement, **restauration en un clic** d'un site ou d'une base |
| **Surveillance** | Courbes CPU / RAM / disque, disponibilité de chaque site, **alertes Discord / Slack / webhook / e-mail** (site hors ligne, disque plein, certificat qui expire, sauvegarde échouée) |
| **Sécurité des comptes** | **Double authentification TOTP** (Google Authenticator, Authy…) avec codes de secours, **journal d'activité** (qui a fait quoi, quand, depuis quelle IP) |
| **Comptes & plans** | Utilisateurs, limites par plan (sites, bases, FTP, boîtes mail, RAM), types de services autorisés |

## Documentation

| Document | Pour qui |
|---|---|
| [Tutoriel : installer sur un nouveau VPS](docs/TUTORIEL_NOUVEAU_VPS.md) | installer, configurer, migrer, sauvegarder |
| [Guide d'utilisation](docs/UTILISATION.md) | utiliser chaque module du panel |
| [Architecture & sécurité](docs/ARCHITECTURE.md) | comprendre comment ça marche, les assistants root, le modèle de menace |
| [Développement](docs/DEVELOPPEMENT.md) | lancer en local, structure du code, tests, publier une release |
| [Référence de l'API](docs/API.md) | toutes les routes `/api` |
| [Déploiement détaillé](docs/DEPLOIEMENT.md) | plan de validation, exploitation, dépannage |
| [Installation pas à pas](HOW_TO_INSTALL.md) | variante détaillée, mail et DNS |
| [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) | signaler une faille · contribuer |

## Depuis les sources

```bash
git clone https://github.com/FarboundStudios/farbound-panel.git && cd farbound-panel
sudo bash install.sh            # compile sur place (Node.js 22+ installé automatiquement)
```

ou, sans cloner : `curl -fsSL …/get.sh | sudo bash -s -- --source main`.

## Mise à jour et désinstallation

```bash
farboundpanel update /chemin/farbound-panel.tar.gz     # ou relancer get.sh : vos données et options sont conservées
sudo bash uninstall.sh                           # garde les données ;  --purge-data efface tout
```

## À savoir avant de l'utiliser en production

- Les sites d'une même instance **ne sont pas isolés entre eux** (même utilisateur système) : n'hébergez pas de tiers qui ne se font pas confiance. Détails dans [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- Validé en réel sur **Ubuntu 26.04**. Non testés en réel : PostgreSQL, Debian, Ubuntu 22.04/24.04.
- Sauvegardez `/var/lib/farboundpanel`, `/etc/farboundpanel`, vos sites et vos bases (le panel ne sauvegarde pas les bases).

## Soutenir le projet

Farbound Panel est **100 % gratuit** et le restera. S’il vous est utile, vous pouvez le soutenir : un don via [PayPal](https://paypal.me/Z3KDevelopment) (bouton *Sponsor* du dépôt), une étoile ⭐, un ticket, un correctif. Merci !

## Licence

[MIT](LICENSE) © 2026 Mateo Mrozek : vous pouvez utiliser, modifier et redistribuer Farbound Panel librement, y compris commercialement, à condition de conserver la mention de copyright et de licence. Le logiciel est fourni « tel quel », sans garantie.
