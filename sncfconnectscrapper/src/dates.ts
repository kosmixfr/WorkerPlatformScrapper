/** Dates : SNCF Connect affiche l'heure de Paris et attend des instants UTC. */

const PARIS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** Instant → « AAAA-MM-JJTHH:MM » à Paris. */
export function parisDateTime(instant: Date): string {
  const parts = Object.fromEntries(PARIS.formatToParts(instant).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export const parisToday = (): string => parisDateTime(new Date()).slice(0, 10);

/** « AAAA-MM-JJTHH:MM » à Paris → instant (heure d'été comprise). */
export function fromParis(local: string): Date {
  const naive = Date.parse(`${local}:00Z`);
  const offset = (instant: number) => Date.parse(`${parisDateTime(new Date(instant))}:00Z`) - instant;
  // Deuxième passe : le décalage peut changer entre l'estimation et l'instant réel.
  return new Date(naive - offset(naive - offset(naive)));
}

export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Vrai si la chaîne « AAAA-MM-JJ » désigne un jour qui existe. */
export function isDate(date: string): boolean {
  const value = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(value.getTime()) && value.toISOString().startsWith(date);
}

/** Heure murale + durée (négligeant un changement d'heure en cours de trajet). */
export function addMinutes(local: string, minutes: number): string {
  return new Date(Date.parse(`${local}:00Z`) + minutes * 60_000).toISOString().slice(0, 16);
}
