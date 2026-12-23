# Worker Google Flights pour PlatformScrapper

Worker **Python** qui ouvre Google Flights dans un Chromium piloté par
[Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-python) (version
furtive de Playwright), affiché sur un écran virtuel (Xvfb), et analyse les
résultats avec Scrapling.

L'extension officielle **CapSolver** est chargée dans le navigateur pour résoudre
automatiquement les CAPTCHA lorsque la clé `CAPSOLVER_API_KEY` est fournie dans
l'environnement. Sans clé, ou si la résolution échoue, la page reste ouverte et
peut être résolue à la main via noVNC.

## Fonctions

| Fonction | Rôle |
| --- | --- |
| `search_flights` | Vols avec prix, compagnie, horaires, escales, durée et vidéo en option. |
| `price_calendar` | Prix le plus bas de chaque jour d'un mois, en données et en texte, avec vidéo en option. |
| `open_desktop` | Lien noVNC (1 h) pour voir le navigateur en direct. |
| `test_search` | Test planifiable : CDG → JFK dans 45 jours. |

```json
{ "origin": "CDG", "destination": "JFK", "departDate": "2027-02-10", "returnDate": "2027-02-17", "maxResults": 10 }
```

`returnDate` absente, vide (`""`) ou nulle : aller simple.
`origin` et `destination` sont des codes d'aéroport, pas de ville. En
aller-retour, la liste contient les vols aller et le prix est celui de
l'aller-retour.

### Calendrier des tarifs

```json
{ "origin": "CDG", "destination": "JFK", "month": "2027-01" }
```

`tripDays` (0-90) passe en aller-retour : retour ce nombre de jours après chaque
départ. Passagers, classe, filtres, `currency`, `video` et `useHostProxy`
s'utilisent comme pour `search_flights`.

La réponse contient `days` (`date`, `price`), `cheapestPrice`, `cheapestDates`,
une grille texte `calendar` et `videoUrl`. Dans la grille, `*` marque
le moins cher, `–` un jour sans vol et `?` un tarif non obtenu (ces dates sont
aussi listées dans `failedDates`, avec `warning`).

