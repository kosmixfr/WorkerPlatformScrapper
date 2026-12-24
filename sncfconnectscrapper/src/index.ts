/** Worker SNCF Connect pour la Warm Scraper Platform. */

import { WarmContainer, z, type PlatformContext } from "@warm-scraper/container-sdk";

import { solveCaptcha } from "./captcha";
import { addDays, isDate, parisToday } from "./dates";
import { searchLink } from "./links";
import { CaptchaRequired, SncfSession, type Proxy } from "./session";
import {
  CARDS,
  monthPrices,
  PASSENGER_TYPES,
  resolvePlace,
  searchJourneys,
  searchPlaces,
  startTime,
  type Passenger,
  type Route,
} from "./sncf";

const DISPLAY = 99;
const session = new SncfSession();

const worker = new WarmContainer({
  workerId: process.env.WORKER_ID ?? "sncf-connect",
  grpcAddress: process.env.PLATFORM_GRPC_ADDRESS ?? "127.0.0.1:50051",
  workerKey: process.env.PLATFORM_WORKER_KEY ?? "",
  hostRequestTimeoutMs: 15_000,
});

const date = (description: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(description);
const time = (description: string) => z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("00:00").describe(description);
const useHostProxy = z.boolean().default(true).describe("Utiliser le proxy de l'instance.");

const route = {
  origin: z.string().min(2).describe("Départ : ville ou gare (ex. Paris, Lyon Part-Dieu)."),
  destination: z.string().min(2).describe("Arrivée : ville ou gare."),
  passengers: z
    .array(
      z.object({
        type: z
          .enum(Object.keys(PASSENGER_TYPES) as [Passenger["type"]])
          .default("adult")
          .describe("young (4-29 ans), adult (30-59 ans) ou senior (60 ans et plus)."),
        card: z
          .enum(Object.keys(CARDS) as [NonNullable<Passenger["card"]>])
          .optional()
          .describe("Carte de réduction : avantage_jeune, avantage_adulte, avantage_senior ou liberte."),
      }),
    )
    .min(1)
    .max(9)
    .default([{ type: "adult" }])
    .describe("Voyageurs (9 au plus). Les prix sont ceux de l'ensemble."),
  directOnly: z.boolean().default(false).describe("Trajets directs uniquement."),
  useHostProxy,
};

const link = (what: string) =>
  z.string().nullable().describe(`${what} Page sncf-connect.com à donner à l'utilisateur (ouverte pour 1 adulte sans carte).`);

const offer = z.object({
  travelClass: z.number().int().describe("1 ou 2."),
  fare: z.string().describe("Nom du tarif."),
  flexibility: z.string().describe("Conditions d'échange, en résumé."),
  price: z.number().nullable().describe("Prix en euros, tous voyageurs."),
  message: z.string().nullable().describe("Mention du site (ex. dernières places)."),
  requiresCard: z.boolean().describe("Vrai : tarif accessible avec une carte non indiquée dans la recherche."),
});

const train = z.object({
  id: z.string().describe("Identifiant : départ et numéros de trains."),
  departureStation: z.string().describe("Gare de départ."),
  arrivalStation: z.string().describe("Gare d'arrivée."),
  departure: z.string().describe("Départ, heure de Paris, AAAA-MM-JJTHH:MM."),
  arrival: z.string().describe("Arrivée, AAAA-MM-JJTHH:MM."),
  durationMinutes: z.number().int().describe("Durée totale en minutes."),
  connections: z.number().int().describe("Nombre de correspondances."),
  description: z.string().describe("Libellé du site (ex. Direct OUIGO)."),
  trainNumbers: z.array(z.string()).describe("Numéros des trains."),
  legs: z
    .array(
      z.object({
        from: z.string().describe("Gare de départ."),
        to: z.string().describe("Gare d'arrivée."),
        departure: z.string().describe("Heure de départ."),
        arrival: z.string().describe("Heure d'arrivée."),
        transporter: z.string().describe("Transporteur."),
        number: z.string().describe("Numéro du train."),
      }),
    )
    .describe("Détail de chaque train du trajet."),
  bookable: z.boolean().describe("Faux si complet ou non vendu."),
  status: z.string().nullable().describe("Raison affichée quand le trajet n'est pas réservable."),
  price: z.number().nullable().describe("Prix le plus bas en euros, tous voyageurs."),
  secondClassPrice: z.number().nullable().describe("Meilleur prix en 2de classe."),
  firstClassPrice: z.number().nullable().describe("Meilleur prix en 1re classe."),
  offers: z.array(offer).describe("Tarifs proposés."),
  url: link("Lien vers les résultats à l'heure de ce train, pour le réserver."),
});

const dayPrice = z.object({
  date: z.string().describe("Jour."),
  price: z.number().nullable().describe("Prix le plus bas ; null si aucun."),
  url: link("Lien vers les trains de ce jour."),
});

/** Sépare d'éventuels identifiants intégrés dans l'URL du proxy (`http://user:pass@hôte:port`). */
function normalizeProxy(server: string, fallbackUsername: string): Proxy {
  const url = new URL(server.includes("://") ? server : `http://${server}`);
  return {
    server: `${url.protocol}//${url.host}`,
    username: url.username ? decodeURIComponent(url.username) : fallbackUsername,
    password: url.password ? decodeURIComponent(url.password) : "",
  };
}

async function hostProxy(enabled: boolean, platform: PlatformContext): Promise<Proxy | undefined> {
  if (!enabled) return undefined;
  const proxy = await platform.proxy.get();
  return proxy.url ? normalizeProxy(proxy.url, proxy.token ?? "") : undefined;
}

async function storeVideo(video: Buffer, platform: PlatformContext): Promise<string | null> {
  const key = `videos/${crypto.randomUUID()}.webm`;
  try {
    await platform.kv.setValue(key, video, { contentType: "video/webm" });
    // Les écritures KV de la plateforme sont bufferisées : l'URL publique peut
    // ne pas voir la clé immédiatement après Set.
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        return (await platform.kv.getPublicUrl(key, { expiresIn: 3600 })).url;
      } catch (error) {
        if (attempt === 9) throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  } catch (error) {
    console.warn(
      `[sncf-connect] vidéo non stockée dans le KV public : ${error instanceof Error ? error.message : error}`,
    );
  }
  return null;
}

/** Ouvre le bureau noVNC, appelle `solveCaptcha`, puis renvoie l'erreur avec le lien. */
async function withCaptchaLink<T>(platform: PlatformContext, task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } catch (error) {
    if (!(error instanceof CaptchaRequired)) throw error;
    const desktop = await platform.desktop.open({ display: DISPLAY }).catch(() => null);
    try {
      await solveCaptcha({
        desktopUrl: desktop?.url ?? null,
        expiresIn: desktop?.expiresIn ?? null,
        visibleInPage: error.visibleInPage,
        message: error.message,
      });
    } catch (notifyError) {
      console.warn(
        `[sncf-connect] échec de solveCaptcha : ${notifyError instanceof Error ? notifyError.message : notifyError}`,
      );
    }
    const link = desktop?.url ?? "(ouvrez le bureau de l'instance depuis le dashboard)";
    throw new Error(
      error.visibleInPage
        ? `${error.message} Résolvez-la ici : ${link} puis relancez.`
        : `${error.message} Bureau noVNC : ${link}.`,
    );
  }
}

