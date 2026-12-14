#!/usr/bin/env bash
# Farbound Panel — désinstallation.
#   sudo bash uninstall.sh               retire le service, la configuration nginx/sudo et le code ; GARDE les données
#   sudo bash uninstall.sh --purge-data  supprime aussi les données (base, sites, clés) après confirmation
# Les paquets installés (nginx, certbot, postfix, dovecot, opendkim) ne sont pas désinstallés.
set -Eeuo pipefail

INSTALL_DIR=/opt/farboundpanel
DATA_DIR=/var/lib/farboundpanel
SITES_DIR=/srv/farboundpanel
CONF_DIR=/etc/farboundpanel
NGINX_HP_DIR=/etc/nginx/farboundpanel.d
NGINX_LIVE_DIR=/etc/nginx/farboundpanel.live
NGINX_APPLY_BIN=/usr/local/sbin/farboundpanel-nginx-apply
MAIL_DIR=/etc/farboundpanel-mail
SVC_USER=farboundpanel

PURGE=0
[ "${1:-}" != "--purge-data" ] || PURGE=1
[ "$(id -u)" -eq 0 ] || { echo "Lancez ce script en root (sudo)." >&2; exit 1; }

echo "Farbound Panel — désinstallation"
if [ "$PURGE" = 1 ]; then
  echo
  echo "ATTENTION : ceci supprime DÉFINITIVEMENT la base du panel, les fichiers des sites ($SITES_DIR),"
  echo "les clés de chiffrement et les fichiers de configuration mail. Sauvegardez d'abord $DATA_DIR."
  read -r -p "Tapez SUPPRIMER pour confirmer : " ans </dev/tty
  [ "$ans" = "SUPPRIMER" ] || { echo "Annulé."; exit 1; }
fi

systemctl disable --now farboundpanel 2>/dev/null || true
rm -f /etc/systemd/system/farboundpanel.service
systemctl disable --now farboundpanel-autoupdate.timer 2>/dev/null || true
rm -f /etc/systemd/system/farboundpanel-autoupdate.service /etc/systemd/system/farboundpanel-autoupdate.timer /usr/local/lib/farboundpanel/autoupdate.sh
systemctl daemon-reload
rm -f /etc/sudoers.d/farboundpanel /etc/sudoers.d/farboundpanel-system /usr/local/bin/farboundpanel "$NGINX_APPLY_BIN" /usr/local/sbin/farboundpanel-system
rm -f /etc/nginx/conf.d/00-farboundpanel.conf /etc/nginx/conf.d/farboundpanel-panel.conf
rm -rf "$INSTALL_DIR"
if command -v nginx >/dev/null 2>&1; then
  if nginx -t >/dev/null 2>&1; then systemctl reload nginx 2>/dev/null || true; else echo "⚠ nginx -t échoue : vérifiez /etc/nginx (des sites du panel y sont peut-être encore référencés)."; fi
fi
echo "✔ service, accès nginx, sudoers et code supprimés"

if [ "$PURGE" = 1 ]; then
  rm -rf "$DATA_DIR" "$SITES_DIR" "$CONF_DIR" "$NGINX_HP_DIR" "$NGINX_LIVE_DIR" "$MAIL_DIR"
  userdel "$SVC_USER" 2>/dev/null || true
  echo "✔ données, sites et configuration supprimés"
  echo "  Certificats Let's Encrypt : certbot delete --cert-name <domaine> si vous n'en avez plus besoin."
else
  echo "Données conservées : $DATA_DIR, $SITES_DIR, $CONF_DIR, $NGINX_HP_DIR, $NGINX_LIVE_DIR (relancez install.sh pour réinstaller)."
  echo "Pour tout effacer : sudo bash uninstall.sh --purge-data"
fi
