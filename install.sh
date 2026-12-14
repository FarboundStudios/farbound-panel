#!/usr/bin/env bash
# =============================================================================
#  Farbound Panel — installeur tout-en-un
#  Debian 12+ / Ubuntu 22.04+ (x86_64 ou arm64), à lancer en root :
#
#     sudo bash install.sh                       # panel en HTTPS auto-signé sur le port 8443
#     sudo bash install.sh --domain panel.exemple.com --email moi@exemple.com
#     sudo bash install.sh --domain panel.exemple.com --email moi@exemple.com \
#                          --with-mail --mail-hostname mail.exemple.com
#
#  Relancer le script est sans danger : toutes les étapes sont idempotentes, les options déjà
#  utilisées sont mémorisées (/etc/farboundpanel/install.conf) et les données sont conservées.
# =============================================================================
set -Eeuo pipefail

HP_VERSION="0.1.0"

: "${INSTALL_DIR:=/opt/farboundpanel}"
: "${DATA_DIR:=/var/lib/farboundpanel}"
: "${SITES_DIR:=/srv/farboundpanel/sites}"
: "${CONF_DIR:=/etc/farboundpanel}"
: "${NGINX_HP_DIR:=/etc/nginx/farboundpanel.d}"        # dossier où écrit le panel (non fiable)
: "${NGINX_LIVE_DIR:=/etc/nginx/farboundpanel.live}"   # copie validée, propriété de root : seule incluse par nginx
: "${NGINX_APPLY_BIN:=/usr/local/sbin/farboundpanel-nginx-apply}"
: "${MAIL_DIR:=/etc/farboundpanel-mail}"
: "${SYSTEM_BIN:=/usr/local/sbin/farboundpanel-system}"   # assistant root du module Système (liste blanche)
: "${JOBS_DIR:=/var/lib/farboundpanel-jobs}"             # journaux des installations lancées depuis le panel
: "${STATE_DIR:=/var/lib/farboundpanel-system}"          # changements SSH / pare-feu en attente de confirmation
: "${VMAIL_BASE:=/var/mail/vhosts}"
: "${SVC_USER:=farboundpanel}"
: "${LOG_FILE:=/var/log/farboundpanel-install.log}"
: "${LOCAL_PORT:=3000}"
: "${RUN_DIR_PANEL:=/run/farboundpanel}"

APP_DIR="$INSTALL_DIR/app"
NODE_DIR="$INSTALL_DIR/node"
ENV_FILE="$CONF_DIR/env"
TLS_DIR="$CONF_DIR/tls"
HOOK_FILE="$CONF_DIR/hooks/deploy.sh"
SAVED_FILE="$CONF_DIR/install.conf"
UNIT_FILE="/etc/systemd/system/farboundpanel.service"

DOMAIN=""
EMAIL=""
PANEL_PORT="8443"
WITH_MAIL=0
MAIL_HOST=""
NO_NGINX=0
NODE_VERSION=""
KEEP_NODE=0
AUTO_UPDATE=1
ASSUME_YES=0
FTP_LE=0             # 1 = copie aussi la clé Let's Encrypt pour le FTP (déconseillé, voir l'aide)
LIVE_DIR=""          # dossier Let's Encrypt (rempli si un certificat a été obtenu)
ADMIN_PASSWORD=""
HAS_IPV6=1
HAVE_SAVED=0
EXISTING=0
FRESH_INSTALL=0
PANEL_URL=""

# ----------------------------------------------------------------- affichage --
if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; C=$'\033[36m'; N=$'\033[0m'; else B=""; G=""; Y=""; R=""; C=""; N=""; fi
STEP_N=0
step() { STEP_N=$((STEP_N + 1)); printf '\n%s[%s]%s %s%s%s\n' "$C" "$STEP_N" "$N" "$B" "$*" "$N"; }
ok()   { printf '  %s✔%s %s\n' "$G" "$N" "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '  %s⚠ %s%s\n' "$Y" "$*" "$N"; }
die()  { printf '\n%s✘ %s%s\n' "$R" "$*" "$N" >&2; exit 1; }

on_err() {
  local line=$1
  printf '\n%s✘ Échec à la ligne %s.%s Dernières lignes du journal (%s) :\n' "$R" "$line" "$N" "$LOG_FILE" >&2
  tail -n 15 "$LOG_FILE" 2>/dev/null >&2 || true
  exit 1
}

usage() {
  cat <<EOF
Farbound Panel ${HP_VERSION} — installeur

Usage : sudo bash install.sh [options]

  --domain NOM        domaine du panel : HTTPS Let's Encrypt sur 443 (le DNS doit pointer vers ce serveur)
  --email ADRESSE     e-mail pour Let's Encrypt (alertes d'expiration)
  --panel-port N      port HTTPS du panel sans domaine (défaut : 8443, certificat auto-signé)
  --with-mail         installe et configure Postfix + Dovecot + OpenDKIM (expérimental)
  --no-mail           ne gère plus le mail (n'efface rien) lors d'une relance
  --mail-hostname H   nom d'hôte du serveur mail (ex. mail.exemple.com)
  --ftp-le-cert       le FTP utilise le certificat Let's Encrypt. ATTENTION : la clé privée est alors copiée dans un
                      dossier lisible par l'utilisateur du panel, donc par le code des sites hébergés. Par défaut le
                      FTP utilise un certificat auto-signé.
  --no-nginx          n'installe pas nginx (le panel ne pourra pas publier de sites)
  --node-version X.Y.Z  version de Node.js (défaut : dernière LTS ; une mise à jour du panel passe aussi à la dernière LTS)
  --keep-node         ne change pas la version de Node.js déjà installée lors d'une mise à jour
  --no-auto-update    n'active pas les mises à jour automatiques (Node.js et correctifs de sécurité du système)
  --update            sans effet (une installation existante est mise à jour automatiquement)
  -y, --yes           ne pose aucune question
  -h, --help          cette aide
EOF
}

# ------------------------------------------------------------------ arguments --
# Les options d'une installation précédente servent de valeurs par défaut (relance, mise à jour).
load_saved_config() {
  [ -r "$SAVED_FILE" ] || return 0
  HAVE_SAVED=1
  local k v
  while IFS='=' read -r k v; do
    case "$k" in
      cfg_domain) DOMAIN="$v" ;;
      cfg_email) EMAIL="$v" ;;
      cfg_panel_port) PANEL_PORT="$v" ;;
      cfg_with_mail) WITH_MAIL="$v" ;;
      cfg_mail_host) MAIL_HOST="$v" ;;
      cfg_ftp_le) FTP_LE="$v" ;;
    esac
  done <"$SAVED_FILE"
  return 0
}

need_val() { [ "$1" -ge 2 ] || die "L'option $2 attend une valeur."; }

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --domain) need_val $# "$1"; DOMAIN="$2"; shift 2 ;;
      --email) need_val $# "$1"; EMAIL="$2"; shift 2 ;;
      --panel-port) need_val $# "$1"; PANEL_PORT="$2"; shift 2 ;;
      --with-mail) WITH_MAIL=1; shift ;;
      --no-mail) WITH_MAIL=0; MAIL_HOST=""; shift ;;
      --mail-hostname) need_val $# "$1"; MAIL_HOST="$2"; WITH_MAIL=1; shift 2 ;;
      --ftp-le-cert) FTP_LE=1; shift ;;
      --no-nginx) NO_NGINX=1; shift ;;
      --node-version) need_val $# "$1"; NODE_VERSION="$2"; shift 2 ;;
      --keep-node) KEEP_NODE=1; shift ;;
      --no-auto-update) AUTO_UPDATE=0; shift ;;
      --update) shift ;;
      -y|--yes) ASSUME_YES=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; die "Option inconnue : $1" ;;
    esac
  done
  DOMAIN="$(printf '%s' "$DOMAIN" | tr 'A-Z' 'a-z')"
  MAIL_HOST="$(printf '%s' "$MAIL_HOST" | tr 'A-Z' 'a-z')"
}

# panel.exemple.com -> mail.exemple.com ; exemple.com -> mail.exemple.com
default_mail_host() {
  local d="$1" dots; dots="$(printf '%s' "$d" | tr -cd . | wc -c)"
  if [ "$dots" -ge 2 ]; then printf 'mail.%s' "${d#*.}"; else printf 'mail.%s' "$d"; fi
}

