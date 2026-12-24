/** Recherche de gares, de trains et de prix sur SNCF Connect. */

import { addDays, fromParis, parisDateTime, parisToday } from "./dates";
import { searchLink } from "./links";
import { parseBestPrices, parseLinks, parseMessages, parseTrain, type DayPrice, type SiteLink, type Train } from "./parse";
import { MAX_PARALLEL, type Proxy, type SncfSession } from "./session";

export const PASSENGER_TYPES = {
  young: { typology: "YOUNG", displayName: "4 - 29 ans" },
  adult: { typology: "ADULT", displayName: "30 - 59 ans" },
  senior: { typology: "SENIOR", displayName: "60 ans et plus" },
} as const;

export const CARDS = {
  avantage_jeune: { code: "YOUNG_PASS", label: "Carte Avantage Jeune", type: "young" },
  avantage_adulte: { code: "WEEKEND_PASS", label: "Carte Avantage Adulte", type: "adult" },
  avantage_senior: { code: "SENIOR_PASS", label: "Carte Avantage Senior", type: "senior" },
  liberte: { code: "LIBERTE_PASS_FE", label: "Carte Liberté", type: null },
} as const;

export type Passenger = { type: keyof typeof PASSENGER_TYPES; card?: keyof typeof CARDS };

export type Place = { id: string; label: string; type: string; region: string; codes: { type: string; value: string }[] };

export type Route = { origin: Place; destination: Place; passengers: Passenger[]; directOnly: boolean; proxy?: Proxy };

const fold = (text: string) =>
  text.normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/[-\s]+/g, " ").trim().toLowerCase();

const PLACES_LIFETIME_MS = 24 * 60 * 60_000;
const PLACES_MAX = 500;
/** Propositions déjà obtenues, par texte cherché : les gares ne changent pas d'une recherche à l'autre. */
const knownPlaces = new Map<string, { places: Place[]; expiresAt: number }>();

export async function searchPlaces(session: SncfSession, query: string, proxy?: Proxy): Promise<Place[]> {
  const key = query.trim().toLowerCase();
  const known = knownPlaces.get(key);
  if (known && known.expiresAt > Date.now()) return known.places;
  const places = await fetchPlaces(session, query, proxy);
  // Une réponse vide peut être passagère : elle n'est pas gardée.
  if (places.length) {
    if (knownPlaces.size >= PLACES_MAX) knownPlaces.delete(knownPlaces.keys().next().value!);
    knownPlaces.set(key, { places, expiresAt: Date.now() + PLACES_LIFETIME_MS });
  }
  return places;
}

async function fetchPlaces(session: SncfSession, query: string, proxy?: Proxy): Promise<Place[]> {
  const body = { searchTerm: query, resultTypes: ["PLACE"] };
  const response = await session.post("/bff/api/v2/autocomplete", body, proxy);
  return (response.places ?? [])
    .flatMap((section: any) => section.results ?? [])
    .filter((item: any) => item.autocompleteItemType === "PLACE")
    .map((item: any) => ({
      id: item.id,
      label: item.label,
      type: item.type?.placeType ?? "",
      region: item.description ?? "",
      codes: item.codes ?? [],
    }));
}

/** Libellé identique en priorité, sinon la première proposition du site (souvent la ville). */
export async function resolvePlace(session: SncfSession, query: string, proxy?: Proxy): Promise<Place> {
  const places = await searchPlaces(session, query, proxy);
  const place = places.find((item) => fold(item.label) === fold(query)) ?? places[0];
  if (!place) throw new Error(`Aucune gare ni ville trouvée pour « ${query} ».`);
  return place;
}

function requestBody(route: Route, departure: Date): unknown {
  const end = ({ id, label, codes }: Place) => ({ id, label, codes, geolocation: false });
  return {
    schedule: { outward: { date: departure.toISOString(), arrivalAt: false } },
    mainJourney: { origin: end(route.origin), destination: end(route.destination) },
    passengers: route.passengers.map(({ type, card }) => ({
      id: crypto.randomUUID(),
      discountCards: card ? [{ code: CARDS[card].code, label: CARDS[card].label, selected: true }] : [],
      ...PASSENGER_TYPES[type],
      withoutSeatAssignment: false,
      hasDisability: false,
      hasWheelchair: false,
    })),
    pets: [],
    itineraryId: crypto.randomUUID(),
    forceDisplayResults: true,
    trainExpected: true,
    wishBike: false,
    strictMode: false,
    directJourney: route.directOnly,
    transporterLabels: [],
    metadataY: {},
    userNavigation: ["IS_NOT_BUSINESS"],
  };
}

async function query(session: SncfSession, route: Route, departure: Date): Promise<any> {
  const response = await session.post("/bff/api/v1/itineraries", requestBody(route, departure), route.proxy);
  if (!response.longDistance) throw new Error("Format de réponse SNCF Connect non reconnu.");
  return response.longDistance;
}

