#!/bin/bash
# =============================================================================
#  farboundpanel-system — assistant ROOT du module « Système » de Farbound Panel.
#
#  Appelé par le panel via « sudo -n » (seule commande autorisée avec l'assistant nginx). Il n'exécute QUE les
#  opérations ci-dessous, avec des arguments validés un par un (jamais d'évaluation de texte, jamais de commande libre) :
#     pare-feu ufw · port SSH (changement en deux temps) · installation de MariaDB / PostgreSQL / mail / ufw / certbot
#     · PHP via apt (dépôt Ondřej Surý quand il existe, sinon PHP de la distribution) et extensions par version.
#
#  Pourquoi systemd-run : le panel tourne dans un bac à sable systemd (/usr et /etc en lecture seule). Une commande lancée
#  par sudo en hérite. Chaque opération est donc relancée par systemd-run dans une unité transitoire, hors du bac à sable.
# =============================================================================
set -uo pipefail
export PATH="@PATH@"
export LC_ALL=C DEBIAN_FRONTEND=noninteractive
umask 022

ETC="@ETC@"
JOBS="@JOBS@"
STATE="@STATE@"
SVC_USER="@SVC_USER@"
TLS_DIR="@TLS_DIR@"
MAIL_DIR="@MAIL_DIR@"
BUILD_DIR="@BUILD_DIR@"
SITES_DIR="@SITES_DIR@"
VMAIL_BASE="@VMAIL_BASE@"
SELF="$(readlink -f "$0")"

# Empreintes épinglées des clés de signature : aucune autre clé n'est acceptée.
PPA_FPR="B8DC7E53946656EFBCE4C1DD71DAEAAB4AD4CAB6"      # Launchpad PPA for Ondřej Surý (Ubuntu)
SURY_FPR="15058500A0235D97F5D10063B188E2B695BD4743"     # DEB.SURY.ORG (Debian)

APT_OPTS=(-o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold -o Dpkg::Options::=--force-confdef)
ALLOWED_EXT=(apcu bcmath bz2 curl dba enchant gd gmp igbinary imagick imap intl ldap mbstring memcached mongodb msgpack
             mysql odbc opcache pgsql readline redis snmp soap sqlite3 ssh2 tidy xdebug xml xmlrpc xsl yaml zip)
DEFAULT_EXT=(cli common mysql pgsql sqlite3 curl gd mbstring xml zip intl bcmath opcache readline soap gmp)
RESERVED_SSH_PORTS=" 21 25 80 443 587 993 3000 3306 5432 8443 "

die() { echo "farboundpanel-system : $*" >&2; exit 2; }
say() { printf '[%s] %s\n' "$(date -u +%T)" "$*"; }

