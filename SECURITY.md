# Politique de sécurité

Farbound Panel pilote un serveur (nginx, utilisateurs système, pare-feu, mail…). Une faille peut avoir de lourdes conséquences : merci de la signaler **en privé**.

## Signaler une vulnérabilité

Ne créez pas d'issue publique. Utilisez les « Security advisories » privées du dépôt (onglet *Security → Report a vulnerability*) ou écrivez à l'adresse indiquée dans le profil du mainteneur. Indiquez la version, les étapes de reproduction et l'impact. Un accusé de réception est envoyé sous 7 jours.

## Ce qui est considéré comme critique

- une élévation de privilèges vers `root` via les assistants (`farboundpanel-nginx-apply`, `farboundpanel-system`) ou `sudo` ;
- un contournement de l'authentification du panel, du CSRF, du cloisonnement entre comptes ;
- une exécution de commandes à partir d'une entrée du navigateur (hors fonctions volontairement ouvertes : console de site, tâches planifiées, qui exécutent des commandes **dans le dossier du site** avec l'utilisateur du panel) ;
- une fuite de secrets (jeton Cloudflare, mots de passe de bases, clés DKIM).

## Limites connues (voir docs/ARCHITECTURE.md)

- Les sites d'un même panel **ne sont pas isolés entre eux** : ils tournent sous le même utilisateur système. N'hébergez pas de clients qui ne se font pas confiance sur la même instance.
- Les builds PHP statiques ne publient pas de somme de contrôle : leur intégrité repose sur HTTPS.
