#!/bin/bash
# Tests unitaires des fonctions de install.sh (sourcé, sans rien exécuter sur le système).
set +e
cd "$(cd "$(dirname "$0")/.." && pwd)"
source ./install.sh
set +e +u
trap - ERR
pass=0; fail=0
t() { if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "PASS  $1"; else fail=$((fail+1)); echo "FAIL  $1  (obtenu: '$2', attendu: '$3')"; fi; }
fails() { ( "$@" ) >/dev/null 2>&1; [ $? -ne 0 ] && echo refuse || echo accepte; }

echo "--- validation des options"
t "domaine valide" "$(valid_domain panel.exemple.com && echo y)" "y"
t "domaine invalide (injection)" "$(valid_domain 'a.com; rm -rf /' && echo y || echo n)" "n"
t "email invalide" "$(valid_email 'pas un mail' && echo y || echo n)" "n"
t "mail par défaut (sous-domaine)" "$(default_mail_host panel.exemple.com)" "mail.exemple.com"
t "mail par défaut (apex)" "$(default_mail_host exemple.com)" "mail.exemple.com"
t "option sans valeur : message clair et refus" "$(fails bash -c 'source ./install.sh; parse_args --domain')" "refuse"
t "option sans valeur (email)" "$(fails bash -c 'source ./install.sh; parse_args --email')" "refuse"
t "option inconnue refusée" "$(fails parse_args --pas-une-option)" "refuse"
t "port 443 réservé (déjà pris par le vhost du domaine)" "$(fails bash -c 'source ./install.sh; PANEL_PORT=443; validate_args')" "refuse"
t "port 80 refusé" "$(fails bash -c 'source ./install.sh; PANEL_PORT=80; validate_args')" "refuse"
t "--with-mail sans hôte ni domaine refusé" "$(fails bash -c 'source ./install.sh; WITH_MAIL=1; validate_args')" "refuse"
t "--no-nginx + --domain refusé" "$(fails bash -c 'source ./install.sh; NO_NGINX=1; DOMAIN=a.exemple.com; validate_args')" "refuse"
t "valeur mémorisée corrompue (WITH_MAIL=oui) neutralisée" "$(bash -c 'source ./install.sh; WITH_MAIL=oui; validate_args; echo $WITH_MAIL')" "0"

echo "--- options mémorisées (relance / mise à jour)"
D="$(mktemp -d)"
printf 'version=0.1.0\ncfg_domain=panel.exemple.com\ncfg_email=moi@exemple.com\ncfg_panel_port=9443\ncfg_with_mail=1\ncfg_mail_host=mail.exemple.com\ncfg_ftp_le=0\ndernière exécution : x\n' > "$D/install.conf"
r="$(bash -c "source ./install.sh; SAVED_FILE='$D/install.conf'; load_saved_config; parse_args --yes; echo \"\$DOMAIN|\$EMAIL|\$PANEL_PORT|\$WITH_MAIL|\$MAIL_HOST|\$HAVE_SAVED\"")"
t "relance sans option : tout est repris" "$r" "panel.exemple.com|moi@exemple.com|9443|1|mail.exemple.com|1"
r="$(bash -c "source ./install.sh; SAVED_FILE='$D/install.conf'; load_saved_config; parse_args --domain Autre.Exemple.org; echo \"\$DOMAIN|\$EMAIL\"")"
t "une option de la ligne de commande l'emporte" "$r" "autre.exemple.org|moi@exemple.com"
r="$(bash -c "source ./install.sh; SAVED_FILE='$D/install.conf'; load_saved_config; parse_args --no-mail; echo \"\$WITH_MAIL|\$MAIL_HOST\"")"
t "--no-mail désactive le mail mémorisé" "$r" "0|"
r="$(bash -c "source ./install.sh; SAVED_FILE='$D/absent.conf'; load_saved_config; echo \"\$HAVE_SAVED|\$DOMAIN\"")"
t "pas de fichier : valeurs par défaut" "$r" "0|"

echo "--- utilitaires"
cd "$D"
printf 'original\n' > fichier.conf
backup_once "$D/fichier.conf"; printf 'modifié\n' > fichier.conf; backup_once "$D/fichier.conf"; backup_once "$D/fichier.conf"
t "backup_once : sauvegarde unique, jamais écrasée, sans erreur à la relance" "$(cat "$D/fichier.conf.farboundpanel.bak")|$?" "original|0"
backup_once "$D/inexistant.conf"; t "backup_once : fichier absent sans erreur" "$?" "0"
printf 'contenu\n' | install_stdin 0640 "$(id -un)" "$(id -gn)" "$D/sortie.txt"
t "install_stdin écrit le contenu" "$(cat "$D/sortie.txt")" "contenu"
: | install_stdin 0644 "$(id -un)" "$(id -gn)" "$D/vide.txt"; t "install_stdin : fichier vide" "$(wc -c < "$D/vide.txt" | tr -d ' ')" "0"
cd - >/dev/null
t "cmd_paths : chemin d'une commande existante" "$([ -n "$(cmd_paths bash)" ] && echo y)" "y"
t "cmd_paths : commande absente → vide" "$(cmd_paths commande-inexistante-xyz)" ""