async function buildRoute(
  input: { origin: string; destination: string; passengers: Passenger[]; directOnly: boolean },
  proxy: Proxy | undefined,
): Promise<Route> {
  for (const { type, card } of input.passengers) {
    const required = card && CARDS[card].type;
    if (required && required !== type) throw new Error(`La carte ${card} est réservée au profil ${required}.`);
  }
  const [origin, destination] = await Promise.all([
    resolvePlace(session, input.origin, proxy),
    resolvePlace(session, input.destination, proxy),
  ]);
  return {
    origin,
    destination,
    passengers: input.passengers,
    directOnly: input.directOnly,
    proxy,
  };
}

function checkDate(value: string): void {
  if (!isDate(value)) throw new Error(`Date invalide : ${value}.`);
  if (value < parisToday()) throw new Error(`La date ${value} est passée.`);
}

const searchInput = z.object({
  ...route,
  date: date("Date de l'aller, AAAA-MM-JJ."),
  time: time("Heure de départ minimale à l'aller, HH:MM."),
  returnDate: z
    .string()
    .regex(/^$|^\d{4}-\d{2}-\d{2}$/)
    .nullish()
    .describe("Date du retour, AAAA-MM-JJ. Absente, vide ou nulle : aller simple."),
  returnTime: time("Heure de départ minimale au retour, HH:MM."),
  maxResults: z.number().int().min(1).max(60).default(15).describe("Nombre maximal de trajets par sens."),
  video: z.boolean().default(false).describe("Joindre une vidéo (WebM) de la recherche dans le navigateur."),
});