# ------------------------------------------------------------------ validation --
valid_port() { [[ "$1" =~ ^[0-9]{1,5}$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; }
valid_target() { # 22/tcp  |  40000:40100/udp
  [[ "$1" =~ ^([0-9]{1,5})(:([0-9]{1,5}))?/(tcp|udp)$ ]] || return 1
  local a="${BASH_REMATCH[1]}" b="${BASH_REMATCH[3]}"
  valid_port "$a" || return 1
  if [ -n "$b" ]; then valid_port "$b" && [ "$a" -lt "$b" ] || return 1; fi
  return 0
}
valid_cidr() {
  local c="$1" addr mask=""
  addr="${c%%/*}"; [[ "$c" == */* ]] && mask="${c#*/}"
  if [[ "$addr" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    local o; for o in 1 2 3 4; do [ "${BASH_REMATCH[$o]}" -le 255 ] || return 1; done
    [ -z "$mask" ] || { [[ "$mask" =~ ^[0-9]{1,2}$ ]] && [ "$mask" -le 32 ]; } || return 1
  elif [[ "$addr" == *:* ]] && [[ "$addr" =~ ^[0-9a-fA-F:]+$ ]]; then
    [ -z "$mask" ] || { [[ "$mask" =~ ^[0-9]{1,3}$ ]] && [ "$mask" -le 128 ]; } || return 1
  else
    return 1
  fi
}
valid_host() { [[ "$1" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; }
valid_php() { [[ "$1" =~ ^[5-9]\.[0-9]$ ]]; }
valid_ext() { local e; for e in "${ALLOWED_EXT[@]}"; do [ "$e" = "$1" ] && return 0; done; return 1; }
valid_id() { [[ "$1" =~ ^[0-9a-f]{32}$ ]]; }

# Valide commande + arguments. Retourne 0 si autorisé. Aucune autre commande n'existe.
validate() {
  local cmd="${1:-}"; shift || true
  case "$cmd" in
    ufw-status|ufw-confirm|ufw-disable|ssh-info|ssh-port-confirm|ssh-port-revert|pending|php-repo-add|ssh-revert-auto|ufw-revert-auto|cf-token-set|cf-token-clear|mail-reload|panel-info|panel-port-confirm|panel-port-revert|panel-revert-auto)
      [ $# -eq 0 ] ;;
    sshkey-list|sshkey-add)
      [ $# -eq 0 ] ;;
    sshkey-remove)
      [ $# -eq 1 ] && [[ "$1" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] ;;
    ufw-allow|ufw-delete)
      { [ $# -eq 1 ] && valid_target "$1"; } || { [ $# -eq 2 ] && valid_target "$1" && valid_cidr "$2"; } ;;
    ufw-enable)
      [ $# -le 40 ] || return 1
      local t; for t in "$@"; do valid_target "$t" || return 1; done ;;
    ssh-port-add|panel-port-add)
      [ $# -eq 1 ] && valid_port "$1" ;;
    install)
      case "${1:-}" in
        mariadb|postgresql|ufw|certbot|git|buildtools|java) [ $# -eq 1 ] ;;
        mail) [ $# -eq 2 ] && valid_host "$2" ;;
        *) return 1 ;;
      esac ;;
    php-install|php-uninstall|php-upgrade)
      [ $# -eq 1 ] && valid_php "$1" ;;
    php-ext)
      [ $# -eq 3 ] && valid_php "$1" && { [ "$2" = add ] || [ "$2" = remove ]; } && valid_ext "$3" ;;
    cert-issue)
      # un nom principal puis des noms supplémentaires (redirections) : tous validés un par un
      [ $# -ge 1 ] && [ $# -le 20 ] || return 1
      local h; for h in "$@"; do valid_host "$h" || return 1; done ;;
    chown-site)
      # chown-site <domaine> <panel|www-data> <0|1 récursif> <chemin relatif>… (jusqu'à 50, « . » = racine du site)
      [ $# -ge 4 ] && [ $# -le 53 ] && valid_host "$1" && [[ "$2" = panel || "$2" = www-data ]] && [[ "$3" =~ ^[01]$ ]] || return 1
      local p; shift 3
      for p in "$@"; do [ "${#p}" -le 1024 ] || return 1; done ;;
    cert-info|cert-remove)
      [ $# -eq 1 ] && valid_host "$1" ;;
    cert-maintain|cert-status)
      [ $# -eq 0 ] ;;
    access-stats)
      [ $# -eq 1 ] && [[ "$1" =~ ^[0-9]{1,2}$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 60 ] ;;
    cf-dns-upsert)
      [ $# -eq 4 ] && valid_host "$1" && [[ "$2" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && [[ "$3" =~ ^[01]$ ]] && [[ "$4" = create || "$4" = overwrite ]] ;;
    job-clear)
      [ $# -eq 1 ] && valid_id "$1" ;;
    *) return 1 ;;
  esac
}
is_job_cmd() { case "$1" in install|php-repo-add|php-install|php-uninstall|php-ext|php-upgrade|cert-issue|cert-maintain) return 0 ;; *) return 1 ;; esac; }
is_internal_cmd() { case "$1" in ssh-revert-auto|ufw-revert-auto|panel-revert-auto) return 0 ;; *) return 1 ;; esac; }

# ------------------------------------------------------------------ utilitaires --
apt_update() { apt-get "${APT_OPTS[@]}" update; }
apt_install() { apt-get "${APT_OPTS[@]}" install -y --no-install-recommends "$@"; }
pkg_candidate() { apt-cache policy "$1" 2>/dev/null | awk '/Candidate:/ {print $2}' | grep -v '^(none)$' | head -n 1; }
pkg_installed() { dpkg-query -W -f='${db:Status-Abbrev}' "$1" 2>/dev/null | grep -q '^ii'; }
filter_available() { local p; for p in "$@"; do [ -n "$(pkg_candidate "$p")" ] && printf '%s\n' "$p"; done; }
port_listening() { local o; o="$(ss -ltnH "sport = :$1" 2>/dev/null || true)"; [ -n "$o" ]; }
ipv6_ok() { [ -e /proc/net/if_inet6 ]; }
write_state() { mkdir -p "$STATE"; printf '%s\n' "$2" >"$STATE/$1"; chmod 644 "$STATE/$1"; }
stop_unit() { systemctl stop "$1.timer" >/dev/null 2>&1 || true; systemctl stop "$1.service" >/dev/null 2>&1 || true; systemctl reset-failed "$1.service" "$1.timer" >/dev/null 2>&1 || true; }
schedule() { # $1 secondes, $2 nom d'unité, $3 commande interne
  stop_unit "$2"
  systemd-run --quiet --collect --on-active="${1}s" --unit="$2" "$SELF" --run "$3" >/dev/null 2>&1 || die "Impossible de programmer le retour automatique (systemd-run)"
}

# ----------------------------------------------------------------------- pare-feu --
ufw_present() { command -v ufw >/dev/null 2>&1; }
ufw_active() { ufw_present && ufw status 2>/dev/null | grep -q '^Status: active'; }
ufw_args() { # cible [cidr] -> arguments ufw
  if [ -n "${2:-}" ]; then
    local t="$1" proto="${1#*/}" ports="${1%/*}"
    printf '%s\n' from "$2" to any port "$ports" proto "$proto"
  else printf '%s\n' "$1"; fi
}
cmd_ufw_status() {
  ufw_present || { echo "Status: not-installed"; return 0; }
  ufw status verbose
  echo "--- règles numérotées"; ufw status numbered 2>/dev/null | sed -n '/^\[/p'
}
cmd_ufw_allow() { ufw_present || die "ufw n'est pas installé"; local a; mapfile -t a < <(ufw_args "$@"); ufw allow "${a[@]}"; }
cmd_ufw_delete() {
  ufw_present || die "ufw n'est pas installé"
  # Anti-verrouillage : jamais supprimer l'accès aux ports SSH quand le pare-feu est actif.
  if ufw_active; then
    local p lo hi; lo="${1%%[:/]*}"; hi="${1#*:}"; [[ "$1" == *:* ]] && hi="${hi%/*}" || hi="$lo"
    for p in $(ssh_ports); do
      if [ "$p" -ge "$lo" ] && [ "$p" -le "$hi" ]; then die "Le port $p est celui de SSH : sa règle est protégée (sinon vous perdriez l'accès au serveur)"; fi
    done
  fi
  local a; mapfile -t a < <(ufw_args "$@"); ufw --force delete allow "${a[@]}"
}
cmd_ufw_enable() {
  ufw_present || die "ufw n'est pas installé"
  local p t
  ufw_active && die "Le pare-feu est déjà actif"
  [ -z "$(ssh_ports)" ] && die "Impossible de déterminer le port SSH : activation refusée (risque de verrouillage)"
  for p in $(ssh_ports); do ufw allow "$p/tcp" >/dev/null || die "Impossible d'autoriser SSH ($p/tcp)"; done
  for t in "$@"; do ufw allow "$t" >/dev/null || die "Règle refusée : $t"; done
  ufw default deny incoming >/dev/null; ufw default allow outgoing >/dev/null
  ufw --force enable >/dev/null || die "Activation de ufw impossible"
  for p in $(ssh_ports); do ufw status | grep -qE "^${p}(/tcp)?[[:space:]]+ALLOW" || { ufw --force disable >/dev/null; die "La règle SSH $p n'est pas active : pare-feu désactivé par sécurité"; }; done
  # Retour automatique si l'activation n'est pas confirmée depuis le panel (vous avez gardé l'accès) sous 5 minutes.
  schedule 300 farboundpanel-ufw-revert ufw-revert-auto
  write_state ufw-pending "deadline=$(( $(date +%s) + 300 ))"
  echo "Pare-feu activé : à confirmer sous 5 minutes, sinon désactivation automatique."
}
cmd_ufw_confirm() { stop_unit farboundpanel-ufw-revert; rm -f "$STATE/ufw-pending"; echo "Activation du pare-feu confirmée."; }
cmd_ufw_disable() { ufw_present || die "ufw n'est pas installé"; stop_unit farboundpanel-ufw-revert; rm -f "$STATE/ufw-pending"; ufw --force disable; }
cmd_ufw_revert_auto() { ufw_present && ufw --force disable >/dev/null 2>&1; rm -f "$STATE/ufw-pending"; say "pare-feu désactivé automatiquement (activation non confirmée)"; }

# --------------------------------------------------------------------------- SSH --
socket_activated() { systemctl is-active --quiet ssh.socket 2>/dev/null; }
sshd_service() { if systemctl list-unit-files 'ssh.service' 2>/dev/null | grep -q '^ssh.service'; then echo ssh; else echo sshd; fi; }
ssh_ports() {
  if socket_activated; then systemctl show ssh.socket -p Listen --value 2>/dev/null | sed -n 's/.*:\([0-9][0-9]*\) (Stream)/\1/p' | sort -un
  else sshd -T 2>/dev/null | awk '$1=="port"{print $2}' | sort -un; fi
}
SOCK_DROPIN="$ETC/systemd/system/ssh.socket.d/farboundpanel-port.conf"
CONF_DROPIN="$ETC/ssh/sshd_config.d/10-farboundpanel-port.conf"

ssh_restore_default() {
  rm -f "$SOCK_DROPIN" "$CONF_DROPIN"
  if socket_activated || [ -d "$ETC/systemd/system/ssh.socket.d" ]; then systemctl daemon-reload; systemctl restart ssh.socket 2>/dev/null || true; fi
  systemctl reload "$(sshd_service)" >/dev/null 2>&1 || true
}
# Fait écouter SSH sur la liste de ports donnée (« 22,2222 »). Retourne 1 (état restauré) si un port n'écoute pas.
ssh_apply_ports() {
  local list="$1" p
  if socket_activated; then
    mkdir -p "$(dirname "$SOCK_DROPIN")"
    { echo "[Socket]"; echo "ListenStream="; for p in ${list//,/ }; do echo "ListenStream=0.0.0.0:$p"; ipv6_ok && echo "ListenStream=[::]:$p"; done; } >"$SOCK_DROPIN"
    systemctl daemon-reload && systemctl restart ssh.socket || { ssh_restore_default; return 1; }
  else
    mkdir -p "$(dirname "$CONF_DROPIN")"
    { for p in ${list//,/ }; do echo "Port $p"; done; } >"$CONF_DROPIN"
    if ! sshd -t 2>/dev/null; then rm -f "$CONF_DROPIN"; return 1; fi
    systemctl reload "$(sshd_service)" || { ssh_restore_default; return 1; }
  fi
  local i
  for p in ${list//,/ }; do
    for i in 1 2 3 4 5 6 7 8 9 10; do port_listening "$p" && continue 2; sleep 1; done
    ssh_restore_default; return 1
  done
  return 0
}
# ------------------------------------------------------------ clés SSH (root) --
# Gère /root/.ssh/authorized_keys : lister, ajouter (clé publique sur l'entrée standard), retirer par empreinte.
# Seuls les types de clés courants sont acceptés, SANS options (pas de « command= », « from= »… : une ligne se limite à type + clé + commentaire).
SSH_AUTH="/root/.ssh/authorized_keys"
SSHKEY_RE='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]+( [A-Za-z0-9._@ -]{0,100})?$'
sshkey_fp() { ssh-keygen -lf /dev/stdin <<<"$1" 2>/dev/null | awk '{print $2}'; }
cmd_sshkey_list() {
  [ -f "$SSH_AUTH" ] || return 0
  local line out
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    out="$(ssh-keygen -lf /dev/stdin <<<"$line" 2>/dev/null)" || continue
    printf '%s\n' "$out"
  done <"$SSH_AUTH"
}
cmd_sshkey_add() {
  local key fp
  key="$(head -c 4096 | tr -d '\r' | head -n 1)"
  [[ "$key" =~ $SSHKEY_RE ]] || die "clé publique invalide (type ssh-ed25519, ssh-rsa ou ecdsa, sans options)"
  fp="$(sshkey_fp "$key")"
  [[ "$fp" =~ ^SHA256: ]] || die "clé publique illisible"
  install -d -m 0700 -o root -g root /root/.ssh
  [ -e "$SSH_AUTH" ] || install -m 0600 -o root -g root /dev/null "$SSH_AUTH"
  if cmd_sshkey_list | awk '{print $2}' | grep -qxF "$fp"; then die "cette clé est déjà autorisée"; fi
  [ -z "$(tail -c1 "$SSH_AUTH")" ] || printf '\n' >>"$SSH_AUTH"
  printf '%s\n' "$key" >>"$SSH_AUTH"; chmod 0600 "$SSH_AUTH"
  echo "$fp"
}
cmd_sshkey_remove() {
  local fp="$1" line out tmp n=0 left=0 pw
  [ -f "$SSH_AUTH" ] || die "aucune clé autorisée"
  tmp="$(mktemp /root/.ssh/.hp-auth.XXXXXX)" || die "écriture impossible"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) printf '%s\n' "$line" >>"$tmp"; continue ;; esac
    out="$(sshkey_fp "$line")"
    if [ "$out" = "$fp" ]; then n=$((n + 1)); else printf '%s\n' "$line" >>"$tmp"; left=$((left + 1)); fi
  done <"$SSH_AUTH"
  if [ "$n" -eq 0 ]; then rm -f "$tmp"; die "clé introuvable"; fi
  # Jamais de verrouillage : on ne retire pas la dernière clé si le mot de passe est désactivé.
  pw="$(sshd -T 2>/dev/null | awk '$1=="passwordauthentication"{print $2}')"
  if [ "$left" -eq 0 ] && [ "$pw" = "no" ]; then rm -f "$tmp"; die "dernière clé : l'authentification par mot de passe est désactivée, vous seriez enfermé dehors"; fi
  chmod 0600 "$tmp"; chown root:root "$tmp"; mv -f "$tmp" "$SSH_AUTH"
  echo "ok"
}

cmd_ssh_info() {
  echo "ports=$(ssh_ports | paste -sd, -)"
  echo "socket=$(socket_activated && echo yes || echo no)"
  echo "ufw=$(ufw_active && echo active || echo inactive)"
}
cmd_pending() {
  local f; for f in ssh-pending ufw-pending panel-pending; do [ -f "$STATE/$f" ] && { echo "[$f]"; cat "$STATE/$f"; }; done; true
}
cmd_ssh_port_add() {
  local new="$1" old
  [ ! -e "$STATE/ssh-pending" ] || die "Un changement de port SSH attend déjà votre confirmation"
  case "$RESERVED_SSH_PORTS" in *" $new "*) die "Le port $new est réservé à un autre service" ;; esac
  { [ "$new" = 22 ] || [ "$new" -ge 1024 ]; } || die "Choisissez 22 ou un port entre 1024 et 65535"
  old="$(ssh_ports | paste -sd, -)"
  [ -n "$old" ] || die "Impossible de déterminer le port SSH actuel"
  case ",$old," in *",$new,"*) die "SSH écoute déjà sur le port $new" ;; esac
  port_listening "$new" && die "Le port $new est déjà utilisé par un autre service"
  if ! socket_activated; then
    grep -qE '^[[:space:]]*Include[[:space:]]+.*sshd_config\.d' "$ETC/ssh/sshd_config" 2>/dev/null || die "sshd_config n'inclut pas sshd_config.d : modification automatique impossible"
    if grep -lE '^[[:space:]]*Port[[:space:]]' "$ETC/ssh/sshd_config" "$ETC"/ssh/sshd_config.d/*.conf 2>/dev/null | grep -v "10-farboundpanel-port.conf" | grep -q .; then
      die "Une directive « Port » explicite existe déjà dans la configuration SSH : changez-la à la main (la suppression de l'ancien port ne serait pas fiable)"
    fi
  fi
  say "SSH : ajout du port $new (le ou les ports actuels $old restent ouverts)"
  ufw_active && { ufw allow "$new/tcp" >/dev/null || die "Impossible d'ouvrir $new/tcp dans ufw"; }
  if ! ssh_apply_ports "$old,$new"; then
    ufw_active && ufw --force delete allow "$new/tcp" >/dev/null 2>&1
    die "SSH n'a pas pu écouter sur le port $new : configuration restaurée, rien n'a changé"
  fi
  schedule 600 farboundpanel-ssh-revert ssh-revert-auto
  write_state ssh-pending "new=$new
old=$old
deadline=$(( $(date +%s) + 600 ))"
  echo "Port $new ajouté. Testez : ssh -p $new utilisateur@serveur — puis CONFIRMEZ dans le panel sous 10 minutes, sinon retour automatique."
}
cmd_ssh_port_confirm() {
  [ -f "$STATE/ssh-pending" ] || die "Aucun changement de port SSH en attente"
  local new old p
  new="$(sed -n 's/^new=//p' "$STATE/ssh-pending")"; old="$(sed -n 's/^old=//p' "$STATE/ssh-pending")"
  valid_port "$new" || die "État invalide"
  ssh_apply_ports "$new" || die "Impossible de ne garder que le port $new : état restauré (ports $old)"
  for p in ${old//,/ }; do [ "$p" = "$new" ] && continue; valid_port "$p" && ufw_active && ufw --force delete allow "$p/tcp" >/dev/null 2>&1; done
  stop_unit farboundpanel-ssh-revert; rm -f "$STATE/ssh-pending"
  echo "SSH n'écoute plus que sur le port $new."
}
cmd_ssh_port_revert() {
  [ -f "$STATE/ssh-pending" ] || die "Aucun changement de port SSH en attente"
  local new; new="$(sed -n 's/^new=//p' "$STATE/ssh-pending")"
  ssh_restore_default
  valid_port "$new" && ufw_active && ufw --force delete allow "$new/tcp" >/dev/null 2>&1
  stop_unit farboundpanel-ssh-revert; rm -f "$STATE/ssh-pending"
  echo "Retour à la configuration SSH d'origine."
}
cmd_ssh_revert_auto() { say "changement de port SSH non confirmé : retour automatique"; cmd_ssh_port_revert; }

# ---------------------------------------------------------------- port du panel --
# Le vhost du panel (écrit par l'installeur) écoute sur un port en HTTPS auto-signé (8443 par défaut). Changement en deux temps,
# comme pour SSH : le nouveau port s'ajoute à côté de l'ancien ; sans confirmation sous 10 minutes, retour automatique.
PANEL_CONF="$ETC/nginx/conf.d/farboundpanel-panel.conf"
panel_mode() { if grep -q 'server_name _;' "$PANEL_CONF" 2>/dev/null; then echo selfsigned; else echo domain; fi; }
panel_ports() { grep -E '^[[:space:]]*listen (\[::\]:)?[0-9]+ ssl;' "$PANEL_CONF" 2>/dev/null | grep -oE '[0-9]+ ssl;' | grep -oE '^[0-9]+' | sort -un; }
panel_reload() {
  nginx -t >/dev/null 2>&1 || return 1
  systemctl reload nginx >/dev/null 2>&1 || nginx -s reload >/dev/null 2>&1
}
panel_restore() { [ -f "$STATE/panel-conf.bak" ] && cp -p "$STATE/panel-conf.bak" "$PANEL_CONF"; panel_reload || true; }
cmd_panel_info() { echo "mode=$(panel_mode)"; echo "ports=$(panel_ports | paste -sd, -)"; }
cmd_panel_port_add() {
  local new="$1" old p
  [ "$(panel_mode)" = selfsigned ] || die "Le panel est publié sur votre nom de domaine (HTTPS, port 443) : le port personnalisé n'existe qu'en accès par IP"
  [ ! -e "$STATE/panel-pending" ] || die "Un changement de port du panel attend déjà votre confirmation"
  { [ "$new" -ge 1024 ] && [ "$new" -le 65535 ]; } || die "Choisissez un port entre 1024 et 65535"
  case "$RESERVED_SSH_PORTS" in *" $new "*) die "Le port $new est réservé à un autre service" ;; esac
  for p in $(ssh_ports); do [ "$p" = "$new" ] && die "Le port $new est celui de SSH"; done
  old="$(panel_ports | head -n 1)"; [ -n "$old" ] || die "Port actuel du panel introuvable dans $PANEL_CONF"
  [ "$new" != "$old" ] || die "Le panel écoute déjà sur le port $new"
  port_listening "$new" && die "Le port $new est déjà utilisé par un autre service"
  say "Panel : ajout du port $new (le port $old reste ouvert)"
  mkdir -p "$STATE"; cp -p "$PANEL_CONF" "$STATE/panel-conf.bak"
  awk -v old="$old" -v new="$new" '{ print } $0 ~ ("listen (\\[::\\]:)?" old " ssl;") { l = $0; sub(old, new, l); print l }' "$STATE/panel-conf.bak" >"$PANEL_CONF.new" && cat "$PANEL_CONF.new" >"$PANEL_CONF"; rm -f "$PANEL_CONF.new"
  if ! panel_reload; then panel_restore; die "nginx a refusé la configuration : rien n'a changé"; fi
  local i; for i in 1 2 3 4 5 6 7 8 9 10; do port_listening "$new" && break; sleep 1; done
  port_listening "$new" || { panel_restore; die "nginx n'écoute pas sur le port $new : configuration restaurée"; }
  ufw_active && ufw allow "$new/tcp" >/dev/null 2>&1
  schedule 600 farboundpanel-panel-revert panel-revert-auto
  write_state panel-pending "new=$new
old=$old
deadline=$(( $(date +%s) + 600 ))"
  echo "Port $new ajouté. Ouvrez le panel sur ce nouveau port puis CONFIRMEZ sous 10 minutes, sinon retour automatique."
}
cmd_panel_port_confirm() {
  [ -f "$STATE/panel-pending" ] || die "Aucun changement de port du panel en attente"
  local new old
  new="$(sed -n 's/^new=//p' "$STATE/panel-pending")"; old="$(sed -n 's/^old=//p' "$STATE/panel-pending")"
  valid_port "$new" && valid_port "$old" || die "État invalide"
  sed -i -E "/^[[:space:]]*listen (\[::\]:)?${old} ssl;/d" "$PANEL_CONF"
  if ! panel_reload; then panel_restore; die "nginx a refusé la configuration : état restauré"; fi
  ufw_active && ufw --force delete allow "$old/tcp" >/dev/null 2>&1
  [ -f "$ETC/farboundpanel/install.conf" ] && sed -i "s/^cfg_panel_port=.*/cfg_panel_port=$new/" "$ETC/farboundpanel/install.conf"
  stop_unit farboundpanel-panel-revert; rm -f "$STATE/panel-pending" "$STATE/panel-conf.bak"
  echo "Le panel n'écoute plus que sur le port $new."
}
cmd_panel_port_revert() {
  [ -f "$STATE/panel-pending" ] || die "Aucun changement de port du panel en attente"
  local new; new="$(sed -n 's/^new=//p' "$STATE/panel-pending")"
  panel_restore
  valid_port "$new" && ufw_active && ufw --force delete allow "$new/tcp" >/dev/null 2>&1
  stop_unit farboundpanel-panel-revert; rm -f "$STATE/panel-pending" "$STATE/panel-conf.bak"
  echo "Retour à la configuration d'origine du panel."
}
cmd_panel_revert_auto() { say "changement de port du panel non confirmé : retour automatique"; cmd_panel_port_revert; }

# --------------------------------------------------------------- installations --
result_file() { # JSON secret lisible uniquement par le panel
  [ -n "${JOB_ID:-}" ] || return 0
  local f="$JOBS/$JOB_ID.result"
  cat >"$f"; chown "root:$SVC_USER" "$f" 2>/dev/null || true; chmod 640 "$f"
}
rand_hex() { openssl rand -hex 16; }

do_install_mariadb() {
  say "MariaDB : installation"; apt_update || return 1
  apt_install mariadb-server mariadb-client || return 1
  systemctl enable --now mariadb || return 1
  local i bin; bin="$(command -v mariadb || command -v mysql)"
  for i in $(seq 1 30); do "$bin" -e 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
  "$bin" -e 'SELECT 1' >/dev/null 2>&1 || { say "MariaDB ne répond pas"; return 1; }
  local pw; pw="$(rand_hex)"
  "$bin" <<SQL || return 1
CREATE USER IF NOT EXISTS 'panel'@'localhost' IDENTIFIED BY '$pw';
CREATE USER IF NOT EXISTS 'panel'@'127.0.0.1' IDENTIFIED BY '$pw';
ALTER USER 'panel'@'localhost' IDENTIFIED BY '$pw';
ALTER USER 'panel'@'127.0.0.1' IDENTIFIED BY '$pw';
GRANT ALL PRIVILEGES ON *.* TO 'panel'@'localhost' WITH GRANT OPTION;
GRANT ALL PRIVILEGES ON *.* TO 'panel'@'127.0.0.1' WITH GRANT OPTION;
FLUSH PRIVILEGES;
SQL
  say "compte « panel » créé (mot de passe transmis au panel uniquement)"
  if ss -ltnH 'sport = :3306' | awk '{print $4}' | grep -qvE '^(127\.|\[::1\])'; then say "⚠ MariaDB écoute sur une interface publique : à limiter à 127.0.0.1 (bind-address)"; fi
  printf '{"engine":"mariadb","name":"local-mariadb","host":"127.0.0.1","port":3306,"admin_user":"panel","admin_password":"%s","client_host":"localhost"}\n' "$pw" | result_file
}
do_install_postgresql() {
  say "PostgreSQL : installation"; apt_update || return 1
  apt_install postgresql postgresql-client || return 1
  systemctl enable --now postgresql || return 1
  local i port; for i in $(seq 1 30); do runuser -u postgres -- psql -tAc 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
  port="$(pg_lsclusters -h 2>/dev/null | awk 'NR==1{print $3}')"; [[ "$port" =~ ^[0-9]+$ ]] || port=5432
  local pw; pw="$(rand_hex)"
  runuser -u postgres -- psql -v ON_ERROR_STOP=1 -q <<SQL || return 1
DO \$\$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'panel') THEN ALTER ROLE panel LOGIN SUPERUSER PASSWORD '$pw';
  ELSE CREATE ROLE panel LOGIN SUPERUSER PASSWORD '$pw'; END IF;
END \$\$;
SQL
  say "rôle « panel » créé (mot de passe transmis au panel uniquement)"
  printf '{"engine":"postgres","name":"local-postgresql","host":"127.0.0.1","port":%s,"admin_user":"panel","admin_password":"%s","client_host":"localhost"}\n' "$port" "$pw" | result_file
}
# Outils pour COMPILER PHP depuis les sources (static-php-cli). Seule la préparation de l'environnement est faite en root :
# la compilation elle-même est lancée ensuite par le panel, sous son utilisateur sans privilège.
do_install_buildtools() {
  local arch spc="/usr/local/lib/farboundpanel/spc"
  arch="$(uname -m)"
  case "$arch" in x86_64|aarch64) ;; *) say "Architecture non prise en charge pour la compilation : $arch"; return 1 ;; esac
  say "Outils de compilation : paquets système"
  apt_update || return 1
  apt_install build-essential autoconf automake libtool pkg-config cmake bison re2c flex gettext make git curl wget unzip xz-utils m4 gawk patch ca-certificates || return 1
  say "Téléchargement de static-php-cli (spc)"
  install -d -m 0755 -o root -g root "$(dirname "$spc")"
  curl -fsSL --retry 3 --max-time 600 -o "$spc.new" "https://dl.static-php.dev/static-php-cli/spc-bin/nightly/spc-linux-$arch" || return 1
  chown root:root "$spc.new"; chmod 0755 "$spc.new"; mv -f "$spc.new" "$spc"   # binaire propriété de root : le panel ne peut pas le remplacer
  "$spc" --version >/dev/null 2>&1 || { say "spc ne s'exécute pas sur ce système"; return 1; }
  say "Préparation de l'environnement de compilation (spc doctor) — quelques minutes"
  install -d -m 0750 -o "$SVC_USER" -g "$SVC_USER" "$BUILD_DIR"
  ( cd "$BUILD_DIR" && "$spc" doctor --auto-fix -n --no-ansi ) || { say "spc doctor a échoué"; return 1; }
  chown -R "$SVC_USER:$SVC_USER" "$BUILD_DIR"
  touch "$BUILD_DIR/.buildtools-ok"; chown "$SVC_USER:$SVC_USER" "$BUILD_DIR/.buildtools-ok"
  say "outils de compilation prêts"
}

