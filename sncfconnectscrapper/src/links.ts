/**
 * Liens vers sncf-connect.com, à ouvrir par une personne.
 *
 * `/redirect` lance la recherche à la date et à l'heure données. Il ne transporte
 * ni les voyageurs, ni les cartes, ni « trajets directs » : la page s'ouvre pour
 * un adulte sans carte. Il n'existe pas de lien vers un billet ou un train précis.
 */

export type Endpoint = { codes: { type: string; value: string }[] };

const transporterCode = (place: Endpoint) => place.codes.find((code) => code.type === "RESARAIL")?.value;

/** « 2027-01-16T08:00 » → « 2027-01-16-08-00 ». */
const stamp = (local: string) => local.slice(0, 16).replace(/[T:]/g, "-");

/** Résultats du trajet à partir de `departure` (heure de Paris) ; null sans code de gare. */
export function searchLink(origin: Endpoint, destination: Endpoint, departure: string, back?: string): string | null {
  const from = transporterCode(origin);
  const to = transporterCode(destination);
  if (!from || !to) return null;
  const query = new URLSearchParams({
    redirection_type: "SEARCH",
    origin_transporter_code: from,
    destination_transporter_code: to,
    outward_date: stamp(departure),
    ...(back ? { inward_date: stamp(back) } : {}),
  });
  return `https://www.sncf-connect.com/redirect?${query}`;
}
