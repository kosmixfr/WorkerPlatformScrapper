/** Worker Google Flights pour la Warm Scraper Platform (Camoucat + SSR rapide). */

import { WarmContainer, z, type PlatformContext } from "@warm-scraper/container-sdk";

import { solveCaptcha } from "./captcha";
import { addDays, isDate, todayIso } from "./dates";
import {
  getBookingOptions,
  getReturnFlights,
  searchAirports,
  searchFlights,
  type SortBy,
} from "./flights";
import { fetchMonthCalendar, type CalendarSource } from "./price-calendar";
import { CaptchaRequired, GoogleFlightsSession, type Proxy } from "./session";
import type { Cabin, FlightFilters } from "./url";

const DISPLAY = 99;
const session = new GoogleFlightsSession();

const worker = new WarmContainer({
  workerId: process.env.WORKER_ID ?? "google-flights",
  grpcAddress: process.env.PLATFORM_GRPC_ADDRESS ?? "127.0.0.1:50051",
  workerKey: process.env.PLATFORM_WORKER_KEY ?? "",
  hostRequestTimeoutMs: 15_000,
});

const airportCode = z.string().regex(/^[A-Za-z]{3}$/).describe("Code IATA d'aéroport (ex. CDG).");
const airlineCode = z
  .string()
  .regex(/^[A-Za-z0-9_]{2,20}$/)
  .describe("Code IATA compagnie (ex. AF, DL) ou alliance (ONEWORLD, SKYTEAM, STAR_ALLIANCE).");
const isoDate = (description: string) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(description);
const currencyField = z.string().regex(/^[A-Z]{3}$/).default("EUR").describe("Devise des prix (ISO 4217).");
const useHostProxyField = z.boolean().default(true).describe("Utiliser le proxy de l'instance.");
const sortByField = z
  .enum(["best", "price", "departure", "arrival", "duration", "emissions"] as [SortBy, ...SortBy[]])
  .default("best")
  .describe("Tri des résultats : best (ordre Google), price, departure, arrival, duration ou emissions.");

