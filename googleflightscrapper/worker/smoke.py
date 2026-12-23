"""Essai sans plateforme : python -m worker.smoke [ORIGINE DESTINATION AAAA-MM-JJ [RETOUR]].

Avec un mois (AAAA-MM) à la place de la date : calendrier des tarifs.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from datetime import date, timedelta
from pathlib import Path

from .flights import FlightBrowser
from .price_calendar import fetch_month, render_html, render_text


async def main() -> int:
    args = sys.argv[1:]
    origin, destination, depart = args[:3] if len(args) >= 3 else ("CDG", "JFK", str(date.today() + timedelta(days=45)))
    max_stops = os.getenv("MAX_STOPS")
    browser = FlightBrowser()
    if len(depart) == 7:
        try:
            prices, failed, captcha = await fetch_month(browser, depart, origin=origin, destination=destination)
            Path("/tmp/google-flights.png").write_bytes(await browser.render(render_html(depart, prices, "EUR")))
        finally:
            await browser.close()
        print(render_text(depart, prices, "EUR"))
        print("Dates non obtenues :", failed, captcha or "")
        return 0 if prices else 1
    try:
        url, flights, image = await browser.search(
            origin=origin,
            destination=destination,
            depart_date=depart,
            return_date=args[3] if len(args) > 3 else None,
            cabin=os.getenv("CABIN", "economy"),
            adults=int(os.getenv("ADULTS", "1")),
            max_stops=int(max_stops) if max_stops else None,
            max_results=4,
        )
    finally:
        await browser.close()
    if image:
        Path("/tmp/google-flights.png").write_bytes(image)
    print(url)
    print(json.dumps([{k: v for k, v in f.items() if k != "description"} for f in flights], ensure_ascii=False, indent=1))
    return 0 if flights else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
