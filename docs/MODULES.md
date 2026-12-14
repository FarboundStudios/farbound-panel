# Modules (édition communautaire)

Un **module** apprend au panel à installer et à lancer un logiciel : serveur Minecraft, Garry's Mod, bot, outil maison… Le panel s'occupe du reste : instances multiples, console avec envoi de commandes, éditeur de fichiers, ports du pare-feu, démarrage automatique, processeur / mémoire.

> Les modules n'existent que dans l'**édition communautaire** (`"edition": "community"` dans `edition.json`). L'édition officielle ne les affiche pas et leurs routes y répondent 404.

## Installer un module (administrateur)

Menu **Serveur → Modules** :

- **Fournis avec le panel** : un clic. Aujourd'hui : *Minecraft (Paper)* et *Exemple minimal*.
- **Depuis une adresse** : archive `.zip` ou `.tar.gz` en `https://` (par exemple l'archive d'un dépôt GitHub). Le panel cherche `module.json` à la racine ou dans le dossier unique de l'archive. Indiquez la somme SHA-256 de l'archive si l'auteur la publie.

Puis **Créer une instance** : on choisit les réglages du module (version, mémoire, port…), le panel installe, ouvre le port dans ufw (s'il est installé) et affiche la progression dans la console.

> ⚠ **Un module exécute des commandes sur le serveur avec les droits du panel**, exactement comme le code d'un site. Lisez son `module.json` (bouton « Commandes » sur sa carte) et n'installez que des modules dont vous faites confiance à l'auteur. Les modules sont réservés aux administrateurs.

## Écrire un module

Un module est un dossier avec un fichier `module.json` (JSON strict, sans commentaires) et, au besoin, des fichiers à copier. Le plus simple : copier `modules/hello-world/`. `id` : minuscules, chiffres et tirets.

```json
{
  "id": "mon-module",
  "name": "Mon module", "version": "1.0.0", "author": "Vous", "description": "…", "icon": "🎮",
  "requires": [{ "bin": "java", "hint": "installez Java", "installer": "java" }],
  "fields": [
    { "key": "memory", "type": "number", "label": "Mémoire (Mo)", "default": 2048, "min": 512, "max": 65536 },
    { "key": "port",   "type": "port",   "label": "Port", "default": 25565, "protocol": "tcp" }
  ],
  "install": [
    { "resolve": { "url": "https://api.exemple.org/latest", "json": "downloads.server.url", "as": "jar_url" } },
    { "download": "${jar_url}", "to": "server.jar", "sha256": "${jar_sha}" },
    { "write": "config.txt", "content": "port=${port}\n" }
  ],
  "start": "java -Xmx${memory}M -jar server.jar --port ${port}",
  "stop": { "command": "stop", "timeoutSec": 60 },
  "ports": ["port"],
  "env": { "MON_PORT": "${port}" }
}
```

### Champs (`fields`)

| `type` | Paramètres | Valeur |
|---|---|---|
| `select` | `options: [{ value, label?, vars? }]`, `default?` | une des options ; `vars` ajoute des variables supplémentaires (ex. une URL propre à chaque version) |
| `number` | `default`, `min?`, `max?` | entier |
| `port` | `default` (1024-65535), `protocol` : `tcp` / `udp` / `both` | refusé si un site ou une autre instance l'utilise déjà |
| `string` | `default`, `pattern?` | lettres, chiffres, `. _ : / @ -` et espace seulement (jamais de caractère de shell) |
| `boolean` | `default` | `true` / `false` (ex. acceptation d'une licence) |

Les valeurs sont substituées partout où vous écrivez `${clé}`. Variables toujours disponibles : `${dir}` (dossier de l'instance) et `${instance}` (numéro). Toute variable inconnue fait refuser le module à l'installation. Les valeurs sont aussi transmises au programme en variables d'environnement (`PORT`, `MEMORY`…, en majuscules).

### Étapes d'installation (`install`), dans l'ordre

| Étape | Effet |
|---|---|
| `{ "mkdir": "dossier" }` | crée un dossier |
| `{ "write": "fichier", "content": "…" }` | écrit un fichier texte (variables substituées) |
| `{ "copy": "assets/x", "to": "x" }` | copie un fichier du module vers l'instance |
| `{ "resolve": { "url", "json", "as" } }` | lit du JSON en https et garde une valeur dans `${as}` (`a.b[-1].c` ; clés avec `:` permises) |
| `{ "download": "https://…", "to": "fichier", "sha256": "…" }` | télécharge (https, 4 Go max, adresses internes refusées) ; avec `sha256`, le fichier est **rejeté** si la somme diffère. `sha256` peut être `${variable}` |
| `{ "extract": "archive", "to": "." }` | extrait `.zip`, `.tar.gz`, `.tar.xz` |
| `{ "run": "commande", "timeoutSec": 1800 }` | commande shell dans le dossier de l'instance (SteamCMD, `make`…) |

Tous les chemins sont relatifs au dossier de l'instance ; `..` et les chemins absolus sont refusés.

### Lancement

- `start` : commande lancée dans le dossier de l'instance. Son entrée standard reste ouverte : la console du panel y écrit les commandes.
- `stop.command` : texte envoyé à l'entrée standard pour un arrêt propre (`stop` pour Minecraft) ; après `timeoutSec`, le panel envoie SIGTERM puis SIGKILL. Sans `stop.command`, SIGTERM directement.
- `ports` : clés de champs `port` à ouvrir dans le pare-feu (`ufw`) à la création, refermés à la suppression.
- `requires` : programmes qui doivent exister (`java`, `python3`, `steamcmd`…). `installer: "java"` affiche un bouton qui installe Java depuis le panel.

### Exemple : serveur de jeu avec SteamCMD (à adapter et tester)

```json
"requires": [{ "bin": "steamcmd", "hint": "installez steamcmd (dépôt multiverse / non-free)" }],
"install": [{ "run": "steamcmd +force_install_dir ${dir}/server +login anonymous +app_update 4020 validate +quit", "timeoutSec": 3600 }],
"start": "server/srcds_run -game garrysmod +maxplayers 16 -port ${port}"
```

## Publier votre module

1. Créez un dépôt GitHub avec `module.json` à la racine (et un `README`).
2. Les utilisateurs collent l'adresse de l'archive (`…/archive/refs/tags/v1.0.0.zip`) dans **Modules → Depuis une adresse**.
3. Indiquez dans votre README la somme SHA-256 de l'archive de chaque version : `sha256sum v1.0.0.zip`.

Les modules de qualité peuvent être proposés par pull request dans le dossier `modules/` du dépôt pour être fournis avec le panel.

## Sécurité en bref

- Réservé aux administrateurs ; édition communautaire uniquement.
- Téléchargements : https seulement, adresses internes / privées refusées (y compris après redirection), taille limitée, SHA-256 vérifié quand il est donné.
- Valeurs saisies par l'utilisateur validées strictement (jamais de caractère de shell dans une commande).
- L'éditeur de fichiers d'une instance ne suit aucun lien symbolique et reste dans son dossier.
- Un module n'est **pas** isolé : il tourne comme le panel. Pour isoler davantage, lancez votre jeu dans un conteneur depuis la commande `start`.
