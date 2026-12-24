# Worker Google Flights pour PlatformScrapper

Worker **TypeScript** (Bun, [`@warm-scraper/container-sdk`](../.claude/skills/warm-worker/SKILL.md))
qui garde un Firefox furtif [Camoucat](https://www.npmjs.com/package/camoucat)
(identique à [`sncfconnectscrapper`](../sncfconnectscrapper/README.md)) ouvert
sur Google Flights, affiché sur un écran virtuel (Xvfb).

## Architecture (rapide, fiable, complet)

- **Même navigateur furtif que `sncfconnectscrapper`** : Camoucat (Firefox patché
  avec empreinte Windows cohérente, sans surcharge CDP), `exclude_addons: ["UBO"]`
  pour éviter les blocages au démarrage, WebRTC coupé lorsqu'un proxy est utilisé,
  profil persistant pour conserver consentement et cookies.
- **Recherches ultra-rapides par SSR in-page** : `search_flights`, `get_return_flights`
  et `search_airports` exécutent des appels `fetch()` directement depuis la page
  chaude (cookies et empreinte TLS du navigateur), sans rechargement complet ni
  analyse fragile du DOM : ~50 ms pour l'auto-complétion d'aéroports (cachée 24 h),
  ~0,7 à 1,5 s pour une recherche de vols complète.
- **Analyse structurée des données JSON Google** (`ds:1`, `GetShoppingResults`,
  `GetBookingResults`, `GetCalendarPicker`, `H028ib`) : segments individuels,
  numéros de vol, appareils, espace aux jambes, escales détaillées, émissions CO2,
  fourchette et historique de prix, compagnies disponibles, vols retour assortis
  et options de réservation compagnies/agences.
- **Calendrier hybride fiable** : tente d'abord `GetCalendarPicker` (1 requête)
  en aller simple, puis bascule automatiquement en mode `live` (SSR parallèle,
  4 requêtes simultanées, ~7–9 s le mois) si Google refuse le sélecteur ou en
  aller-retour (`tripDays`).
- **Extension Firefox CapSolver (AMO)** : téléchargée dans l'image Docker et
  configurée au démarrage depuis `CAPSOLVER_API_KEY` (jamais écrite dans l'image
  ni les logs). En cas de CAPTCHA non résolu, la page reste ouverte, le hook
  `solveCaptcha` (`src/captcha.ts`) est appelé et un lien noVNC est renvoyé.

## Fonctions

| Fonction | Rôle |
| --- | --- |
| `search_flights` | Recherche complète de vols (aéroports IATA, codes métro ou noms de villes, tous filtres, tri, segments, escales, CO2, analyse tarifaire, jetons retour/réservation, vidéo en option). |
| `get_return_flights` | Vols retour assortis à un vol aller via `returnSearchToken`, avec prix aller-retour exacts et `bookingToken`. |
| `get_booking_options` | Options de réservation d'un vol (`bookingToken`) : tarifs compagnies (Basic/Main/Flex…) et agences en ligne, bagages, remboursement, modification, siège et liens directs. |
| `price_calendar` | Prix le plus bas de chaque jour d'un mois (aller simple ou aller-retour `tripDays`), liens directs, grille texte et repli SSR automatique. |
| `search_airports` | Auto-complétion d'aéroports, villes et régions (codes IATA + identifiants Freebase `/m/...`, anglais et français). |
| `open_desktop` | Lien noVNC (1 h) pour voir le navigateur en direct et résoudre un CAPTCHA à la main. |
| `test_search` | Test planifiable (`exposeTest`) : `CDG → JFK` dans 45 jours avec vérification des prix et segments. |

### Recherche de vols (`search_flights`)

```json
{
  "origin": "Paris",
  "destination": "New York",
  "departDate": "2027-02-10",
  "returnDate": "2027-02-17",
  "maxStops": 1,
  "sortBy": "price",
  "maxResults": 15
}
```

- `origin` / `destination` : code IATA d'aéroport (`CDG`, `JFK`), code métro (`PAR`, `NYC`),
  identifiant Freebase (`/m/05qtj`) ou nom de ville en français/anglais (`Paris`, `New York`, `Lisbonne`, `Tokyo`).
- `returnDate` absente, vide (`""`) ou nulle : aller simple.
- `sortBy` : `best` (ordre Google, défaut), `price`, `departure`, `arrival`, `duration`, `emissions`.
- En aller simple, chaque vol renvoie un `bookingToken` (à passer à `get_booking_options`).
  En aller-retour, chaque vol aller renvoie un `returnSearchToken` (à passer à `get_return_flights`,
  dont les vols retour portent chacun un `bookingToken`).

### Passagers, classe et filtres

- **Passagers** : `adults` (1–9), `children` (0–8), `infantsInSeat` (0–8), `infantsOnLap` (0–8 ;
  9 passagers max au total, un adulte minimum par nourrisson sur les genoux).
- **Classe** : `cabin` (`economy`, `premium_economy`, `business`, `first`).
- **Filtres** (appliqués aux deux trajets en aller-retour) :
  - `maxStops` (`0`, `1` ou `2`)
  - `airlines` / `excludeAirlines` (codes IATA ou `ONEWORLD`, `SKYTEAM`, `STAR_ALLIANCE`)
  - `connectingAirports` / `excludeConnectingAirports` (codes IATA)
  - `earliestDepartureHour` / `latestDepartureHour` (0–23)
  - `earliestArrivalHour` / `latestArrivalHour` (0–23)
  - `maxDurationMinutes`, `minLayoverMinutes`, `maxLayoverMinutes`
  - `lessEmissionsOnly`, `maxPrice`, `carryOnBags`, `checkedBags`
  - `hideSeparateAndSelfTransfer`, `excludeBasicEconomy`
- **Divers** : `currency` (défaut `EUR`), `maxResults` (1–100, défaut `15`), `video` (défaut `false`), `useHostProxy` (défaut `true`).

### Calendrier des tarifs (`price_calendar`)

```json
{ "origin": "CDG", "destination": "JFK", "month": "2027-03", "tripDays": 7 }
```

- `tripDays` (0–90) passe en aller-retour (retour ce nombre de jours après chaque départ).
- `source` :
  - `auto` (défaut) : utilise `GetCalendarPicker` en aller simple avec repli automatique en `live` si Google refuse ; utilise directement `live` en aller-retour.
  - `picker` : sélecteur de dates Google uniquement (1 seule requête).
  - `live` : prix réels jour par jour via SSR parallèle (4 requêtes simultanées).
- Chaque entrée de `days` fournit `{ date, returnDate, price, url }`, accompagnée de `cheapestPrice`, `cheapestDates`, `cheapestUrl`, `failedDates`, `sourceUsed` et de la grille texte `calendar` (`*` marque le moins cher).

### Vidéo

Avec `"video": true` (désactivé par défaut), le navigateur ouvre la page réelle,
filme en WebM (via le `ffmpeg` Playwright préinstallé dans l'image), stocke la vidéo
dans le KV store (`videos/<uuid>.webm`) et renvoie `videoUrl` (lien public valable 1 h).
En cas d'erreur KV ou d'enregistrement, la recherche aboutit tout de même avec `videoUrl: null`.

## Construction et lancement

```bash
docker build -t google-flights-worker:latest googleflightscrapper
```

Sur la plateforme : créer une instance avec cette image, régler `timeoutMs` sur
`120000` (ou `180000` avec résolution CAPTCHA), ajouter les variables
d'environnement dans l'onglet Configuration, puis démarrer l'instance.
Avec le build de la plateforme (`POST /v1/builds`), passer `"context": "googleflightscrapper"`.

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `CAPSOLVER_API_KEY` | — | Clé API CapSolver (alias : `CAPSOLVER_KEY`, `CAPSOLVER_CLIENT_KEY`, `CAPSOLVER_APIKEY`). Absente : CAPTCHA manuel via noVNC. |
| `CAPSOLVER_TIMEOUT_SECONDS` | `120` | Délai maximal laissé à CapSolver pour résoudre un CAPTCHA `/sorry`. |
| `CAPSOLVER_ADDON_DIR` | `/app/addons/capsolver` | Dossier de l'extension Firefox CapSolver décompressée. |
| `GOOGLE_FLIGHTS_PROFILE_DIR` | `/tmp/google-flights-profile` | Profil Firefox Camoucat persistant. |
| `GOOGLE_FLIGHTS_HEADLESS` | `0` | Mettre à `1` pour un test local sans écran (non recommandé en conteneur : Xvfb est utilisé). |

### Essais locaux (sans la plateforme)

```bash
cd googleflightscrapper
bun install
bun run check

# Recherche aller simple / aller-retour
bun run smoke CDG JFK 2027-02-10
bun run smoke Paris "New York" 2027-02-10 2027-02-17

# Auto-complétion d'aéroports
bun run smoke --airports Tokyo

# Calendrier des tarifs (aller simple / aller-retour 7 jours)
bun run smoke CDG JFK 2027-03
bun run smoke CDG JFK 2027-03 7
```

Essai Docker sans la plateforme :

```bash
docker run --rm --shm-size=256m -e CAPSOLVER_API_KEY="$CAPSOLVER_API_KEY" \
  google-flights-worker:latest sh start.sh bun run src/smoke.ts CDG JFK 2027-02-10
```

## Limites

- **CAPTCHA Google (`/sorry`)** : des rafales répétées depuis une même IP peuvent
  déclencher un reCAPTCHA. L'extension CapSolver tente de le résoudre
  automatiquement ; sans clé ou en cas d'échec, la page reste ouverte pour une
  résolution manuelle via noVNC (`src/captcha.ts` peut notifier votre téléphone).
- **Options de réservation (`get_booking_options`)** : Google refuse parfois
  `GetBookingResults` sur certains tarifs low-cost ou billets séparés ; le worker
  réessaie une fois avant de renvoyer un message clair (et `bookingUrl` reste
  toujours utilisable directement dans un navigateur).
- **Structures internes non documentées** : Google peut modifier le schéma de
  `ds:1` ou des RPC sans préavis.
- Les conditions d'utilisation de Google encadrent l'accès automatisé.
