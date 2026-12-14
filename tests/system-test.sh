#!/bin/bash
# Test de l'assistant farboundpanel-system avec des commandes factices (aucun changement réel, ni root).
# Usage : bash tests/system-test.sh [chemin du script] [dossier de travail]  — nécessite bash, GNU coreutils et python3 non requis.
set -u
HERE="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${1:-$HERE/helpers/farboundpanel-system.sh}"; W="${2:-$(mktemp -d)}"
rm -rf "$W"; mkdir -p "$W/bin" "$W/etc/ssh/sshd_config.d" "$W/etc/systemd/system" "$W/jobs" "$W/state" "$W/calls"
pass=0; fail=0
ok() { pass=$((pass+1)); echo "  ok  $1"; }
ko() { fail=$((fail+1)); echo "  KO  $1"; }
check() { if eval "$2"; then ok "$1"; else ko "$1 [$2]"; fi; }

# --- commandes factices : elles journalisent leurs appels
stub() { printf '#!/bin/bash\necho "%s $*" >> "%s/calls/log"\n%s\n' "$1" "$W" "${2:-exit 0}" > "$W/bin/$1"; chmod +x "$W/bin/$1"; }
stub id 'if [ "${1:-}" = "-u" ]; then echo 0; else exec /usr/bin/id "$@"; fi'
stub ufw 'case "$1" in status) if [ -f "'$W'/ufw-on" ]; then echo "Status: active"; [ "${2:-}" != numbered ] && [ "${2:-}" != verbose ] && { echo "22/tcp                     ALLOW       Anywhere"; }; echo "Default: deny (incoming), allow (outgoing), disabled (routed)"; [ "${2:-}" = numbered ] && { echo "[ 1] 22/tcp                     ALLOW IN    Anywhere"; echo "[ 2] 80/tcp                     ALLOW IN    Anywhere"; }; else echo "Status: inactive"; fi ;; allow) echo "$*" >> "'$W'/ufw-rules" ;; --force) [ "$2" = enable ] && touch "'$W'/ufw-on"; [ "$2" = disable ] && rm -f "'$W'/ufw-on" ;; esac; exit 0'
stub systemctl 'case "$1" in is-active) [ -f "'$W'/socket" ]; exit $?;; show) echo "[::]:22 (Stream)"; echo "0.0.0.0:22 (Stream)";; esac; exit 0'
stub systemd-run 'case " $* " in *" --on-active="*) exit 0;; esac; out=""; args=("$@"); while [ ${#args[@]} -gt 0 ]; do case "${args[0]}" in --quiet|--collect|--pipe|--wait|--unit=*) args=("${args[@]:1}");; -p) case "${args[1]}" in StandardOutput=append:*) out="${args[1]#StandardOutput=append:}";; esac; args=("${args[@]:2}");; *) break;; esac; done; if [ -n "$out" ]; then INVOCATION_ID=1 "${args[@]}" >>"$out" 2>&1; exit 0; fi; INVOCATION_ID=1 exec "${args[@]}"'
stub ss 'p="${@: -1}"; p="${p#*:}"; [ -f "'$W'/noliston" ] && exit 0; if [ "$p" = 22 ] || grep -qs "^Port $p$" "'$W'/etc/ssh/sshd_config.d/10-farboundpanel-port.conf"; then echo "LISTEN 0 128 0.0.0.0:$p"; elif grep -qsE "listen (.::.:)?$p ssl" "'$W'/etc/nginx/conf.d/farboundpanel-panel.conf"; then echo "LISTEN 0 511 0.0.0.0:$p"; fi; exit 0'
stub flock
stub sshd 'echo "port 22"'
stub apt-get 'exit 0'
stub apt-cache 'echo "x:"; echo "  Candidate: 1.0"'
stub dpkg-query 'echo "ii php8.3-fpm"; echo "ii php8.3-cli"'
stub curl 'exit 0'
stub nginx
stub debconf-set-selections
stub openssl 'echo 0123456789abcdef0123456789abcdef'
printf "#Port 22
Include /etc/ssh/sshd_config.d/*.conf
" > "$W/etc/ssh/sshd_config"
export PATH="$W/bin:$PATH"

H="$W/farboundpanel-system"
sed -e "s#@PATH@#$PATH#g" -e "s#@ETC@#$W/etc#g" -e "s#@JOBS@#$W/jobs#g" -e "s#@STATE@#$W/state#g" -e "s#@SVC_USER@#$(/usr/bin/id -un)#g" \
    -e "s#@BUILD_DIR@#$W/build#g" -e "s#@SITES_DIR@#$W/sites#g" -e "s#@TLS_DIR@#$W/tls#g" -e "s#@MAIL_DIR@#$W/mail#g" -e "s#@VMAIL_BASE@#$W/vmail#g" -e "s#@ALLOW_DIRECT@#test#g" "$SRC" > "$H"
chmod +x "$H"
bash -n "$H" || { echo "syntaxe KO"; exit 1; }
export HP_ALLOW_DIRECT=test

run() { "$H" "$@" >"$W/out" 2>"$W/err"; echo $? >"$W/rc"; }
rc() { cat "$W/rc"; }

echo "== validation : refus"
for bad in "ufw-allow 22/tcp;id" "ufw-allow 70000/tcp" "ufw-allow 22" "ufw-allow 22/tcp 1.2.3.999" "ufw-allow 22/tcp --evil" "ufw-delete \$(id)/tcp" "install foo" "install mail notahost" "install mail" "install mariadb extra" "php-install 8.3x" "php-install ../etc" "php-ext 8.3 add evil" "php-ext 8.3 purge gd" "ssh-port-add 0" "ssh-port-add 99999" "ssh-port-add 22x" "ssh-revert-auto" "ufw-revert-auto" "rm -rf /" "ufw-enable 22/tcp bad" "job-clear ../x"; do
  run $bad; check "refusé : $bad" '[ "$(rc)" != 0 ]'
done
run; check "sans argument → usage" '[ "$(rc)" = 2 ]'
check "aucun appel dangereux journalisé" '! grep -qE "^(apt-get|ufw|systemctl) " "$W/calls/log" 2>/dev/null || ! grep -q "evil" "$W/calls/log"'

echo "== validation : acceptation"
run ufw-allow 8080/tcp; check "ufw-allow 8080/tcp" '[ "$(rc)" = 0 ]'
run ufw-allow 40000:40100/udp 10.0.0.0/8; check "plage + CIDR" '[ "$(rc)" = 0 ] && grep -q "from 10.0.0.0/8 to any port 40000:40100 proto udp" "$W/ufw-rules"'
run ufw-allow 22/tcp 2001:db8::/32; check "CIDR IPv6" '[ "$(rc)" = 0 ]'

echo "== ufw : activation avec protection SSH"
: > "$W/calls/log"
run ufw-enable 80/tcp 443/tcp
check "ufw-enable ok" '[ "$(rc)" = 0 ]'
check "SSH (22) autorisé avant activation" 'grep -q "^allow 22/tcp" "$W/ufw-rules"'
check "attente de confirmation enregistrée" '[ -f "$W/state/ufw-pending" ]'
run ufw-delete 22/tcp; check "suppression de la règle SSH refusée" '[ "$(rc)" != 0 ] && grep -q "protégée" "$W/err"'
run ufw-delete 80/tcp; check "suppression d'une autre règle ok" '[ "$(rc)" = 0 ]'
run ufw-confirm; check "confirmation" '[ "$(rc)" = 0 ] && [ ! -f "$W/state/ufw-pending" ]'
run ufw-enable 80/tcp; check "déjà actif → refus" '[ "$(rc)" != 0 ]'

echo "== SSH : changement de port"
run ssh-port-add 22; check "même port refusé" '[ "$(rc)" != 0 ]'
run ssh-port-add 80; check "port réservé refusé" '[ "$(rc)" != 0 ]'
run ssh-port-add 500; check "port < 1024 refusé" '[ "$(rc)" != 0 ]'
touch "$W/noliston"; run ssh-port-add 2222
check "port 2222 : l'assistant n'atteste pas l'écoute (ss factice) → restauré" '[ "$(rc)" != 0 ] && [ ! -f "$W/etc/ssh/sshd_config.d/10-farboundpanel-port.conf" ] && [ ! -f "$W/state/ssh-pending" ]'
rm -f "$W/noliston"
run ssh-port-add 2222
check "port 2222 ajouté" '[ "$(rc)" = 0 ] && [ -f "$W/state/ssh-pending" ]'
check "drop-in sshd contient 22 ET 2222" 'grep -q "^Port 22$" "$W/etc/ssh/sshd_config.d/10-farboundpanel-port.conf" && grep -q "^Port 2222$" "$W/etc/ssh/sshd_config.d/10-farboundpanel-port.conf"'
check "règle ufw ouverte pour 2222" 'grep -q "allow 2222/tcp" "$W/ufw-rules"'
run ssh-port-add 3333; check "second changement refusé tant que non confirmé" '[ "$(rc)" != 0 ]'
run pending; check "pending décrit le changement" 'grep -q "new=2222" "$W/out"'
run ssh-port-revert; check "annulation" '[ "$(rc)" = 0 ] && [ ! -f "$W/etc/ssh/sshd_config.d/10-farboundpanel-port.conf" ] && [ ! -f "$W/state/ssh-pending" ]'
run ssh-port-add 2222; run ssh-port-confirm
check "confirmation → uniquement 2222" '[ "$(rc)" = 0 ] && grep -q "^Port 2222$" "$W/etc/ssh/sshd_config.d/10-farboundpanel-port.conf" && ! grep -q "^Port 22$" "$W/etc/ssh/sshd_config.d/10-farboundpanel-port.conf"'
run ssh-port-confirm; check "rien en attente → refus" '[ "$(rc)" != 0 ]'

echo "== PHP / installations (tâches de fond)"
: > "$W/calls/log"
run php-install 8.3
check "php-install lance une tâche" 'grep -q "\"job\"" "$W/out"'
ID="$(sed -n 's/.*"job":"\([0-9a-f]*\)".*/\1/p' "$W/out")"
check "statut de la tâche écrit" '[ -f "$W/jobs/$ID.status" ]'
check "journal de la tâche non vide ou statut final" 'cat "$W/jobs/$ID.status" | grep -qE "^(done|failed:[0-9]+)$"'
run php-ext 8.3 add redis; check "php-ext add redis → tâche" 'grep -q "\"job\"" "$W/out"'
run install mail mail.exemple.com; check "install mail → tâche" 'grep -q "\"job\"" "$W/out"'
run install postgresql; check "install postgresql → tâche" 'grep -q "\"job\"" "$W/out"'
check "apt-get appelé avec les options sûres" 'grep -q "^apt-get .*install -y --no-install-recommends" "$W/calls/log"'
run job-clear 0123456789abcdef0123456789abcdef; check "job-clear" '[ "$(rc)" = 0 ]'

