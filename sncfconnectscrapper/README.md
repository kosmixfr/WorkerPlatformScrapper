# Worker SNCF Connect pour PlatformScrapper

Worker **TypeScript** (Bun, [`@warm-scraper/container-sdk`](../.claude/skills/warm-worker/SKILL.md))
qui garde un Chromium furtif [CloakBrowser](https://www.npmjs.com/package/cloakbrowser)
ouvert sur sncf-connect.com, affiché sur un écran virtuel (Xvfb), et interroge
l'API interne du site depuis cette page.

Empreinte du navigateur (`src/session.ts`) : CloakBrowser, un Chromium patché au
niveau binaire (empreinte cohérente, annonce Windows par défaut sous Linux sans
surcharge CDP), fenêtre non bridée, fuseau et langue réglés par drapeaux binaires
(`Europe/Paris`, `fr-FR`) plutôt que par émulation Playwright.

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

## Construction et lancement

```bash
docker build -t sncf-connect-worker:latest sncfconnectscrapper
```

Sur la plateforme : créer une instance avec cette image, régler `timeoutMs` sur
`60000`, puis la démarrer. Avec le build de la plateforme (`POST /v1/builds`),
passer `"context": "sncfconnectscrapper"`. Aucun compte SNCF n'est nécessaire.

Variables d'environnement d'exécution de l'instance :

- `CLOAKBROWSER_LICENSE_KEY` (obligatoire) : clé de licence CloakBrowser, gratuite
  sur <https://cloakbrowser.dev/free> ou via `npx cloakbrowser login`. Le paquet
  télécharge son binaire (~200 Mo) au premier lancement et le met en cache dans
  `~/.cloakbrowser` ; `start.sh` le précharge au démarrage quand la clé est
  présente. La clé gratuite autorise une seule session simultanée (un worker
  n'ouvre qu'un navigateur à la fois).
- `CAPSOLVER_API_KEY` (facultative) : pour laisser CapSolver résoudre les CAPTCHA
  DataDome.

Ces clés sont lues au moment où elles servent, jamais intégrées à l'image.

Essai sans la plateforme :

```bash
docker run --rm --shm-size=256m \
  -e CLOAKBROWSER_LICENSE_KEY="$CLOAKBROWSER_LICENSE_KEY" \
  -e CAPSOLVER_API_KEY="$CAPSOLVER_API_KEY" \
  sncf-connect-worker:latest \
  sh start.sh bun run src/smoke.ts Paris Lyon 2027-01-16   # ou 2027-01 pour un mois
```

Vérification des types : `bun install && bun run check`.

## Limites

- **Licence CloakBrowser** : sans `CLOAKBROWSER_LICENSE_KEY`, le navigateur refuse
  de démarrer. Valider la clé et télécharger le binaire exigent de joindre
  `cloakbrowser.dev` ; le binaire est ensuite mis en cache localement.
- **CAPTCHA et blocage** : SNCF Connect est protégé par DataDome. Lorsqu'un
  challenge apparaît, le worker appelle l'API CapSolver (`DatadomeSliderTask`)
  avec l'URL du challenge, le user-agent du navigateur et son proxy, puis
  réinjecte le cookie `datadome` et recharge la page. CapSolver exige un proxy
  (`useHostProxy` activé et proxy d'instance disponible) ; sans clé ou sans proxy,
  le worker retombe sur une résolution à la main (lien noVNC dans l'erreur, ou
  `open_desktop`). Un proxy de centre de données ou une IP bloquée (`t=bv` dans
  l'URL du challenge) ne peut pas être résolu : changez de proxy. Des recherches
  espacées depuis une connexion résidentielle passent, mais plusieurs dizaines
  d'ouvertures de navigateur en quelques minutes ont fini par provoquer un refus
  (403). Évitez les redémarrages en boucle.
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
