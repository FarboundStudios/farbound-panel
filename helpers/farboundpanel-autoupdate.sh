#!/bin/bash
# Farbound Panel — mises à jour automatiques (exécuté en root par farboundpanel-autoupdate.timer, ou à la main : farboundpanel auto-update now).
#
#   run      met à jour Node.js du panel : dernière LTS (ou dernier correctif de la branche installée si elle est plus récente),
#            somme SHA-256 vérifiée, retour arrière automatique si le panel ne redémarre pas
#   check    affiche la version cible sans rien changer
#   os-on    active les mises à jour de sécurité du système (unattended-upgrades, sans redémarrage automatique)
#   os-off   les désactive
set -uo pipefail
NODE_DIR="@NODE_DIR@"
LOCAL_PORT="@LOCAL_PORT@"
SERVICE="farboundpanel"
LOG="/var/log/farboundpanel-autoupdate.log"
APT_CONF="/etc/apt/apt.conf.d/52farboundpanel-autoupdate"

log() { printf '%s %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG"; }

os_setup() { # $1 = 1 ou 0
  if [ "$1" = 1 ] && ! dpkg -s unattended-upgrades >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update -qq >>"$LOG" 2>&1 || true
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -qq unattended-upgrades >>"$LOG" 2>&1 || { log "installation de unattended-upgrades impossible"; return 1; }
  fi
  printf '// Géré par Farbound Panel (farboundpanel auto-update on|off)\nAPT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "%s";\nUnattended-Upgrade::Automatic-Reboot "false";\n' "$1" >"$APT_CONF"
  if [ "$1" = 1 ]; then log "correctifs de sécurité du système : activés (sans redémarrage automatique)"; else log "correctifs de sécurité du système : désactivés"; fi
}

index_line_filter() { # $1 = branche majeure ou « lts »
  awk -v m="$1" '
    match($0, /"version":"v[0-9]+\.[0-9]+\.[0-9]+"/) && !done {
      v = substr($0, RSTART + 12, RLENGTH - 13); split(v, a, ".")
      if ((m == "lts" && $0 ~ /"lts":"[A-Za-z]/) || (m != "lts" && a[1] == m)) { print v; done = 1 }
    }'
}

target_version() {
  local cur="$1" index lts
  index="$(curl -fsSL --max-time 30 https://nodejs.org/dist/index.json)" || return 1
  lts="$(printf '%s\n' "$index" | index_line_filter lts)"
  [[ "$lts" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  if [ "${lts%%.*}" -ge "${cur%%.*}" ]; then echo "$lts"; else printf '%s\n' "$index" | index_line_filter "${cur%%.*}"; fi
}

node_update() { # $1 = run | check
  [ -x "$NODE_DIR/bin/node" ] || { log "Node.js introuvable dans $NODE_DIR"; return 1; }
  local cur target arch tmp name base
  cur="$("$NODE_DIR/bin/node" -v | sed 's/^v//')"
  target="$(target_version "$cur")" || { log "nodejs.org injoignable : rien à faire"; return 1; }
  [[ "$target" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { log "version cible illisible"; return 1; }
  if [ "$cur" = "$target" ] || [ "$(printf '%s\n%s\n' "$cur" "$target" | sort -V | tail -n 1)" != "$target" ]; then
    log "Node.js v$cur : à jour (cible v$target)"; return 0
  fi
  log "Node.js v$cur → v$target disponible"
  [ "$1" = check ] && return 0

  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) log "architecture non prise en charge"; return 1 ;; esac
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' RETURN
  name="node-v${target}-linux-${arch}.tar.xz"; base="https://nodejs.org/dist/v${target}"
  curl -fsSL --max-time 600 -o "$tmp/$name" "$base/$name" && curl -fsSL --max-time 30 -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt" || { log "téléchargement impossible"; return 1; }
  ( cd "$tmp" && grep " ${name}\$" SHASUMS256.txt | sha256sum -c - >/dev/null 2>&1 ) || { log "somme SHA-256 invalide : téléchargement rejeté"; return 1; }
  rm -rf "$NODE_DIR.new" "$NODE_DIR.old"; mkdir -p "$NODE_DIR.new"
  tar -xJf "$tmp/$name" -C "$NODE_DIR.new" --strip-components=1 || { log "extraction impossible"; rm -rf "$NODE_DIR.new"; return 1; }
  [ "$("$NODE_DIR.new/bin/node" -v 2>/dev/null)" = "v$target" ] || { log "binaire téléchargé inutilisable"; rm -rf "$NODE_DIR.new"; return 1; }

  mv "$NODE_DIR" "$NODE_DIR.old" && mv "$NODE_DIR.new" "$NODE_DIR"
  systemctl restart "$SERVICE"
  local i ok=0
  for i in $(seq 1 30); do
    sleep 2
    if systemctl is-active --quiet "$SERVICE" && curl -fs --max-time 5 -o /dev/null "http://127.0.0.1:${LOCAL_PORT}/api/edition"; then ok=1; break; fi
  done
  if [ "$ok" = 1 ]; then
    rm -rf "$NODE_DIR.old"; log "✔ Node.js v$target en service, panel redémarré (les sites à démarrage automatique redémarrent)"
  else
    log "✘ le panel ne répond pas avec v$target : retour à v$cur"
    systemctl stop "$SERVICE"; rm -rf "$NODE_DIR"; mv "$NODE_DIR.old" "$NODE_DIR"; systemctl start "$SERVICE"
    return 1
  fi
}

case "${1:-run}" in
  run)    node_update run ;;
  check)  node_update check ;;
  os-on)  os_setup 1 ;;
  os-off) os_setup 0 ;;
  *) echo "usage : $0 run|check|os-on|os-off" >&2; exit 2 ;;
esac