const commonFilterFields = {
  origin: z
    .string()
    .min(2)
    .max(80)
    .describe("Départ : code IATA d'aéroport (ex. CDG), ville (ex. Paris) ou identifiant Freebase (/m/05qtj)."),
  destination: z
    .string()
    .min(2)
    .max(80)
    .describe("Arrivée : code IATA d'aéroport (ex. JFK), ville (ex. New York) ou identifiant Freebase (/m/02_286)."),
  adults: z.number().int().min(1).max(9).default(1).describe("Nombre d'adultes."),
  children: z.number().int().min(0).max(8).default(0).describe("Nombre d'enfants (2 à 11 ans)."),
  infantsInSeat: z.number().int().min(0).max(8).default(0).describe("Nombre de nourrissons avec siège."),
  infantsOnLap: z
    .number()
    .int()
    .min(0)
    .max(8)
    .default(0)
    .describe("Nombre de nourrissons sur les genoux (au plus un par adulte)."),
  cabin: z
    .enum(["economy", "premium_economy", "business", "first"] as [Cabin, ...Cabin[]])
    .default("economy")
    .describe("Classe de voyage."),
  maxStops: z
    .number()
    .int()
    .min(0)
    .max(2)
    .nullable()
    .default(null)
    .describe("Nombre maximal d'escales par trajet (0 = direct, 1 = 1 escale max, 2 = 2 escales max ; null = sans limite)."),
  airlines: z
    .array(airlineCode)
    .max(20)
    .default([])
    .describe("Compagnies à inclure : codes IATA (ex. AF, DL) ou alliances (ONEWORLD, SKYTEAM, STAR_ALLIANCE)."),
  excludeAirlines: z
    .array(airlineCode)
    .max(20)
    .default([])
    .describe("Compagnies à exclure : codes IATA ou alliances."),
  connectingAirports: z
    .array(airportCode)
    .max(20)
    .default([])
    .describe("Aéroports d'escale autorisés (codes IATA, ex. AMS, CDG)."),
  excludeConnectingAirports: z
    .array(airportCode)
    .max(20)
    .default([])
    .describe("Aéroports d'escale à exclure (codes IATA, ex. IST, FRA)."),
  earliestDepartureHour: z
    .number()
    .int()
    .min(0)
    .max(23)
    .nullable()
    .default(null)
    .describe("Heure locale de départ minimale (0-23, incluse ; null = sans limite)."),
  latestDepartureHour: z
    .number()
    .int()
    .min(0)
    .max(23)
    .nullable()
    .default(null)
    .describe("Heure locale de départ maximale (0-23, incluse ; null = sans limite)."),
  earliestArrivalHour: z
    .number()
    .int()
    .min(0)
    .max(23)
    .nullable()
    .default(null)
    .describe("Heure locale d'arrivée minimale (0-23, incluse ; null = sans limite)."),
  latestArrivalHour: z
    .number()
    .int()
    .min(0)
    .max(23)
    .nullable()
    .default(null)
    .describe("Heure locale d'arrivée maximale (0-23, incluse ; null = sans limite)."),
  maxDurationMinutes: z
    .number()
    .int()
    .min(1)
    .max(10080)
    .nullable()
    .default(null)
    .describe("Durée totale maximale du trajet, en minutes (ex. 720 = 12 h ; null = sans limite)."),
  minLayoverMinutes: z
    .number()
    .int()
    .min(0)
    .max(10080)
    .nullable()
    .default(null)
    .describe("Durée minimale d'escale, en minutes (null = sans limite)."),
  maxLayoverMinutes: z
    .number()
    .int()
    .min(0)
    .max(10080)
    .nullable()
    .default(null)
    .describe("Durée maximale d'escale, en minutes (null = sans limite)."),
  lessEmissionsOnly: z
    .boolean()
    .default(false)
    .describe("N'afficher que les vols à émissions réduites."),
  maxPrice: z
    .number()
    .int()
    .min(1)
    .max(100_000_000)
    .nullable()
    .default(null)
    .describe("Prix maximal affiché, dans la devise choisie (null = sans limite)."),
  carryOnBags: z
    .number()
    .int()
    .min(0)
    .max(9)
    .default(0)
    .describe("Nombre de bagages cabine à inclure dans les prix."),
  checkedBags: z
    .number()
    .int()
    .min(0)
    .max(9)
    .default(0)
    .describe("Nombre de bagages en soute à inclure dans les prix."),
  hideSeparateAndSelfTransfer: z
    .boolean()
    .default(false)
    .describe("Masquer les billets séparés et les correspondances autogérées."),
  excludeBasicEconomy: z.boolean().default(false).describe("Exclure les tarifs Basic Economy."),
  currency: currencyField,
  useHostProxy: useHostProxyField,
};

const resolvedPlaceSchema = z.object({
  query: z.string().describe("Terme saisi."),
  code: z.string().describe("Code IATA ou identifiant Freebase retenu."),
  name: z.string().describe("Libellé retenu."),
});

const legSchema = z.object({
  departureAirportCode: z.string().describe("Code IATA de l'aéroport de départ."),
  departureAirportName: z.string().describe("Nom de l'aéroport de départ."),
  departure: z.string().describe("Départ, heure locale (AAAA-MM-JJTHH:MM)."),
  arrivalAirportCode: z.string().describe("Code IATA de l'aéroport d'arrivée."),
  arrivalAirportName: z.string().describe("Nom de l'aéroport d'arrivée."),
  arrival: z.string().describe("Arrivée, heure locale (AAAA-MM-JJTHH:MM)."),
  durationMinutes: z.number().int().describe("Durée du segment en minutes."),
  airlineCode: z.string().describe("Code IATA de la compagnie opératrice."),
  airlineName: z.string().describe("Nom de la compagnie."),
  flightNumber: z.string().describe("Numéro du vol (ex. AF 006)."),
  aircraft: z.string().nullable().describe("Type d'appareil (ex. Boeing 777-300ER)."),
  legroom: z.string().nullable().describe("Espace aux jambes (ex. 31 in)."),
  overnight: z.boolean().describe("Vrai si le segment arrive le lendemain."),
  emissionsGrams: z.number().int().nullable().describe("Émissions CO2 du segment en grammes."),
  codeshares: z.array(z.string()).describe("Vols en partage de code associés."),
});