do_install_simple() { say "$1 : installation"; apt_update || return 1; apt_install "${@:2}"; }

do_install_mail() {
  local host="$1" cert key u f dv
  if dpkg -s exim4-daemon-light >/dev/null 2>&1 || dpkg -s exim4-daemon-heavy >/dev/null 2>&1; then say "exim4 est installé et occuperait le port 25 : « apt purge 'exim4*' » d'abord"; return 1; fi
  say "Mail : installation de Postfix, Dovecot et OpenDKIM"
  printf 'postfix postfix/main_mailer_type select Internet Site\npostfix postfix/mailname string %s\n' "$host" | debconf-set-selections
  apt_update || return 1
  apt_install postfix dovecot-core dovecot-imapd dovecot-lmtpd opendkim opendkim-tools || return 1
  dv="$(dovecot --version 2>/dev/null | awk '{print $1}')"
  cert="$TLS_DIR/fullchain.pem"; key="$TLS_DIR/privkey.pem"
  if [ -r "$ETC/letsencrypt/live/$host/fullchain.pem" ]; then cert="$ETC/letsencrypt/live/$host/fullchain.pem"; key="$ETC/letsencrypt/live/$host/privkey.pem"
  else say "Pas de certificat Let's Encrypt pour $host : certificat auto-signé du panel utilisé (les clients mail afficheront un avertissement)"; fi

  getent group vmail >/dev/null || groupadd vmail
  id vmail >/dev/null 2>&1 || useradd -g vmail -d "$VMAIL_BASE" -s /usr/sbin/nologin vmail
  install -d -o vmail -g vmail -m 0770 "$VMAIL_BASE"
  getent group farboundmail >/dev/null || groupadd farboundmail
  for u in "$SVC_USER" postfix dovecot opendkim; do id "$u" >/dev/null 2>&1 && usermod -aG farboundmail "$u"; done
  install -d -o "$SVC_USER" -g farboundmail -m 2770 "$MAIL_DIR" "$MAIL_DIR/postfix" "$MAIL_DIR/dovecot" "$MAIL_DIR/dkim"
  for f in postfix/domains postfix/mailboxes postfix/aliases dkim/KeyTable dkim/SigningTable; do
    [ -e "$MAIL_DIR/$f" ] || install -m 0644 -o "$SVC_USER" -g farboundmail /dev/null "$MAIL_DIR/$f"
  done
  [ -e "$MAIL_DIR/dkim/TrustedHosts" ] || { printf '127.0.0.1\nlocalhost\n' >"$MAIL_DIR/dkim/TrustedHosts"; chown "$SVC_USER:farboundmail" "$MAIL_DIR/dkim/TrustedHosts"; chmod 644 "$MAIL_DIR/dkim/TrustedHosts"; }
  [ -e "$MAIL_DIR/dovecot/users" ] || install -m 0640 -o "$SVC_USER" -g farboundmail /dev/null "$MAIL_DIR/dovecot/users"

  for f in /etc/postfix/main.cf /etc/postfix/master.cf /etc/dovecot/conf.d/10-auth.conf /etc/opendkim.conf; do
    [ -f "$f" ] && [ ! -e "$f.farboundpanel.bak" ] && cp -p "$f" "$f.farboundpanel.bak"
  done
  postconf -e "myhostname = $host" \
    "virtual_mailbox_domains = texthash:$MAIL_DIR/postfix/domains" \
    "virtual_mailbox_maps = texthash:$MAIL_DIR/postfix/mailboxes" \
    "virtual_alias_maps = texthash:$MAIL_DIR/postfix/aliases" \
    "virtual_transport = lmtp:unix:private/dovecot-lmtp" \
    "smtpd_sasl_type = dovecot" "smtpd_sasl_path = private/auth" "smtpd_sasl_auth_enable = yes" \
    "smtpd_relay_restrictions = permit_sasl_authenticated, reject_unauth_destination" \
    "smtpd_tls_security_level = may" "smtp_tls_security_level = may" \
    "smtpd_tls_cert_file = $cert" "smtpd_tls_key_file = $key" \
    "inet_protocols = ipv4" "milter_default_action = accept" 'smtpd_milters = inet:127.0.0.1:8891' 'non_smtpd_milters = $smtpd_milters' || return 1
  postconf -M "submission/inet=submission inet n - y - - smtpd" || return 1
  postconf -P "submission/inet/syslog_name=postfix/submission" "submission/inet/smtpd_tls_security_level=encrypt" \
    "submission/inet/smtpd_sasl_auth_enable=yes" "submission/inet/smtpd_relay_restrictions=permit_sasl_authenticated,reject" || return 1
  case "$dv" in
    2.3.*)
    cat >/etc/dovecot/conf.d/99-farboundpanel.conf <<EOF
