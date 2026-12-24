/**
 * Opérations métier Google Flights :
 *  - auto-complétion d'aéroports/villes (`H028ib`, ~60 ms, cache 24 h)
 *  - recherche rapide de vols par HTML SSR (`ds:1`, ~0,7-1,5 s) avec repli page
 *  - recherche des vols retour pour un vol aller sélectionné
 *  - récupération des options de réservation (`GetBookingResults`)
 */

import type { Page, Response } from "playwright-core";

import {
  extractDs1,
  parseAirports,
  parseBookingResults,
  parseShoppingPayloads,
  parseWrbFr,
  type AirportLocation,
  type AvailableAirline,
  type BookingOption,
  type ParsedFlight,
  type PriceInsights,
} from "./parse";
import type { GoogleFlightsSession, Proxy } from "./session";
import {
  bookingUrl,
  decodeBookingToken,
  decodeReturnToken,
  encodeBookingToken,
  encodeReturnToken,
  searchPath,
  searchUrl,
  type FlightFilters,
  type SearchUrlParams,
} from "./url";

export type SortBy = "best" | "price" | "departure" | "arrival" | "duration" | "emissions";

export type ResolvedPlace = {
  query: string;
  code: string;
  name: string;
};

export type PublicFlight = Omit<ParsedFlight, "rawSelectionToken" | "selectedSegments"> & {
  returnSearchToken: string | null;
  bookingToken: string | null;
  bookingUrl: string;
};

export type FlightSearchResult = {
  url: string;
  origin: ResolvedPlace;
  destination: ResolvedPlace;
  currency: string;
  count: number;
  totalAvailable: number;
  priceInsights: PriceInsights | null;
  availableAirlines: AvailableAirline[];
  flights: PublicFlight[];
  video: Buffer | null;
};

export type BookingOptionsResult = {
  bookingUrl: string;
  currency: string;
  count: number;
  options: BookingOption[];
  video: Buffer | null;
};

const RESULTS_SELECTOR = '[aria-label*="Select flight"]';
const RESULTS_RPC = "/GetShoppingResults";
const BOOKING_RPC = "/GetBookingResults";
const PLACE_CACHE_TTL_MS = 24 * 60 * 60_000;
const PLACE_CACHE_MAX = 500;

const airportCache = new Map<string, { results: AirportLocation[]; expiresAt: number }>();

const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[-\s]+/g, " ")
    .trim()
    .toLowerCase();

/** Auto-complétion d'aéroports, villes et régions via `H028ib` (mise en cache 24 h). */
export async function searchAirports(
  session: GoogleFlightsSession,
  query: string,
  currency = "EUR",
  proxy?: Proxy,
): Promise<AirportLocation[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const cacheKey = `${trimmed.toLowerCase()}|${currency}`;
  const cached = airportCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.results;

  const payload = JSON.stringify([trimmed, [1, 2, 3, 5, 4], null, [1, 1, 1], 1]);
  const body = await session.batchexecute("H028ib", payload, currency, proxy, "en");
  let results = parseAirports(body);
  // Si le terme est un exonyme français (ex. « Lisbonne », « Londres », « Pékin »), réessaye en français.
  if (!results.length) {
    const frBody = await session.batchexecute("H028ib", payload, currency, proxy, "fr");
    results = parseAirports(frBody);
  }
  if (results.length) {
    if (airportCache.size >= PLACE_CACHE_MAX) {
      airportCache.delete(airportCache.keys().next().value!);
    }
    airportCache.set(cacheKey, { results, expiresAt: Date.now() + PLACE_CACHE_TTL_MS });
  }
  return results;
}

/**
 * Résout une entrée utilisateur (`CDG`, `/m/05qtj`, `Paris`, `New York`, …) en
 * code exploitable par Google Flights (`CDG` ou Freebase MID `/m/05qtj`).
 */
export async function resolvePlace(
  session: GoogleFlightsSession,
  raw: string,
  currency = "EUR",
  proxy?: Proxy,
): Promise<ResolvedPlace> {
  const query = raw.trim();
  if (/^[A-Za-z]{3}$/.test(query)) {
    const code = query.toUpperCase();
    return { query, code, name: code };
  }
  if (/^\/[mg]\/[A-Za-z0-9_]+$/.test(query)) {
    return { query, code: query, name: query };
  }

  const locations = await searchAirports(session, query, currency, proxy);
  const target = fold(query);
  const exact = locations.find(
    (loc) =>
      (loc.iataCode && fold(loc.iataCode) === target) ||
      fold(loc.shortName) === target ||
      fold(loc.name) === target,
  );
  const preferred =
    exact ??
    locations.find((loc) => loc.type === "city" || loc.type === "airport") ??
    locations.find((loc) => loc.id !== "/m/02j71"); // évite « Anywhere »

  if (!preferred) {
    throw new Error(`Aucun aéroport ni ville trouvé pour « ${query} ».`);
  }
  return { query, code: preferred.id, name: preferred.name };
}

