# Contribuer

1. Forkez le dépôt, créez une branche (`git checkout -b ma-fonction`).
2. Installez et lancez le projet en local : voir [docs/DEVELOPPEMENT.md](docs/DEVELOPPEMENT.md).
3. Avant de proposer vos changements :
   ```bash
   npx tsc --noEmit -p server && npx tsc --noEmit -p web
   bash tests/installer-unit-test.sh && bash tests/system-test.sh && npm run build && node tests/cron-test.mjs && node tests/features-test.mjs
   ```
4. Un changement qui touche un assistant root (`install.sh` → `farboundpanel-nginx-apply`, `helpers/farboundpanel-system.sh`) doit s'accompagner d'un test dans `tests/` : ce sont les parties les plus sensibles du projet.
5. Fins de ligne **LF** pour tous les `.sh` (le dépôt les impose via `.gitattributes`).
6. Ouvrez une Pull Request qui explique le problème résolu et comment vous l'avez testé.