# Géré par Farbound Panel (Dovecot 2.3)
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
ssl_cert = <$cert
ssl_key = <$key
passdb {
  driver = passwd-file
  args = scheme=BLF-CRYPT username_format=%u ${MAIL_DIR}/dovecot/users
}
userdb {
  driver = static
  args = home=${VMAIL_BASE}/%d/%n
}
service lmtp { unix_listener /var/spool/postfix/private/dovecot-lmtp { mode = 0600 user = postfix group = postfix } }
service auth {
  extra_groups = farboundmail
  unix_listener /var/spool/postfix/private/auth { mode = 0660 user = postfix group = postfix }
}
EOF
      ;;
    2.4.*)
    cat >/etc/dovecot/conf.d/99-farboundpanel.conf <<EOF
# Géré par Farbound Panel (Dovecot 2.4)
mail_driver = maildir
mail_home = ${VMAIL_BASE}/%{user | domain}/%{user | username}
mail_path = %{home}/Maildir
mail_inbox_path =
mail_uid = vmail
mail_gid = vmail

mail_plugins {
  quota = yes
}
protocol imap {
  mail_plugins {
    imap_quota = yes
  }
}
quota "User quota" {
  storage_size = 1G
}
protocol lmtp {
  auth_username_format = %{user | lower}
}