const layoverSchema = z.object({
  airportCode: z.string().describe("Code IATA de l'aéroport d'escale."),
  airportName: z.string().describe("Nom de l'aéroport d'escale."),
  city: z.string().nullable().describe("Ville d'escale."),
  durationMinutes: z.number().int().describe("Durée de l'escale en minutes."),
  overnight: z.boolean().describe("Vrai si l'escale passe la nuit."),
  airportChange: z.boolean().describe("Vrai si un changement d'aéroport est nécessaire."),
});

const emissionsSchema = z.object({
  grams: z.number().int().nullable().describe("Émissions CO2 totales estimées en grammes."),
  typicalGrams: z.number().int().nullable().describe("Émissions CO2 habituelles sur cet itinéraire, en grammes."),
  diffPercent: z.number().int().nullable().describe("Écart en pourcentage par rapport aux émissions habituelles."),
  lessEmissions: z.boolean().describe("Vrai si le vol émet moins de CO2 que la moyenne."),
});

const flightSchema = z.object({
  category: z.enum(["best", "other"]).describe("Classement Google : best (meilleurs vols) ou other."),
  price: z.number().int().nullable().describe("Prix total, tous passagers (aller-retour compris)."),
  airlines: z.string().describe("Compagnie(s)."),
  airlineCodes: z.array(z.string()).describe("Codes IATA des compagnies."),
  airlineNames: z.array(z.string()).describe("Noms des compagnies."),
  stops: z.number().int().describe("Nombre d'escales."),
  departureAirport: z.string().describe("Aéroport de départ."),
  departureAirportCode: z.string().describe("Code IATA de l'aéroport de départ."),
  departureAirportName: z.string().describe("Nom de l'aéroport de départ."),
  departure: z.string().describe("Départ, heure locale (AAAA-MM-JJTHH:MM)."),
  arrivalAirport: z.string().describe("Aéroport d'arrivée."),
  arrivalAirportCode: z.string().describe("Code IATA de l'aéroport d'arrivée."),
  arrivalAirportName: z.string().describe("Nom de l'aéroport d'arrivée."),
  arrival: z.string().describe("Arrivée, heure locale (AAAA-MM-JJTHH:MM)."),
  durationMinutes: z.number().int().describe("Durée totale en minutes."),
  overnight: z.boolean().describe("Vrai si le trajet inclut un vol ou une escale de nuit."),
  selfTransfer: z.boolean().describe("Vrai en cas de correspondance autogérée."),
  separateTickets: z.boolean().describe("Vrai si le trajet combine des billets séparés."),
  emissions: emissionsSchema.describe("Bilan carbone estimé par Google."),
  legs: z.array(legSchema).describe("Détail de chaque segment de vol."),
  layovers: z.array(layoverSchema).describe("Détail de chaque escale."),
  description: z.string().describe("Résumé lisible du vol."),
  returnSearchToken: z
    .string()
    .nullable()
    .describe("En aller-retour, jeton à passer à get_return_flights pour obtenir les vols retour assortis."),
  bookingToken: z
    .string()
    .nullable()
    .describe("En aller simple ou sur un vol retour, jeton à passer à get_booking_options."),
  bookingUrl: z.string().describe("Lien direct Google Flights avec ce vol présélectionné."),
});

