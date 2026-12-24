/**
 * Calendrier des tarifs sur un mois complet : stratégie hybride rapide & fiable.
 *
 *  - Mode `picker` (1 seule requête) : ouvre le sélecteur de dates de Google
 *    Flights et intercepte `GetCalendarPicker`. Très léger quand Google accepte
 *    de répondre (fréquent en aller simple).
 *  - Mode `live` (SSR parallèle, 4 requêtes à la fois) : interroge directement
 *    `/travel/flights/search` en `fetch()` pour chaque jour du mois (~7-9 s
 *    pour un mois complet). Fonctionne toujours en aller-retour (`tripDays`),
 *    avec tous les filtres, et renvoie les prix réels exacts.
 *  - Mode `auto` (défaut) : tente `picker` en aller simple puis bascule
 *    automatiquement sur `live` si Google refuse ; utilise directement `live`
 *    en aller-retour (`tripDays`) où Google refuse presque toujours le picker.
 */

import type { Page, Response } from "playwright-core";

import { addDays, diffDays, monthDates, todayIso } from "./dates";
import { resolvePlace, type ResolvedPlace } from "./flights";
import { extractDs1, parseCalendarPicker, parseShoppingPayloads } from "./parse";
import { CaptchaRequired, MAX_PARALLEL, type GoogleFlightsSession, type Proxy } from "./session";
import { searchPath, searchUrl, type FlightFilters, type SearchUrlParams } from "./url";

const CALENDAR_RPC = "/GetCalendarPicker";
const MONTH_NAMES = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];
const WEEKDAYS = ["L", "M", "M", "J", "V", "S", "D"];
const SYMBOLS: Record<string, string> = { EUR: "€", USD: "$", GBP: "£" };

export type CalendarSource = "auto" | "picker" | "live";

export type CalendarDay = {
  date: string;
  returnDate: string | null;
  price: number | null;
  url: string;
};

export type CalendarResult = {
  month: string;
  origin: ResolvedPlace;
  destination: ResolvedPlace;
  currency: string;
  sourceUsed: "picker" | "live";
  days: CalendarDay[];
  cheapestPrice: number | null;
  cheapestDates: string[];
  cheapestUrl: string | null;
  failedDates: string[];
  warning: string | null;
  calendar: string;
  video: Buffer | null;
};

export type PriceCalendarRequest = FlightFilters & {
  origin: string;
  destination: string;
  month: string;
  tripDays?: number;
  source?: CalendarSource;
  video?: boolean;
  proxy?: Proxy;
};

/** Ouvre le sélecteur de dates sur une page Google Flights et capte `GetCalendarPicker`. */
async function fetchViaPicker(
  session: GoogleFlightsSession,
  params: SearchUrlParams,
  wantedDates: string[],
  tripDays: number | undefined,
  proxy: Proxy | undefined,
  video: boolean,
): Promise<{ prices: Map<string, number | null>; video: Buffer | null } | null> {
  const run = await session.withPage(proxy, video, async (page: Page) => {
    const queue: Response[] = [];
    let wake: (() => void) | null = null;
    const onResponse = (res: Response) => {
      if (!res.url().includes(CALENDAR_RPC)) return;
      queue.push(res);
      wake?.();
      wake = null;
    };
    page.on("response", onResponse);

    try {
      await session.loadUrl(page, searchUrl(params));
      const field = page.getByRole("textbox", { name: "Departure" }).first();
      await field.waitFor({ state: "visible", timeout: 25_000 });
      const calendarDays = page.locator("[data-iso]").filter({ visible: true }).first();

      let opened = false;
      for (let attempt = 0; attempt < 15; attempt++) {
        if (queue.length > 0) {
          opened = true;
          break;
        }
        try {
          await field.click({ timeout: 1_000 });
          await calendarDays.waitFor({ state: "visible", timeout: 600 });
          opened = true;
          break;
        } catch {
          continue;
        }
      }
      if (!opened) return null;

      if (queue.length === 0) {
        await Promise.race([
          new Promise<void>((resolve) => {
            wake = resolve;
          }),
          new Promise<void>((resolve) => setTimeout(resolve, 15_000)),
        ]);
      }
      const response = queue.shift();
      if (!response) return null;

      const entries = parseCalendarPicker(await response.text());
      if (!entries) return null;

      if (video) await page.waitForTimeout(1_000);

      const prices = new Map<string, number | null>();
      const wantedSet = new Set(wantedDates);
      for (const [key, price] of entries) {
        const [start, end] = key.split("|");
        if (!wantedSet.has(start)) continue;
        if (tripDays === undefined) {
          if (!end) prices.set(start, price);
        } else if (end && diffDays(start, end) === tripDays) {
          prices.set(start, price);
        }
      }
      return prices;
    } finally {
      page.off("response", onResponse);
    }
  });

  if (!run.value) return null;
  return { prices: run.value, video: run.video };
}