echo "== port du panel (HTTPS auto-signé, deux temps)"
mkdir -p "$W/etc/nginx/conf.d" "$W/etc/farboundpanel"
printf 'server {\n  listen 8443 ssl;\n  listen [::]:8443 ssl;\n  server_name _;\n}\n' > "$W/etc/nginx/conf.d/farboundpanel-panel.conf"
printf 'cfg_domain=\ncfg_panel_port=8443\n' > "$W/etc/farboundpanel/install.conf"
run panel-info; check "panel-info : mode et port" 'grep -q "mode=selfsigned" "$W/out" && grep -q "ports=8443" "$W/out"'
for bad in 80 443 22 500 3000 8443 70000 abc; do run panel-port-add $bad; check "port du panel refusé : $bad" '[ "$(rc)" != 0 ]'; done
run panel-port-add 38443; check "ajout du port 38443" '[ "$(rc)" = 0 ] && grep -q "listen 38443 ssl;" "$W/etc/nginx/conf.d/farboundpanel-panel.conf" && grep -q "listen \[::\]:38443 ssl;" "$W/etc/nginx/conf.d/farboundpanel-panel.conf" && grep -q "listen 8443 ssl;" "$W/etc/nginx/conf.d/farboundpanel-panel.conf"'
check "attente de confirmation enregistrée" '[ -f "$W/state/panel-pending" ]'
run panel-port-add 39000; check "second changement refusé tant que non confirmé" '[ "$(rc)" != 0 ]'
run pending; check "pending décrit le changement" 'grep -q "\[panel-pending\]" "$W/out" && grep -q "new=38443" "$W/out"'
run panel-port-revert; check "annulation : retour à 8443 seul" '[ "$(rc)" = 0 ] && ! grep -q 38443 "$W/etc/nginx/conf.d/farboundpanel-panel.conf" && grep -q "listen 8443 ssl;" "$W/etc/nginx/conf.d/farboundpanel-panel.conf" && [ ! -f "$W/state/panel-pending" ]'
run panel-port-add 38443; run panel-port-confirm
check "confirmation : uniquement 38443 + réglage mémorisé" '[ "$(rc)" = 0 ] && ! grep -q "8443 ssl" <(grep -v 38443 "$W/etc/nginx/conf.d/farboundpanel-panel.conf") && grep -q "cfg_panel_port=38443" "$W/etc/farboundpanel/install.conf"'
printf 'server {\n  listen 443 ssl;\n  server_name panel.exemple.com;\n}\n' > "$W/etc/nginx/conf.d/farboundpanel-panel.conf"
run panel-port-add 41000; check "mode domaine : port personnalisé refusé" '[ "$(rc)" != 0 ] && grep -q "domaine" "$W/err"'

echo "== modes internes réservés à systemd"
env -u HP_ALLOW_DIRECT -u INVOCATION_ID "$H" --run ufw-status >/dev/null 2>"$W/err"; check "--run hors systemd refusé" '[ $? != 0 ] || grep -q "réservé" "$W/err"'
env -u HP_ALLOW_DIRECT -u INVOCATION_ID "$H" --job 0123456789abcdef0123456789abcdef ufw-status >/dev/null 2>"$W/err"; check "--job hors systemd refusé" 'grep -q "réservé" "$W/err"'

echo; echo "résultat : $pass ok, $fail ko"; [ "$fail" = 0 ]