const priceInsightsSchema = z
  .object({
    lowestPrice: z.number().int().nullable().describe("Prix le plus bas trouvé."),
    priceLevel: z.enum(["low", "typical", "high"]).nullable().describe("Position par rapport aux prix habituels."),
    typicalPriceRange: z
      .tuple([z.number().int(), z.number().int()])
      .nullable()
      .describe("Fourchette habituelle [min, max] sur cet itinéraire."),
    history: z
      .array(
        z.object({
          date: z.string().describe("Date relevée (AAAA-MM-JJ)."),
          price: z.number().int().describe("Prix relevé ce jour-là."),
        }),
      )
      .describe("Historique des prix sur les 60 derniers jours."),
  })
  .nullable();

const searchOutputSchema = z.object({
  url: z.string().describe("Page Google Flights consultée."),
  origin: resolvedPlaceSchema.describe("Lieu de départ retenu."),
  destination: resolvedPlaceSchema.describe("Lieu d'arrivée retenu."),
  currency: z.string().describe("Devise des prix."),
  count: z.number().int().describe("Nombre de vols renvoyés."),
  totalAvailable: z.number().int().describe("Nombre total de vols retournés par Google avant troncature."),
  priceInsights: priceInsightsSchema.describe("Analyse tarifaire Google (fourchette habituelle et historique)."),
  availableAirlines: z
    .array(
      z.object({
        code: z.string().describe("Code IATA."),
        name: z.string().describe("Nom de la compagnie."),
      }),
    )
    .describe("Compagnies présentes sur cette recherche."),
  flights: z.array(flightSchema).describe("Vols trouvés. En aller-retour : les vols aller (avec returnSearchToken)."),
  videoUrl: z.string().nullable().describe("Vidéo de la recherche, lien public valable 1 h."),
});

const searchInputSchema = z.object({
  ...commonFilterFields,
  departDate: isoDate("Date de départ, AAAA-MM-JJ."),
  returnDate: z
    .string()
    .regex(/^$|^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null)
    .describe("Date de retour, AAAA-MM-JJ. Absente, vide ou nulle : aller simple."),
  sortBy: sortByField,
  maxResults: z.number().int().min(1).max(100).default(15).describe("Nombre maximal de vols renvoyés."),
  video: z.boolean().default(false).describe("Joindre une vidéo (WebM) de la recherche dans le navigateur."),
});

const fareRuleSchema = z.enum(["included", "fee", "not_allowed"]).nullable();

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
      `[google-flights] vidéo non stockée dans le KV public : ${error instanceof Error ? error.message : error}`,
    );
  }
  return null;
}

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
        `[google-flights] échec de solveCaptcha : ${notifyError instanceof Error ? notifyError.message : notifyError}`,
      );
    }
    const link = desktop?.url ?? "(ouvrez le bureau de l'instance depuis le dashboard)";
    throw new Error(`${error.message} Résolvez-la ici : ${link} puis relancez la recherche.`);
  }
}

function validateFilters(input: FlightFilters): void {
  const adults = input.adults ?? 1;
  const children = input.children ?? 0;
  const infantsInSeat = input.infantsInSeat ?? 0;
  const infantsOnLap = input.infantsOnLap ?? 0;
  if (adults + children + infantsInSeat + infantsOnLap > 9) {
    throw new Error("Le nombre total de passagers ne peut pas dépasser 9.");
  }
  if (infantsOnLap > adults) {
    throw new Error("Il faut au moins un adulte par nourrisson sur les genoux.");
  }
  if (
    input.earliestDepartureHour != null &&
    input.latestDepartureHour != null &&
    input.earliestDepartureHour > input.latestDepartureHour
  ) {
    throw new Error("earliestDepartureHour doit être inférieur ou égal à latestDepartureHour.");
  }
  if (
    input.earliestArrivalHour != null &&
    input.latestArrivalHour != null &&
    input.earliestArrivalHour > input.latestArrivalHour
  ) {
    throw new Error("earliestArrivalHour doit être inférieur ou égal à latestArrivalHour.");
  }
  if (
    input.minLayoverMinutes != null &&
    input.maxLayoverMinutes != null &&
    input.minLayoverMinutes > input.maxLayoverMinutes
  ) {
    throw new Error("minLayoverMinutes doit être inférieur ou égal à maxLayoverMinutes.");
  }
}

