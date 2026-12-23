---
name: warm-worker
description: Créer, construire, déployer et tester un worker (conteneur de scraping « chaud ») pour la plateforme Warm Scraper avec le paquet npm @warm-scraper/container-sdk. À utiliser dès que l'utilisateur demande un worker, un scraper, une fonction ou un outil MCP hébergé sur la plateforme.
---

# Créer un worker Warm Scraper

Plateforme : `https://scrapper.kosmix.fr` · SDK : `@warm-scraper/container-sdk@0.1.0` (npm)

Un worker est un conteneur qui reste allumé. Il ouvre un flux gRPC vers l'hôte,
annonce ses fonctions (contrats Zod → JSON Schema) et les exécute à la demande.
Il n'expose aucun port. Chaque fonction devient une route
`POST /api/{userId}/{instanceId}/{fonction}` et un outil MCP.

## Déroulé

1. Préciser le besoin : nom du worker, fonctions, entrées, sorties, site visé, besoin d'un navigateur ou d'un proxy.
2. Écrire le projet dans un dossier à part (jamais dans le dépôt de la plateforme).
3. Vérifier les types.
4. Construire l'image.
5. Créer et démarrer l'instance.
6. Appeler chaque fonction et lire les logs. Le travail n'est fini qu'après un appel réussi.

Règles de conduite :

- Ne demandez jamais le mot de passe du compte. Utilisez un jeton de session fourni par l'utilisateur (étape 5).
- N'écrivez aucun jeton, clé ou mot de passe dans le code, l'image ou les logs.
- Ne supprimez ni ne modifiez une instance existante sans accord explicite.
- Demandez l'accord de l'utilisateur avant de créer une clé API.
- Respectez les conditions d'utilisation du site visé.

## 1. Projet

```text
mon-worker/
  package.json
  tsconfig.json
  Dockerfile
  .dockerignore
  src/index.ts
```

`package.json` :

```json
{
  "name": "mon-worker",
  "type": "module",
  "scripts": { "start": "bun run src/index.ts", "check": "bunx tsc --noEmit" },
  "dependencies": { "@warm-scraper/container-sdk": "^0.1.0" },
  "devDependencies": { "@types/bun": "latest", "typescript": "^5.8.3" }
}
```

`tsconfig.json` :

```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "types": ["bun"],
    "strict": true,
    "skipLibCheck": true,
    "noEmit": true
  },
  "include": ["src"]
}
```

`.dockerignore` :

```text
node_modules
.env
.git
```

## 2. Code

`src/index.ts`, point de départ complet :

```ts
import { WarmContainer, z } from "@warm-scraper/container-sdk";

const worker = new WarmContainer({
  workerId: process.env.WORKER_ID ?? "mon-worker",
  grpcAddress: process.env.PLATFORM_GRPC_ADDRESS ?? "127.0.0.1:50051",
  workerKey: process.env.PLATFORM_WORKER_KEY ?? "",
});

worker.expose({
  name: "page_title",
  description: "Renvoie le titre d'une page web.",
  input: z.object({
    url: z.string().url().describe("Adresse de la page."),
  }),
  output: z.object({
    status: z.number().int().describe("Statut HTTP de la page."),
    title: z.string().describe("Contenu de la balise <title>, vide si absente."),
  }),
  async handler({ url }) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const html = await response.text();
    return {
      status: response.status,
      title: /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "",
    };
  },
});

await worker.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await worker.stop();
    process.exit(0);
  });
}
```

### Règles obligatoires

| Règle | Détail |
| --- | --- |
| `expose()` avant `start()` | Sinon : `Functions must be exposed before start()`. |
| 1 à 100 fonctions | Tests compris. |
| Nom de fonction | `^[A-Za-z][A-Za-z0-9_]{0,79}$`, unique. |
| `description` | 1 à 500 caractères ; elle documente l'outil MCP. |
| `.describe()` sur chaque champ | Sert au MCP et au formulaire du dashboard. |
| `z` importé du SDK | N'ajoutez pas une autre copie de `zod`. |
| Schémas convertibles en JSON Schema | Pas de `z.date()`, `z.bigint()`, `z.map()`, `z.set()`, `z.transform()` dans `input`/`output`. Dates en chaîne ISO. |
| Sortie conforme à `output` | Sinon l'appel échoue. |
| `WORKER_ID` et `PLATFORM_WORKER_KEY` | Lus dans l'environnement, injectés par l'hôte. |
| Erreurs | Levez une `Error` au message clair : il est renvoyé à l'appelant. |

Les champs avec `.default()` sont facultatifs pour l'appelant. Un champ nommé
`password`, `token`, `apiKey`, `secret`… est masqué dans les journaux ; pour un
autre champ sensible, ajoutez `.meta({ secret: true })`.

