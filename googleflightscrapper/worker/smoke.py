"""Essai sans plateforme : python -m worker.smoke [ORIGINE DESTINATION AAAA-MM-JJ [RETOUR]]."""

from __future__ import annotations

import asyncio
import json
import os
import sys
from datetime import date, timedelta
from pathlib import Path

from .flights import FlightBrowser


async def main() -> int:
    args = sys.argv[1:]
    origin, destination, depart = args[:3] if len(args) >= 3 else ("CDG", "JFK", str(date.today() + timedelta(days=45)))
    max_stops = os.getenv("MAX_STOPS")
    browser = FlightBrowser()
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
