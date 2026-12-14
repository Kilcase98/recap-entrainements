# Récap hebdo d'entraînement

Web app (PWA) qui récapitule les heures et kilomètres d'entraînement par semaine, par mois et par sport, à partir d'un export CSV Garmin Connect ou Strava.

- Les données importées restent sur l'appareil (localStorage), rien n'est envoyé sur un serveur.
- Installable sur iPhone : Safari → Partager → « Sur l'écran d'accueil ». Fonctionne hors ligne.

`build/build.py` génère `index.html` + `sw.js` à partir de la page source.

## Synchro automatique Garmin (optionnelle)

`worker/worker.js` est un Cloudflare Worker (offre gratuite) qui récupère les activités via la clé API
personnelle Garmin toutes les 3 h et les stocke dans KV. Aucune donnée ni clé n'est dans ce dépôt :
la clé Garmin et le code secret sont des *secrets* Cloudflare. Bindings : KV `DATA`, secrets `GARMIN_KEY`,
`APP_TOKEN`, variable `ALLOW_ORIGIN`, Cron `0 */3 * * *`.