/** Récupère le prix réel de chaque jour du mois via `fetch()` SSR parallèle (4 à la fois). */
async function fetchViaLiveSsr(
  session: GoogleFlightsSession,
  baseFilters: FlightFilters,
  originCode: string,
  destinationCode: string,
  wantedDates: string[],
  tripDays: number | undefined,
  proxy: Proxy | undefined,
): Promise<{ prices: Map<string, number | null>; failed: string[] }> {
  const currency = baseFilters.currency ?? "EUR";
  const prices = new Map<string, number | null>();
  const failed: string[] = [];
  const waiting = [...wantedDates];

  const worker = async () => {
    while (waiting.length > 0) {
      const departDate = waiting.shift();
      if (!departDate) break;
      const returnDate = tripDays !== undefined ? addDays(departDate, tripDays) : null;
      const path = searchPath({
        ...baseFilters,
        origin: originCode,
        destination: destinationCode,
        departDate,
        returnDate,
        currency,
      });

      let done = false;
      for (let attempt = 0; attempt < 2 && !done; attempt++) {
        try {
          const response = await session.fetchHtml(path, proxy);
          if (response.status >= 400) continue;
          const ds1 = extractDs1(response.html);
          if (!ds1) continue;
          const parsed = parseShoppingPayloads([ds1], currency);
          const known = parsed.flights
            .map((flight) => flight.price)
            .filter((price): price is number => price !== null);
          prices.set(departDate, known.length ? Math.min(...known) : null);
          done = true;
        } catch (error) {
          if (error instanceof CaptchaRequired) {
            // Arrête immédiatement le reste de la file si un CAPTCHA apparaît.
            waiting.length = 0;
            throw error;
          }
          if (attempt === 1) failed.push(departDate);
        }
      }
      if (!done && !failed.includes(departDate)) failed.push(departDate);
    }
  };

  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, wantedDates.length) }, worker));
  failed.sort();
  return { prices, failed };
}

function cheapestDatesOf(prices: Map<string, number | null>): { lowest: number | null; dates: string[] } {
  let lowest: number | null = null;
  for (const price of prices.values()) {
    if (price !== null && (lowest === null || price < lowest)) lowest = price;
  }
  if (lowest === null) return { lowest: null, dates: [] };
  const dates: string[] = [];
  for (const [day, price] of prices) {
    if (price === lowest) dates.push(day);
  }
  dates.sort();
  return { lowest, dates };
}

function formatCellLabel(
  dayIso: string,
  today: string,
  prices: Map<string, number | null>,
  currency: string,
): string {
  if (!prices.has(dayIso)) return dayIso < today ? "" : "?";
  const price = prices.get(dayIso);
  if (price === null || price === undefined) return "–";
  const symbol = SYMBOLS[currency];
  return symbol ? `${symbol}${price}` : `${currency} ${price}`;
}

/** Grille texte lisible du mois ; `*` marque le ou les jours les moins chers. */
export function renderCalendarText(
  month: string,
  prices: Map<string, number | null>,
  currency: string,
): string {
  const today = todayIso();
  const [yearStr, monthStr] = month.split("-");
  const title = `${MONTH_NAMES[Number(monthStr) - 1]} ${yearStr}`;
  const { dates: bestList } = cheapestDatesOf(prices);
  const best = new Set(bestList);

  const allDays = monthDates(month);
  let width = 6;
  for (const day of prices.keys()) {
    width = Math.max(width, formatCellLabel(day, today, prices, currency).length + 2);
  }

  // Lundi = 0 … Dimanche = 6
  const firstDow = (new Date(`${allDays[0]}T00:00:00Z`).getUTCDay() + 6) % 7;
  const cells: Array<string | null> = [...Array<null>(firstDow).fill(null), ...allDays];
  while (cells.length % 7 !== 0) cells.push(null);

  const lines = [title, WEEKDAYS.map((name) => name.padStart(width)).join("")];
  for (let start = 0; start < cells.length; start += 7) {
    const week = cells.slice(start, start + 7);
    lines.push(
      week
        .map((day) => (day === null ? "" : String(Number(day.slice(8, 10)))).padStart(width))
        .join("")
        .trimEnd(),
    );
    lines.push(
      week
        .map((day) => {
          if (day === null) return "".padStart(width);
          const label = formatCellLabel(day, today, prices, currency) + (best.has(day) ? "*" : "");
          return label.padStart(width);
        })
        .join("")
        .trimEnd(),
    );
  }
  return lines.join("\n");
}