async function handleSearchFlights(
  input: z.output<typeof searchInputSchema>,
  platform: PlatformContext,
): Promise<z.output<typeof searchOutputSchema>> {
  const depart = input.departDate;
  const back = input.returnDate?.trim() || null;
  if (!isDate(depart)) throw new Error(`Date de départ invalide : ${depart}.`);
  if (depart < todayIso()) throw new Error(`La date de départ ${depart} est passée.`);
  if (back) {
    if (!isDate(back)) throw new Error(`Date de retour invalide : ${back}.`);
    if (back < depart) throw new Error("La date de retour précède la date de départ.");
  }
  validateFilters(input);

  return withCaptchaLink(platform, async () => {
    const proxy = await hostProxy(input.useHostProxy, platform);
    const result = await searchFlights(session, { ...input, returnDate: back, proxy });
    const { video, ...rest } = result;
    return {
      ...rest,
      videoUrl: video ? await storeVideo(video, platform) : null,
    };
  });
}

worker.expose({
  name: "search_flights",
  description:
    "Cherche des vols sur Google Flights (aéroports IATA ou noms de villes, tous les filtres) et renvoie vols détaillés (segments, numéros de vol, avions, escales, CO2, analyse tarifaire, jetons retour/réservation) et vidéo en option.",
  input: searchInputSchema,
  output: searchOutputSchema,
  handler: handleSearchFlights,
});

worker.expose({
  name: "get_return_flights",
  description:
    "Renvoie les vols retour assortis à un vol aller issu de search_flights (via returnSearchToken), avec prix aller-retour exacts, segments détaillés et bookingToken pour réserver.",
  input: z.object({
    returnSearchToken: z.string().min(10).describe("Jeton returnSearchToken renvoyé par search_flights."),
    sortBy: sortByField,
    maxResults: z.number().int().min(1).max(100).default(15).describe("Nombre maximal de vols retour renvoyés."),
    video: z.boolean().default(false).describe("Joindre une vidéo (WebM) de la sélection des vols retour."),
    useHostProxy: useHostProxyField,
  }),
  output: searchOutputSchema,
  async handler(input, platform) {
    return withCaptchaLink(platform, async () => {
      const proxy = await hostProxy(input.useHostProxy, platform);
      const result = await getReturnFlights(session, { ...input, proxy });
      const { video, ...rest } = result;
      return {
        ...rest,
        videoUrl: video ? await storeVideo(video, platform) : null,
      };
    });
  },
});

