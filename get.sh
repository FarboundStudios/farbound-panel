#!/usr/bin/env bash
# =============================================================================
#  Farbound Panel — installation en UNE commande.
#
#    curl -fsSL https://raw.githubusercontent.com/FarboundStudios/farbound-panel/main/get.sh | sudo bash
#    curl -fsSL https://raw.githubusercontent.com/FarboundStudios/farbound-panel/main/get.sh | sudo bash -s -- --domain panel.exemple.com --email moi@exemple.com
#
#  Ce script télécharge la dernière version publiée (archive + somme SHA-256 vérifiée), puis lance install.sh
#  avec les options que vous passez. Il ne fait rien d'autre. Lisez-le avant de l'exécuter : c'est une bonne habitude.
#
#  Options propres à get.sh (le reste est transmis tel quel à install.sh : --domain, --email, --panel-port, -y…) :
#    --version X.Y.Z   version précise (défaut : la dernière)
#    --source [REF]    compile depuis les sources (branche / tag REF, défaut : main) au lieu de télécharger une version
#    --no-install      télécharge, vérifie et extrait, puis s'arrête (affiche le dossier)
#    -h, --help        cette aide
#
#  Variables d'environnement :
#    HP_REPO      dépôt GitHub « propriétaire/nom » (défaut ci-dessous — à adapter si vous avez forké le projet)
#    HP_ARCHIVE   chemin d'une archive déjà présente (installation hors ligne ; vérifie la somme si un .sha256 l'accompagne)
#    HP_URL       base d'URL de téléchargement personnalisée (miroir interne) ; doit contenir farbound-panel.tar.gz(.sha256)
# =============================================================================
set -euo pipefail

HP_REPO="${HP_REPO:-FarboundStudios/farbound-panel}"
ASSET="farbound-panel.tar.gz"

VERSION="latest"; MODE="release"; REF="main"; NO_INSTALL=0
PASS=()

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m✘ %s\033[0m\n' "$*" >&2; exit 1; }
usage() { sed -n '2,22p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true; }

while [ $# -gt 0 ]; do
  case "$1" in
    --version)    [ $# -ge 2 ] || die "--version attend une valeur"; VERSION="${2#v}"; shift 2 ;;
    --source)     MODE="source"; if [ $# -ge 2 ] && [[ "$2" != -* ]]; then REF="$2"; shift; fi; shift ;;
    --no-install) NO_INSTALL=1; shift ;;
    -h|--help)    usage; exit 0 ;;
    *)            PASS+=("$1"); shift ;;
  esac
done

# --- prérequis ---------------------------------------------------------------
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || die "Lancez ce script en root (ou installez sudo)."
  if [ -f "$0" ] && [ "$0" != "bash" ] && [ "$0" != "-bash" ]; then exec sudo -E bash "$0" "$@"; fi
  die "Lancez-le en root : curl -fsSL …/get.sh | sudo bash"
fi
[ "$(uname -s)" = "Linux" ] || die "Farbound Panel s'installe sur Linux (Ubuntu / Debian)."
if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1 || ! command -v sha256sum >/dev/null 2>&1; then
  say "Installation des outils de base (curl, tar, coreutils)…"
  command -v apt-get >/dev/null 2>&1 || die "curl, tar et sha256sum sont requis."
  DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates tar coreutils
fi
case "$HP_REPO" in OWNER/*) [ -n "${HP_ARCHIVE:-}" ] || [ -n "${HP_URL:-}" ] || die "HP_REPO n'est pas défini (« $HP_REPO »). Indiquez le dépôt : HP_REPO=propriétaire/nom bash get.sh" ;; esac

TMP="$(mktemp -d /tmp/farboundpanel-get.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
fetch() { curl -fsSL --retry 3 --connect-timeout 15 --proto '=https,file' --tlsv1.2 -o "$2" "$1"; }

# --- récupération -----------------------------------------------------------
if [ -n "${HP_ARCHIVE:-}" ]; then
  [ -f "$HP_ARCHIVE" ] || die "HP_ARCHIVE introuvable : $HP_ARCHIVE"
  say "Archive locale : $HP_ARCHIVE"
  cp "$HP_ARCHIVE" "$TMP/$ASSET"
  if [ -f "$HP_ARCHIVE.sha256" ]; then
    want="$(awk '{print $1}' "$HP_ARCHIVE.sha256")"; got="$(sha256sum "$TMP/$ASSET" | awk '{print $1}')"
    [ "$want" = "$got" ] || die "Somme SHA-256 incorrecte : archive corrompue ou modifiée."
    echo "  somme SHA-256 vérifiée"
  else
    warn "pas de fichier .sha256 à côté de l'archive : intégrité non vérifiée"
  fi
elif [ "$MODE" = "source" ]; then
  say "Téléchargement des sources ($HP_REPO @ $REF)…"
  fetch "https://github.com/$HP_REPO/archive/$REF.tar.gz" "$TMP/$ASSET"
  warn "mode sources : le code sera compilé sur ce serveur (quelques minutes, Node.js 22+ installé automatiquement)"
else
  if [ -n "${HP_URL:-}" ]; then BASE="${HP_URL%/}"
  elif [ "$VERSION" = "latest" ]; then BASE="https://github.com/$HP_REPO/releases/latest/download"
  else BASE="https://github.com/$HP_REPO/releases/download/v$VERSION"; fi
  say "Téléchargement de Farbound Panel ($VERSION)…"
  fetch "$BASE/$ASSET" "$TMP/$ASSET"
  fetch "$BASE/$ASSET.sha256" "$TMP/$ASSET.sha256" || die "Fichier de somme introuvable : $BASE/$ASSET.sha256"
  want="$(awk '{print $1}' "$TMP/$ASSET.sha256")"; got="$(sha256sum "$TMP/$ASSET" | awk '{print $1}')"
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "Fichier de somme illisible."
  [ "$want" = "$got" ] || die "Somme SHA-256 incorrecte : téléchargement corrompu ou modifié. Rien n'a été installé."
  echo "  somme SHA-256 vérifiée ($got)"
fi

mkdir -p "$TMP/src"
tar -xzf "$TMP/$ASSET" -C "$TMP/src"
DIR="$(find "$TMP/src" -maxdepth 2 -name install.sh -printf '%h\n' | head -n 1)"
[ -n "$DIR" ] && [ -f "$DIR/install.sh" ] || die "install.sh introuvable dans l'archive."

if [ "$NO_INSTALL" = 1 ]; then
  KEEP="/root/farbound-panel-$(date +%Y%m%d%H%M%S)"
  cp -a "$DIR" "$KEEP"; trap - EXIT; rm -rf "$TMP"
  say "Archive vérifiée et extraite dans $KEEP"; echo "Installer : cd $KEEP && sudo bash install.sh"
  exit 0
fi

# --- installation -----------------------------------------------------------
say "Lancement de l'installeur…"
cd "$DIR"
# « curl | bash » occupe l'entrée standard : on rend le terminal à l'installeur pour qu'il puisse poser ses questions.
if [ ! -t 0 ] && [ -r /dev/tty ] && ! printf '%s\n' "${PASS[@]:-}" | grep -qxE -- '-y|--yes'; then
  bash install.sh "${PASS[@]}" </dev/tty
else
  bash install.sh "${PASS[@]}"
fi