valid_domain() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; }
valid_email()  { [[ "$1" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; }

validate_args() {
  [[ "$WITH_MAIL" =~ ^[01]$ ]] || WITH_MAIL=0
  [[ "$FTP_LE" =~ ^[01]$ ]] || FTP_LE=0
  [ -z "$DOMAIN" ] || valid_domain "$DOMAIN" || die "Domaine invalide : $DOMAIN"
  [ -z "$MAIL_HOST" ] || valid_domain "$MAIL_HOST" || die "Nom d'hôte mail invalide : $MAIL_HOST"
  [ -z "$EMAIL" ] || valid_email "$EMAIL" || die "Adresse e-mail invalide : $EMAIL"
  [[ "$PANEL_PORT" =~ ^[0-9]+$ ]] && [ "$PANEL_PORT" -ge 1 ] && [ "$PANEL_PORT" -le 65535 ] || die "Port invalide : $PANEL_PORT"
  [ "$PANEL_PORT" != "80" ] && [ "$PANEL_PORT" != "443" ] && [ "$PANEL_PORT" != "$LOCAL_PORT" ] || die "Le port $PANEL_PORT est réservé"
  [ -z "$NODE_VERSION" ] || [[ "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Version Node.js invalide : $NODE_VERSION"
  if [ "$WITH_MAIL" = 1 ] && [ -z "$MAIL_HOST" ]; then
    [ -n "$DOMAIN" ] && MAIL_HOST="$(default_mail_host "$DOMAIN")" || die "--with-mail nécessite --mail-hostname (ex. mail.exemple.com)"
  fi
  if [ "$NO_NGINX" = 1 ] && { [ -n "$DOMAIN" ] || [ "$WITH_MAIL" = 1 ]; }; then die "--no-nginx est incompatible avec --domain / --with-mail"; fi
}

ask() { # ask "question" "défaut"
  local ans=""
  if [ "$ASSUME_YES" = 1 ] || [ ! -t 0 ]; then printf '%s' "${2:-}"; return; fi
  read -r -p "$1" ans </dev/tty || true
  printf '%s' "${ans:-${2:-}}"
}

interactive_questions() {
  if [ "$ASSUME_YES" = 1 ] || [ ! -t 0 ] || [ "$HAVE_SAVED" = 1 ] || [ "$EXISTING" = 1 ]; then return 0; fi
  printf '\n%sConfiguration%s (Entrée = valeur par défaut)\n' "$B" "$N"
  if [ -z "$DOMAIN" ]; then
    DOMAIN="$(ask '  Domaine du panel (vide = IP + HTTPS auto-signé) : ' '')"
    DOMAIN="$(printf '%s' "$DOMAIN" | tr 'A-Z' 'a-z')"
  fi
  if [ -n "$DOMAIN" ] && [ -z "$EMAIL" ]; then EMAIL="$(ask "  E-mail pour Let's Encrypt : " '')"; fi
  if [ "$WITH_MAIL" = 0 ]; then
    local m; m="$(ask '  Installer aussi un serveur mail (Postfix/Dovecot/OpenDKIM) ? [o/N] : ' 'n')"
    case "$m" in o|O|y|Y) WITH_MAIL=1 ;; esac
  fi
  if [ "$WITH_MAIL" = 1 ] && [ -z "$MAIL_HOST" ]; then
    local def=""; [ -z "$DOMAIN" ] || def="$(default_mail_host "$DOMAIN")"
    MAIL_HOST="$(ask "  Nom d'hôte du serveur mail ${def:+[$def] }: " "$def")"
    MAIL_HOST="$(printf '%s' "$MAIL_HOST" | tr 'A-Z' 'a-z')"
  fi
  return 0
}

# ------------------------------------------------------------------- utilitaires --
# Écrit stdin dans un fichier avec propriétaire et droits donnés (sans dépendre de « install /dev/stdin »).
install_stdin() { # mode owner group destination
  local tmp; tmp="$(mktemp)"; cat >"$tmp"
  install -m "$1" -o "$2" -g "$3" "$tmp" "$4"; rm -f "$tmp"
}

# Sauvegarde unique d'un fichier du système (« cp -n » renvoie une erreur si le fichier existe, sur coreutils récent).
backup_once() { [ -f "$1" ] || return 0; [ -e "$1.farboundpanel.bak" ] || cp -p "$1" "$1.farboundpanel.bak"; }

# Chemins possibles d'une commande (réel + tel que trouvé dans le PATH) — sudoers compare des chemins complets.
cmd_paths() {
  local p; p="$(command -v "$1" 2>/dev/null || true)"; [ -n "$p" ] || return 0
  local r; r="$(readlink -f "$p")"
  if [ "$r" = "$p" ]; then printf '%s' "$p"; else printf '%s %s' "$r" "$p"; fi
}

# --------------------------------------------------------------- vérifications --
preflight() {
  step "Vérifications préliminaires"
  [ "$(id -u)" -eq 0 ] || die "Ce script doit être lancé en root (sudo bash install.sh)."
  [ -r /etc/os-release ] || die "Système non reconnu."
  # Petits serveurs : le panel est réglé pour peu de mémoire ; sans swap, un pic (installation, compilation) peut tuer un service.
  local _mem _swap; _mem="$(total_mem_mb)"; _swap="$(awk '/^SwapTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
  if [ "${_mem:-2048}" -lt 1024 ] && [ "${_swap:-0}" -lt 256 ]; then
    warn "Moins de 1 Go de RAM et pas de swap : ajoutez-en 1 Go pour plus de sécurité — fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile"
  fi
  # shellcheck disable=SC1091
  . /etc/os-release
  local major="${VERSION_ID%%.*}"
  case "${ID:-}" in
    debian) [ "${major:-0}" -ge 12 ] || die "Debian 12 minimum (détecté : ${VERSION_ID:-?})." ;;
    ubuntu) { [ "${major:-0}" -gt 22 ] || [ "${VERSION_ID:-}" = "22.04" ]; } || die "Ubuntu 22.04 minimum (détecté : ${VERSION_ID:-?})." ;;
    *) [ "${HP_FORCE:-0}" = 1 ] || die "Système non supporté (${PRETTY_NAME:-?}). Debian/Ubuntu uniquement (HP_FORCE=1 pour forcer)." ;;
  esac
  ok "${PRETTY_NAME:-$ID}"
  case "$(uname -m)" in x86_64|aarch64) ok "architecture $(uname -m)" ;; *) die "Architecture non supportée : $(uname -m)" ;; esac
  [ -d /run/systemd/system ] || die "systemd est requis."
  mkdir -p "$(dirname "$LOG_FILE")"; : >>"$LOG_FILE"; chmod 600 "$LOG_FILE"

  # nginx refuse de démarrer sur « listen [::]:… » si IPv6 est désactivé dans le noyau.
  if [ ! -e /proc/net/if_inet6 ] || [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)" = 1 ]; then
    HAS_IPV6=0; info "IPv6 indisponible : les écoutes nginx seront en IPv4 uniquement"
  fi

  local mem_kb; mem_kb="$(awk '/MemTotal/ {print $2}' /proc/meminfo)"
  [ "${mem_kb:-0}" -ge 900000 ] || warn "Moins de 1 Go de RAM : le panel et les sites seront à l'étroit."
  local free_mb; free_mb="$(df -Pm / | awk 'NR==2 {print $4}')"
  [ "${free_mb:-0}" -ge 2000 ] || warn "Moins de 2 Go libres sur /."

  if [ "$WITH_MAIL" = 1 ]; then
    if dpkg -s exim4-daemon-light >/dev/null 2>&1 || dpkg -s exim4-daemon-heavy >/dev/null 2>&1; then
      die "exim4 est installé et occuperait le port 25. Supprimez-le d'abord : apt purge 'exim4*'"
    fi
  fi
  if [ "$NO_NGINX" = 0 ]; then
    local p listeners
    for p in 80 443; do
      listeners="$(ss -ltnpH "sport = :$p" 2>/dev/null || true)"
      if [ -n "$listeners" ] && ! grep -q nginx <<<"$listeners"; then
        warn "Le port $p est utilisé par un autre programme que nginx (Apache ?). Arrêtez-le ou les sites ne seront pas joignables."
      fi
    done
  fi
}

# ------------------------------------------------------------------- paquets --
# DPkg::Lock::Timeout : sur un serveur tout neuf, unattended-upgrades tient souvent le verrou apt quelques minutes.
APT_OPTS=(-o DPkg::Lock::Timeout=600)
apt_install() { DEBIAN_FRONTEND=noninteractive apt-get "${APT_OPTS[@]}" install -y --no-install-recommends "$@" >>"$LOG_FILE" 2>&1; }

install_packages() {
  step "Installation des paquets système"
  apt-get "${APT_OPTS[@]}" update >>"$LOG_FILE" 2>&1
  local pkgs=(ca-certificates curl tar xz-utils gzip openssl sudo coreutils)
  [ "$NO_NGINX" = 1 ] || pkgs+=(nginx)
  if [ -n "$DOMAIN" ] || [ -n "$MAIL_HOST" ]; then pkgs+=(certbot); fi
  apt_install "${pkgs[@]}"
  ok "paquets de base : ${pkgs[*]}"
  if [ "$WITH_MAIL" = 1 ]; then
    printf 'postfix postfix/main_mailer_type select Internet Site\npostfix postfix/mailname string %s\n' "$MAIL_HOST" | debconf-set-selections
    apt_install postfix dovecot-core dovecot-imapd dovecot-lmtpd opendkim opendkim-tools
    ok "mail : postfix dovecot opendkim"
  fi
}

# ------------------------------------------------------------------- Node.js --
latest_lts_version() {
  # awk lit tout le flux (un « grep -m1 » fermerait le tube trop tôt et ferait échouer curl sous pipefail).
  curl -fsSL --max-time 30 https://nodejs.org/dist/index.json \
    | awk '/"lts":"[A-Za-z]/ && !done { if (match($0, /"version":"v[0-9]+\.[0-9]+\.[0-9]+"/)) { print substr($0, RSTART + 12, RLENGTH - 13); done = 1 } }'
}

# Dernière version publiée d'une branche majeure donnée (ex. 25 -> 25.4.1).
latest_of_major() {
  curl -fsSL --max-time 30 https://nodejs.org/dist/index.json \
    | awk -v m="$1" 'match($0, /"version":"v[0-9]+\.[0-9]+\.[0-9]+"/) && !done { v = substr($0, RSTART + 12, RLENGTH - 13); split(v, a, "."); if (a[1] == m) { print v; done = 1 } }'
}