/** Récupère le calendrier des tarifs pour tout un mois. */
export async function fetchMonthCalendar(
  session: GoogleFlightsSession,
  request: PriceCalendarRequest,
): Promise<CalendarResult> {
  const today = todayIso();
  const currency = request.currency ?? "EUR";
  const wantedDates = monthDates(request.month).filter((day) => day >= today);
  if (!wantedDates.length) {
    throw new Error(`Le mois ${request.month} est passé.`);
  }

  const [origin, destination] = await Promise.all([
    resolvePlace(session, request.origin, currency, request.proxy),
    resolvePlace(session, request.destination, currency, request.proxy),
  ]);

  const source = request.source ?? "auto";
  const firstReturn = request.tripDays !== undefined ? addDays(wantedDates[0], request.tripDays) : null;
  const sampleParams: SearchUrlParams = {
    ...request,
    origin: origin.code,
    destination: destination.code,
    departDate: wantedDates[0],
    returnDate: firstReturn,
    currency,
  };

  let prices = new Map<string, number | null>();
  let failedDates: string[] = [];
  let sourceUsed: "picker" | "live" = "live";
  let video: Buffer | null = null;

  const tryPicker = source === "picker" || (source === "auto" && request.tripDays === undefined);
  if (tryPicker) {
    const picked = await fetchViaPicker(
      session,
      sampleParams,
      wantedDates,
      request.tripDays,
      request.proxy,
      request.video ?? false,
    );
    if (picked && picked.prices.size >= Math.ceil(wantedDates.length * 0.5)) {
      prices = picked.prices;
      failedDates = wantedDates.filter((day) => !prices.has(day));
      sourceUsed = "picker";
      video = picked.video;
    } else if (source === "picker") {
      throw new Error(
        "Google a refusé les prix du sélecteur de dates pour ce navigateur. Utilisez source='live' ou 'auto' pour récupérer les prix réels.",
      );
    }
  }

  if (prices.size === 0) {
    const live = await fetchViaLiveSsr(
      session,
      request,
      origin.code,
      destination.code,
      wantedDates,
      request.tripDays,
      request.proxy,
    );
    prices = live.prices;
    failedDates = live.failed;
    sourceUsed = "live";

    // Si une vidéo a été demandée en mode live, filme la page de recherche du jour le moins cher.
    if (request.video && prices.size > 0) {
      const { dates: bestDates } = cheapestDatesOf(prices);
      const showcaseDate = bestDates[0] ?? wantedDates[0];
      const showcaseParams: SearchUrlParams = {
        ...sampleParams,
        departDate: showcaseDate,
        returnDate: request.tripDays !== undefined ? addDays(showcaseDate, request.tripDays) : null,
      };
      const film = await session.withPage(request.proxy, true, async (page) => {
        await session.loadUrl(page, searchUrl(showcaseParams));
        await page.waitForTimeout(2_000);
      });
      video = film.video;
    }
  }

  if (!prices.size) {
    throw new Error(`Le calendrier Google Flights ne donne aucun tarif pour ${request.month}.`);
  }

  const days: CalendarDay[] = wantedDates
    .filter((day) => prices.has(day))
    .map((day) => {
      const returnDate = request.tripDays !== undefined ? addDays(day, request.tripDays) : null;
      return {
        date: day,
        returnDate,
        price: prices.get(day) ?? null,
        url: searchUrl({
          ...request,
          origin: origin.code,
          destination: destination.code,
          departDate: day,
          returnDate,
          currency,
        }),
      };
    });

  const { lowest: cheapestPrice, dates: cheapestDates } = cheapestDatesOf(prices);
  const cheapestUrl = cheapestDates.length
    ? (days.find((day) => day.date === cheapestDates[0])?.url ?? null)
    : null;
  const warning = failedDates.length ? `${failedDates.length} date(s) absente(s) du calendrier Google Flights.` : null;

  return {
    month: request.month,
    origin,
    destination,
    currency,
    sourceUsed,
    days,
    cheapestPrice,
    cheapestDates,
    cheapestUrl,
    failedDates,
    warning,
    calendar: renderCalendarText(request.month, prices, currency),
    video,
  };
}
