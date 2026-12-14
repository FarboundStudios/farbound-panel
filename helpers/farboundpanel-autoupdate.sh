#!/bin/bash
# Farbound Panel — mises à jour automatiques (exécuté en root par farboundpanel-autoupdate.timer, ou à la main : farboundpanel auto-update now).
#
#   run      met à jour le panel depuis les releases GitHub (si edition.json donne un dépôt), puis Node.js
#   panel    met à jour le panel seulement
#            Node.js :  dernière LTS (ou dernier correctif de la branche installée si elle est plus récente),
#            somme SHA-256 vérifiée, retour arrière automatique si le panel ne redémarre pas
#   check    affiche la version cible sans rien changer
#   os-on    active les mises à jour de sécurité du système (unattended-upgrades, sans redémarrage automatique)
#   os-off   les désactive
set -uo pipefail
NODE_DIR="@NODE_DIR@"
APP_DIR="@APP_DIR@"
DATA_DIR="@DATA_DIR@"
STATE="/var/lib/farboundpanel-update"
LOCAL_PORT="@LOCAL_PORT@"
SERVICE="farboundpanel"
LOG="/var/log/farboundpanel-autoupdate.log"
APT_CONF="/etc/apt/apt.conf.d/52farboundpanel-autoupdate"

TMPS=()
trap '[ ${#TMPS[@]} -eq 0 ] || rm -rf "${TMPS[@]}"' EXIT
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
  tmp="$(mktemp -d)"; TMPS+=("$tmp")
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

# ---------------------------------------------------------------- mise à jour du panel --
# Seulement si edition.json donne un dépôt GitHub. La dernière release publiée est téléchargée, sa somme SHA-256 vérifiée,
# puis son install.sh est lancé. Si le panel ne répond pas ensuite, l'application et la base précédentes sont remises en place
# et cette version n'est plus retentée (une version suivante le sera).
json_field() { "$NODE_DIR/bin/node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(String(JSON.parse(s)[process.argv[1]]||""))}catch{}})' "$1"; }
app_field() { [ -f "$APP_DIR/$1" ] && json_field "$2" <"$APP_DIR/$1"; }
panel_answers() { # $1 = version attendue
  local i
  for i in $(seq 1 30); do
    sleep 2
    if systemctl is-active --quiet "$SERVICE" && [ "$(curl -fs --max-time 5 "http://127.0.0.1:${LOCAL_PORT}/api/edition" | json_field version)" = "$1" ]; then return 0; fi
  done
  return 1
}

panel_update() { # $1 = run | check
  local repo cur ver api base asset tmp dir keep f
  repo="$(app_field edition.json repo)"
  [ -n "$repo" ] || return 0
  [[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { log "dépôt illisible dans edition.json"; return 1; }
  cur="$(app_field package.json version)"
  api="${HP_UPDATE_API:-https://api.github.com/repos/$repo/releases/latest}"
  ver="$(curl -fsSL --max-time 30 -H 'Accept: application/vnd.github+json' "$api" | json_field tag_name)"
  ver="${ver#v}"
  [ -n "$ver" ] || { log "panel : aucune release lisible sur $repo"; return 0; }
  [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { log "panel : version « $ver » ignorée (format attendu : x.y.z)"; return 0; }
  if [ "$cur" = "$ver" ] || [ "$(printf '%s\n%s\n' "$cur" "$ver" | sort -V | tail -n 1)" != "$ver" ]; then
    log "panel $cur : à jour (dernière release $ver)"; return 0
  fi
  log "panel $cur → $ver disponible"
  [ "$1" = check ] && return 0
  if [ "$(cat "$STATE/failed" 2>/dev/null)" = "$ver" ]; then log "panel : la version $ver a déjà échoué ici, en attente d'une version suivante"; return 0; fi

  base="${HP_UPDATE_BASE:-https://github.com/$repo/releases/download/v$ver}"; asset="farbound-panel.tar.gz"
  tmp="$(mktemp -d)" || return 1; TMPS+=("$tmp")
  curl -fsSL --max-time 600 -o "$tmp/$asset" "$base/$asset" && curl -fsSL --max-time 60 -o "$tmp/$asset.sha256" "$base/$asset.sha256" || { log "panel : téléchargement impossible"; return 1; }
  ( cd "$tmp" && sha256sum -c "$asset.sha256" >/dev/null 2>&1 ) || { log "panel : somme SHA-256 invalide, téléchargement rejeté"; return 1; }
  mkdir "$tmp/src" && tar -xzf "$tmp/$asset" -C "$tmp/src" || { log "panel : extraction impossible"; return 1; }
  dir="$(find "$tmp/src" -maxdepth 2 -name install.sh -printf '%h\n' | head -n 1)"
  [ -n "$dir" ] && [ "$(json_field version <"$dir/package.json")" = "$ver" ] || { log "panel : archive inattendue (install.sh absent ou version différente du tag)"; return 1; }

  # Copie de secours de l'application et des données du panel.
  keep="$STATE/rollback"; rm -rf "$keep"; mkdir -p "$keep/data"; chmod 700 "$STATE" "$keep"
  cp -a "$APP_DIR" "$keep/app" || { log "panel : copie de secours impossible, mise à jour annulée"; return 1; }
  systemctl stop "$SERVICE"
  for f in "$DATA_DIR"/panel.db* "$DATA_DIR/secret.key"; do [ ! -f "$f" ] || cp -p "$f" "$keep/data/"; done
  systemctl start "$SERVICE"

  if bash "$dir/install.sh" --yes </dev/null >>"$LOG" 2>&1 && panel_answers "$ver"; then
    rm -rf "$keep" "$STATE/failed"; log "✔ panel mis à jour en $ver"
    return 0
  fi
  log "✘ panel : échec de la mise à jour en $ver, retour à $cur"
  echo "$ver" >"$STATE/failed"
  systemctl stop "$SERVICE"
  rm -rf "$APP_DIR"; cp -a "$keep/app" "$APP_DIR"
  rm -f "$DATA_DIR"/panel.db-wal "$DATA_DIR"/panel.db-shm
  cp -p "$keep"/data/* "$DATA_DIR/" 2>/dev/null
  systemctl reset-failed "$SERVICE" 2>/dev/null; systemctl start "$SERVICE"
  if panel_answers "$cur"; then log "panel $cur de nouveau en service"; else log "✘ le panel ne répond pas : voir journalctl -u $SERVICE (copie dans $keep)"; fi
  return 1
}

# Une seule mise à jour à la fois.
lock() { exec 9>/run/farboundpanel-autoupdate.lock; flock -n 9 || { log "une mise à jour est déjà en cours"; exit 0; }; }

# Tout sur une ligne avec « exit » : la mise à jour du panel réécrit ce fichier pendant son exécution.
main() {
  case "${1:-run}" in
    run)    lock; local rc=0; panel_update run || rc=1; node_update run || rc=1; return $rc ;;
    panel)  lock; panel_update run ;;
    check)  panel_update check; node_update check ;;
    os-on)  os_setup 1 ;;
    os-off) os_setup 0 ;;
    *) echo "usage : $0 run|panel|check|os-on|os-off" >&2; return 2 ;;
  esac
}
main "$@"; exit $?