auth_allow_cleartext = no
auth_mechanisms = plain login
ssl = required
ssl_server_cert_file = ${cert}
ssl_server_key_file = ${key}

passdb passwd-file {
  passwd_file_path = ${MAIL_DIR}/dovecot/users
  default_password_scheme = BLF-CRYPT
  auth_username_format = %{user}
}
userdb passwd-file {
  passwd_file_path = ${MAIL_DIR}/dovecot/users
  auth_username_format = %{user}
}

service lmtp {
  unix_listener /var/spool/postfix/private/dovecot-lmtp {
    mode = 0600
    user = postfix
    group = postfix
  }
}
service auth {
  service_extra_groups = farboundmail
  unix_listener /var/spool/postfix/private/auth {
    mode = 0660
    user = postfix
    group = postfix
  }
}
EOF
      ;;
    *) say "Dovecot $dv : version non prise en charge (2.3 et 2.4 seulement). Paquets installés, configuration NON faite."; return 1 ;;
  esac
  [ -f /etc/dovecot/conf.d/10-auth.conf ] && sed -i 's/^\(!include auth-system.conf.ext\)/#\1/' /etc/dovecot/conf.d/10-auth.conf
  doveconf -n >/dev/null 2>&1 || { say "Dovecot refuse la configuration"; return 1; }
  sed -i '/^# BEGIN farboundpanel$/,/^# END farboundpanel$/d' /etc/opendkim.conf
  sed -i 's/^\(Socket[[:space:]]\)/#\1/' /etc/opendkim.conf
  cat >>/etc/opendkim.conf <<EOF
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
  [ -f /etc/default/opendkim ] && sed -i 's/^\(SOCKET=\)/#\1/' /etc/default/opendkim
  postfix check || { say "Postfix refuse la configuration"; return 1; }
  systemctl enable opendkim dovecot postfix >/dev/null 2>&1
  systemctl restart opendkim dovecot postfix || return 1
  say "serveur mail démarré. Ouvrez les ports 25, 587, 993 puis ajoutez vos domaines dans le panel."
}
cmd_install() {
  case "$1" in
    mariadb) do_install_mariadb ;;
    postgresql) do_install_postgresql ;;
    ufw) do_install_simple ufw ufw ;;
    certbot) do_install_simple certbot certbot ;;
    git) do_install_simple git git ;;
    java) # Java 21 si la distribution le fournit (Minecraft ≥ 1.20.5 l'exige), sinon le Java par défaut
      if [ -n "$(apt_update >/dev/null 2>&1; pkg_candidate openjdk-21-jre-headless)" ]; then do_install_simple java openjdk-21-jre-headless; else do_install_simple java default-jre-headless; fi ;;
    buildtools) do_install_buildtools ;;
    mail) do_install_mail "$2" ;;
  esac
}

# ------------------------------------------------------------------------- PHP --
codename() { . "$ETC/os-release" 2>/dev/null; echo "${VERSION_CODENAME:-}"; }
distro_id() { . "$ETC/os-release" 2>/dev/null; echo "${ID:-}"; }
repo_url() { case "$(distro_id)" in ubuntu) echo "https://ppa.launchpadcontent.net/ondrej/php/ubuntu" ;; debian) echo "https://packages.sury.org/php" ;; *) echo "" ;; esac; }
SOURCES_FILE="$ETC/apt/sources.list.d/farboundpanel-ondrej-php.sources"
KEY_FILE="$ETC/apt/keyrings/farboundpanel-ondrej-php.gpg"

cmd_php_repo_add() {
  local url cn id tmp; url="$(repo_url)"; cn="$(codename)"; id="$(distro_id)"
  [ -n "$url" ] || die "Distribution non prise en charge par le dépôt Ondřej Surý ($id)"
  [[ "$cn" =~ ^[a-z]+$ ]] || die "Nom de version de la distribution invalide"
  say "Vérification du dépôt pour « $cn »…"
  curl -fsI --max-time 30 "$url/dists/$cn/Release" >/dev/null 2>&1 \
    || { say "Le dépôt Ondřej Surý ne publie pas encore de paquets pour $id $cn : ajout refusé. La distribution fournit sa propre version de PHP (voir la liste des versions disponibles)."; return 1; }
  command -v gpg >/dev/null || { apt_update && apt_install gnupg || return 1; }
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' RETURN
  if [ "$id" = ubuntu ]; then
    curl -fsS --max-time 60 "https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x${PPA_FPR: -16}" -o "$tmp/key.asc" || return 1
    local fpr="$PPA_FPR"
  else
    curl -fsS --max-time 60 "https://packages.sury.org/php/apt.gpg" -o "$tmp/key.asc" || return 1
    local fpr="$SURY_FPR"
  fi
  GNUPGHOME="$tmp/gnupg" bash -c 'mkdir -p -m 700 "$GNUPGHOME"; gpg --batch --quiet --import "$1"' _ "$tmp/key.asc" 2>/dev/null
  GNUPGHOME="$tmp/gnupg" gpg --batch --list-keys --with-colons 2>/dev/null | awk -F: '$1=="fpr"{print $10}' | grep -qx "$fpr" \
    || { say "Empreinte de la clé inattendue : dépôt refusé (attendu $fpr)"; return 1; }
  mkdir -p "$(dirname "$KEY_FILE")" "$(dirname "$SOURCES_FILE")"
  GNUPGHOME="$tmp/gnupg" gpg --batch --export "$fpr" >"$KEY_FILE" 2>/dev/null; chmod 644 "$KEY_FILE"
  cat >"$SOURCES_FILE" <<EOF
Types: deb
URIs: $url
Suites: $cn
Components: main
Signed-By: $KEY_FILE
EOF
  chmod 644 "$SOURCES_FILE"
  say "clé vérifiée (empreinte $fpr), dépôt ajouté"
  apt_update
}

