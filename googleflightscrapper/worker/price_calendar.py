"""Calendrier des tarifs : le prix le plus bas de chaque jour d'un mois.

Les prix sont ceux du sélecteur de dates de Google Flights, lus en une seule page.
"""

from __future__ import annotations

import calendar
from datetime import date, timedelta
from typing import Any

from .flights import FlightBrowser

MONTH_NAMES = [
    "janvier", "février", "mars", "avril", "mai", "juin",
    "juillet", "août", "septembre", "octobre", "novembre", "décembre",
]
WEEKDAYS = ["L", "M", "M", "J", "V", "S", "D"]
SYMBOLS = {"EUR": "€", "USD": "$", "GBP": "£"}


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
) -> tuple[dict[str, int | None], list[str], bytes | None]:
    """Prix par date à venir, dates absentes du calendrier de Google et, avec
    `video`, l'enregistrement WebM du sélecteur de dates."""
    days = [day for day in month_dates(month) if day >= date.today()]
    if not days:
        return {}, [], None
    back = (days[0] + timedelta(days=trip_days)).isoformat() if trip_days is not None else None
    found, recording = await browser.calendar_prices(
        proxy=proxy, video=video, depart_date=days[0].isoformat(), return_date=back, **params
    )
    wanted = [day.isoformat() for day in days]
    prices = {day: found[day] for day in wanted if day in found}
    return prices, [day for day in wanted if day not in found], recording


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
    """Prix ; « – » : aucun prix ; « ? » : date absente du calendrier ; vide : jour passé."""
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