La fonction lit d'abord les prix dans le sélecteur de dates de Google, en une
page. Google les refuse le plus souvent à ce navigateur (et ils peuvent différer
de l'onglet « Cheapest » : 394 € contre 329 € lors d'un essai). Les dates sans
prix sont alors cherchées **une par jour** (6 à la fois, un nouvel essai en cas
d'erreur, plus aucune après 140 s). Chaque page est fermée dès que l'onglet
« Cheapest » affiche son prix. Un mois coûte jusqu'à 63 pages, ce qui augmente le
risque de CAPTCHA et d'erreurs « Oops » : lors d'un essai sans proxy ni CapSolver
après de nombreuses recherches, 10 jours sur 31 seulement ont été obtenus.

Essai sans la plateforme : `python -m worker.smoke CDG JFK 2027-01` (grille
affichée).

### Passagers et classe

`adults` (1-9), `children`, `infantsInSeat`, `infantsOnLap` (9 passagers max
au total, un adulte minimum par nourrisson sur les genoux), `cabin`
(`economy`, `premium_economy`, `business`, `first`).

### Filtres (appliqués aux deux trajets en aller-retour)

| Champ | Rôle |
| --- | --- |
| `maxStops` | Escales maximales par trajet : `0`, `1` ou `2`. |
| `airlines` / `excludeAirlines` | Compagnies à inclure/exclure (codes IATA ou `ONEWORLD`, `SKYTEAM`, `STAR_ALLIANCE`). |
| `connectingAirports` / `excludeConnectingAirports` | Aéroports d'escale autorisés/exclus (codes IATA). |
| `earliestDepartureHour` / `latestDepartureHour` | Fenêtre d'heure locale de départ (0-23). |
| `earliestArrivalHour` / `latestArrivalHour` | Fenêtre d'heure locale d'arrivée (0-23). |
| `maxDurationMinutes` | Durée totale maximale du trajet. |
| `minLayoverMinutes` / `maxLayoverMinutes` | Durée d'escale minimale/maximale. |
| `lessEmissionsOnly` | Uniquement les vols à émissions réduites. |
| `maxPrice` | Prix maximal affiché, dans la devise `currency`. |
| `carryOnBags` / `checkedBags` | Bagages cabine/soute à inclure dans les prix. |
| `hideSeparateAndSelfTransfer` | Masquer billets séparés et correspondances autogérées. |
| `excludeBasicEconomy` | Exclure les tarifs Basic Economy. |

Divers : `currency`, `maxResults`, `video`, `useHostProxy`.

### Vidéo

Avec `"video": true` (désactivé par défaut), la page de recherche est filmée par
le navigateur, l'enregistrement WebM est stocké dans le KV store
(`videos/<uuid>.webm`) et `videoUrl` donne son lien public, valable 1 h.
`price_calendar` filme le sélecteur de dates s'il donne les prix. Sinon il filme
l'une des recherches par jour : la première réussie parmi celles qu'il filme à
tour de rôle (en général le premier jour, pas forcément le moins cher).

## Construction et lancement

```bash
docker build -t google-flights-worker:latest googleflightscrapper
```

L'image contient Patchright + Chromium et l'extension CapSolver v1.17.2
(téléchargée depuis GitHub et vérifiée par empreinte SHA-256). Elle ne contient
**aucune clé API**.

Sur la plateforme : créer une instance avec cette image, régler `timeoutMs` sur
`180000` (la résolution d'un CAPTCHA peut prendre plusieurs dizaines de
secondes), ajouter les variables d'environnement dans l'onglet Configuration,
puis démarrer l'instance.

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `CAPSOLVER_API_KEY` | — | Clé API CapSolver. Absente : extension désactivée, CAPTCHA manuel via noVNC. |
| `CAPSOLVER_TIMEOUT_SECONDS` | `120` | Délai maximal laissé à CapSolver pour résoudre un CAPTCHA. |
| `GOOGLE_FLIGHTS_CONCURRENCY` | `6` | Pages chargées en même temps par `price_calendar`. |
| `CAPSOLVER_EXTENSION_PATH` | `/opt/capsolver-extension` | Dossier de l'extension Chrome décompressée. |
| `GOOGLE_FLIGHTS_PROFILE_DIR` | `/tmp/google-flights-profile` | Profil Chromium persistant (cookies, stockage de l'extension). |

La clé API n'est jamais écrite dans l'image, le code ou les logs : elle est lue
dans `os.environ` au démarrage du navigateur, puis injectée dans
`chrome.storage.local` de l'extension. Avec le build de la plateforme
(`POST /v1/builds`), passer `"context": "googleflightscrapper"`.

Essai d'une recherche sans la plateforme (Docker) :

```bash
docker run --rm --shm-size=256m -e CAPSOLVER_API_KEY="$CAPSOLVER_API_KEY" \
  google-flights-worker:latest sh start.sh python -m worker.smoke CDG JFK 2027-02-10
```

En local (hors Docker), installer les dépendances et Chromium Patchright, puis
indiquer un dossier d'extension CapSolver décompressé :

```bash
pip install -r requirements.txt
patchright install chromium
export CAPSOLVER_EXTENSION_PATH=/chemin/vers/capsolver-extension
export CAPSOLVER_API_KEY=...
python -m worker.smoke CDG JFK 2027-02-10
```

## Limites

- **Patchright** réduit les signaux d'automatisation détectables, sans garantir
  l'absence de CAPTCHA ni de blocage.
- **CapSolver** nécessite une clé valide et du crédit sur le compte CapSolver.
  L'extension résout les CAPTCHA reCAPTCHA/Turnstile pris en charge ; en cas
  d'échec ou de délai dépassé, `search_flights` renvoie un lien noVNC et la page
  reste ouverte pour une résolution manuelle. Le stockage et les appels à l'API
  CapSolver passent par le proxy de l'instance lorsqu'il est configuré.
- **Vidéo** : si l'enregistrement, le stockage KV ou la génération de l'URL
  publique échoue, la recherche réussit quand même avec `videoUrl: null`.
- **Fiabilité** : Google répond parfois « Oops, something went wrong » à ce
  navigateur. Le worker recharge une fois puis renvoie l'erreur.
- **Sans interface** (`headless`), Google Flights sert une page vide : d'où Xvfb.
- Peu de recherches rapprochées : une trentaine d'essais en une demi-heure a
  suffi pour déclencher un CAPTCHA.
- Les conditions d'utilisation de Google encadrent l'accès automatisé.
- L'analyse dépend des libellés anglais de la page ; un changement de Google peut
  la casser.