write_pool() { # $1 = version
  local v="$1" d="$ETC/php/$1/fpm/pool.d" children
  [ -d "$d" ] || return 1
  # ~96 Mo de RAM par processus de réserve, entre 2 et 20 (petits serveurs : peu de processus, à la demande)
  children="$(awk '/^MemTotal:/ {n=int($2/1024/96); if (n<2) n=2; if (n>20) n=20; print n}' /proc/meminfo 2>/dev/null)"; children="${children:-8}"
  cat >"$d/farboundpanel.conf" <<EOF
; Géré par Farbound Panel — pool utilisé par les sites PHP du panel (même utilisateur que le panel : fichiers modifiables)
[farboundpanel]
user = $SVC_USER
group = $SVC_USER
listen = /run/php/farboundpanel-$v.sock
listen.owner = www-data
listen.group = www-data
listen.mode = 0660
pm = ondemand
pm.max_children = $children
pm.process_idle_timeout = 10s
pm.max_requests = 500
catch_workers_output = yes
clear_env = yes
EOF
  chmod 644 "$d/farboundpanel.conf"
}
cmd_php_install() {
  local v="$1" pkgs=() e
  say "PHP $v : mise à jour de la liste des paquets"; apt_update || return 1
  [ -n "$(pkg_candidate "php$v-fpm")" ] || { say "PHP $v n'est pas disponible dans les dépôts de cette distribution."; return 1; }
  pkgs=("php$v-fpm"); for e in "${DEFAULT_EXT[@]}"; do pkgs+=("php$v-$e"); done
  mapfile -t pkgs < <(filter_available "${pkgs[@]}")
  say "installation : ${pkgs[*]}"
  apt_install "${pkgs[@]}" || return 1
  write_pool "$v" || { say "dossier de pools introuvable pour PHP $v"; return 1; }
  systemctl enable "php$v-fpm" >/dev/null 2>&1; systemctl restart "php$v-fpm" || return 1
  local i; for i in 1 2 3 4 5 6 7 8 9 10; do [ -S "/run/php/farboundpanel-$v.sock" ] && break; sleep 1; done
  [ -S "/run/php/farboundpanel-$v.sock" ] || { say "Le socket /run/php/farboundpanel-$v.sock n'est pas apparu"; return 1; }
  say "PHP $v prêt (socket /run/php/farboundpanel-$v.sock)"
}
cmd_php_uninstall() {
  local v="$1"; say "PHP $v : désinstallation"
  systemctl disable --now "php$v-fpm" >/dev/null 2>&1 || true
  apt-get "${APT_OPTS[@]}" purge -y "php$v-*" || return 1
  rm -f "$ETC/php/$v/fpm/pool.d/farboundpanel.conf"; apt-get "${APT_OPTS[@]}" autoremove -y >/dev/null 2>&1 || true
  say "PHP $v retiré"
}
cmd_php_ext() {
  local v="$1" action="$2" e="$3" pkg="php$1-$3"
  pkg_installed "php$v-fpm" || die "PHP $v n'est pas installé"
  if [ "$action" = add ]; then
    say "extension $e (PHP $v) : installation"; apt_update || return 1
    [ -n "$(pkg_candidate "$pkg")" ] || { say "Le paquet $pkg n'existe pas dans les dépôts configurés."; return 1; }
    apt_install "$pkg" || return 1
  else
    say "extension $e (PHP $v) : retrait"
    apt-get "${APT_OPTS[@]}" remove -y "$pkg" || return 1
  fi
  systemctl restart "php$v-fpm" || return 1
  say "php$v-fpm relancé"
}
cmd_php_upgrade() {
  local v="$1" list; say "PHP $v : mise à jour"; apt_update || return 1
  mapfile -t list < <(dpkg-query -W -f='${db:Status-Abbrev} ${Package}\n' "php$v-*" 2>/dev/null | awk '$1=="ii"{print $2}')
  [ "${#list[@]}" -gt 0 ] || { say "Aucun paquet PHP $v installé"; return 1; }
  apt-get "${APT_OPTS[@]}" install -y --only-upgrade "${list[@]}" || return 1
  systemctl restart "php$v-fpm" || return 1
  say "PHP $v à jour"
}