### Capacités de l'hôte

`handler(input, platform)` reçoit :

| Appel | Rôle |
| --- | --- |
| `platform.proxy.get()` → `{ url, token }` | Proxy assigné à l'instance, via la Proxy Chain. `url` vaut `null` sans proxy. |
| `platform.dataset.push(nom, objet)` | Ajoute une ligne à un dataset (nom : `[A-Za-z0-9_-]{1,80}`). |
| `platform.auth.get({ audience })` | JWT de 5 minutes signé par l'hôte. |
| `platform.desktop.list()` / `start(display?)` / `open({ display? })` | Écrans Xvfb du conteneur, vus par noVNC (`x11vnc` requis dans l'image). |
| `platform.kv` (ou `worker.kv`) | Stockage clé/valeur de la session en cours. |

Stockage clé/valeur :

```ts
await platform.kv.setValue("resultats/dernier.json", { ok: true });
const valeur = await platform.kv.getValue("resultats/dernier.json"); // undefined si absent
await platform.kv.exists("resultats/dernier.json");
await platform.kv.deleteValue("resultats/dernier.json");
const { items, nextCursor } = await platform.kv.listKeys({ prefix: "resultats/", limit: 100 });
const { url } = await platform.kv.getPublicUrl("capture.png", { expiresIn: 3600 });

// Store nommé : conservé entre les redémarrages, créé s'il n'existe pas.
const cache = await platform.kv.openNamedStore("cache");
await cache.setValue("cle", "valeur");

// Gros fichiers, sans tout charger en mémoire.
await platform.kv.setValueStream("video.mp4", source, { contentType: "video/mp4" });
const { stream } = await platform.kv.getValueStream("video.mp4");
```

Les clés sont en ASCII imprimable, 1024 caractères au plus. Les `Buffer` acceptent
`{ contentType }` en troisième argument.

### Fonctions de test

`worker.exposeTest({ … })` (même forme que `expose`) déclare un test lancé à la
main ou planifié depuis le dashboard. Il n'a pas de route publique. Un test
planifié reçoit `{}` : donnez une valeur par défaut à chaque champ d'entrée.

### Worker avec navigateur

Le navigateur se lance une seule fois, hors du handler. Créez un contexte par
appel et fermez-le dans `finally`. Ajoutez `"playwright"` aux dépendances.

```ts
import { chromium } from "playwright";
import { WarmContainer, z } from "@warm-scraper/container-sdk";

const browser = await chromium.launch({ args: ["--disable-dev-shm-usage"] });

const worker = new WarmContainer({
  workerId: process.env.WORKER_ID ?? "mon-worker",
  grpcAddress: process.env.PLATFORM_GRPC_ADDRESS ?? "127.0.0.1:50051",
  workerKey: process.env.PLATFORM_WORKER_KEY ?? "",
});

worker.expose({
  name: "capture",
  description: "Ouvre une page et enregistre une capture d'écran.",
  input: z.object({ url: z.string().url().describe("Page à ouvrir.") }),
  output: z.object({
    title: z.string().describe("Titre de la page."),
    imageUrl: z.string().describe("Lien vers la capture, valable 1 h."),
  }),
  async handler({ url }, platform) {
    const proxy = await platform.proxy.get();
    const context = await browser.newContext(
      proxy.url ? { proxy: { server: proxy.url, username: proxy.token ?? "", password: "" } } : {},
    );
    try {
      const page = await context.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded" });
      const key = `captures/${crypto.randomUUID()}.png`;
      await platform.kv.setValue(key, await page.screenshot({ type: "png" }), { contentType: "image/png" });
      const { url: imageUrl } = await platform.kv.getPublicUrl(key, { expiresIn: 3600 });
      return { title: await page.title(), imageUrl };
    } finally {
      await context.close();
    }
  },
});

await worker.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await worker.stop();
    await browser.close();
    process.exit(0);
  });
}
```

## 3. Vérifier

```bash
bun install
bun run check
```

## 4. Image

`Dockerfile` :

```dockerfile
FROM oven/bun:1.3.14
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install
# Worker avec navigateur seulement :
# RUN bunx playwright install --with-deps chromium
COPY . .
CMD ["bun", "run", "src/index.ts"]
```

N'utilisez pas Bun 1.3.12 (le flux gRPC échoue). N'ajoutez ni `EXPOSE` ni secret.

Choisissez une des deux méthodes :

- **Docker local** (vous êtes sur la machine de l'hôte) : `docker build -t mon-worker:latest .`
- **Build par la plateforme** (hôte distant) : poussez le projet dans un dépôt Git, avec l'accord de l'utilisateur, puis :

```bash
curl -sS -X POST https://scrapper.kosmix.fr/v1/builds \
  -H "Authorization: Bearer $WARM_SESSION_TOKEN" -H "Content-Type: application/json" \
  -d '{"repoUrl":"https://github.com/proprietaire/mon-worker","image":"mon-worker:latest"}'
# Options : "ref", "context", "dockerfile", "target".

curl -sS https://scrapper.kosmix.fr/v1/builds/BUILD_ID -H "Authorization: Bearer $WARM_SESSION_TOKEN"
curl -sS "https://scrapper.kosmix.fr/v1/builds/BUILD_ID/log?offset=0" -H "Authorization: Bearer $WARM_SESSION_TOKEN"
```

Attendez le statut `ok` (les autres : `queued`, `running`, `error`, `cancelled`).

## 5. Déployer

Demandez à l'utilisateur un jeton de session et attendez-le dans la variable
`WARM_SESSION_TOKEN`. Pour l'obtenir : se connecter au dashboard, ouvrir la
console du navigateur et exécuter `localStorage.getItem("warm-scraper-session")`.
Le jeton (`wsp_session_…`) vaut 7 jours. Sans jeton, donnez à l'utilisateur les
étapes à suivre dans le dashboard : **Instances → Nouvelle instance → Démarrer**.

```bash
# Créer l'instance : noter instance.id (ins_…)
curl -sS -X POST https://scrapper.kosmix.fr/v1/instances \
  -H "Authorization: Bearer $WARM_SESSION_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Mon worker","image":"mon-worker:latest"}'

# Variables d'environnement (facultatif ; remplace toute la liste, appliqué au démarrage)
curl -sS -X POST https://scrapper.kosmix.fr/v1/instances/INSTANCE_ID/config \
  -H "Authorization: Bearer $WARM_SESSION_TOKEN" -H "Content-Type: application/json" \
  -d '{"env":{"SITE_URL":"https://example.com"}}'

# Délai par appel, de 1000 à 600000 ms (défaut 30000)
curl -sS -X POST https://scrapper.kosmix.fr/v1/instances/INSTANCE_ID/settings \
  -H "Authorization: Bearer $WARM_SESSION_TOKEN" -H "Content-Type: application/json" \
  -d '{"timeoutMs":60000}'

# Démarrer
curl -sS -X POST https://scrapper.kosmix.fr/v1/instances/INSTANCE_ID/start \
  -H "Authorization: Bearer $WARM_SESSION_TOKEN"
```

Après une nouvelle image, arrêtez (`POST …/stop`) puis redémarrez l'instance.

## 6. Tester

```bash
# instance.runtimeState doit valoir "online" et "functions" lister vos fonctions.
curl -sS https://scrapper.kosmix.fr/v1/instances/INSTANCE_ID -H "Authorization: Bearer $WARM_SESSION_TOKEN"

# Appel : la réponse est { "ok": true, "output": … , "durationMs": … }
curl -sS -X POST https://scrapper.kosmix.fr/v1/instances/INSTANCE_ID/functions/page_title/invoke \
  -H "Authorization: Bearer $WARM_SESSION_TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"https://example.com"}'

# Logs du conteneur (flux continu : coupez au bout de quelques secondes)
curl -sS -N --max-time 10 https://scrapper.kosmix.fr/v1/instances/INSTANCE_ID/logs/stream \
  -H "Authorization: Bearer $WARM_SESSION_TOKEN"
```

Pour un usage hors dashboard, l'utilisateur affecte une clé API à l'instance :

- HTTP : `POST https://scrapper.kosmix.fr/api/{userId}/{instanceId}/{fonction}` avec `Authorization: Bearer wsp_api_…` (la réponse est la sortie seule) ;
- MCP : `https://scrapper.kosmix.fr/mcp/{instanceId}` avec la même clé.

## Dépannage

| Symptôme | Cause et correction |
| --- | --- |
| L'instance reste hors ligne | Lire les logs : exception au démarrage, `CMD` faux ou dépendance absente. |
| `registration rejected: Worker key invalid…` | Identité figée dans le code, ou conteneur lancé hors plateforme. |
| `gRPC disconnected … Protocol error` | Bun 1.3.12 : passer à 1.3.14. |
| `invalid_input` (422) | L'entrée ne suit pas le schéma. |
| `Function … exceeded …ms` | Augmenter `timeoutMs`. |
| `Host capability … timed out` | Passer `hostRequestTimeoutMs` à `WarmContainer` (défaut 10000). |
| `KV indisponible : PLATFORM_KV_RUN_TOKEN absent` | Démarrer l'instance par la plateforme, pas avec `docker run`. |
| `proxy.get()` renvoie `url: null` | Aucun proxy assigné à l'instance (page **Proxys**). |