echo "--- sudoers"
s="$(render_sudoers /usr/local/sbin/farboundpanel-nginx-apply 1 '/usr/sbin/postfix' '/usr/bin/doveadm' '/usr/bin/systemctl /bin/systemctl')"; echo "$s" | sed 's/^/      /'
t "sudoers : l'assistant sans aucun argument (\"\")" "$(echo "$s" | grep -c 'farboundpanel-nginx-apply ""$')" "1"
t "sudoers : PLUS de « nginx -s reload » direct (escalade évitée)" "$(echo "$s" | grep -c 'nginx -s reload')" "0"
t "sudoers : plus de nginx -t direct" "$(echo "$s" | grep -cE 'NOPASSWD: [^ ]*nginx -t')" "0"
t "sudoers : reload opendkim pour chaque chemin de systemctl" "$(echo "$s" | grep -c 'systemctl reload opendkim')" "2"
t "sudoers : jamais de commande ALL" "$(echo "$s" | grep -cE 'NOPASSWD: ALL')" "0"
t "sudoers sans mail : commentaire + 1 règle" "$(render_sudoers /x/apply 0 | grep -c .)" "2"
t "sudoers : pas de requiretty (inconnu de sudo-rs, Ubuntu 25.10+)" "$(render_sudoers /x/apply 1 /a /b /c | grep -c requiretty)" "0"

echo "--- IPv6"
HAS_IPV6=1; v="$(render_vhost_acme a.exemple.com)"
t "IPv6 présent : 2 lignes listen" "$(echo "$v" | grep -c 'listen')" "2"
HAS_IPV6=0; v="$(render_vhost_acme a.exemple.com)"
t "IPv6 absent : plus de listen [::]" "$(echo "$v" | grep -c '\[::\]')" "0"
t "IPv6 absent : l'IPv4 reste" "$(echo "$v" | grep -c 'listen 80;')" "1"
v="$(render_vhost_selfsigned 8443 /c /k)"; t "IPv6 absent : vhost auto-signé sans [::]" "$(echo "$v" | grep -c '\[::\]')" "0"
HAS_IPV6=1; v="$(render_vhost_https a.exemple.com /c /k)"; t "IPv6 présent : 443 ssl double écoute" "$(echo "$v" | grep -cE 'listen (\[::\]:)?443 ssl;')" "2"
HAS_IPV6=0; t "env : NGINX_IPV6=0 transmis au panel" "$(render_env | grep -c '^NGINX_IPV6=0$')" "1"
HAS_IPV6=1

echo "--- hook certbot et FTP"
FTP_LE=0; h="$(render_hook)"
t "hook par défaut : AUCUNE copie de clé privée" "$(echo "$h" | grep -c 'privkey')" "0"
t "hook par défaut : recharge nginx/postfix/dovecot + SIGHUP" "$(echo "$h" | grep -cE '^systemctl ')" "3"
FTP_LE=1; h="$(render_hook)"
t "hook --ftp-le-cert : copie la clé (option explicite)" "$(echo "$h" | grep -c 'privkey.pem')" "1"
sh -n <(echo "$h"); t "hook : syntaxe sh valide" "$?" "0"
FTP_LE=0

echo "--- service et environnement"
u="$(render_unit)"
t "unité : pas de NoNewPrivileges" "$(echo "$u" | grep -c '^NoNewPrivileges')" "0"
t "unité : dossier live en écriture pour l'assistant (sandbox hérité par sudo)" "$(echo "$u" | grep -c 'farboundpanel.live')" "1"
e="$(render_env)"
t "env : assistant + dossier live + sudo" "$(echo "$e" | grep -cE '^(NGINX_SUDO=1|NGINX_APPLY_BIN=/usr/local/sbin/farboundpanel-nginx-apply|NGINX_LIVE_DIR=/etc/nginx/farboundpanel.live)$')" "3"
t "env : HOST=127.0.0.1" "$(echo "$e" | grep -c '^HOST=127.0.0.1$')" "1"
t "env : pas de mot de passe sans ADMIN_PASSWORD" "$(ADMIN_PASSWORD=''; render_env | grep -c ADMIN_PASSWORD)" "0"

t "unité : PATH avec le Node du panel en premier (sites)" "$(render_unit | grep -c "^Environment=PATH=/opt/farboundpanel/node/bin:")" "1"
echo "--- assistant nginx : valeurs injectées"
w="$(NGINX_BIN=/usr/sbin/nginx render_nginx_apply)"
t "assistant : chemins injectés (staging, live, sites, run, nginx)" "$(echo "$w" | grep -cE '^(STAGE="/etc/nginx/farboundpanel.d"|LIVE="/etc/nginx/farboundpanel.live"|SITES="/srv/farboundpanel/sites"|RUN="/run/farboundpanel"|NGINX="/usr/sbin/nginx")$')" "5"
t "assistant : aucun marqueur @…@ restant" "$(echo "$w" | grep -c '@[A-Z]*@')" "0"
echo "$w" > /tmp/hp-w.sh; bash -n /tmp/hp-w.sh; t "assistant : syntaxe bash valide" "$?" "0"

echo "--- commande farboundpanel"
render_cli > /tmp/hp-cli.sh; bash -n /tmp/hp-cli.sh; t "CLI : syntaxe valide" "$?" "0"
t "CLI : update relance l'installeur sans --update (options mémorisées reprises)" "$(grep -c 'install.sh" --yes' /tmp/hp-cli.sh)" "1"

echo "--- Node : détection de la LTS sous pipefail"
v="$(latest_lts_version)"; t "LTS détectée (format x.y.z, >= 22)" "$([[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] && [ "${v%%.*}" -ge 22 ] && echo y)" "y"

echo; echo "résultat: $pass ok, $fail échec(s)"