worker.expose({
  name: "get_booking_options",
  description:
    "Récupère les options de réservation (tarifs compagnies Basic/Standard/Flex et agences en ligne, bagages, remboursement, échange et liens directs) à partir d'un bookingToken.",
  input: z.object({
    bookingToken: z
      .string()
      .min(10)
      .describe("Jeton bookingToken renvoyé par search_flights (aller simple) ou get_return_flights (aller-retour)."),
    video: z.boolean().default(false).describe("Joindre une vidéo (WebM) de la page d'options de réservation."),
    useHostProxy: useHostProxyField,
  }),
  output: z.object({
    bookingUrl: z.string().describe("Page de réservation Google Flights."),
    currency: z.string().describe("Devise des prix."),
    count: z.number().int().describe("Nombre d'options trouvées."),
    options: z
      .array(
        z.object({
          provider: z.string().describe("Compagnie ou agence vendeuse."),
          providerCode: z.string().describe("Code vendeur."),
          isAirline: z.boolean().describe("Vrai si vendu directement par la compagnie aérienne."),
          fareName: z.string().nullable().describe("Nom de la classe tarifaire (ex. Main, Flex)."),
          isBasicEconomy: z.boolean().describe("Vrai s'il s'agit d'un tarif Basic Economy."),
          separateTickets: z.boolean().describe("Vrai si l'achat implique des billets séparés."),
          price: z.number().nullable().describe("Prix total dans la devise demandée."),
          currency: z.string().describe("Devise du prix principal."),
          localPrice: z.number().nullable().describe("Prix facturé dans la devise du vendeur, si différent."),
          localCurrency: z.string().nullable().describe("Devise du vendeur, si différente."),
          carryOnBag: fareRuleSchema.describe("Bagage cabine : included, fee, not_allowed ou null."),
          checkedBag: fareRuleSchema.describe("Bagage en soute : included, fee, not_allowed ou null."),
          checkedBagFee: z.number().nullable().describe("Tarif du 1er bagage en soute (0 si inclus)."),
          refundable: fareRuleSchema.describe("Remboursement : included, fee, not_allowed ou null."),
          changeable: fareRuleSchema.describe("Modification : included, fee, not_allowed ou null."),
          seatSelection: fareRuleSchema.describe("Choix du siège : included, fee, not_allowed ou null."),
          priorityBoarding: fareRuleSchema.describe("Embarquement prioritaire : included, fee, not_allowed ou null."),
          domain: z.string().nullable().describe("Domaine du vendeur."),
          bookingUrl: z.string().describe("Lien direct de redirection vers le vendeur ou la page de réservation."),
        }),
      )
      .describe("Options triées par prix croissant."),
    videoUrl: z.string().nullable().describe("Vidéo de la page de réservation, lien public valable 1 h."),
  }),
  async handler(input, platform) {
    return withCaptchaLink(platform, async () => {
      const proxy = await hostProxy(input.useHostProxy, platform);
      const result = await getBookingOptions(session, { ...input, proxy });
      const { video, ...rest } = result;
      return {
        ...rest,
        videoUrl: video ? await storeVideo(video, platform) : null,
      };
    });
  },
});

worker.expose({
  name: "price_calendar",
  description:
    "Calendrier des tarifs d'un mois sur Google Flights (aller simple ou aller-retour via tripDays) : prix le plus bas chaque jour, liens directs et grille texte, avec repli SSR automatique si le sélecteur de dates est refusé.",
  input: z.object({
    ...commonFilterFields,
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe("Mois à afficher, AAAA-MM."),
    tripDays: z
      .number()
      .int()
      .min(0)
      .max(90)
      .nullable()
      .default(null)
      .describe("Aller-retour : nombre de jours entre l'aller et le retour. Null ou absent : aller simple."),
    source: z
      .enum(["auto", "picker", "live"] as [CalendarSource, ...CalendarSource[]])
      .default("auto")
      .describe("auto / live (SSR parallèle fiable, ~4-6 s, prix réels), ou picker (sélecteur Google, 1 requête)."),
    video: z.boolean().default(false).describe("Joindre une vidéo (WebM) du calendrier ou du meilleur jour."),
  }),
  output: z.object({
    month: z.string().describe("Mois affiché."),
    origin: resolvedPlaceSchema.describe("Lieu de départ retenu."),
    destination: resolvedPlaceSchema.describe("Lieu d'arrivée retenu."),
    currency: z.string().describe("Devise des prix."),
    sourceUsed: z.enum(["picker", "live"]).describe("Méthode effectivement utilisée (picker ou live)."),
    days: z
      .array(
        z.object({
          date: z.string().describe("Date de départ."),
          returnDate: z.string().nullable().describe("Date de retour (null en aller simple)."),
          price: z.number().int().nullable().describe("Prix le plus bas ; null si aucun vol."),
          url: z.string().describe("Lien direct Google Flights pour ce jour."),
        }),
      )
      .describe("Jours à venir dont le tarif a été obtenu."),
    cheapestPrice: z.number().int().nullable().describe("Prix le plus bas du mois."),
    cheapestDates: z.array(z.string()).describe("Dates à ce prix."),
    cheapestUrl: z.string().nullable().describe("Lien Google Flights du premier jour le moins cher."),
    failedDates: z.array(z.string()).describe("Dates non obtenues."),
    warning: z.string().nullable().describe("Raison d'un calendrier incomplet."),
    calendar: z.string().describe("Calendrier en texte ; « * » marque le moins cher."),
    videoUrl: z.string().nullable().describe("Vidéo enregistrée, lien public valable 1 h."),
  }),
  async handler(input, platform) {
    if (input.month < todayIso().slice(0, 7)) {
      throw new Error(`Le mois ${input.month} est passé.`);
    }
    validateFilters(input);

    return withCaptchaLink(platform, async () => {
      const proxy = await hostProxy(input.useHostProxy, platform);
      const result = await fetchMonthCalendar(session, { ...input, proxy });
      const { video, ...rest } = result;
      return {
        ...rest,
        videoUrl: video ? await storeVideo(video, platform) : null,
      };
    });
  },
});

