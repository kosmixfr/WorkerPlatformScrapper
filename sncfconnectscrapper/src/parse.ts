/** Traduction des réponses JSON de SNCF Connect en résultats stables. */

import { addDays, addMinutes } from "./dates";

export type Leg = {
  from: string;
  to: string;
  departure: string;
  arrival: string;
  transporter: string;
  number: string;
};

export type Offer = {
  travelClass: 1 | 2;
  fare: string;
  flexibility: string;
  price: number | null;
  message: string | null;
  requiresCard: boolean;
};

export type Train = {
  id: string;
  departureStation: string;
  arrivalStation: string;
  departure: string;
  arrival: string;
  durationMinutes: number;
  connections: number;
  description: string;
  trainNumbers: string[];
  legs: Leg[];
  bookable: boolean;
  status: string | null;
  price: number | null;
  secondClassPrice: number | null;
  firstClassPrice: number | null;
  offers: Offer[];
};

export type DayPrice = { date: string; price: number | null };

export type SiteLink = { label: string; url: string };

/** « 1 065,60 € » → 1065.6 ; null si le libellé ne contient pas de prix. */
export function parsePrice(label: unknown): number | null {
  if (typeof label !== "string") return null;
  const match = /\d+(?:[.,]\d+)?/.exec(label.replace(/\s/g, ""));
  return match ? Number(match[0].replace(",", ".")) : null;
}

/** « 5h07 », « 45 min » ou « 1j 2h05 » → minutes. */
export function parseDuration(label: string): number {
  const days = /(\d+)\s*j/.exec(label)?.[1] ?? "0";
  const hours = /(\d+)\s*h\s*(\d*)/.exec(label);
  const minutes = hours ? hours[2] : /(\d+)\s*min/.exec(label)?.[1];
  return Number(days) * 1440 + Number(hours?.[1] ?? 0) * 60 + Number(minutes || 0);
}

function parseLegs(proposal: any): Leg[] {
  return (proposal.globalTimeline?.steps ?? []).flatMap((step: any) => {
    const train = step.train;
    if (!train) return [];
    return [{
      from: train.departure?.stationLabel ?? "",
      to: train.arrival?.stationLabel ?? "",
      departure: train.departure?.timeLabel ?? "",
      arrival: train.arrival?.timeLabel ?? "",
      transporter: train.transporter?.description || train.transporter?.logo || "",
      number: String(train.transporter?.number ?? "").replace(/^n°\s*/, ""),
    }];
  });
}

function parseOffers(comfort: any, travelClass: 1 | 2): Offer[] {
  return (comfort?.offers ?? []).map((offer: any) => ({
    travelClass,
    fare: offer.travelersFares?.[0]?.segmentFares?.[0]?.fareName ?? offer.header?.subtitle ?? "",
    flexibility: offer.title ?? "",
    price: parsePrice(offer.priceLabel),
    message: (offer.messages ?? []).map((item: any) => item.message).filter(Boolean).join(" ") || null,
    // « PUSH » : le site affiche ce que coûterait le billet avec une carte non déclarée.
    requiresCard: offer.type === "PUSH",
  }));
}

export function parseTrain(proposal: any): Train {
  // travelId : « 2027-01-16T05:21_8602, 6175 » (départ, puis numéros des trains).
  const [departure = "", numbers = ""] = String(proposal.travelId).split("_");
  const durationMinutes = parseDuration(proposal.durationLabel ?? "");
  const legs = parseLegs(proposal);
  const bookable = proposal.status?.isBookable !== false;
  const secondClassPrice = parsePrice(proposal.secondComfortClassOffers?.bestPriceLabel);
  const firstClassPrice = parsePrice(proposal.firstComfortClassOffers?.bestPriceLabel);
  const prices = [secondClassPrice, firstClassPrice].filter((price) => price !== null);
  return {
    id: proposal.travelId,
    departureStation: proposal.departure?.originStationLabel ?? "",
    arrivalStation: proposal.arrival?.destinationStationLabel ?? "",
    departure: departure.slice(0, 16),
    arrival: addMinutes(departure.slice(0, 16), durationMinutes),
    durationMinutes,
    connections: Math.max(legs.length - 1, 0),
    description: proposal.transporterDescription ?? "",
    trainNumbers: numbers ? numbers.split(",").map((number) => number.trim()) : [],
    legs,
    bookable,
    status: proposal.status?.label ?? null,
    price: parsePrice(proposal.bestPriceLabel) ?? (prices.length ? Math.min(...prices) : null),
    secondClassPrice,
    firstClassPrice,
    offers: [
      ...parseOffers(proposal.secondComfortClassOffers, 2),
      ...parseOffers(proposal.firstComfortClassOffers, 1),
    ],
  };
}

export function parseMessages(longDistance: any): string[] {
  const proposals = longDistance?.proposals;
  const messages = [
    ...(proposals?.messages ?? []).map((item: any) => item.message),
    ...(proposals?.warnings ?? []).map((item: any) => item.description),
    ...(longDistance?.informationBanners ?? []).map((item: any) => item.title),
  ];
  return [...new Set(messages.filter((message): message is string => Boolean(message)))];
}

/** Liens proposés par les bandeaux du site (accompagnement d'enfants, travaux…). */
export function parseLinks(longDistance: any): SiteLink[] {
  const banners: any[] = longDistance?.informationBanners ?? [];
  return banners.flatMap((banner) =>
    (banner.actions ?? []).flatMap((action: any) =>
      /^https:\/\//.test(action.url ?? "") ? [{ label: banner.title || action.text, url: action.url }] : [],
    ),
  );
}

/**
 * Bandeau des 7 jours autour de la date demandée. Les jours se suivent : la date
 * de chacun se déduit de sa distance au jour recherché (`departureDay`).
 */
export function parseBestPrices(longDistance: any, requested: string): DayPrice[] {
  const days: any[] = longDistance?.proposals?.bestPrices ?? [];
  const anchor = days.findIndex((day) => day.departureDay);
  if (anchor < 0) return [];
  return days.map((day, index) => ({ date: addDays(requested, index - anchor), price: parsePrice(day.priceLabel) }));
}