function sortFlights(flights: ParsedFlight[], sortBy: SortBy): ParsedFlight[] {
  if (sortBy === "best") return flights;
  const copy = [...flights];
  const INF = Number.POSITIVE_INFINITY;
  switch (sortBy) {
    case "price":
      return copy.sort((a, b) => (a.price ?? INF) - (b.price ?? INF) || a.durationMinutes - b.durationMinutes);
    case "departure":
      return copy.sort((a, b) => a.departure.localeCompare(b.departure));
    case "arrival":
      return copy.sort((a, b) => a.arrival.localeCompare(b.arrival));
    case "duration":
      return copy.sort((a, b) => a.durationMinutes - b.durationMinutes || (a.price ?? INF) - (b.price ?? INF));
    case "emissions":
      return copy.sort(
        (a, b) => (a.emissions.grams ?? INF) - (b.emissions.grams ?? INF) || (a.price ?? INF) - (b.price ?? INF),
      );
  }
}

function decorateFlight(
  flight: ParsedFlight,
  baseParams: SearchUrlParams,
  isReturnStep: boolean,
): PublicFlight {
  const { rawSelectionToken, selectedSegments, ...publicFields } = flight;
  const currency = baseParams.currency ?? "EUR";

  if (baseParams.returnDate && !isReturnStep) {
    // Étape aller d'un aller-retour : produit un jeton pour interroger les vols retour.
    const nextParams: SearchUrlParams = {
      ...baseParams,
      selectedOutbound: selectedSegments.length ? selectedSegments : undefined,
    };
    return {
      ...publicFields,
      returnSearchToken: selectedSegments.length ? encodeReturnToken(nextParams) : null,
      bookingToken: null,
      bookingUrl: searchUrl(nextParams),
    };
  }

  // Aller simple, ou étape retour d'un aller-retour : produit un jeton pour les options de réservation.
  const finalParams: SearchUrlParams = isReturnStep
    ? { ...baseParams, selectedReturn: selectedSegments.length ? selectedSegments : undefined }
    : { ...baseParams, selectedOutbound: selectedSegments.length ? selectedSegments : undefined };
  const directBookingUrl = bookingUrl(finalParams, rawSelectionToken);
  return {
    ...publicFields,
    returnSearchToken: null,
    bookingToken: selectedSegments.length ? encodeBookingToken(directBookingUrl, currency) : null,
    bookingUrl: directBookingUrl,
  };
}

/** Charge une recherche via un onglet réel (utilisé pour `video: true` ou en repli si le SSR échoue). */
async function fetchShoppingViaPage(
  session: GoogleFlightsSession,
  url: string,
  currency: string,
  proxy: Proxy | undefined,
  video: boolean,
) {
  return session.withPage(proxy, video, async (page: Page) => {
    const rpcPayloads: any[] = [];
    const onResponse = (response: Response) => {
      if (!response.url().includes(RESULTS_RPC)) return;
      void response
        .text()
        .then((text) => {
          const { payloads } = parseWrbFr(text);
          rpcPayloads.push(...payloads);
        })
        .catch(() => {});
    };
    page.on("response", onResponse);

    try {
      await session.loadUrl(page, url);
      const results = page.locator(RESULTS_SELECTOR).first();
      const empty = page
        .getByText(
          /^\s*(No (\w+ )?flights found|No options matching your (filters|search)|No results returned\.?|No matching flights)\s*$/i,
        )
        .filter({ visible: true });
      const failure = page.getByText("Oops, something went wrong").filter({ visible: true });

      for (let attempt = 0; attempt < 2; attempt++) {
        await results
          .or(empty.first())
          .or(failure.first())
          .first()
          .waitFor({ state: "attached", timeout: 30_000 })
          .catch(async () => {
            await session.passCaptcha(page);
            throw new Error("Google Flights n'a affiché aucun résultat. Vérifiez les aéroports et les dates.");
          });
        await page.waitForTimeout(400);
        if ((await failure.count()) === 0) break;
        if (attempt === 0) {
          rpcPayloads.length = 0;
          await page.reload({ waitUntil: "domcontentloaded" });
          await session.passCaptcha(page);
        } else {
          throw new Error("Google Flights renvoie une erreur (« Oops, something went wrong »). Réessayez plus tard.");
        }
      }

      if (video) await page.waitForTimeout(500);
      const ssr = extractDs1(await page.content());
      const payloads = rpcPayloads.length ? rpcPayloads : ssr ? [ssr] : [];
      return parseShoppingPayloads(payloads, currency);
    } finally {
      page.off("response", onResponse);
    }
  });
}