worker.expose({
  name: "search_airports",
  description: "Auto-complétion d'aéroports, villes et régions Google Flights (renvoie codes IATA et identifiants Freebase).",
  input: z.object({
    query: z.string().min(1).max(80).describe("Nom de ville, d'aéroport ou début de code IATA (ex. Paris, Tokyo, CDG)."),
    currency: currencyField,
    useHostProxy: useHostProxyField,
  }),
  output: z.object({
    locations: z
      .array(
        z.object({
          id: z.string().describe("Code IATA (aéroport) ou identifiant Freebase (ville/région) utilisable dans search_flights."),
          type: z.enum(["airport", "city", "region", "other"]).describe("Type de lieu."),
          name: z.string().describe("Nom complet."),
          shortName: z.string().describe("Nom court."),
          subtitle: z.string().nullable().describe("Description (pays, région, etc.)."),
          iataCode: z.string().nullable().describe("Code IATA à 3 lettres pour un aéroport."),
          airports: z
            .array(
              z.object({
                code: z.string().describe("Code IATA de l'aéroport."),
                name: z.string().describe("Nom de l'aéroport."),
                city: z.string().describe("Ville desservie."),
                distance: z.string().nullable().describe("Distance au centre-ville."),
              }),
            )
            .describe("Aéroports rattachés lorsqu'il s'agit d'une ville."),
        }),
      )
      .describe("Propositions dans l'ordre de Google Flights."),
  }),
  async handler({ query, currency, useHostProxy }, platform) {
    return withCaptchaLink(platform, async () => {
      const proxy = await hostProxy(useHostProxy, platform);
      const locations = await searchAirports(session, query, currency, proxy);
      return { locations };
    });
  },
});

worker.expose({
  name: "open_desktop",
  description: "Lien noVNC (1 h) pour voir le navigateur en direct et résoudre un CAPTCHA à la main.",
  input: z.object({}),
  output: z.object({ url: z.string().describe("Adresse noVNC à ouvrir.") }),
  async handler(_input, platform) {
    return { url: (await platform.desktop.open({ display: DISPLAY })).url };
  },
});

worker.exposeTest({
  name: "test_search",
  description: "Vérifie qu'une recherche CDG → JFK dans 45 jours renvoie des vols structurés avec prix et segments.",
  input: z.object({}),
  output: z.object({
    count: z.number().int().describe("Nombre de vols trouvés."),
    lowestPrice: z.number().int().describe("Prix le plus bas trouvé."),
  }),
  async handler(_input, platform) {
    const depart = addDays(todayIso(), 45);
    const result = await handleSearchFlights(
      searchInputSchema.parse({ origin: "CDG", destination: "JFK", departDate: depart }),
      platform,
    );
    const priced = result.flights.filter((flight) => flight.price !== null);
    if (!priced.length) throw new Error("Aucun vol avec un prix.");
    if (!priced[0].legs.length) throw new Error("Segments de vol absents.");
    const lowestPrice = Math.min(...priced.map((flight) => flight.price!));
    return { count: result.count, lowestPrice };
  },
});

export const schemas = {
  searchInput: searchInputSchema,
  searchOutput: searchOutputSchema,
};

export { worker, session };

if (import.meta.main) {
  await worker.start();

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
      await worker.stop();
      await session.close();
      process.exit(0);
    });
  }
}
