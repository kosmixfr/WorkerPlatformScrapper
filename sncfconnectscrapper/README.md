# Worker SNCF Connect pour PlatformScrapper

Worker **TypeScript** (Bun, [`@warm-scraper/container-sdk`](../.claude/skills/warm-worker/SKILL.md))
qui garde un Firefox furtif [Camoucat](https://www.npmjs.com/package/camoucat)
(ex-Camoufox) ouvert sur sncf-connect.com, affiché sur un écran virtuel (Xvfb),
et interroge l'API interne du site depuis cette page.

Empreinte du navigateur (`src/session.ts`) : Camoucat, un Firefox patché avec
une empreinte cohérente gérée par le paquet (OS Windows annoncé depuis Linux,
écran, polices, WebGL, sans surcharge CDP), fenêtre non bridée, langue `fr-FR`
et fuseau `Europe/Paris`. WebRTC est bloqué lorsqu'un proxy est utilisé ; le
géo-IP automatique du paquet est désactivé pour figer l'identité française sans
requête supplémentaire via le proxy.

L'extension uBlock Origin, jointe par défaut à Camoucat, est exclue : le temps de
charger ses filtres, elle retenait toutes les requêtes de la page à chaque
lancement (application prête en 6 s ou plus, contre 1 s environ sans elle). Les
traceurs du site se chargent donc comme dans un navigateur ordinaire.

L'extension Firefox [CapSolver](https://addons.mozilla.org/fr/firefox/addon/capsolver-captcha-solver/)
est téléchargée à la construction de l'image et chargée dans Camoucat. Au
lancement, sa clé API est renseignée depuis `CAPSOLVER_API_KEY` (stockage de
l'extension), sans l'écrire dans l'image.

Les challenges DataDome sont résolus **dans le navigateur lui-même**
(`src/datadome-browser.ts`), avec la même IP, la même empreinte et les mêmes
cookies : l'interstitial (device check) est laissé se valider seul, un slider
simple est tiré par une trajectoire de souris humaine jusqu'à sa cible, et un
puzzle est résolu par corrélation croisée normalisée masquée (NCC) calculée dans
les canvas du frame. Le cookie `datadome` est capté dans la réponse JSON de
DataDome ou dans le contexte, puis réinjecté sur `.sncf-connect.com` et la page
est rechargée. Si aucune iframe n'est affichée (réponse API 403), l'URL du
challenge extraite de l'objet `dd` est injectée dans la page.

La plateforme expose son proxy via une chaîne interne (`host:8081` + jeton) que
les serveurs CapSolver ne peuvent pas joindre : appeler l'API CapSolver avec ce
proxy échoue (`ERROR_PROXY_CONNECT_REFUSED`). L'API CapSolver
(`DatadomeSliderTask`) n'est donc utilisée qu'en repli, et uniquement si un
proxy public lui est fourni (`CAPSOLVER_PROXY`) ; il doit avoir la même IP de
sortie que le navigateur. Sinon, en cas d'échec du solveur navigateur, le
blocage est signalé avec le lien noVNC.

## Fonctions

| Fonction | Rôle |
| --- | --- |
| `search_trains` | Trains aller (et retour) : horaires, correspondances, prix par classe, tarifs, places restantes. |
| `price_calendar` | Prix le plus bas de chaque jour d'un mois. |
| `search_stations` | Villes et gares correspondant à un texte. |
| `open_desktop` | Lien noVNC (1 h) pour voir le navigateur. |
| `test_search` | Test planifiable : Paris → Lyon dans 21 jours. |

```json
{ "origin": "Paris", "destination": "Lyon", "date": "2027-01-16", "returnDate": "2027-01-19",
  "passengers": [{ "type": "adult", "card": "avantage_adulte" }, { "type": "young" }] }
```

- `origin` / `destination` : ville ou gare en toutes lettres. La réponse indique le
  lieu retenu ; en cas de doute, utiliser le libellé exact de `search_stations`.
  Les lieux trouvés sont gardés 24 h en mémoire, sans nouvelle requête.
- `time` / `returnTime` (`HH:MM`, heure de Paris) : départ au plus tôt.
- `maxResults` (1-60, défaut 15) par sens, `directOnly`, `useHostProxy`, `video`.
- `passengers` (1-9) : `young` (4-29 ans), `adult` (30-59 ans), `senior` (60 ans et plus) ;
  cartes `avantage_jeune`, `avantage_adulte`, `avantage_senior`, `liberte`.
- Les prix sont en euros, pour **tous les voyageurs** de la recherche. Une offre
  avec `requiresCard: true` suppose une carte que vous n'avez pas indiquée ;
  elle n'entre pas dans `price`.

### Liens

| Champ | Ouvre sur sncf-connect.com |
| --- | --- |
| `url` (réponse de `search_trains`) | La recherche, aller et retour compris. |
| `outbound[].url`, `inbound[].url` | Les résultats à l'heure du train. |
| `nearbyDays[].url`, `days[].url`, `cheapestUrl` | Les trains du jour. |
| `links` | Les pages d'information que le site propose pour ce trajet. |

Ces liens ne transportent ni les voyageurs, ni les cartes, ni `directOnly` : la
page s'ouvre pour **un adulte sans carte**, le prix affiché peut donc différer.
SNCF Connect ne propose pas de lien vers un billet ou un train précis.

`price_calendar` prend les mêmes voyageurs et `month` (`AAAA-MM`) à la place des
dates ; un mois coûte environ 5 requêtes, envoyées 3 à la fois au plus.

### Vidéo

Avec `"video": true` (désactivé par défaut), `search_trains` et `price_calendar`
filment la page du navigateur (WebM) pendant la recherche. L'enregistrement est
stocké dans le KV store (`videos/<uuid>.webm`) et `videoUrl` donne son lien
public, valable 1 h. Si l'enregistrement, le stockage KV ou la génération de
l'URL publique échoue, la recherche réussit quand même avec `videoUrl: null`.
Le rendu WebM utilise le ffmpeg fourni par Playwright (`install ffmpeg`), déjà
installé dans l'image ; hors image, l'installer avec
`bun node_modules/playwright-core/cli.js install ffmpeg`.

## Construction et lancement

```bash
docker build -t sncf-connect-worker:latest sncfconnectscrapper
```

Sur la plateforme : créer une instance avec cette image, régler `timeoutMs` sur
`60000`, puis la démarrer. Avec le build de la plateforme (`POST /v1/builds`),
passer `"context": "sncfconnectscrapper"`. Aucun compte SNCF n'est nécessaire.

Variables d'environnement d'exécution de l'instance :

- `CAPSOLVER_API_KEY` : clé API CapSolver (alias acceptés : `CAPSOLVER_KEY`,
  `CAPSOLVER_CLIENT_KEY`, `CAPSOLVER_APIKEY`). Sert à la fois à configurer
  l'extension Firefox et à résoudre les challenges DataDome.
- `CAPSOLVER_FF_VERSION` (facultative, défaut `155`) : version Firefox annoncée
  par Camoucat lorsque CapSolver est configuré, pour correspondre aux user-agents
  acceptés par son API DataDome.
- `CAPSOLVER_PROXY` (facultative, alias `CAPSOLVER_PROXY_URL`, `DATADOME_PROXY`,
  `SNCF_PROXY`) : URL d'un proxy **public** (ex. `http://user:pass@hote:port`)
  fourni à l'API CapSolver pour le repli `DatadomeSliderTask`. La chaîne de
  proxys interne de la plateforme n'est pas joignable depuis CapSolver. Pour que
  le cookie renvoyé soit accepté, ce proxy doit sortir par la même IP que le
  navigateur (proxy amont de la chaîne interne). Sans lui, seul le solveur
  navigateur est utilisé.
- `SNCF_CAPTCHA_BROWSER` (facultative) : `0` désactive le solveur DataDome dans
  le navigateur et force l'API CapSolver (qui exige alors `CAPSOLVER_PROXY` ou
  un proxy public d'instance).
- `SNCF_CAPTCHA_TIMEOUT_MS` (facultative, défaut `75000`) : délai maximal du
  solveur DataDome navigateur.
- `CAPSOLVER_ADDON_DIR` (facultative) : dossier de l'extension CapSolver extraite
  (défaut `addons/capsolver`, téléchargé dans l'image Docker).
- `SNCF_PROFILE_DIR` (facultative, défaut `/tmp/sncf-profile`) : profil Firefox
  persistant de Camoucat.

L'image précharge le navigateur Camoucat, sa base geoip et son modèle d'empreinte
dans `~/.cache/camoucat` ; `start.sh` refait ce préchargement au démarrage s'il
manque. Aucune clé de licence n'est nécessaire.

Essai sans la plateforme :

```bash
docker run --rm --shm-size=256m \
  -e CAPSOLVER_API_KEY="$CAPSOLVER_API_KEY" \
  sncf-connect-worker:latest \
  sh start.sh bun run src/smoke.ts Paris Lyon 2027-01-16   # ou 2027-01 pour un mois
```

Vérification des types : `bun install && bun run check`.

## Limites

- **Téléchargement Camoucat** : le navigateur (~200 Mo), la base geoip et le modèle
  d'empreinte sont récupérés depuis les releases GitHub de Camoucat (et mis en
  cache dans `~/.cache/camoucat`). L'image les précharge à la construction ; sans
  accès réseau au démarrage, le préchargement de `start.sh` échoue mais le premier
  appel peut réessayer si le réseau est disponible.
- **CAPTCHA et blocage** : SNCF Connect est protégé par DataDome. Lorsqu'un
  challenge ou un blocage DataDome est rencontré, le worker l'extrait (iframe,
  URL ou objet `dd`) puis le résout dans le navigateur (`src/datadome-browser.ts`) :
  validation de l'interstitial, glissement humain du slider, puzzle par NCC dans
  les canvas, injection d'une iframe si la réponse 403 n'en affiche pas. Il
  réinjecte ensuite le cookie `datadome` et recharge la page. En cas d'échec,
  le repli API CapSolver n'est tenté que si `CAPSOLVER_PROXY` (proxy public
  identique) est fourni ; l'appeler avec la chaîne de proxys interne de la
  plateforme échoue. Avec une IP bloquée (`t=bv` ou page « restricted »), sans
  clé, sans repli utilisable ou en cas d'échec, il ouvre le bureau noVNC,
  appelle le hook `solveCaptcha` (`src/captcha.ts`, à remplir pour envoyer une
  notification sur votre téléphone), puis renvoie une erreur avec le lien noVNC
  (ou `open_desktop`), en distinguant le cas où le challenge est affiché dans
  l'onglet de celui où l'appel API a été bloqué sans affichage dans la page. Des
  recherches espacées depuis une connexion résidentielle passent, mais plusieurs
  dizaines d'ouvertures de navigateur en quelques minutes ont fini par provoquer
  un refus (403). Évitez les redémarrages en boucle.
- **Extension CapSolver** : la version Firefox publiée sur AMO est installée et
  configurée avec la clé API. Elle ne traite pas elle-même les challenges
  DataDome (fonction absente de cette version de l'extension) : c'est le worker
  qui pilote le solveur navigateur ou, en repli avec proxy public, l'API
  CapSolver.
- **Page figée** : lors d'essais de réouvertures répétées, la page s'est parfois
  figée, cause non établie. Le worker abandonne alors l'appel (25 s au plus) et
  repart d'un navigateur neuf au suivant.
- **Vidéo** : l'enregistrement filme la page partagée (accueil SNCF Connect et
  éventuel CAPTCHA), pas une vue dédiée aux résultats puisque le worker interroge
  l'API interne depuis cette page.
- **API interne non documentée** : SNCF peut la changer sans préavis.
- **Calendrier** : il reprend le bandeau des 7 jours du site, qui ne donne pas
  toujours de prix (aucun sur Brest → Nice lors des essais) : `price` vaut alors `null`.
- Pas d'achat ni de connexion à un compte ; enfants de moins de 4 ans, animaux,
  vélos et abonnements régionaux ne sont pas pris en charge.
- Les conditions d'utilisation de SNCF Connect encadrent l'accès automatisé.
