"""Calendrier des tarifs : le prix le plus bas de chaque jour d'un mois.

Google refuse au navigateur automatisé les appels de son calendrier de dates ;
le mois est donc reconstitué avec une recherche par jour.
"""

from __future__ import annotations

import asyncio
import calendar
import logging
import time
from datetime import date, timedelta
from html import escape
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

# Peu de pages à la fois : les recherches rapprochées déclenchent des CAPTCHA.
CONCURRENCY = 3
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
    **params: Any,
) -> tuple[dict[str, int | None], list[str], CaptchaRequired | None]:
    """Prix par date à venir, dates non obtenues, et CAPTCHA rencontré le cas échéant."""
    prices: dict[str, int | None] = {}
    failed: list[str] = []
    captcha: CaptchaRequired | None = None
    limit = asyncio.Semaphore(CONCURRENCY)
    deadline = time.monotonic() + DEADLINE_SECONDS

    async def fetch(day: date) -> None:
        nonlocal captcha
        async with limit:
            back = (day + timedelta(days=trip_days)).isoformat() if trip_days is not None else None
            # Google répond parfois « Oops » : un second essai suffit en général.
            for _attempt in range(2):
                if captcha is not None or time.monotonic() > deadline:
                    break
                try:
                    prices[day.isoformat()] = await browser.cheapest_price(
                        proxy=proxy, depart_date=day.isoformat(), return_date=back, **params
                    )
                    return
                except CaptchaRequired as exc:
                    captcha = exc
                except (RuntimeError, PlaywrightError) as exc:
                    LOGGER.warning("Tarif du %s indisponible : %s", day, exc)
            failed.append(day.isoformat())

    await asyncio.gather(*(fetch(day) for day in month_dates(month) if day >= date.today()))
    return dict(sorted(prices.items())), sorted(failed), captcha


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


def render_html(month: str, prices: dict[str, int | None], currency: str) -> str:
    best = set(cheapest_dates(prices))
    cells = []
    for week in _weeks(month):
        for day in week:
            if day is None:
                cells.append("<div></div>")
                continue
            style = "best" if day.isoformat() in best else ""
            past = " past" if day < date.today() else ""
            cells.append(
                f'<div class="day{past}"><b>{day.day}</b>'
                f'<span class="{style}">{escape(_label(day, prices, currency))}</span></div>'
            )
    head = "".join(f'<div class="head">{name}</div>' for name in WEEKDAYS)
    return f"""<!doctype html><html lang="fr"><meta charset="utf-8"><style>
body {{ margin: 0; font-family: Roboto, Arial, sans-serif; }}
#calendar {{ width: 362px; padding: 4px 0 12px; background: #36373a; color: #e8eaed; }}
h1 {{ margin: 4px 0 18px; font-size: 20px; font-weight: 400; text-align: center; }}
.grid {{ display: grid; grid-template-columns: repeat(7, 48px); justify-content: center; text-align: center; }}
.head {{ font-size: 14px; color: #bdc1c6; margin-bottom: 10px; }}
.day {{ height: 52px; font-size: 14px; }}
.day b {{ display: block; font-weight: 500; }}
.day span {{ font-size: 11px; color: #bdc1c6; }}
.day span.best {{ color: #81c995; border-bottom: 1px dotted #81c995; }}
.past {{ color: #70757a; }}
</style><div id="calendar"><h1>{_title(month)}</h1><div class="grid">{head}{"".join(cells)}</div></div></html>"""