install_node() {
  step "Node.js"
  local arch; case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; esac
  local ver="$NODE_VERSION"
  # Mise à jour : on suit la dernière LTS (correctifs de sécurité). Si la version installée est plus récente que la LTS (version
  # « Current »), on reste sur sa branche et on prend seulement son dernier correctif. --keep-node fige la version installée.
  if [ -z "$ver" ] && [ -x "$NODE_DIR/bin/node" ]; then
    local cur; cur="$("$NODE_DIR/bin/node" -v 2>/dev/null | sed 's/^v//' || true)"
    if [[ "$cur" =~ ^[0-9]+\. ]] && [ "${cur%%.*}" -ge 22 ]; then
      local lts; lts="$(latest_lts_version 2>/dev/null || true)"
      if [ "$KEEP_NODE" = 1 ] || ! [[ "$lts" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        ok "Node.js v$cur conservé$([ "$KEEP_NODE" = 1 ] || echo ' (nodejs.org injoignable)')"; return
      fi
      if [ "${lts%%.*}" -ge "${cur%%.*}" ]; then ver="$lts"; else ver="$(latest_of_major "${cur%%.*}")"; fi
      [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || ver="$cur"
    fi
  fi
  [ -n "$ver" ] || ver="$(latest_lts_version)"
  [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Impossible de déterminer la version de Node.js à installer."
  [ "${ver%%.*}" -ge 22 ] || die "Node.js 22 minimum est requis (node:sqlite)."
  if [ -x "$NODE_DIR/bin/node" ] && [ "$("$NODE_DIR/bin/node" -v)" = "v$ver" ]; then ok "Node.js v$ver déjà installé"; return; fi

  local tmp name base; tmp="$(mktemp -d)"; name="node-v${ver}-linux-${arch}.tar.xz"; base="https://nodejs.org/dist/v${ver}"
  info "téléchargement de Node.js v$ver ($name)…"
  curl -fsSL --max-time 300 -o "$tmp/$name" "$base/$name"
  curl -fsSL --max-time 30 -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt"
  ( cd "$tmp" && grep " ${name}\$" SHASUMS256.txt | sha256sum -c - >>"$LOG_FILE" 2>&1 ) || die "Somme de contrôle SHA-256 invalide pour $name : téléchargement rejeté."
  ok "somme SHA-256 vérifiée"
  rm -rf "$NODE_DIR.new" "$NODE_DIR.old"; mkdir -p "$NODE_DIR.new"
  tar -xJf "$tmp/$name" -C "$NODE_DIR.new" --strip-components=1
  [ ! -d "$NODE_DIR" ] || mv "$NODE_DIR" "$NODE_DIR.old"
  mv "$NODE_DIR.new" "$NODE_DIR"; rm -rf "$NODE_DIR.old" "$tmp"
  ok "Node.js $("$NODE_DIR/bin/node" -v) → $NODE_DIR"
}

# ----------------------------------------------------- utilisateur et dossiers --
setup_user_and_dirs() {
  step "Utilisateur système et dossiers"
  id "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin --user-group "$SVC_USER"
  local g; for g in adm www-data; do if getent group "$g" >/dev/null; then usermod -aG "$g" "$SVC_USER"; fi; done
  install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$DATA_DIR"
  install -d -o "$SVC_USER" -g "$SVC_USER" -m 0755 "$(dirname "$SITES_DIR")" "$SITES_DIR"
  install -d -o root -g "$SVC_USER" -m 0750 "$CONF_DIR" "$TLS_DIR" "$CONF_DIR/hooks"
  # Dossiers nginx créés AVANT le démarrage du service : /etc y est en lecture seule (ProtectSystem=full),
  # le panel ne peut donc pas les créer lui-même.
  if [ "$NO_NGINX" = 0 ]; then
    install -d -o "$SVC_USER" -g "$SVC_USER" -m 0755 "$NGINX_HP_DIR" "$NGINX_HP_DIR/base" "$NGINX_HP_DIR/sites"
    install -d -o root -g root -m 0755 "$NGINX_LIVE_DIR" "$NGINX_LIVE_DIR/base" "$NGINX_LIVE_DIR/sites"
  fi
  ok "utilisateur « $SVC_USER », données dans $DATA_DIR (privé), sites dans $SITES_DIR"
}

# ------------------------------------------------------------- application --
deploy_app() {
  step "Déploiement de l'application"
  local src; src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  [ -f "$src/server/package.json" ] || die "Lancez ce script depuis le dossier du projet ou de l'archive."
  local PATH="$NODE_DIR/bin:$PATH"
  if [ ! -f "$src/server/dist/index.js" ] || [ ! -f "$src/web/dist/index.html" ]; then
    info "code non compilé : compilation depuis les sources (quelques minutes)…"
    ( cd "$src" && npm ci --no-audit --no-fund >>"$LOG_FILE" 2>&1 && npm run build >>"$LOG_FILE" 2>&1 )
  fi
  local new="$APP_DIR.new"
  rm -rf "$new"; mkdir -p "$new/server" "$new/web"
  cp -a "$src/package.json" "$src/package-lock.json" "$new/"
  cp -a "$src/edition.json" "$new/" 2>/dev/null || true   # édition (officielle / communautaire)
  cp -a "$src/server/package.json" "$src/server/dist" "$new/server/"
  cp -a "$src/web/package.json" "$src/web/dist" "$new/web/"
  cp -a "$src/docs" "$src/helpers" "$src/README.md" "$src/uninstall.sh" "$new/" 2>/dev/null || true
  info "installation des dépendances de production…"
  ( cd "$new" && npm ci --omit=dev --workspace=server --ignore-scripts --no-audit --no-fund >>"$LOG_FILE" 2>&1 )
  chown -R root:root "$new"
  # L'ancienne version n'est arrêtée qu'une fois la nouvelle entièrement prête.
  # Arrêt inconditionnel : un service en boucle de redémarrage n'est pas « actif » mais relancerait le nouveau code trop tôt.
  systemctl stop farboundpanel 2>/dev/null || true
  rm -rf "$APP_DIR.old"
  [ ! -d "$APP_DIR" ] || mv "$APP_DIR" "$APP_DIR.old"
  mv "$new" "$APP_DIR"
  ok "application installée dans $APP_DIR"
}

# ------------------------------------------------------------------ rendus --
render_env() {
  cat <<EOF
# Farbound Panel — variables d'environnement (lues par systemd)
NODE_ENV=production
HOST=127.0.0.1
PORT=${LOCAL_PORT}
TRUST_PROXY=1
DATA_DIR=${DATA_DIR}
SITES_DIR=${SITES_DIR}
RUN_DIR=${RUN_DIR_PANEL}
NGINX_DIR=${NGINX_HP_DIR}
NGINX_LIVE_DIR=${NGINX_LIVE_DIR}
NGINX_SUDO=1
NGINX_APPLY_BIN=${NGINX_APPLY_BIN}
NGINX_IPV6=${HAS_IPV6}
WAF_LOG=/var/log/nginx/farbound-waf.log
FPM_SOCKET_GROUP=www-data
FTP_TLS_CERT=${TLS_DIR}/fullchain.pem
FTP_TLS_KEY=${TLS_DIR}/privkey.pem
MAIL_DIR=${MAIL_DIR}
MAIL_SUDO=1
MAIL_VMAIL_BASE=${VMAIL_BASE}
SYSTEM_SUDO=1
SYSTEM_HELPER=${SYSTEM_BIN}
SYSTEM_JOBS_DIR=${JOBS_DIR}
EOF
  [ -z "$ADMIN_PASSWORD" ] || printf 'ADMIN_PASSWORD=%s\n' "$ADMIN_PASSWORD"
}

# Mémoire du serveur en Mo (2048 si illisible)
total_mem_mb() { awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 2048; }

render_unit() {
  # Plafond du tas V8 et mémoire « jeune » réduite, proportionnés à la RAM : le panel reste léger sur un petit VPS.
  local mem heap; mem="$(total_mem_mb)"; mem="${mem:-2048}"
  heap=128
  if   [ "$mem" -ge 8192 ]; then heap=512
  elif [ "$mem" -ge 4096 ]; then heap=384
  elif [ "$mem" -ge 2048 ]; then heap=256
  elif [ "$mem" -ge 1024 ]; then heap=160; fi
  cat <<EOF
[Unit]
Description=Farbound Panel
Documentation=file://${APP_DIR}/docs/DEPLOIEMENT.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SVC_USER}
Group=${SVC_USER}
EnvironmentFile=${ENV_FILE}
Environment=HOME=${DATA_DIR}
# Mémoire : tas V8 plafonné, jeune génération minimale, 2 threads d'E/S (le panel ne les utilise presque pas).
Environment=NODE_OPTIONS=--max-old-space-size=${heap} --max-semi-space-size=1
Environment=UV_THREADPOOL_SIZE=2
Environment=LOG_LEVEL=warn
# Les sites héritent de ce PATH : le Node.js installé par le panel y est en premier (sinon « node: not found »).
Environment=PATH=${NODE_DIR}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WorkingDirectory=${APP_DIR}/server
ExecStart=${NODE_DIR}/bin/node ${APP_DIR}/server/dist/index.js
Restart=on-failure
RestartSec=3
TimeoutStopSec=25
LimitNOFILE=65536
# Pas de MemoryHigh / MemoryMax sur ce service : les sites et leurs compilations (next build…) tournent dans son cgroup, et Node (≥ 22)
# dimensionne son tas par défaut d'après la limite du cgroup — une limite ici ferait échouer les builds de vos sites (heap out of memory).
UMask=0022
RuntimeDirectory=farboundpanel
RuntimeDirectoryMode=0755
# Permet d'écouter sur le port 21 si le serveur FTP intégré est configuré ainsi.
AmbientCapabilities=CAP_NET_BIND_SERVICE
# Durcissement. NoNewPrivileges est volontairement absent : le panel appelle « sudo -n » pour l'assistant nginx
# et les rechargements mail (commandes exactes dans /etc/sudoers.d/farboundpanel).
# Les commandes lancées par sudo héritent de ce bac à sable : les dossiers qu'elles modifient sont listés ici.
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictRealtime=true
ReadWritePaths=${DATA_DIR} ${SITES_DIR} -${NGINX_HP_DIR} -${NGINX_LIVE_DIR} -${MAIL_DIR}

[Install]
WantedBy=multi-user.target
EOF
}

# sudoers : l'assistant nginx SANS argument (« "" »), et — avec le mail — trois rechargements exacts.
render_sudoers() { # $1 assistant nginx ; $2 = 1 si mail ; $3 chemins postfix ; $4 chemins doveadm ; $5 chemins systemctl
  local apply="$1" mail="${2:-0}" p
  echo "# Farbound Panel — commandes autorisées sans mot de passe (rien d'autre)"
  echo "${SVC_USER} ALL=(root) NOPASSWD: ${apply} \"\""
  if [ "$mail" = 1 ]; then
    for p in $3; do echo "${SVC_USER} ALL=(root) NOPASSWD: ${p} reload"; done
    for p in $4; do echo "${SVC_USER} ALL=(root) NOPASSWD: ${p} reload"; done
    for p in $5; do echo "${SVC_USER} ALL=(root) NOPASSWD: ${p} reload opendkim"; done
  fi
}

render_hook() {
  cat <<EOF
#!/bin/sh
# Exécuté par certbot après chaque émission / renouvellement de certificat.
set -e
LIVE="\${RENEWED_LINEAGE:?}"
EOF
  if [ "$FTP_LE" = 1 ]; then
    cat <<EOF
install -m 0640 -o root -g ${SVC_USER} "\$LIVE/fullchain.pem" ${TLS_DIR}/fullchain.pem
install -m 0640 -o root -g ${SVC_USER} "\$LIVE/privkey.pem" ${TLS_DIR}/privkey.pem
EOF
  fi
  cat <<EOF
systemctl reload nginx 2>/dev/null || true
systemctl reload postfix dovecot 2>/dev/null || true
# SIGHUP : le panel relit le certificat du FTP sans redémarrer (ni couper les sites).
systemctl kill --signal=SIGHUP --kill-whom=main farboundpanel 2>/dev/null || true
EOF
}

# Lignes « listen » (IPv6 seulement si disponible).
listen_lines() { # $1 port ; $2 = « ssl » ou vide
  local sfx=""; [ -z "${2:-}" ] || sfx=" $2"
  printf '  listen %s%s;\n' "$1" "$sfx"
  if [ "$HAS_IPV6" = 1 ]; then printf '  listen [::]:%s%s;\n' "$1" "$sfx"; fi
  return 0
}

ssl_common() {
  cat <<EOF
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_session_cache shared:hpssl:10m;
  ssl_session_timeout 1d;
  ssl_session_tickets off;
  add_header Strict-Transport-Security "max-age=31536000" always;
EOF
}

proxy_common() {
  cat <<EOF
  client_max_body_size 10m;
  # Import SQL et envoi de fichiers : gros fichiers envoyés en flux (plafonds contrôlés aussi par le panel)
  location ~ ^/api/(databases/[0-9]+/import|sites/[0-9]+/files/upload)\$ {
    client_max_body_size 1100m;
    proxy_request_buffering off;
    proxy_pass http://127.0.0.1:${LOCAL_PORT};
    proxy_http_version 1.1;
    proxy_set_header Host \$http_host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
  }
  location / {
    proxy_pass http://127.0.0.1:${LOCAL_PORT};
    proxy_http_version 1.1;
    # Host avec le port (la protection CSRF du panel compare Origin et Host), IP du visiteur non falsifiable.
    proxy_set_header Host \$http_host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_read_timeout 3600s;
    proxy_buffering off;
  }
EOF
}

# Serveur HTTP : défi ACME + redirection (utilisé avant et après l'obtention du certificat).
render_vhost_acme() { # $@ = noms de serveur
  cat <<EOF
# Géré par l'installeur Farbound Panel
server {
$(listen_lines 80)
  server_name $*;
  location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }
  location / { return 301 https://\$host\$request_uri; }
}
EOF
}

render_vhost_https() { # $1 domaine, $2 certificat, $3 clé
  cat <<EOF
server {
$(listen_lines 443 ssl)
  server_name $1;
  ssl_certificate $2;
  ssl_certificate_key $3;
$(ssl_common)
$(proxy_common)
}
EOF
}

render_vhost_selfsigned() { # $1 port, $2 certificat, $3 clé
  cat <<EOF
# Géré par l'installeur Farbound Panel — accès par IP, certificat auto-signé
server {
$(listen_lines "$1" ssl)
  server_name _;
  ssl_certificate $2;
  ssl_certificate_key $3;
$(ssl_common)
$(proxy_common)
}
EOF
}

# ---------------------------------------------------------------------------
# Assistant root d'application de la configuration nginx.
#
# Pourquoi : le code des sites hébergés tourne sous le même utilisateur que le panel. Si cet utilisateur pouvait
# écrire la configuration lue par nginx (root) puis la recharger, un site pourrait y mettre « access_log /etc/cron.d/x »
# et obtenir une écriture de fichier en root. Ici nginx n'inclut que $LIVE (propriété de root) ; le panel dépose ses
# fichiers dans $STAGE ; cet assistant en fait une COPIE, la valide directive par directive (liste blanche stricte),
# puis seulement copie dans $LIVE, teste (nginx -t) et recharge. En cas d'échec, l'état précédent est restauré.
# ---------------------------------------------------------------------------
render_nginx_apply() {
  sed -e "s#@STAGE@#${NGINX_HP_DIR}#g" -e "s#@LIVE@#${NGINX_LIVE_DIR}#g" -e "s#@SITES@#${SITES_DIR}#g" \
      -e "s#@RUN@#${RUN_DIR_PANEL}#g" -e "s#@NGINX@#${NGINX_BIN:-nginx}#g" <<'WRAPPER'
#!/bin/bash
# Farbound Panel — applique la configuration nginx du panel après validation stricte (exécuté en root via sudo).
set -euo pipefail
umask 022
STAGE="@STAGE@"
LIVE="@LIVE@"
SITES="@SITES@"
RUN="@RUN@"
NGINX="@NGINX@"
fail() { echo "farboundpanel-nginx-apply : $*" >&2; exit 1; }

read -r -d '' PROG <<'AWK' || true
function bad(msg) { printf "%s ligne %d : %s -> %s\n", file, NR, msg, $0 > "/dev/stderr"; failed = 1 }
function esc(s) { gsub(/[.]/, "[.]", s); return s }
# Retire les commentaires et remplace le contenu des chaînes entre guillemets par Q.
function strip(s,   out, i, c, q, n) {
  out = ""; q = ""; n = length(s)
  for (i = 1; i <= n; i++) {
    c = substr(s, i, 1)
    if (q == "") {
      if (c == "#") break
      if (c == "\"" || c == "'") q = c
      out = out c
    } else if (c == q) { out = out "Q" c; q = "" }
    else if (c == "\\") i++
  }
  if (q != "") { bad("guillemet non fermé"); return "" }
  return out
}
function norm(s) { gsub(/[ \t]+/, " ", s); sub(/^ /, "", s); sub(/ $/, "", s); return s }
function check(s,   j) {
  if (s in exact) return
  for (j = 1; j <= nre; j++) {
    if (s ~ re[j]) {
      if (s ~ /^(root|include|fastcgi_pass|access_log|error_log|server_name|ssl_certificate|ssl_certificate_key) / && index(s, "..") > 0) bad("chemin suspect (..)")
      return
    }
  }
  bad("directive non autorisée")
}
BEGIN {
  exact["}"] = 1; exact["server {"] = 1; exact["location / {"] = 1
  exact["location ~ \\.php$ {"] = 1; exact["location ~ /\\.(?!well-known) {"] = 1
  exact["if ($farbound_waf_hit) {"] = 1; exact["return 403;"] = 1
  exact["limit_req_status 429;"] = 1; exact["proxy_http_version 1.1;"] = 1
  exact["include fastcgi_params;"] = 1
  exact["return 404;"] = 1; exact["fastcgi_param SCRIPT_NAME /index.php;"] = 1   # règles de chemins (onglet Chemins)
  exact["fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;"] = 1
  exact["listen 80;"] = 1; exact["listen [::]:80;"] = 1
  exact["listen 443 ssl;"] = 1; exact["listen [::]:443 ssl;"] = 1; exact["http2 on;"] = 1
  exact["ssl_protocols TLSv1.2 TLSv1.3;"] = 1
  exact["return 301 https://$host$request_uri;"] = 1
  exact["default $http_x_forwarded_proto;"] = 1; exact["\"Q\" $scheme;"] = 1; exact["https on;"] = 1
  exact["proxy_set_header X-Forwarded-Proto $farbound_proto;"] = 1
  exact["fastcgi_param HTTPS $farbound_https;"] = 1
  exact["index index.php index.html;"] = 1; exact["index index.html;"] = 1
  exact["try_files $uri $uri/ /index.php?$query_string;"] = 1
  exact["try_files $uri =404;"] = 1; exact["try_files $uri $uri/ =404;"] = 1
  exact["proxy_set_header Host $host;"] = 1
  exact["proxy_set_header X-Real-IP $remote_addr;"] = 1
  exact["proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;"] = 1
  exact["proxy_set_header X-Forwarded-Proto $scheme;"] = 1
  exact["proxy_set_header Upgrade $http_upgrade;"] = 1
  exact["proxy_set_header Connection $farbound_connection_upgrade;"] = 1
  exact["error_page 502 503 504 =503 @farbound_offline;"] = 1
  exact["location @farbound_offline {"] = 1; exact["location @farbound_offline_default {"] = 1
  exact["disable_symlinks on;"] = 1
  exact["add_header Retry-After \"Q\" always;"] = 1
  exact["add_header Cache-Control \"Q\" always;"] = 1
  exact["try_files /offline.html @farbound_offline_default;"] = 1
  exact["try_files /offline.html =503;"] = 1
  exact["default upgrade;"] = 1; exact["default 1;"] = 1
  exact["\"Q\" close;"] = 1; exact["\"Q\" 0;"] = 1
  nre = 0
  re[++nre] = "^map [$][a-z_]+ [$][a-z_]+ [{]$"
  re[++nre] = "^map \"Q\" [$][a-z_]+ [{]$"
  re[++nre] = "^default \"Q\";$"
  re[++nre] = "^\"Q\" \"Q\";$"
  re[++nre] = "^log_format farbound_waf 'Q';$"
  re[++nre] = "^limit_req_zone [$]binary_remote_addr zone=hp_site_[0-9]+:[0-9]+m rate=[0-9]+r/s;$"
  re[++nre] = "^limit_req zone=hp_site_[0-9]+ burst=[0-9]+ nodelay;$"
  re[++nre] = "^server_name [a-z0-9.-]+;$"
  re[++nre] = "^server_name [a-z0-9.-]+ [a-z0-9.-]+;$"   # adresse officielle en www : le domaine nu et son www dans le même serveur
  re[++nre] = "^if [(][$]host = [a-z0-9.-]+[)] [{]$"   # …et la redirection du domaine nu vers www (return 301 autorisé ci-dessus)
  re[++nre] = "^return (301|302|307|308) https?://[A-Za-z0-9._~:/?#@!&()*+,=%-]+([$]request_uri)?;$"   # redirections du site (onglet Redirections)
  re[++nre] = "^client_max_body_size [0-9]+m;$"
  re[++nre] = "^access_log /var/log/nginx/[A-Za-z0-9._-]+;$"
  re[++nre] = "^error_log /var/log/nginx/[A-Za-z0-9._-]+;$"
  re[++nre] = "^access_log /var/log/nginx/farbound-waf[.]log farbound_waf if=[$]farbound_waf_hit;$"
  re[++nre] = "^include " esc(live) "/global-ips[.]inc;$"
  re[++nre] = "^(allow|deny) ([0-9a-fA-F:.]+(/[0-9]+)?|all);$"
  re[++nre] = "^proxy_pass http://127[.]0[.]0[.]1:[0-9]+;$"
  re[++nre] = "^proxy_read_timeout [0-9]+s;$"
  re[++nre] = "^root " esc(sites) "/[a-z0-9.-]+;$"
  re[++nre] = "^root " esc(live) "/pages;$"
  re[++nre] = "^ssl_certificate /etc/letsencrypt/live/[a-z0-9.-]+/fullchain[.]pem;$"
  re[++nre] = "^ssl_certificate_key /etc/letsencrypt/live/[a-z0-9.-]+/privkey[.]pem;$"
  re[++nre] = "^fastcgi_pass unix:" esc(run) "/php-[0-9.]+[.]sock;$"
  re[++nre] = "^fastcgi_pass unix:/run/php/farboundpanel-[0-9.]+[.]sock;$"   # PHP installé par apt (module Système)
  # Règles de chemins : noms simples seulement ([~^][~^] = « ^~ », prioritaire sur les expressions régulières du site) ; transmission vers la racine d'un autre site
  re[++nre] = "^location [~^][~^] /[A-Za-z0-9._-]+/ [{]$"
  re[++nre] = "^location = /[A-Za-z0-9._-]+ [{]$"
  re[++nre] = "^fastcgi_param SCRIPT_FILENAME " esc(sites) "/[a-z0-9.-]+/index[.]php;$"
  re[++nre] = "^fastcgi_read_timeout [0-9]+s;$"
}
{
  line = strip($0)
  if (line == "") next
  gsub(/;/, ";\n", line); gsub(/[{]/, "{\n", line); gsub(/[}]/, "\n}\n", line)
  n = split(line, parts, "\n")
  for (i = 1; i <= n; i++) { s = norm(parts[i]); if (s != "") check(s) }
}
END { exit failed }
AWK

snap="$(mktemp -d /run/farboundpanel-nginx.XXXXXX)"
trap 'rm -rf "$snap"' EXIT
mkdir -p "$snap/stage/base" "$snap/stage/sites" "$snap/live.bak"

# 1. Copie des fichiers du panel : noms stricts, fichiers réguliers uniquement (aucun lien symbolique).
for d in base sites; do
  [ -d "$STAGE/$d" ] || continue
  for f in "$STAGE/$d"/*; do
    { [ -e "$f" ] || [ -L "$f" ]; } || continue
    n="${f##*/}"
    if [ -L "$f" ] || [ ! -f "$f" ]; then fail "fichier non régulier : $d/$n"; fi
    [[ "$n" =~ ^[A-Za-z0-9._-]+\.conf$ ]] || fail "nom de fichier interdit : $d/$n"
    cat -- "$f" >"$snap/stage/$d/$n"
  done
done
if [ -e "$STAGE/global-ips.inc" ] || [ -L "$STAGE/global-ips.inc" ]; then
  if [ -L "$STAGE/global-ips.inc" ] || [ ! -f "$STAGE/global-ips.inc" ]; then fail "global-ips.inc non régulier"; fi
  cat -- "$STAGE/global-ips.inc" >"$snap/stage/global-ips.inc"
else
  : >"$snap/stage/global-ips.inc"
fi
# Page « hors ligne » par défaut : un seul fichier, régulier, de taille bornée (c'est du contenu statique servi tel quel).
mkdir -p "$snap/stage/pages"
if [ -L "$STAGE/pages" ]; then fail "pages/ est un lien symbolique"; fi
if [ -e "$STAGE/pages/offline.html" ] || [ -L "$STAGE/pages/offline.html" ]; then
  if [ -L "$STAGE/pages/offline.html" ] || [ ! -f "$STAGE/pages/offline.html" ]; then fail "pages/offline.html non régulier"; fi
  size="$(stat -c %s "$STAGE/pages/offline.html")"
  [ "$size" -le 262144 ] || fail "page hors ligne trop volumineuse ($size octets, 262144 maximum)"
  cat -- "$STAGE/pages/offline.html" >"$snap/stage/pages/offline.html"
fi

# 2. Validation de la COPIE (et non des fichiers d'origine, que le panel pourrait modifier entre-temps).
errors=0
for f in "$snap"/stage/base/*.conf "$snap"/stage/sites/*.conf "$snap/stage/global-ips.inc"; do
  [ -f "$f" ] || continue
  rel="${f#"$snap"/stage/}"
  awk -v file="$rel" -v live="$LIVE" -v sites="$SITES" -v run="$RUN" "$PROG" "$f" || errors=1
done
[ "$errors" = 0 ] || fail "configuration refusée (directive non autorisée) : rien n'a été appliqué."

# 3. Installation dans le dossier de root, test, rechargement ; restauration en cas d'échec.
[ "${#LIVE}" -gt 10 ] || fail "chemin de destination suspect : $LIVE"
mkdir -p "$LIVE"
cp -a "$LIVE/." "$snap/live.bak/" 2>/dev/null || true
restore() { find "$LIVE" -mindepth 1 -delete 2>/dev/null || true; cp -a "$snap/live.bak/." "$LIVE/" 2>/dev/null || true; }
find "$LIVE" -mindepth 1 -delete
mkdir -p "$LIVE/base" "$LIVE/sites" "$LIVE/pages"
if [ -f "$snap/stage/pages/offline.html" ]; then cp "$snap/stage/pages/offline.html" "$LIVE/pages/offline.html"; fi
find "$snap/stage/base" -type f -name '*.conf' -exec cp {} "$LIVE/base/" \;
find "$snap/stage/sites" -type f -name '*.conf' -exec cp {} "$LIVE/sites/" \;
cp "$snap/stage/global-ips.inc" "$LIVE/global-ips.inc"
chown -R root:root "$LIVE"
find "$LIVE" -type d -exec chmod 755 {} \;
find "$LIVE" -type f -exec chmod 644 {} \;

if ! out="$("$NGINX" -t 2>&1)"; then restore; printf '%s\n' "$out" >&2; fail "nginx -t a échoué : l'état précédent a été restauré."; fi
if ! out="$("$NGINX" -s reload 2>&1)"; then
  # nginx arrêté ? on tente de le démarrer avant de renoncer.
  if command -v systemctl >/dev/null 2>&1 && ! systemctl is-active --quiet nginx 2>/dev/null; then
    systemctl start nginx 2>/dev/null && exit 0
  fi
  restore; printf '%s\n' "$out" >&2; fail "rechargement de nginx impossible : l'état précédent a été restauré."
fi
WRAPPER
}

# --------------------------------------------------------- configuration -------
write_config_files() {
  step "Configuration du service"
  if [ ! -f "$ENV_FILE" ]; then
    if [ -f "$DATA_DIR/panel.db" ]; then
      warn "Des données existent déjà ($DATA_DIR/panel.db) : le compte admin est conservé. Mot de passe oublié : farboundpanel reset-password"
    else
      ADMIN_PASSWORD="$(openssl rand -base64 24 | tr -d '/+=\n' | cut -c1-20)"
    fi
    render_env | install_stdin 0640 root "$SVC_USER" "$ENV_FILE"
    FRESH_INSTALL=1
    ok "$ENV_FILE créé"
  elif grep -q '^ADMIN_PASSWORD=' "$ENV_FILE"; then
    # La ligne n'est retirée qu'après un premier démarrage réussi ET l'affichage des identifiants : si elle est encore
    # là, l'installation précédente s'est interrompue et ce mot de passe n'a jamais été montré.
    ADMIN_PASSWORD="$(sed -n 's/^ADMIN_PASSWORD=//p' "$ENV_FILE" | head -n 1)"
    FRESH_INSTALL=1
    ok "$ENV_FILE conservé : reprise d'une installation interrompue (mot de passe initial réutilisé)"
  else
    FRESH_INSTALL=0
    ok "$ENV_FILE conservé (installation existante)"
  fi
  # Variables ajoutées par des versions plus récentes : complétées sans toucher au reste du fichier.
  local kv
  for kv in "SYSTEM_SUDO=1" "SYSTEM_HELPER=${SYSTEM_BIN}" "SYSTEM_JOBS_DIR=${JOBS_DIR}"; do
    grep -q "^${kv%%=*}=" "$ENV_FILE" || printf '%s
' "$kv" >>"$ENV_FILE"
  done
  render_unit >"$UNIT_FILE"; chmod 644 "$UNIT_FILE"
  systemctl daemon-reload
  ok "service systemd : $UNIT_FILE"
}

ensure_selfsigned_cert() {
  if [ -s "$TLS_DIR/fullchain.pem" ] && [ -s "$TLS_DIR/privkey.pem" ]; then return 0; fi
  local ip; ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 -keyout "$TLS_DIR/privkey.pem" -out "$TLS_DIR/fullchain.pem" \
    -subj "/CN=farboundpanel" -addext "subjectAltName=DNS:farboundpanel${ip:+,IP:$ip}" >>"$LOG_FILE" 2>&1
  chown root:"$SVC_USER" "$TLS_DIR/fullchain.pem" "$TLS_DIR/privkey.pem"; chmod 640 "$TLS_DIR/fullchain.pem" "$TLS_DIR/privkey.pem"
  ok "certificat auto-signé généré (${TLS_DIR})"
}

start_service() {
  step "Démarrage du panel"
  systemctl enable farboundpanel >>"$LOG_FILE" 2>&1
  systemctl restart farboundpanel
  local i code=""
  for i in $(seq 1 40); do
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${LOCAL_PORT}/api/auth/me" || true)"
    [ "$code" = "401" ] && break
    sleep 0.5
  done
  if [ "$code" != "401" ]; then
    journalctl -u farboundpanel -n 30 --no-pager >>"$LOG_FILE" 2>&1 || true
    if [ -d "$APP_DIR.old" ]; then
      warn "le panel ne répond pas : retour à la version précédente"
      systemctl stop farboundpanel; rm -rf "$APP_DIR"; mv "$APP_DIR.old" "$APP_DIR"; systemctl start farboundpanel || true
    fi
    die "Le panel n'a pas démarré (journalctl -u farboundpanel -n 50)."
  fi
  rm -rf "$APP_DIR.old"
  ok "le panel répond sur 127.0.0.1:${LOCAL_PORT}"
  # Le mot de passe initial n'est plus nécessaire dans l'environnement : on le retire du fichier.
  if [ "$FRESH_INSTALL" = 1 ]; then sed -i '/^ADMIN_PASSWORD=/d' "$ENV_FILE"; fi
}

# ------------------------------------------------------------ module Système ----
# Assistant root à liste blanche (installations, PHP via apt, ufw, port SSH) + sa règle sudoers dédiée.
setup_system() {
  step "Module Système : assistant root à liste blanche"
  local tpl="$APP_DIR/helpers/farboundpanel-system.sh"
  [ -f "$tpl" ] || { warn "assistant absent de l'archive ($tpl) : module Système non installé"; return 0; }
  install -d -o root -g root -m 0755 "$JOBS_DIR" "$STATE_DIR"
  sed -e "s#@PATH@#/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin#g" -e "s#@ETC@#/etc#g"       -e "s#@JOBS@#${JOBS_DIR}#g" -e "s#@STATE@#${STATE_DIR}#g" -e "s#@SVC_USER@#${SVC_USER}#g"       -e "s#@BUILD_DIR@#${DATA_DIR}/build#g" -e "s#@SITES_DIR@#${SITES_DIR}#g" -e "s#@TLS_DIR@#${TLS_DIR}#g" -e "s#@MAIL_DIR@#${MAIL_DIR}#g" -e "s#@VMAIL_BASE@#${VMAIL_BASE}#g"       -e "s#@ALLOW_DIRECT@#off-$(openssl rand -hex 8)#g" "$tpl" | install_stdin 0755 root root "$SYSTEM_BIN"
  bash -n "$SYSTEM_BIN" || die "Assistant système invalide."
  local tmp; tmp="$(mktemp)"
  printf '# Farbound Panel — module Système : un seul assistant, il valide lui-même chaque argument
%s ALL=(root) NOPASSWD: %s *
' "$SVC_USER" "$SYSTEM_BIN" >"$tmp"
  visudo -cf "$tmp" >>"$LOG_FILE" 2>&1 || die "Fichier sudoers du module Système invalide (voir $LOG_FILE)."
  install -m 0440 -o root -g root "$tmp" /etc/sudoers.d/farboundpanel-system; rm -f "$tmp"
  # Essai en lecture seule : le chemin panel → sudo → assistant → systemd-run doit fonctionner dès maintenant.
  if runuser -u "$SVC_USER" -- sudo -n "$SYSTEM_BIN" ssh-info >>"$LOG_FILE" 2>&1; then
    ok "assistant système : $SYSTEM_BIN (essai sudo + systemd-run réussi)"
  else
    warn "l'essai de l'assistant système a échoué (voir $LOG_FILE) : le module Système restera inutilisable"
  fi
}

# ------------------------------------------------------------------- nginx ----
setup_nginx() {
  [ "$NO_NGINX" = 0 ] || return 0
  step "nginx : intégration, assistant root validé, accès HTTPS au panel"
  # Staging (écrit par le panel) et copie validée (root) : nginx n'inclut QUE la seconde.
  install -d -o "$SVC_USER" -g "$SVC_USER" -m 0755 "$NGINX_HP_DIR" "$NGINX_HP_DIR/base" "$NGINX_HP_DIR/sites"
  install -d -o root -g root -m 0755 "$NGINX_LIVE_DIR" "$NGINX_LIVE_DIR/base" "$NGINX_LIVE_DIR/sites"
  install -d -m 0755 /var/www/letsencrypt
  # L'ordre compte : la base définit les variables du WAF avant les sites.
  printf 'include %s/base/*.conf;\ninclude %s/sites/*.conf;\n' "$NGINX_LIVE_DIR" "$NGINX_LIVE_DIR" >/etc/nginx/conf.d/00-farboundpanel.conf
  ok "/etc/nginx/conf.d/00-farboundpanel.conf → $NGINX_LIVE_DIR"

  NGINX_BIN="$(readlink -f "$(command -v nginx)")"
  render_nginx_apply | install_stdin 0755 root root "$NGINX_APPLY_BIN"
  bash -n "$NGINX_APPLY_BIN" || die "Assistant nginx invalide."
  ok "assistant de validation : $NGINX_APPLY_BIN"

  local tmp; tmp="$(mktemp)"
  render_sudoers "$NGINX_APPLY_BIN" "$WITH_MAIL" "$(cmd_paths postfix)" "$(cmd_paths doveadm)" "$(cmd_paths systemctl)" >"$tmp"
  visudo -cf "$tmp" >>"$LOG_FILE" 2>&1 || die "Fichier sudoers invalide (voir $LOG_FILE)."
  install -m 0440 -o root -g root "$tmp" /etc/sudoers.d/farboundpanel; rm -f "$tmp"
  ok "/etc/sudoers.d/farboundpanel (assistant nginx$([ "$WITH_MAIL" = 1 ] && echo ' + rechargements postfix / dovecot / opendkim'))"

  # Essai à blanc : le chemin complet panel → sudo → assistant → nginx doit fonctionner dès maintenant.
  runuser -u "$SVC_USER" -- sudo -n "$NGINX_APPLY_BIN" >>"$LOG_FILE" 2>&1 \
    || die "L'assistant nginx échoue pour l'utilisateur $SVC_USER (voir $LOG_FILE) : les sites ne pourraient pas être publiés."
  ok "essai sudo + assistant réussi (utilisateur $SVC_USER)"

  setup_panel_tls
}

nginx_apply() { # écrit le contenu de stdin dans le vhost du panel ; restaure l'état précédent si nginx refuse
  local f=/etc/nginx/conf.d/farboundpanel-panel.conf bak=""
  if [ -f "$f" ]; then bak="$(mktemp)"; cp "$f" "$bak"; fi
  cat >"$f"
  if nginx -t >>"$LOG_FILE" 2>&1; then
    systemctl reload nginx >>"$LOG_FILE" 2>&1 || systemctl restart nginx >>"$LOG_FILE" 2>&1
    [ -z "$bak" ] || rm -f "$bak"
    return 0
  fi
  if [ -n "$bak" ]; then cp "$bak" "$f"; rm -f "$bak"; else rm -f "$f"; fi
  nginx -t >>"$LOG_FILE" 2>&1 || true
  return 1
}

setup_panel_tls() {
  local names=()
  [ -z "$DOMAIN" ] || names+=("$DOMAIN")
  if [ -n "$MAIL_HOST" ] && [ "$MAIL_HOST" != "$DOMAIN" ]; then names+=("$MAIL_HOST"); fi

  if [ "${#names[@]}" -gt 0 ]; then
    render_vhost_acme "${names[@]}" | nginx_apply || die "nginx a refusé la configuration (voir $LOG_FILE)."
    render_hook >"$HOOK_FILE"; chmod 755 "$HOOK_FILE"
    # --keep-until-expiring / --expand : relance sans effet si le certificat est déjà valide, ajout d'un nom sans question.
    local args=(certonly --webroot -w /var/www/letsencrypt --cert-name "${names[0]}" --agree-tos --no-eff-email -n
                --keep-until-expiring --expand --deploy-hook "$HOOK_FILE")
    local n; for n in "${names[@]}"; do args+=(-d "$n"); done
    if [ -n "$EMAIL" ]; then args+=(--email "$EMAIL"); else args+=(--register-unsafely-without-email); fi
    info "demande de certificat Let's Encrypt pour : ${names[*]}"
    if certbot "${args[@]}" >>"$LOG_FILE" 2>&1; then
      LIVE_DIR="/etc/letsencrypt/live/${names[0]}"
      RENEWED_LINEAGE="$LIVE_DIR" "$HOOK_FILE" >>"$LOG_FILE" 2>&1 || true
      ok "certificat Let's Encrypt obtenu (renouvellement automatique par certbot)"
      if [ "$FTP_LE" = 1 ]; then warn "FTP : la clé Let's Encrypt a été copiée dans $TLS_DIR (lisible par le code des sites)."; fi
    else
      warn "Let's Encrypt a échoué (le DNS de ${names[*]} pointe-t-il vers ce serveur ? ports 80/443 ouverts ?). Détails : $LOG_FILE"
      warn "Repli sur un certificat auto-signé. Relancez 'sudo bash install.sh' une fois le DNS prêt : les options sont mémorisées."
    fi
  fi

  if [ -n "$DOMAIN" ] && [ -n "$LIVE_DIR" ]; then
    { render_vhost_acme "${names[@]}"; render_vhost_https "$DOMAIN" "$LIVE_DIR/fullchain.pem" "$LIVE_DIR/privkey.pem"; } \
      | nginx_apply || die "nginx a refusé la configuration HTTPS (voir $LOG_FILE)."
    PANEL_URL="https://$DOMAIN/"
    ok "panel publié : $PANEL_URL"
  else
    # Le serveur HTTP du défi ACME reste en place (renouvellements du certificat mail, nouvel essai Let's Encrypt).
    { [ "${#names[@]}" -eq 0 ] || render_vhost_acme "${names[@]}"
      render_vhost_selfsigned "$PANEL_PORT" "$TLS_DIR/fullchain.pem" "$TLS_DIR/privkey.pem"; } \
      | nginx_apply || die "nginx a refusé la configuration (voir $LOG_FILE)."
    local ip; ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    PANEL_URL="https://${ip:-IP-DU-SERVEUR}:${PANEL_PORT}/"
    ok "panel publié (certificat auto-signé) : $PANEL_URL"
  fi
}

# -------------------------------------------------------------------- mail ----
render_dovecot_conf() { # $1 = certificat, $2 = clé
  cat <<EOF
# Géré par l'installeur Farbound Panel (Dovecot 2.3)
protocols = imap lmtp
mail_uid = vmail
mail_gid = vmail
mail_location = maildir:${VMAIL_BASE}/%d/%n
mail_plugins = \$mail_plugins quota
protocol imap { mail_plugins = \$mail_plugins imap_quota }
plugin { quota = maildir:User quota }

disable_plaintext_auth = yes
auth_mechanisms = plain login
ssl = required
ssl_cert = <$1
ssl_key = <$2

passdb {
  driver = passwd-file
  args = scheme=BLF-CRYPT username_format=%u ${MAIL_DIR}/dovecot/users
}
userdb {
  driver = static
  args = home=${VMAIL_BASE}/%d/%n
}

service lmtp { unix_listener /var/spool/postfix/private/dovecot-lmtp { mode = 0600 user = postfix group = postfix } }
service auth { unix_listener /var/spool/postfix/private/auth { mode = 0660 user = postfix group = postfix } }
EOF
}

render_opendkim_block() {
  cat <<EOF
# BEGIN farboundpanel
Socket inet:8891@127.0.0.1
Mode sv
Canonicalization relaxed/simple
RequireSafeKeys no
KeyTable ${MAIL_DIR}/dkim/KeyTable
SigningTable refile:${MAIL_DIR}/dkim/SigningTable
InternalHosts ${MAIL_DIR}/dkim/TrustedHosts
ExternalIgnoreList ${MAIL_DIR}/dkim/TrustedHosts
# END farboundpanel
EOF
}

setup_mail() {
  [ "$WITH_MAIL" = 1 ] || return 0
  step "Serveur mail : Postfix + Dovecot + OpenDKIM"
  local dv; dv="$(dovecot --version 2>/dev/null | awk '{print $1}')"
  case "$dv" in
    2.3.*) ok "Dovecot $dv" ;;
    *) warn "Dovecot ${dv:-inconnu} : la configuration automatique ne gère que Dovecot 2.3 (syntaxe différente en 2.4)."
       warn "Le serveur mail n'a PAS été configuré. Voir docs/DEPLOIEMENT.md (section mail, configuration manuelle)."
       return 0 ;;
  esac

  local cert="$TLS_DIR/fullchain.pem" key="$TLS_DIR/privkey.pem"
  if [ -n "$LIVE_DIR" ]; then cert="$LIVE_DIR/fullchain.pem"; key="$LIVE_DIR/privkey.pem"
  else warn "Pas de certificat Let's Encrypt : les clients mail verront un certificat auto-signé."; fi

  # UID/GID choisis par le système (inutile de réserver 5000 : Dovecot désigne vmail par son nom).
  getent group vmail >/dev/null || groupadd vmail
  id vmail >/dev/null 2>&1 || useradd -g vmail -d "$VMAIL_BASE" -s /usr/sbin/nologin vmail
  install -d -o vmail -g vmail -m 0770 "$VMAIL_BASE"
  getent group farboundmail >/dev/null || groupadd farboundmail
  local u; for u in "$SVC_USER" postfix dovecot opendkim; do if id "$u" >/dev/null 2>&1; then usermod -aG farboundmail "$u"; fi; done
  install -d -o "$SVC_USER" -g farboundmail -m 2770 "$MAIL_DIR" "$MAIL_DIR/postfix" "$MAIL_DIR/dovecot" "$MAIL_DIR/dkim"
  # Fichiers vides pour que Postfix / OpenDKIM démarrent avant le premier domaine.
  local f
  for f in postfix/domains postfix/mailboxes postfix/aliases dkim/KeyTable dkim/SigningTable; do
    [ -e "$MAIL_DIR/$f" ] || : | install_stdin 0644 "$SVC_USER" farboundmail "$MAIL_DIR/$f"
  done
  [ -e "$MAIL_DIR/dkim/TrustedHosts" ] || printf '127.0.0.1\nlocalhost\n' | install_stdin 0644 "$SVC_USER" farboundmail "$MAIL_DIR/dkim/TrustedHosts"
  [ -e "$MAIL_DIR/dovecot/users" ] || : | install_stdin 0640 "$SVC_USER" farboundmail "$MAIL_DIR/dovecot/users"
  ok "utilisateur vmail, dossiers $VMAIL_BASE et $MAIL_DIR"

  backup_once /etc/postfix/main.cf
  backup_once /etc/postfix/master.cf
  postconf -e "myhostname = $MAIL_HOST" \
    "virtual_mailbox_domains = texthash:$MAIL_DIR/postfix/domains" \
    "virtual_mailbox_maps = texthash:$MAIL_DIR/postfix/mailboxes" \
    "virtual_alias_maps = texthash:$MAIL_DIR/postfix/aliases" \
    "virtual_transport = lmtp:unix:private/dovecot-lmtp" \
    "smtpd_sasl_type = dovecot" "smtpd_sasl_path = private/auth" "smtpd_sasl_auth_enable = yes" \
    "smtpd_relay_restrictions = permit_sasl_authenticated, reject_unauth_destination" \
    "smtpd_tls_security_level = may" "smtp_tls_security_level = may" \
    "smtpd_tls_cert_file = $cert" "smtpd_tls_key_file = $key" \
    "milter_default_action = accept" 'smtpd_milters = inet:127.0.0.1:8891' 'non_smtpd_milters = $smtpd_milters'
  postconf -M "submission/inet=submission inet n - y - - smtpd"
  postconf -P "submission/inet/syslog_name=postfix/submission" \
    "submission/inet/smtpd_tls_security_level=encrypt" \
    "submission/inet/smtpd_sasl_auth_enable=yes" \
    "submission/inet/smtpd_relay_restrictions=permit_sasl_authenticated,reject"
  ok "Postfix configuré (aucun relais ouvert, soumission authentifiée sur 587)"

  render_dovecot_conf "$cert" "$key" >/etc/dovecot/conf.d/99-farboundpanel.conf
  # L'authentification système (PAM) est remplacée par les boîtes gérées par le panel.
  if [ -f /etc/dovecot/conf.d/10-auth.conf ]; then
    backup_once /etc/dovecot/conf.d/10-auth.conf
    sed -i 's/^\(!include auth-system.conf.ext\)/#\1/' /etc/dovecot/conf.d/10-auth.conf
  fi
  doveconf -n >>"$LOG_FILE" 2>&1 || die "Dovecot refuse la configuration (voir $LOG_FILE)."
  ok "Dovecot configuré (BLF-CRYPT, quotas, LMTP vers Postfix)"

  backup_once /etc/opendkim.conf
  sed -i '/^# BEGIN farboundpanel$/,/^# END farboundpanel$/d' /etc/opendkim.conf
  # Les directives par défaut en conflit (Socket) sont neutralisées avant d'ajouter notre bloc.
  sed -i 's/^\(Socket[[:space:]]\)/#\1/' /etc/opendkim.conf
  render_opendkim_block >>/etc/opendkim.conf
  if [ -f /etc/default/opendkim ]; then sed -i 's/^\(SOCKET=\)/#\1/' /etc/default/opendkim; fi

  postfix check >>"$LOG_FILE" 2>&1 || die "Postfix refuse la configuration (voir $LOG_FILE)."
  systemctl enable opendkim dovecot postfix >>"$LOG_FILE" 2>&1
  systemctl restart opendkim dovecot postfix
  ok "services mail redémarrés"
  info "Renseignez maintenant le nom d'hôte ($MAIL_HOST) et l'IP dans le panel → Serveurs mail → Serveur,"
  info "puis ajoutez vos domaines et publiez les enregistrements DNS demandés."
}

# ---------------------------------------------------------------- pare-feu ----
setup_firewall() {
  step "Pare-feu"
  local ports=(80/tcp 443/tcp)
  if [ -z "$DOMAIN" ] || [ -z "$LIVE_DIR" ]; then ports+=("${PANEL_PORT}/tcp"); fi
  if [ "$WITH_MAIL" = 1 ]; then ports+=(25/tcp 587/tcp 993/tcp); fi
  local ufw_state=""
  if command -v ufw >/dev/null 2>&1; then ufw_state="$(ufw status 2>/dev/null || true)"; fi
  if grep -q '^Status: active' <<<"$ufw_state"; then
    local p; for p in "${ports[@]}"; do ufw allow "$p" >>"$LOG_FILE" 2>&1; done
    ok "ufw : ports ouverts ${ports[*]}"
  else
    warn "Aucun pare-feu ufw actif : ouvrez vous-même ces ports si vous en utilisez un : ${ports[*]}"
  fi
  info "FTP (une fois activé dans le panel) : port de contrôle + plage passive (par défaut 21 et 40000-40100 ; le port est modifiable dans la page FTP)."
}

# ------------------------------------------------------- mises à jour automatiques --
# Minuteur quotidien (04h30 ± 30 min) : dernière LTS de Node.js pour le panel (somme SHA-256 vérifiée, retour arrière si le panel ne
# redémarre pas) ; plus les correctifs de sécurité du système via unattended-upgrades (sans redémarrage automatique).
# Activé à la première installation (--no-auto-update pour refuser) ; ensuite le choix de l'administrateur est respecté.
AUTOUPDATE_SH="/usr/local/lib/farboundpanel/autoupdate.sh"
install_autoupdate() {
  step "Mises à jour automatiques"
  local tpl="$APP_DIR/helpers/farboundpanel-autoupdate.sh" first=0
  [ -f "$tpl" ] || { warn "script de mise à jour automatique absent de l'archive : ignoré"; return 0; }
  [ -f /etc/systemd/system/farboundpanel-autoupdate.timer ] || first=1
  install -d -o root -g root -m 0755 "$(dirname "$AUTOUPDATE_SH")"
  sed -e "s#@NODE_DIR@#${NODE_DIR}#g" -e "s#@APP_DIR@#${APP_DIR}#g" -e "s#@DATA_DIR@#${DATA_DIR}#g" -e "s#@LOCAL_PORT@#${LOCAL_PORT}#g" "$tpl" | install_stdin 0755 root root "$AUTOUPDATE_SH"
  bash -n "$AUTOUPDATE_SH" || die "Script de mise à jour automatique invalide."
  cat >/etc/systemd/system/farboundpanel-autoupdate.service <<EOF
[Unit]
Description=Farbound Panel — mise à jour automatique (panel et Node.js)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=HOME=/root
TimeoutStartSec=30min
ExecStart=${AUTOUPDATE_SH} run
Nice=10
EOF
  cat >/etc/systemd/system/farboundpanel-autoupdate.timer <<EOF
[Unit]
Description=Farbound Panel — mises à jour automatiques (quotidien)

[Timer]
OnCalendar=*-*-* 04:30:00
RandomizedDelaySec=30min
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  if [ "$first" = 1 ] && [ "$AUTO_UPDATE" = 1 ]; then
    systemctl enable --now farboundpanel-autoupdate.timer >>"$LOG_FILE" 2>&1
    "$AUTOUPDATE_SH" os-on >>"$LOG_FILE" 2>&1 || warn "correctifs de sécurité du système : activation impossible (voir $LOG_FILE)"
    ok "mises à jour automatiques activées (panel si un dépôt est configuré, Node.js, correctifs de sécurité du système) — 'farboundpanel auto-update off' pour les arrêter"
  elif systemctl is-enabled --quiet farboundpanel-autoupdate.timer 2>/dev/null; then
    ok "mises à jour automatiques : actives"
  else
    info "mises à jour automatiques : désactivées ('farboundpanel auto-update on' pour les activer)"
  fi
}

# --------------------------------------------------------- commande farboundpanel --
render_cli() {
  cat <<EOF
#!/usr/bin/env bash
# Commande d'administration de Farbound Panel
set -e
ENV_FILE="${ENV_FILE}"
NODE="${NODE_DIR}/bin/node"
CLI="${APP_DIR}/server/dist/cli.js"
need_root() { [ "\$(id -u)" -eq 0 ] || { echo "Lancez cette commande avec sudo." >&2; exit 1; }; }
case "\${1:-help}" in
  status)   systemctl status farboundpanel --no-pager ;;
  start|stop|restart) need_root; systemctl "\$1" farboundpanel ;;
  logs)     journalctl -u farboundpanel -n 100 -f ;;
  info)     cat ${SAVED_FILE} ;;
  reset-password|list-users|reset-2fa)
    need_root
    # shellcheck disable=SC2046
    runuser -u ${SVC_USER} -- env \$(grep -E '^[A-Z_]+=' "\$ENV_FILE" | grep -v '^ADMIN_PASSWORD=' | xargs) "\$NODE" "\$CLI" "\$@" ;;
  restore-panel)
    need_root
    arc="\${2:?usage : farboundpanel restore-panel <sauvegarde.tar> [-y]}"
    [ -f "\$arc" ] || { echo "Fichier introuvable : \$arc" >&2; exit 1; }
    tmp="\$(mktemp -d)"; trap 'rm -rf "\$tmp"' EXIT
    tar -xf "\$arc" -C "\$tmp" --wildcards './panel/*' 2>/dev/null || tar -xf "\$arc" -C "\$tmp" --wildcards 'panel/*' 2>/dev/null || true
    [ -f "\$tmp/panel/panel.db" ] || { echo "Cette archive ne contient pas les données du panel (panel/panel.db)." >&2; exit 1; }
    if [ "\${3:-}" != "-y" ]; then
      echo "Les comptes, sites, bases enregistrées et la clé secrète vont être REMPLACÉS par ceux de la sauvegarde."
      read -r -p "Tapez « oui » pour continuer : " ans; [ "\$ans" = "oui" ] || { echo "Annulé."; exit 1; }
    fi
    systemctl stop farboundpanel
    for f in panel.db secret.key; do [ -f "${DATA_DIR}/\$f" ] && cp -p "${DATA_DIR}/\$f" "${DATA_DIR}/\$f.avant-restauration"; done
    rm -f "${DATA_DIR}/panel.db-wal" "${DATA_DIR}/panel.db-shm"
    install -m 0600 -o ${SVC_USER} -g ${SVC_USER} "\$tmp/panel/panel.db" "${DATA_DIR}/panel.db"
    [ -f "\$tmp/panel/secret.key" ] && install -m 0600 -o ${SVC_USER} -g ${SVC_USER} "\$tmp/panel/secret.key" "${DATA_DIR}/secret.key"
    systemctl start farboundpanel
    echo "Panel restauré. Anciennes données conservées en *.avant-restauration dans ${DATA_DIR}." ;;
  upgrade)
    need_root
    repo="\$("\$NODE" -p "try{require('${APP_DIR}/edition.json').repo||''}catch{''}")"
    [ -n "\$repo" ] || { echo "Cette installation n'a pas de source de mise à jour (edition.json). Utilisez : farboundpanel update <archive>" >&2; exit 1; }
    exec ${AUTOUPDATE_SH} panel ;;
  auto-update)
    need_root
    case "\${2:-status}" in
      on)  systemctl enable --now farboundpanel-autoupdate.timer; ${AUTOUPDATE_SH} os-on; echo "Mises à jour automatiques activées." ;;
      off) systemctl disable --now farboundpanel-autoupdate.timer; ${AUTOUPDATE_SH} os-off; echo "Mises à jour automatiques désactivées." ;;
      now) exec ${AUTOUPDATE_SH} run ;;
      check) exec ${AUTOUPDATE_SH} check ;;
      status)
        echo "Node.js du panel : \$("\$NODE" -v)"
        echo "Minuteur         : \$(systemctl is-enabled farboundpanel-autoupdate.timer 2>/dev/null || echo désactivé) — prochain passage : \$(systemctl show farboundpanel-autoupdate.timer -p NextElapseUSecRealtime --value 2>/dev/null)"
        echo "Sécurité système : \$(grep -s 'Unattended-Upgrade \"1\"' /etc/apt/apt.conf.d/52farboundpanel-autoupdate >/dev/null && echo activée || echo 'non gérée par le panel')"
        [ ! -f /var/log/farboundpanel-autoupdate.log ] || { echo "--- dernières lignes du journal"; tail -n 5 /var/log/farboundpanel-autoupdate.log; } ;;
      *) echo "usage : farboundpanel auto-update on|off|status|check|now" >&2; exit 1 ;;
    esac ;;
  update)
    need_root
    src="\${2:?usage : farboundpanel update <archive.tar.gz | dossier>}"
    if [ -f "\$src" ]; then tmp="\$(mktemp -d)"; tar -xzf "\$src" -C "\$tmp"; src="\$(echo "\$tmp"/*)"; fi
    exec bash "\$src/install.sh" --yes ;;
  *) cat <<'USAGE'
Farbound Panel
  farboundpanel status                    état du service
  farboundpanel start|stop|restart        contrôle du service
  farboundpanel logs                      journal en direct
  farboundpanel info                      adresse du panel, options mémorisées
  farboundpanel reset-password [user]     nouveau mot de passe (défaut : admin)
  farboundpanel list-users                comptes existants
  farboundpanel update <archive|dossier>  mise à jour depuis une nouvelle version
  farboundpanel upgrade                   mise à jour depuis GitHub (édition communautaire)
  farboundpanel auto-update on|off|status|check|now   mises à jour automatiques (panel, Node.js, correctifs de sécurité)
  farboundpanel restore-panel <archive>   restaure les données du panel depuis une sauvegarde
  farboundpanel reset-2fa [user]          désactive la double authentification d'un compte
USAGE
  ;;
esac
EOF
}

# Écrit la commande « farboundpanel » et mémorise les options (réutilisées à la prochaine exécution).
install_cli() {
  render_cli >/usr/local/bin/farboundpanel; chmod 755 /usr/local/bin/farboundpanel
  {
    echo "version=$HP_VERSION"
    echo "panel_url=${PANEL_URL:-non publié (nginx absent ou installation antérieure)}"
    echo "data=$DATA_DIR"; echo "sites=$SITES_DIR"; echo "config=$CONF_DIR"
    echo "cfg_domain=$DOMAIN"; echo "cfg_email=$EMAIL"; echo "cfg_panel_port=$PANEL_PORT"
    echo "cfg_with_mail=$WITH_MAIL"; echo "cfg_mail_host=$MAIL_HOST"; echo "cfg_ftp_le=$FTP_LE"
    echo "dernière exécution : $(date -u +%FT%TZ)"
  } >"$SAVED_FILE"
  chmod 644 "$SAVED_FILE"
}

# ------------------------------------------------------------------ résumé ----
summary() {
  printf '\n%s============================================================%s\n' "$G" "$N"
  if [ "$FRESH_INSTALL" = 0 ] && [ "$EXISTING" = 1 ]; then
    printf '%s Farbound Panel mis à jour.%s\n\n' "$B" "$N"
    [ -z "$PANEL_URL" ] || printf '   Adresse      : %s%s%s\n' "$B" "$PANEL_URL" "$N"
  else
    printf '%s Farbound Panel est installé.%s\n\n' "$B" "$N"
    printf '   Adresse      : %s%s%s\n' "$B" "${PANEL_URL:-http://127.0.0.1:${LOCAL_PORT} (via tunnel SSH)}" "$N"
    if [ -n "$ADMIN_PASSWORD" ]; then
      printf '   Utilisateur  : %sadmin%s\n' "$B" "$N"
      printf '   Mot de passe : %s%s%s   (affiché une seule fois — changez-le après connexion)\n' "$B" "$ADMIN_PASSWORD" "$N"
    else
      printf '   Compte admin : conservé — mot de passe oublié : sudo farboundpanel reset-password\n'
    fi
  fi
  printf '\n   Commandes    : farboundpanel status | logs | restart | reset-password | update\n'
  printf '   Journal      : %s\n' "$LOG_FILE"
  printf '   Guide        : %s/docs/DEPLOIEMENT.md\n' "$APP_DIR"
  printf '%s============================================================%s\n' "$G" "$N"
  if [ -z "$LIVE_DIR" ] && [ "$EXISTING" = 0 ]; then
    warn "Certificat auto-signé : le navigateur affichera un avertissement (normal). Utilisez --domain pour un vrai certificat."
  fi
}

# -------------------------------------------------------------------- main ----
main() {
  [ "$(id -u)" -eq 0 ] || { case " $* " in *" -h "*|*" --help "*) ;; *) die "Ce script doit être lancé en root (sudo bash install.sh)." ;; esac; }
  load_saved_config
  parse_args "$@"
  trap 'on_err $LINENO' ERR
  if [ -d "$APP_DIR" ] && [ -f "$ENV_FILE" ]; then EXISTING=1; fi
  printf '%s\n  Farbound Panel %s — %s%s\n' "$B" "$HP_VERSION" "$([ "$EXISTING" = 1 ] && echo 'mise à jour / reconfiguration' || echo 'installation')" "$N"
  [ "$HAVE_SAVED" = 0 ] || printf '  Options mémorisées reprises depuis %s\n' "$SAVED_FILE"
  interactive_questions
  validate_args

  # Toutes les étapes sont idempotentes : une relance (mise à jour, nouveau domaine, ajout du mail) les rejoue.
  preflight
  install_packages
  install_node
  setup_user_and_dirs
  deploy_app
  write_config_files
  ensure_selfsigned_cert
  start_service
  setup_nginx
  setup_system
  setup_mail
  setup_firewall
  install_cli
  install_autoupdate
  summary
}

# Permet de « sourcer » le script (tests) sans l'exécuter.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