/** Exécute une recherche de vols (SSR rapide par défaut, ou onglet filmé si `video: true`). */
async function executeShopping(
  session: GoogleFlightsSession,
  params: SearchUrlParams,
  origin: ResolvedPlace,
  destination: ResolvedPlace,
  options: {
    sortBy: SortBy;
    maxResults: number;
    video: boolean;
    proxy?: Proxy;
    isReturnStep: boolean;
  },
): Promise<FlightSearchResult> {
  const currency = params.currency ?? "EUR";
  const url = searchUrl(params);

  let parsed;
  let video: Buffer | null = null;

  if (options.video) {
    const pageRun = await fetchShoppingViaPage(session, url, currency, options.proxy, true);
    parsed = pageRun.value;
    video = pageRun.video;
  } else {
    const response = await session.fetchHtml(searchPath(params), options.proxy);
    const ds1 = response.status < 400 ? extractDs1(response.html) : null;
    if (ds1) {
      parsed = parseShoppingPayloads([ds1], currency);
    } else {
      // Repli transparent vers le navigateur réel si Google n'a pas inclus `ds:1` dans le SSR.
      const fallback = await fetchShoppingViaPage(session, url, currency, options.proxy, false);
      parsed = fallback.value;
    }
  }

  const ordered = sortFlights(parsed.flights, options.sortBy);
  const decorated = ordered
    .slice(0, options.maxResults)
    .map((flight) => decorateFlight(flight, params, options.isReturnStep));

  return {
    url,
    origin,
    destination,
    currency,
    count: decorated.length,
    totalAvailable: parsed.flights.length,
    priceInsights: parsed.priceInsights,
    availableAirlines: parsed.availableAirlines,
    flights: decorated,
    video,
  };
}

export type SearchFlightsRequest = FlightFilters & {
  origin: string;
  destination: string;
  departDate: string;
  returnDate?: string | null;
  sortBy?: SortBy;
  maxResults?: number;
  video?: boolean;
  proxy?: Proxy;
};

/** Recherche de vols (aller simple ou aller d'un aller-retour). */
export async function searchFlights(
  session: GoogleFlightsSession,
  request: SearchFlightsRequest,
): Promise<FlightSearchResult> {
  const currency = request.currency ?? "EUR";
  const [origin, destination] = await Promise.all([
    resolvePlace(session, request.origin, currency, request.proxy),
    resolvePlace(session, request.destination, currency, request.proxy),
  ]);

  const params: SearchUrlParams = {
    ...request,
    origin: origin.code,
    destination: destination.code,
    currency,
  };

  return executeShopping(session, params, origin, destination, {
    sortBy: request.sortBy ?? "best",
    maxResults: request.maxResults ?? 15,
    video: request.video ?? false,
    proxy: request.proxy,
    isReturnStep: false,
  });
}

/** Recherche des vols retour assortis à un vol aller (`returnSearchToken`). */
export async function getReturnFlights(
  session: GoogleFlightsSession,
  options: {
    returnSearchToken: string;
    sortBy?: SortBy;
    maxResults?: number;
    video?: boolean;
    proxy?: Proxy;
  },
): Promise<FlightSearchResult> {
  const params = decodeReturnToken(options.returnSearchToken);
  const origin: ResolvedPlace = { query: params.destination, code: params.destination, name: params.destination };
  const destination: ResolvedPlace = { query: params.origin, code: params.origin, name: params.origin };
  return executeShopping(session, params, origin, destination, {
    sortBy: options.sortBy ?? "best",
    maxResults: options.maxResults ?? 15,
    video: options.video ?? false,
    proxy: options.proxy,
    isReturnStep: true,
  });
}

/** Récupère les options de réservation (compagnies, classes tarifaires et agences) d'un vol. */
export async function getBookingOptions(
  session: GoogleFlightsSession,
  options: {
    bookingToken: string;
    video?: boolean;
    proxy?: Proxy;
  },
): Promise<BookingOptionsResult> {
  const { url, currency } = decodeBookingToken(options.bookingToken);

  const run = await session.withPage(options.proxy, options.video ?? false, async (page: Page) => {
    let lastError = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let resolveRpc!: (value: string | null) => void;
      const rpcPromise = new Promise<string | null>((resolve) => {
        resolveRpc = resolve;
      });
      let settled = false;
      const onResponse = (response: Response) => {
        if (!response.url().includes(BOOKING_RPC)) return;
        void response
          .text()
          .then((text) => {
            if (settled) return;
            settled = true;
            resolveRpc(text);
          })
          .catch(() => {
            if (!settled) {
              settled = true;
              resolveRpc(null);
            }
          });
      };
      page.on("response", onResponse);

      try {
        if (attempt === 0) {
          await session.loadUrl(page, url);
        } else {
          await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
          await session.passCaptcha(page);
        }
        const body = await Promise.race([
          rpcPromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
        ]);
        if (body) {
          const parsed = parseBookingResults(body, currency, url);
          if (parsed && parsed.length) {
            if (options.video) await page.waitForTimeout(800);
            parsed.sort((a, b) => (a.price ?? Number.POSITIVE_INFINITY) - (b.price ?? Number.POSITIVE_INFINITY));
            return parsed;
          }
          if (parsed === null) lastError = true;
        }
      } finally {
        page.off("response", onResponse);
      }
      await page.waitForTimeout(800);
    }

    throw new Error(
      lastError
        ? "Google Flights a refusé les options de réservation pour ce vol (« Oops, something went wrong »). Réessayez ou ouvrez le lien directement."
        : "Aucune option de réservation renvoyée par Google Flights pour ce vol.",
    );
  });

  return {
    bookingUrl: url,
    currency,
    count: run.value.length,
    options: run.value,
    video: run.video,
  };
}