# ------------------------------------------------- HTTPS par site (Cloudflare DNS-01) --
CF_INI="$ETC/farboundpanel/cloudflare.ini"
cmd_cf_token_set() { # le jeton arrive sur l'entrée standard (jamais en argument : visible dans « ps »)
  local tok; IFS= read -r -n 128 tok || true
  [[ "$tok" =~ ^[A-Za-z0-9_-]{20,128}$ ]] || die "Jeton Cloudflare invalide (20 à 128 caractères : lettres, chiffres, _ et -)"
  mkdir -p "$(dirname "$CF_INI")"
  ( umask 077; printf 'dns_cloudflare_api_token = %s\n' "$tok" >"$CF_INI" ); chmod 600 "$CF_INI"; chown root:root "$CF_INI"
  echo "Jeton enregistré."
}
cmd_mail_reload() { # relit les fichiers générés par le panel
  postfix reload >/dev/null 2>&1 || true
  systemctl reload dovecot >/dev/null 2>&1 || doveadm reload >/dev/null 2>&1 || true
  systemctl reload opendkim >/dev/null 2>&1 || true
  echo ok
}
cmd_cf_dns_upsert() { # $1 hôte  $2 IPv4  $3 proxifié (0|1)  $4 create (n'écrase jamais) | overwrite
  [ -s "$CF_INI" ] || die "Aucun jeton Cloudflare enregistré"
  command -v python3 >/dev/null 2>&1 || die "python3 est requis pour appeler l'API Cloudflare"
  CF_HOST="$1" CF_IP="$2" CF_PROXIED="$3" CF_MODE="$4" CF_INI="$CF_INI" python3 - <<'PY'
import json, os, sys, urllib.request, urllib.error
host, ip, proxied, mode = os.environ['CF_HOST'], os.environ['CF_IP'], os.environ['CF_PROXIED'] == '1', os.environ['CF_MODE']
token = [l.split('=', 1)[1].strip() for l in open(os.environ['CF_INI']) if l.startswith('dns_cloudflare_api_token')][0]
def api(method, path, body=None):
    req = urllib.request.Request('https://api.cloudflare.com/client/v4' + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    try:
        return json.load(urllib.request.urlopen(req, timeout=20))
    except urllib.error.HTTPError as e:
        try: return json.load(e)
        except Exception: return {'success': False, 'errors': [{'message': 'HTTP %d' % e.code}]}
def fail(msg): print(msg, file=sys.stderr); sys.exit(2)
labels = host.split('.')
zone = None
for i in range(len(labels) - 1):
    cand = '.'.join(labels[i:])
    r = api('GET', '/zones?name=' + cand)
    if r.get('success') and r.get('result'): zone = r['result'][0]; break
if not zone: fail('Aucune zone Cloudflare ne correspond à ' + host)
zid = zone['id']
recs = api('GET', '/zones/%s/dns_records?name=%s' % (zid, host))
if not recs.get('success'): fail('Lecture DNS impossible : ' + str(recs.get('errors')))
existing = [r for r in recs['result'] if r['type'] in ('A', 'AAAA', 'CNAME')]
data = {'type': 'A', 'name': host, 'content': ip, 'ttl': 1, 'proxied': proxied}
if existing:
    a = [r for r in existing if r['type'] == 'A']
    if mode == 'create':
        print('Enregistrement DNS déjà présent pour %s (%s → %s) : non modifié' % (host, existing[0]['type'], existing[0]['content'])); sys.exit(0)
    if len(existing) != 1 or not a: fail('Plusieurs enregistrements ou type non-A existants pour %s : modifiez-les dans Cloudflare' % host)
    r = api('PUT', '/zones/%s/dns_records/%s' % (zid, a[0]['id']), data)
    if not r.get('success'): fail('Mise à jour refusée : ' + str(r.get('errors')))
    print('Enregistrement A de %s mis à jour : %s → %s%s' % (host, a[0]['content'], ip, ' (proxifié)' if proxied else ''))
else:
    r = api('POST', '/zones/%s/dns_records' % zid, data)
    if not r.get('success'): fail('Création refusée : ' + str(r.get('errors')))
    print('Enregistrement A créé : %s → %s%s' % (host, ip, ' (proxifié)' if proxied else ''))
PY
}
cmd_cf_token_clear() { rm -f "$CF_INI"; echo "Jeton supprimé."; }
cmd_cert_issue() {
  local host="$1" email=""
  [ -s "$CF_INI" ] || { say "Aucun jeton Cloudflare enregistré : ajoutez-le dans Système → Cloudflare."; return 1; }
  if ! command -v certbot >/dev/null 2>&1 || ! certbot plugins 2>/dev/null | grep -q dns-cloudflare; then
    say "Installation de certbot et de son module Cloudflare…"; apt_update || return 1
    apt_install certbot python3-certbot-dns-cloudflare || return 1
  fi
  email="$(sed -n 's/^cfg_email=//p' "$ETC/farboundpanel/install.conf" 2>/dev/null | head -n 1 | tr -d "'\"")"
  local ea=(--register-unsafely-without-email); [[ "$email" =~ ^[^@\ ]+@[^@\ ]+$ ]] && ea=(-m "$email")
  local da=() h; for h in "$@"; do da+=(-d "$h"); done
  say "Demande du certificat pour $* (validation DNS via l'API Cloudflare)…"
  # --expand : ajoute des noms (www…) à un certificat existant du même nom au lieu de refuser
  certbot certonly --dns-cloudflare --dns-cloudflare-credentials "$CF_INI" --dns-cloudflare-propagation-seconds 30 \
    "${da[@]}" --cert-name "$host" --non-interactive --agree-tos "${ea[@]}" --keep-until-expiring --expand \
    --deploy-hook "systemctl reload nginx" || return 1
  [ -s "$ETC/letsencrypt/live/$host/fullchain.pem" ] || { say "Certificat introuvable après l'émission"; return 1; }
  say "certificat prêt pour $host"
}
# Certificat du panel / du FTP (dossier TLS) : auto-signé (sujet = émetteur) ou copie d'un certificat Let's Encrypt ?
tls_selfsigned() {
  local f="$TLS_DIR/fullchain.pem" s i
  [ -s "$f" ] || return 1
  s="$(openssl x509 -in "$f" -noout -subject 2>/dev/null | sed 's/^subject= *//')"
  i="$(openssl x509 -in "$f" -noout -issuer 2>/dev/null | sed 's/^issuer= *//')"
  [ -n "$s" ] && [ "$s" = "$i" ]
}
# Maintenance quotidienne des certificats (tâche de fond) :
#   1. renouvelle tous les certificats Let's Encrypt qui expirent dans moins de 30 jours (sites + panel + mail) ;
#   2. s'assure que la minuterie système de certbot est active (filet de sécurité si le panel est arrêté) ;
#   3. régénère le certificat auto-signé du panel / du FTP s'il expire dans moins de 30 jours ou si l'adresse IP du serveur a changé.
cmd_cert_maintain() {
  local rc=0
  if command -v certbot >/dev/null 2>&1; then
    systemctl list-unit-files certbot.timer >/dev/null 2>&1 && { systemctl enable --now certbot.timer >/dev/null 2>&1 && say "minuterie certbot : active" || say "minuterie certbot : impossible de l'activer"; }
    say "Renouvellement des certificats Let's Encrypt (seuls ceux qui expirent dans moins de 30 jours sont traités)…"
    certbot renew --non-interactive --no-random-sleep-on-renew || rc=1
  else
    say "certbot n'est pas installé : rien à renouveler pour Let's Encrypt"
  fi
  local c="$TLS_DIR/fullchain.pem" k="$TLS_DIR/privkey.pem"
  if tls_selfsigned; then
    local ip need=""; ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    openssl x509 -in "$c" -noout -checkend $((30 * 86400)) >/dev/null 2>&1 || need="expire dans moins de 30 jours"
    if [ -z "$need" ] && [ -n "$ip" ] && ! openssl x509 -in "$c" -noout -ext subjectAltName 2>/dev/null | grep -q "IP Address:$ip"; then need="l'adresse IP du serveur a changé ($ip)"; fi
    if [ -n "$need" ]; then
      say "Certificat auto-signé du panel : $need → régénération"
      if openssl req -x509 -newkey rsa:2048 -nodes -days 825 -keyout "$k.new" -out "$c.new" -subj "/CN=farboundpanel" \
           -addext "subjectAltName=DNS:farboundpanel${ip:+,IP:$ip}" >/dev/null 2>&1; then
        chown root:"$SVC_USER" "$c.new" "$k.new"; chmod 640 "$c.new" "$k.new"
        mv -f "$k.new" "$k" && mv -f "$c.new" "$c"
        systemctl reload nginx >/dev/null 2>&1 || true
        systemctl kill --kill-whom=main -s HUP farboundpanel >/dev/null 2>&1 || true     # le FTP relit son certificat
        say "nouveau certificat auto-signé installé (valable 825 jours). Les navigateurs afficheront de nouveau l'avertissement une fois."
      else
        rm -f "$k.new" "$c.new"; say "échec de la génération du certificat auto-signé"; rc=1
      fi
    else
      say "Certificat auto-signé du panel : valide, rien à faire"
    fi
  fi
  return $rc
}
# Statistiques de trafic par site sur les N dernières minutes, tirées des journaux nginx (lisibles par root seulement).
# Sortie JSON : {"domaine": [requêtes, erreurs 4xx, erreurs 5xx, octets envoyés]}. Lecture seule, 8 Mo de fin de fichier au plus par journal.
cmd_access_stats() {
  command -v python3 >/dev/null 2>&1 || { echo '{}'; return 0; }
  python3 -I - "$1" <<'PY'
import sys, os, re, time, glob, json, calendar
win = int(sys.argv[1]) * 60
now = time.time()
MON = {m: i + 1 for i, m in enumerate('Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split())}
rx = re.compile(r'\[(\d+)/(\w+)/(\d+):(\d+):(\d+):(\d+) ([+-])(\d\d)(\d\d)\] "[^"]*" (\d{3}) (\d+|-)')
out = {}
for f in glob.glob('/var/log/nginx/*.access.log'):
    dom = os.path.basename(f)[:-len('.access.log')]
    try:
        with open(f, 'rb') as fh:
            size = os.fstat(fh.fileno()).st_size
            start = max(0, size - 8 * 1024 * 1024)
            fh.seek(start)
            data = fh.read().decode('utf-8', 'replace')
    except OSError:
        continue
    lines = data.split('\n')
    if start: lines = lines[1:]
    req = e4 = e5 = byt = 0
    for ln in lines:
        m = rx.search(ln)
        if not m: continue
        d, mo, y, H, M, S, sg, oh, om, code, b = m.groups()
        try:
            t = calendar.timegm((int(y), MON[mo], int(d), int(H), int(M), int(S))) - (1 if sg == '+' else -1) * (int(oh) * 3600 + int(om) * 60)
        except (KeyError, ValueError):
            continue
        if t < now - win: continue
        req += 1
        c = int(code)
        if 400 <= c < 500: e4 += 1
        elif c >= 500: e5 += 1
        if b != '-': byt += int(b)
    out[dom] = [req, e4, e5, byt]
print(json.dumps(out))
PY
}
# État en lecture seule : expiration du certificat du panel et minuterie certbot.
cmd_cert_status() {
  local f="$TLS_DIR/fullchain.pem"
  if [ -s "$f" ]; then
    openssl x509 -in "$f" -noout -enddate | sed 's/^notAfter=/panel_expires=/'
    if tls_selfsigned; then echo "panel_selfsigned=1"; else echo "panel_selfsigned=0"; fi
  fi
  if systemctl is-active --quiet certbot.timer 2>/dev/null; then echo "certbot_timer=1"; else echo "certbot_timer=0"; fi
}
cmd_cert_info() {
  local f="$ETC/letsencrypt/live/$1/fullchain.pem"
  [ -s "$f" ] || { echo "absent"; return 0; }
  openssl x509 -in "$f" -noout -enddate | sed 's/^notAfter=/notAfter=/'
}
# Change le propriétaire de fichiers d'UN site (jamais ailleurs). Écrit en Python avec des descripteurs de dossiers et O_NOFOLLOW :
# un lien symbolique glissé dans l'arborescence pendant l'opération (le code des sites tourne sous le même utilisateur que le panel)
# ne peut pas faire modifier un fichier hors du site.
cmd_chown_site() {
  local domain="$1" owner="$2" rec="$3" user; shift 3
  case "$owner" in panel) user="$SVC_USER" ;; *) user="$owner" ;; esac
  id "$user" >/dev/null 2>&1 || die "utilisateur introuvable : $user"
  [ -d "$SITES_DIR/$domain" ] && [ ! -L "$SITES_DIR/$domain" ] || die "dossier du site introuvable"
  command -v python3 >/dev/null 2>&1 || die "python3 est requis"
  HP_BASE="$SITES_DIR/$domain" HP_UID="$(id -u "$user")" HP_GID="$(id -g "$user")" HP_REC="$rec" python3 -I - "$@" <<'PY'
import os, sys
base, uid, gid, rec = os.environ['HP_BASE'], int(os.environ['HP_UID']), int(os.environ['HP_GID']), os.environ['HP_REC'] == '1'
D = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
def open_chain(parts):
    fd = os.open('/', D)
    try:
        for c in parts:
            nfd = os.open(c, D, dir_fd=fd); os.close(fd); fd = nfd
        return fd
    except BaseException:
        os.close(fd); raise
count = 0
bfd = open_chain([c for c in base.split('/') if c])
dev = os.fstat(bfd).st_dev
try:
    for rel in sys.argv[1:]:
        parts = [c for c in rel.split('/') if c not in ('', '.')]
        if any(c == '..' for c in parts): print('Chemin refusé : ' + rel, file=sys.stderr); sys.exit(1)
        if not parts:
            fd = os.dup(bfd); name = None
        else:
            # dossier parent ouvert sans suivre de lien, puis l'élément lui-même (lien : c'est le lien qui change, jamais sa cible)
            pfd = os.dup(bfd)
            for c in parts[:-1]:
                nfd = os.open(c, D, dir_fd=pfd); os.close(pfd); pfd = nfd
            name = parts[-1]
            os.chown(name, uid, gid, dir_fd=pfd, follow_symlinks=False); count += 1
            st = os.stat(name, dir_fd=pfd, follow_symlinks=False)
            import stat as _s
            if not (rec and _s.S_ISDIR(st.st_mode)) or st.st_dev != dev:
                os.close(pfd); continue
            fd = os.open(name, D, dir_fd=pfd); os.close(pfd)
        if not parts: os.fchown(fd, uid, gid); count += 1
        if rec:
            for root, dirs, files, rfd in os.fwalk('.', dir_fd=fd, follow_symlinks=False):
                if os.fstat(rfd).st_dev != dev: dirs[:] = []; continue
                for n in dirs + files:
                    try: os.chown(n, uid, gid, dir_fd=rfd, follow_symlinks=False); count += 1
                    except FileNotFoundError: pass
        os.close(fd)
finally:
    os.close(bfd)
print('%d élément(s) modifié(s)' % count)
PY
}
cmd_cert_remove() { command -v certbot >/dev/null 2>&1 && certbot delete --cert-name "$1" --non-interactive >/dev/null 2>&1; echo ok; }

# ------------------------------------------------------------- tâches de fond --
write_status() { printf '%s\n' "$2" >"$JOBS/$1.status"; chmod 644 "$JOBS/$1.status"; }
start_job() {
  local id; id="$(2>/dev/null tr -d '-' </proc/sys/kernel/random/uuid)"
  [[ "$id" =~ ^[0-9a-f]{32}$ ]] || id="$(openssl rand -hex 16)"
  mkdir -p "$JOBS"; chmod 755 "$JOBS"
  # Une seule opération à la fois (verrou apt) ; nettoyage des anciens journaux.
  if ! ( flock -n 8 ) 8>"$JOBS/.lock" 2>/dev/null; then die "Une autre opération est déjà en cours : attendez sa fin"; fi
  find "$JOBS" -type f -mtime +7 ! -name '.lock' -delete 2>/dev/null || true
  : >"$JOBS/$id.log"; chmod 644 "$JOBS/$id.log"; write_status "$id" running
  printf '%s\n' "$*" >"$JOBS/$id.cmd"; chmod 644 "$JOBS/$id.cmd"
  if ! systemd-run --quiet --collect --unit="farboundpanel-job-$id" \
        -p "StandardOutput=append:$JOBS/$id.log" -p "StandardError=append:$JOBS/$id.log" -p TimeoutStartSec=3600 \
        "$SELF" --job "$id" "$@" >/dev/null 2>&1; then
    write_status "$id" "failed:1"; die "Impossible de lancer la tâche (systemd-run)"
  fi
  printf '{"job":"%s"}\n' "$id"
}
run_job() {
  local id="$1"; shift
  valid_id "$id" || die "identifiant de tâche invalide"
  validate "$@" || { write_status "$id" "failed:2"; die "arguments invalides"; }
  exec 9>"$JOBS/.lock"
  if ! flock -n 9; then echo "Une autre opération est en cours."; write_status "$id" "failed:75"; exit 75; fi
  say "début : $*"
  JOB_ID="$id"; export JOB_ID
  dispatch "$@"; local rc=$?
  if [ "$rc" = 0 ]; then say "terminé avec succès"; write_status "$id" done; else say "ÉCHEC (code $rc)"; write_status "$id" "failed:$rc"; fi
  exit "$rc"
}

# --------------------------------------------------------------------- dispatch --
dispatch() {
  local cmd="$1"; shift
  case "$cmd" in
    ufw-status) cmd_ufw_status ;;
    ufw-allow) cmd_ufw_allow "$@" ;;
    ufw-delete) cmd_ufw_delete "$@" ;;
    ufw-enable) cmd_ufw_enable "$@" ;;
    ufw-confirm) cmd_ufw_confirm ;;
    ufw-disable) cmd_ufw_disable ;;
    ufw-revert-auto) cmd_ufw_revert_auto ;;
    ssh-info) cmd_ssh_info ;;
    sshkey-list) cmd_sshkey_list ;;
    sshkey-add) cmd_sshkey_add ;;
    sshkey-remove) cmd_sshkey_remove "$@" ;;
    ssh-port-add) cmd_ssh_port_add "$@" ;;
    ssh-port-confirm) cmd_ssh_port_confirm ;;
    ssh-port-revert) cmd_ssh_port_revert ;;
    ssh-revert-auto) cmd_ssh_revert_auto ;;
    pending) cmd_pending ;;
    install) cmd_install "$@" ;;
    php-repo-add) cmd_php_repo_add ;;
    php-install) cmd_php_install "$@" ;;
    php-uninstall) cmd_php_uninstall "$@" ;;
    php-ext) cmd_php_ext "$@" ;;
    php-upgrade) cmd_php_upgrade "$@" ;;
    mail-reload) cmd_mail_reload ;;
    panel-info) cmd_panel_info ;;
    panel-port-add) cmd_panel_port_add "$@" ;;
    panel-port-confirm) cmd_panel_port_confirm ;;
    panel-port-revert) cmd_panel_port_revert ;;
    panel-revert-auto) cmd_panel_revert_auto ;;
    cf-dns-upsert) cmd_cf_dns_upsert "$@" ;;
    cf-token-set) cmd_cf_token_set ;;
    cf-token-clear) cmd_cf_token_clear ;;
    cert-issue) cmd_cert_issue "$@" ;;
    cert-info) cmd_cert_info "$@" ;;
    cert-maintain) cmd_cert_maintain ;;
    cert-status) cmd_cert_status ;;
    access-stats) cmd_access_stats "$@" ;;
    cert-remove) cmd_cert_remove "$@" ;;
    chown-site) cmd_chown_site "$@" ;;
    job-clear) rm -f "$JOBS/$1.result"; echo ok ;;
  esac
}

# Les modes internes ne sont acceptés que dans une unité systemd (INVOCATION_ID), donc lancés par systemd-run.
require_unit() { [ -n "${INVOCATION_ID:-}" ] || [ "${HP_ALLOW_DIRECT:-}" = "@ALLOW_DIRECT@" ] || die "mode interne : réservé à systemd-run"; }

main() {
  [ "$(id -u)" -eq 0 ] || die "doit être exécuté en root (via sudo)"
  case "${1:-}" in
    --run) shift; require_unit; validate "$@" || die "arguments invalides"; dispatch "$@" ;;
    --job) shift; require_unit; run_job "$@" ;;
    ""|-h|--help) echo "usage : farboundpanel-system <commande> [arguments]  (réservé au panel)"; exit 2 ;;
    *)
      is_internal_cmd "$1" && die "commande interne"
      validate "$@" || die "commande ou arguments non autorisés"
      if is_job_cmd "$1"; then start_job "$@"
      else exec systemd-run --quiet --collect --pipe --wait "$SELF" --run "$@"; fi ;;
  esac
}
main "$@"
