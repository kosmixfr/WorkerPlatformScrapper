"""Calendrier des tarifs : le prix le plus bas de chaque jour d'un mois.

Les prix sont lus dans le sélecteur de dates de Google, en une page. Google les
refuse parfois au navigateur automatisé : le mois (ou les dates manquantes) est
alors reconstitué avec une recherche par jour.
"""

from __future__ import annotations

import asyncio
import calendar
import logging
import os
import tempfile
import time
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from patchright.async_api import Error as PlaywrightError

from .flights import CaptchaRequired, FlightBrowser

LOGGER = logging.getLogger("google-flights")

MONTH_NAMES = [
    "janvier", "février", "mars", "avril", "mai", "juin",
    "juillet", "août", "septembre", "octobre", "novembre", "décembre",
]
WEEKDAYS = ["L", "M", "M", "J", "V", "S", "D"]
SYMBOLS = {"EUR": "€", "USD": "$", "GBP": "£"}

# Pages chargées en même temps. Plus : plus rapide, mais davantage de mémoire et
# de risque de CAPTCHA.
CONCURRENCY = int(os.getenv("GOOGLE_FLIGHTS_CONCURRENCY", "6"))
# Aucune nouvelle recherche passé ce délai (la plateforme coupe à 180 s).
DEADLINE_SECONDS = 140.0


def month_dates(month: str) -> list[date]:
    year, number = (int(part) for part in month.split("-"))
    return [date(year, number, day) for day in range(1, calendar.monthrange(year, number)[1] + 1)]


async def fetch_month(
    browser: FlightBrowser,
    month: str,
    *,
    trip_days: int | None = None,
    proxy: dict[str, str] | None = None,
    video: bool = False,
    **params: Any,
) -> tuple[dict[str, int | None], list[str], CaptchaRequired | None, bytes | None]:
    """Prix par date à venir, dates non obtenues, CAPTCHA rencontré le cas échéant et,
    avec `video`, l'enregistrement WebM du sélecteur de dates (ou, à défaut, de
    l'une des recherches)."""
    prices: dict[str, int | None] = {}
    failed: list[str] = []
    captcha: CaptchaRequired | None = None
    recording: bytes | None = None
    filming = False
    limit = asyncio.Semaphore(CONCURRENCY)
    deadline = time.monotonic() + DEADLINE_SECONDS

    async def fetch(day: date, directory: str) -> None:
        nonlocal captcha, recording, filming
        async with limit:
            back = (day + timedelta(days=trip_days)).isoformat() if trip_days is not None else None
            # Google répond parfois « Oops » : un second essai suffit en général.
            for _attempt in range(2):
                if captcha is not None or time.monotonic() > deadline:
                    break
                # Une seule page filmée à la fois, jusqu'à la première recherche réussie.
                path = None
                if video and recording is None and not filming:
                    filming = True
                    path = Path(directory) / f"{day.isoformat()}.webm"
                try:
                    prices[day.isoformat()] = await browser.cheapest_price(
                        proxy=proxy, video=path, depart_date=day.isoformat(), return_date=back, **params
                    )
                    if path is not None and path.is_file():
                        recording = path.read_bytes()
                    return
                except CaptchaRequired as exc:
                    captcha = exc
                except (RuntimeError, PlaywrightError) as exc:
                    LOGGER.warning("Tarif du %s indisponible : %s", day, exc)
                finally:
                    if path is not None:
                        filming = False
            failed.append(day.isoformat())

    days = [day for day in month_dates(month) if day >= date.today()]
    if days:
        first = days[0]
        back = (first + timedelta(days=trip_days)).isoformat() if trip_days is not None else None
        try:
            found, recording = await browser.calendar_prices(
                proxy=proxy, video=video, depart_date=first.isoformat(), return_date=back, **params
            )
            prices = {day.isoformat(): found[day.isoformat()] for day in days if day.isoformat() in found}
        except CaptchaRequired as exc:
            captcha = exc
        except (RuntimeError, PlaywrightError) as exc:
            LOGGER.warning("Sélecteur de dates indisponible : %s", exc)

    missing = [day for day in days if day.isoformat() not in prices]
    if missing:
        LOGGER.info("%d date(s) à chercher une par une.", len(missing))
    with tempfile.TemporaryDirectory() as directory:
        await asyncio.gather(*(fetch(day, directory) for day in missing))
    return dict(sorted(prices.items())), sorted(failed), captcha, recording


def cheapest_dates(prices: dict[str, int | None]) -> list[str]:
    known = {day: price for day, price in prices.items() if price is not None}
    lowest = min(known.values(), default=None)
    return [day for day, price in known.items() if price == lowest]


def _title(month: str) -> str:
    year, number = month.split("-")
    return f"{MONTH_NAMES[int(number) - 1]} {year}"


def _weeks(month: str) -> list[list[date | None]]:
    days: list[date | None] = list(month_dates(month))
    cells = [None] * days[0].weekday() + days
    cells += [None] * (-len(cells) % 7)
    return [cells[start : start + 7] for start in range(0, len(cells), 7)]


def _label(day: date, prices: dict[str, int | None], currency: str) -> str:
    """Prix ; « – » : aucun vol ; « ? » : tarif non obtenu ; vide : jour passé."""
    if day.isoformat() not in prices:
        return "" if day < date.today() else "?"
    price = prices[day.isoformat()]
    return "–" if price is None else f"{SYMBOLS.get(currency, currency + ' ')}{price}"


def render_text(month: str, prices: dict[str, int | None], currency: str) -> str:
    """Grille en texte ; « * » marque le ou les jours les moins chers."""
    best = set(cheapest_dates(prices))
    width = max([6] + [len(_label(date.fromisoformat(day), prices, currency)) + 2 for day in prices])
    lines = [_title(month), "".join(name.rjust(width) for name in WEEKDAYS)]
    for week in _weeks(month):
        lines.append("".join(("" if day is None else str(day.day)).rjust(width) for day in week))
        lines.append("".join(
            ("" if day is None else _label(day, prices, currency) + ("*" if day.isoformat() in best else "")).rjust(width)
            for day in week
        ))
    return "\n".join(line.rstrip() for line in lines)