const searchOutput = z.object({
  origin: z.string().describe("Ville ou gare de départ retenue."),
  destination: z.string().describe("Ville ou gare d'arrivée retenue."),
  currency: z.string().describe("Devise des prix."),
  outbound: z.array(train).describe("Trajets aller."),
  inbound: z.array(train).describe("Trajets retour (vide pour un aller simple)."),
  nearbyDays: z.array(dayPrice).describe("Prix le plus bas à l'aller, les jours voisins."),
  messages: z.array(z.string()).describe("Messages du site (carte non applicable, etc.)."),
  url: link("Lien vers cette recherche, aller et retour compris."),
  links: z
    .array(z.object({ label: z.string().describe("Sujet."), url: z.string().describe("Adresse.") }))
    .describe("Liens d'information proposés par le site pour ce trajet."),
  videoUrl: z.string().nullable().describe("Vidéo de la recherche, lien public valable 1 h."),
});

async function searchTrains(
  input: z.output<typeof searchInput>,
  platform: PlatformContext,
): Promise<z.output<typeof searchOutput>> {
  const back = input.returnDate || null;
  checkDate(input.date);
  if (back) {
    checkDate(back);
    if (back < input.date) throw new Error("La date de retour précède la date de l'aller.");
  }
  return withCaptchaLink(platform, async () => {
    const proxy = await hostProxy(input.useHostProxy, platform);
    const run = async () => {
      const trip = await buildRoute(input, proxy);
      const [outbound, inbound] = await Promise.all([
        searchJourneys(session, trip, input.date, input.time, input.maxResults),
        back
          ? searchJourneys(
              session,
              { ...trip, origin: trip.destination, destination: trip.origin },
              back,
              input.returnTime,
              input.maxResults,
            )
          : null,
      ]);
      return {
        origin: trip.origin.label,
        destination: trip.destination.label,
        currency: "EUR",
        outbound: outbound.trains,
        inbound: inbound?.trains ?? [],
        nearbyDays: outbound.bestPrices,
        messages: [...new Set([...outbound.messages, ...(inbound?.messages ?? [])])],
        url: searchLink(
          trip.origin,
          trip.destination,
          startTime(input.date, input.time),
          back ? startTime(back, input.returnTime) : undefined,
        ),
        links: [...new Map([...outbound.links, ...(inbound?.links ?? [])].map((item) => [item.url, item])).values()],
      };
    };
    const result = input.video
      ? await session.withVideo(proxy, run)
      : { value: await run(), video: null };
    return {
      ...result.value,
      videoUrl: result.video ? await storeVideo(result.video, platform) : null,
    };
  });
}

worker.expose({
  name: "search_trains",
  description:
    "Cherche des trains sur SNCF Connect (aller ou aller-retour) : horaires, correspondances, prix par classe, tarifs et places restantes.",
  input: searchInput,
  output: searchOutput,
  handler: searchTrains,
});

