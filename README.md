# Récap hebdo d'entraînement

Web app (PWA) qui récapitule les heures et kilomètres d'entraînement par semaine, par mois et par sport, à partir d'un export CSV Garmin Connect ou Strava.

- Les données importées restent sur l'appareil (localStorage), rien n'est envoyé sur un serveur.
- Installable sur iPhone : Safari → Partager → « Sur l'écran d'accueil ». Fonctionne hors ligne.

`build/build.py` génère `index.html` + `sw.js` à partir de la page source.
