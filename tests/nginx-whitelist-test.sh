#!/bin/bash
# Liste blanche de l'assistant root farboundpanel-nginx-apply : les règles de chemins (onglet « Chemins ») sont acceptées,
# toute tentative de glisser autre chose dans nginx est refusée. Programme awk extrait de install.sh. Usage : bash tests/nginx-whitelist-test.sh
set +e
cd "$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
sed -n '/^read -r -d .. PROG <<.AWK. || true$/,/^AWK$/p' install.sh | sed '1d;$d' > "$T/prog.awk"
pass=0; fail=0
check() { # nom attendu(0|1) fichier
  awk -v file=x.conf -v live=/etc/nginx/farboundpanel.live -v sites=/var/www/sites -v run=/run/farboundpanel -f "$T/prog.awk" "$3" >/dev/null 2>&1; got=$?
  if [ "$got" = "$2" ]; then pass=$((pass+1)); echo "PASS  $1"; else fail=$((fail+1)); echo "FAIL  $1 (code $got, attendu $2)"; fi
}
wrap() { printf 'server {\n  listen 80;\n  %s\n}\n' "$1" > "$T/c.conf"; echo "$T/c.conf"; }

cat > "$T/ok.conf" <<'EOF'
server {
  listen 80;
  location ^~ /app/ {
    return 404;
  }
  location = /app {
    return 403;
  }
  location ^~ /api/ {
    include fastcgi_params;
    fastcgi_param SCRIPT_FILENAME /var/www/sites/api.exemple.com/index.php;
    fastcgi_param SCRIPT_NAME /index.php;
    fastcgi_param HTTPS $farbound_https;
    fastcgi_read_timeout 600s;
    fastcgi_pass unix:/run/php/farboundpanel-8.3.sock;
  }
  location ^~ /auth/ {
    proxy_pass http://127.0.0.1:3010;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_read_timeout 300s;
  }
}
EOF
check "règles bloquer + transmettre (PHP, Node.js) acceptées" 0 "$T/ok.conf"
check "nom avec espace refusé" 1 "$(wrap 'location ^~ /a b/ { return 404; }')"
check "chemin hors racine des sites refusé" 1 "$(wrap 'fastcgi_param SCRIPT_FILENAME /var/www/sites/../../etc/x/index.php;')"
check "fichier système refusé" 1 "$(wrap 'fastcgi_param SCRIPT_FILENAME /etc/passwd;')"
check "proxy vers une adresse externe refusé" 1 "$(wrap 'proxy_pass http://example.com;')"
check "location regex libre refusée" 1 "$(wrap 'location ~ /x { return 404; }')"
check "alias refusé" 1 "$(wrap 'location ^~ /x/ { alias /etc/; }')"
check "réponse libre (return 200) refusée" 1 "$(wrap 'location ^~ /x/ { return 200 "pwn"; }')"
echo; echo "$pass réussis, $fail échoués"; [ "$fail" = 0 ]