/** Instant de départ demandé, jamais dans le passé. */
function startInstant(date: string, time: string): Date {
  return new Date(Math.max(fromParis(`${date}T${time}`).getTime(), Date.now()));
}

/** Heure de Paris réellement cherchée : celle demandée, ou maintenant si elle est passée. */
export const startTime = (date: string, time: string) => parisDateTime(startInstant(date, time));

export type LinkedTrain = Train & { url: string | null };
export type LinkedDay = DayPrice & { url: string | null };

const linkDay = (route: Route) => (day: DayPrice): LinkedDay => ({
  ...day,
  url: searchLink(route.origin, route.destination, startTime(day.date, "00:00")),
});

const MAX_PAGES = 8;

/** Trains du jour à partir de `time`, en suivant « les trajets suivants » du site. */
export async function searchJourneys(
  session: SncfSession,
  route: Route,
  date: string,
  time: string,
  maxResults: number,
): Promise<{ trains: LinkedTrain[]; messages: string[]; links: SiteLink[]; bestPrices: LinkedDay[] }> {
  const trains = new Map<string, LinkedTrain>();
  const links = new Map<string, SiteLink>();
  const messages = new Set<string>();
  let bestPrices: DayPrice[] = [];
  let departure = startInstant(date, time);

  for (let page = 0; page < MAX_PAGES && trains.size < maxResults; page++) {
    const result = await query(session, route, departure);
    if (page === 0) bestPrices = parseBestPrices(result, parisDateTime(departure).slice(0, 10));
    for (const message of parseMessages(result)) messages.add(message);
    for (const link of parseLinks(result)) links.set(link.url, link);
    const proposals: any[] = result.proposals?.proposals ?? [];
    if (!proposals.length && page === 0 && result.status !== "RESULTS") {
      messages.add(`Aucun résultat (statut ${result.status}).`);
    }
    const before = trains.size;
    const parsed = proposals.map(parseTrain);
    for (const train of parsed) {
      if (!train.departure.startsWith(date)) continue;
      trains.set(train.id, { ...train, url: searchLink(route.origin, route.destination, train.departure) });
    }
    // `changeDay: false` : il reste des trains le même jour.
    const next = result.proposals?.pagination?.next;
    const last = parsed.at(-1);
    if (!next || next.changeDay || !last) break;
    const following = fromParis(last.departure);
    departure =
      trains.size > before && following > departure ? following : new Date(departure.getTime() + 30 * 60_000);
    if (parisDateTime(departure).slice(0, 10) !== date) break;
  }
  return {
    trains: [...trains.values()].slice(0, maxResults),
    messages: [...messages],
    links: [...links.values()],
    bestPrices: bestPrices.map(linkDay(route)),
  };
}

/** Traite les éléments en parallèle ; à la première erreur (CAPTCHA…), n'en commence plus d'autre. */
async function inParallel<T>(items: T[], task: (item: T) => Promise<void>): Promise<void> {
  const waiting = [...items];
  const run = async () => {
    for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) {
      try {
        await task(item);
      } catch (error) {
        waiting.length = 0;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: MAX_PARALLEL }, run));
}

/** Prix le plus bas de chaque jour d'un mois : une recherche couvre 7 jours. */
export async function monthPrices(
  session: SncfSession,
  route: Route,
  month: string,
): Promise<{ days: LinkedDay[]; failedDates: string[] }> {
  const today = parisToday();
  const wanted: string[] = [];
  for (let date = `${month}-01`; date.startsWith(month); date = addDays(date, 1)) {
    if (date >= today) wanted.push(date);
  }
  const prices = new Map<string, number | null>();
  const failedDates: string[] = [];

  while (true) {
    // Premières dates manquantes, espacées d'au moins 7 jours pour que les bandeaux ne se recouvrent pas.
    const firsts: string[] = [];
    for (const date of wanted) {
      if (prices.has(date) || failedDates.includes(date)) continue;
      if (!firsts.length || date >= addDays(firsts.at(-1)!, 7)) firsts.push(date);
    }
    if (!firsts.length) break;
    await inParallel(firsts, async (first) => {
      // Centré 3 jours plus loin, le bandeau commence à la première date manquante.
      const centre = addDays(first, 3);
      const result = await query(session, route, startInstant(centre, "00:00"));
      for (const day of parseBestPrices(result, centre)) {
        if (wanted.includes(day.date)) prices.set(day.date, day.price);
      }
      if (!prices.has(first)) failedDates.push(first);
    });
  }
  failedDates.sort();
  const days = [...prices].sort().map(([date, price]) => linkDay(route)({ date, price }));
  return { days, failedDates };
}