worker.expose({
  name: "price_calendar",
  description: "Prix le plus bas de chaque jour d'un mois sur un trajet SNCF Connect.",
  input: z.object({
    ...route,
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe("Mois voulu, AAAA-MM."),
    video: z.boolean().default(false).describe("Joindre une vidéo (WebM) du calendrier dans le navigateur."),
  }),
  output: z.object({
    origin: z.string().describe("Ville ou gare de départ retenue."),
    destination: z.string().describe("Ville ou gare d'arrivée retenue."),
    currency: z.string().describe("Devise des prix."),
    days: z.array(dayPrice).describe("Jours à venir du mois."),
    cheapestPrice: z.number().nullable().describe("Prix le plus bas du mois."),
    cheapestDates: z.array(z.string()).describe("Dates à ce prix."),
    failedDates: z.array(z.string()).describe("Dates dont le prix n'a pas été obtenu."),
    cheapestUrl: link("Lien vers les trains du premier jour le moins cher."),
    videoUrl: z.string().nullable().describe("Vidéo du calendrier, lien public valable 1 h."),
  }),
  async handler(input, platform) {
    if (input.month < parisToday().slice(0, 7)) throw new Error(`Le mois ${input.month} est passé.`);
    return withCaptchaLink(platform, async () => {
      const proxy = await hostProxy(input.useHostProxy, platform);
      const run = async () => {
        const trip = await buildRoute(input, proxy);
        const { days, failedDates } = await monthPrices(session, trip, input.month);
        const known = days.flatMap((day) => (day.price === null ? [] : [day.price]));
        const cheapestPrice = known.length ? Math.min(...known) : null;
        return {
          origin: trip.origin.label,
          destination: trip.destination.label,
          currency: "EUR",
          days,
          cheapestPrice,
          cheapestDates: days.filter((day) => day.price !== null && day.price === cheapestPrice).map((day) => day.date),
          failedDates,
          cheapestUrl: days.find((day) => day.price !== null && day.price === cheapestPrice)?.url ?? null,
        };
      };
      const result = input.video
        ? await session.withVideo(proxy, run)
        : { value: await run(), video: null };
      return {
        ...result.value,
        videoUrl: result.video ? await storeVideo(result.video, platform) : null,
      };
    });
  },
});

worker.expose({
  name: "search_stations",
  description: "Liste les villes et gares SNCF Connect correspondant à un texte.",
  input: z.object({ query: z.string().min(2).describe("Début du nom."), useHostProxy }),
  output: z.object({
    stations: z
      .array(
        z.object({
          id: z.string().describe("Identifiant SNCF Connect."),
          label: z.string().describe("Nom."),
          type: z.string().describe("CITY ou STATION."),
          region: z.string().describe("Région."),
        }),
      )
      .describe("Propositions, dans l'ordre du site."),
  }),
  async handler({ query, useHostProxy }, platform) {
    return withCaptchaLink(platform, async () => {
      const places = await searchPlaces(session, query, await hostProxy(useHostProxy, platform));
      return { stations: places.map(({ id, label, type, region }) => ({ id, label, type, region })) };
    });
  },
});

worker.expose({
  name: "open_desktop",
  description: "Lien noVNC (1 h) pour voir le navigateur et résoudre un CAPTCHA à la main.",
  input: z.object({}),
  output: z.object({ url: z.string().describe("Adresse noVNC à ouvrir.") }),
  async handler(_input, platform) {
    return { url: (await platform.desktop.open({ display: DISPLAY })).url };
  },
});

worker.exposeTest({
  name: "test_search",
  description: "Vérifie qu'une recherche Paris → Lyon dans 21 jours renvoie des trains avec un prix.",
  input: z.object({}),
  output: z.object({ count: z.number().int().describe("Nombre de trajets avec un prix.") }),
  async handler(_input, platform) {
    const result = await searchTrains(
      searchInput.parse({ origin: "Paris", destination: "Lyon", date: addDays(parisToday(), 21) }),
      platform,
    );
    const count = result.outbound.filter((item) => item.price !== null).length;
    if (!count) throw new Error("Aucun train avec un prix.");
    return { count };
  },
});

await worker.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await worker.stop();
    await session.close();
    process.exit(0);
  });
}
