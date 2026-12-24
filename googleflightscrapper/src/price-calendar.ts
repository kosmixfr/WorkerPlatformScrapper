/**
 * Calendrier des tarifs sur un mois complet : rapide, fiable et complet.
 *
 *  - Mode `auto` / `live` (défaut) : interroge directement `/travel/flights/search`
 *    en `fetch()` SSR parallèle (6 requêtes simultanées, extraction `ds:1` dans
 *    le navigateur : ~4–6 s pour un mois complet). Fonctionne de manière fiable
 *    en aller simple comme en aller-retour (`tripDays`), avec tous les filtres,
 *    sans dépendre de `GetCalendarPicker` (fréquemment refusé par Google dans
 *    les conteneurs et en aller-retour).
 *  - Mode `picker` (optionnel) : ouvre le sélecteur de dates Google Flights en
 *    une seule page et intercepte `GetCalendarPicker` (avec lecture DOM en repli).
 */

import type { Page, Response } from "playwright-core";

import { addDays, diffDays, monthDates, todayIso } from "./dates";
import { resolvePlace, type ResolvedPlace } from "./flights";
import { parseCalendarPicker, parseShoppingPayloads } from "./parse";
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
  tripDays?: number | null;
  source?: CalendarSource;
  video?: boolean;
  proxy?: Proxy;
};

/** Ouvre le sélecteur de dates sur une page Google Flights et capte `GetCalendarPicker` (ou le DOM). */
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
      await field.waitFor({ state: "visible", timeout: 20_000 });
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

      const wantedSet = new Set(wantedDates);
      const deadline = Date.now() + 12_000;
      let entries: Map<string, number | null> | null = null;

      while (Date.now() < deadline && !entries) {
        if (queue.length === 0) {
          const remaining = Math.max(0, deadline - Date.now());
          await Promise.race([
            new Promise<void>((resolve) => {
              wake = resolve;
            }),
            new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, 2_000))),
          ]);
        }
        while (queue.length > 0 && !entries) {
          const response = queue.shift()!;
          const parsed = parseCalendarPicker(await response.text().catch(() => ""));
          if (parsed && parsed.size > 0) {
            entries = parsed;
            break;
          }
        }
        // Si une première réponse ErrorResponse a déjà été reçue, inutile d'attendre 12 s.
        if (!entries && queue.length === 0 && Date.now() > deadline - 9_000) break;
      }

      const prices = new Map<string, number | null>();
      if (entries) {
        for (const [key, price] of entries) {
          const [start, end] = key.split("|");
          if (!wantedSet.has(start)) continue;
          if (tripDays === undefined) {
            if (!end) prices.set(start, price);
          } else if (end && diffDays(start, end) === tripDays) {
            prices.set(start, price);
          }
        }
      }

      // Repli DOM : si les cellules `[data-iso]` affichent déjà des tarifs visibles.
      if (prices.size === 0) {
        const domEntries = await page
          .evaluate(() => {
            const cells = Array.from(document.querySelectorAll<HTMLElement>("[data-iso]"));
            return cells.map((cell) => ({
              iso: cell.getAttribute("data-iso") ?? "",
              text: cell.innerText ?? "",
              label: cell.getAttribute("aria-label") ?? "",
            }));
          })
          .catch(() => []);
        for (const cell of domEntries) {
          if (!wantedSet.has(cell.iso)) continue;
          const match = /(?:€|\$|£)\s*([\d,]+)/.exec(cell.text) ?? /(\d[\d,]*)\s*(?:euros|dollars|pounds)/i.exec(cell.label);
          if (match) {
            const value = Number(match[1].replace(/,/g, ""));
            if (Number.isFinite(value)) prices.set(cell.iso, value);
          }
        }
      }

      if (!prices.size) return null;
      if (video) await page.waitForTimeout(1_000);
      return prices;
    } finally {
      page.off("response", onResponse);
    }
  });

  if (!run.value) return null;
  return { prices: run.value, video: run.video };
}

/** Récupère le prix réel de chaque jour du mois via `fetchDs1()` SSR parallèle (6 à la fois). */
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
      for (let attempt = 0; attempt < 3 && !done; attempt++) {
        try {
          const response = await session.fetchDs1(path, proxy);
          if (response.status >= 400 || !response.ds1) {
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
            continue;
          }
          const parsed = parseShoppingPayloads([response.ds1], currency);
          const known = parsed.flights
            .map((flight) => flight.price)
            .filter((price): price is number => price !== null);
          prices.set(departDate, known.length ? Math.min(...known) : null);
          done = true;
        } catch (error) {
          if (error instanceof CaptchaRequired) {
            waiting.length = 0;
            throw error;
          }
          if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
          } else {
            failed.push(departDate);
          }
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
  const tripDays = request.tripDays ?? undefined;
  const firstReturn = tripDays !== undefined ? addDays(wantedDates[0], tripDays) : null;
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

  // `picker` est très souvent refusé par Google (surtout en conteneur / proxy / aller-retour) :
  // en mode `auto`, on utilise directement le SSR parallèle `live` (~4-6 s, 100 % fiable et prix exacts).
  if (source === "picker") {
    const picked = await fetchViaPicker(
      session,
      sampleParams,
      wantedDates,
      tripDays,
      request.proxy,
      request.video ?? false,
    );
    if (!picked || picked.prices.size === 0) {
      throw new Error(
        "Google a refusé les prix du sélecteur de dates pour ce navigateur. Utilisez source='auto' ou 'live' pour récupérer les prix réels.",
      );
    }
    prices = picked.prices;
    failedDates = wantedDates.filter((day) => !prices.has(day));
    sourceUsed = "picker";
    video = picked.video;
  } else {
    const live = await fetchViaLiveSsr(
      session,
      request,
      origin.code,
      destination.code,
      wantedDates,
      tripDays,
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
        returnDate: tripDays !== undefined ? addDays(showcaseDate, tripDays) : null,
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
      const returnDate = tripDays !== undefined ? addDays(day, tripDays) : null;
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
  const warning = failedDates.length
    ? `${failedDates.length} date(s) absente(s) du calendrier Google Flights.`
    : cheapestPrice === null
      ? "Aucun vol disponible pour ce mois avec les filtres demandés."
      : null;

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
