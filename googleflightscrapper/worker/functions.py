"""Fonctions exposées par le worker Google Flights."""

from __future__ import annotations

import asyncio
import logging
import os
import time
import uuid
from datetime import date, timedelta
from typing import Any

from patchright.async_api import Error as PlaywrightError

from .flights import CaptchaRequired, FlightBrowser
from .platform_worker import PlatformContext, WarmWorker, WorkerError
from .price_calendar import cheapest_dates, fetch_month, render_text

LOGGER = logging.getLogger("google-flights")
DISPLAY = 99
# La plateforme coupe un appel à 180 s : la vidéo du calendrier doit finir avant.
CALENDAR_VIDEO_DEADLINE = 170.0


def _string(description: str, **rules: Any) -> dict[str, Any]:
    return {"type": "string", "description": description, **rules}


def _integer(description: str, **rules: Any) -> dict[str, Any]:
    return {"type": "integer", "description": description, **rules}


def _boolean(description: str, default: bool = False) -> dict[str, Any]:
    return {"type": "boolean", "description": description, "default": default}


def _code_list(description: str, pattern: str) -> dict[str, Any]:
    return {
        "type": "array",
        "description": description,
        "items": {"type": "string", "pattern": pattern},
        "maxItems": 20,
    }


def _object(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties) if required is None else required,
        "additionalProperties": False,
    }


AIRPORT = "^[A-Za-z]{3}$"
AIRLINE = "^[A-Za-z0-9_]{2,20}$"
ISO_DATE = r"^\d{4}-\d{2}-\d{2}$"

SEARCH_INPUT = _object(
    {
        "origin": _string("Départ : code IATA d'aéroport (ex. CDG).", pattern=AIRPORT),
        "destination": _string("Arrivée : code IATA d'aéroport (ex. JFK).", pattern=AIRPORT),
        "departDate": _string("Date de départ, AAAA-MM-JJ.", pattern=ISO_DATE),
        "returnDate": {
            "type": ["string", "null"],
            "description": "Date de retour, AAAA-MM-JJ. Absente, vide ou nulle : aller simple.",
            "pattern": r"^$|^\d{4}-\d{2}-\d{2}$",
        },
        "adults": _integer("Nombre d'adultes.", minimum=1, maximum=9, default=1),
        "children": _integer("Nombre d'enfants (2 à 11 ans).", minimum=0, maximum=8, default=0),
        "infantsInSeat": _integer("Nombre de nourrissons avec siège.", minimum=0, maximum=8, default=0),
        "infantsOnLap": _integer("Nombre de nourrissons sur les genoux (au plus un par adulte).", minimum=0, maximum=8, default=0),
        "cabin": _string("Classe.", enum=["economy", "premium_economy", "business", "first"], default="economy"),
        "maxStops": _integer(
            "Nombre maximal d'escales par trajet (0 = direct, 1 = 1 escale max, 2 = 2 escales max).",
            minimum=0,
            maximum=2,
        ),
        "airlines": _code_list(
            "Compagnies à inclure : codes IATA (ex. AF, DL) ou alliances (ONEWORLD, SKYTEAM, STAR_ALLIANCE).",
            AIRLINE,
        ),
        "excludeAirlines": _code_list(
            "Compagnies à exclure : codes IATA ou alliances (ONEWORLD, SKYTEAM, STAR_ALLIANCE).",
            AIRLINE,
        ),
        "connectingAirports": _code_list(
            "Aéroports d'escale autorisés (codes IATA, ex. AMS, CDG).",
            AIRPORT,
        ),
        "excludeConnectingAirports": _code_list(
            "Aéroports d'escale à exclure (codes IATA, ex. IST, FRA).",
            AIRPORT,
        ),
        "earliestDepartureHour": _integer("Heure locale de départ minimale (0-23, incluse).", minimum=0, maximum=23),
        "latestDepartureHour": _integer("Heure locale de départ maximale (0-23, incluse).", minimum=0, maximum=23),
        "earliestArrivalHour": _integer("Heure locale d'arrivée minimale (0-23, incluse).", minimum=0, maximum=23),
        "latestArrivalHour": _integer("Heure locale d'arrivée maximale (0-23, incluse).", minimum=0, maximum=23),
        "maxDurationMinutes": _integer(
            "Durée totale maximale du trajet, en minutes (ex. 720 = 12 h).",
            minimum=1,
            maximum=10080,
        ),
        "minLayoverMinutes": _integer("Durée minimale d'escale, en minutes.", minimum=0, maximum=10080),
        "maxLayoverMinutes": _integer("Durée maximale d'escale, en minutes.", minimum=0, maximum=10080),
        "lessEmissionsOnly": _boolean("N'afficher que les vols à émissions réduites.", default=False),
        "maxPrice": _integer("Prix maximal affiché, dans la devise choisie.", minimum=1, maximum=100000000),
        "carryOnBags": _integer("Nombre de bagages cabine à inclure dans les prix.", minimum=0, maximum=9, default=0),
        "checkedBags": _integer("Nombre de bagages en soute à inclure dans les prix.", minimum=0, maximum=9, default=0),
        "hideSeparateAndSelfTransfer": _boolean(
            "Masquer les billets séparés et les correspondances autogérées.", default=False
        ),
        "excludeBasicEconomy": _boolean("Exclure les tarifs Basic Economy.", default=False),
        "currency": _string("Devise des prix (ISO 4217).", pattern="^[A-Z]{3}$", default="EUR"),
        "maxResults": _integer("Nombre maximal de vols.", minimum=1, maximum=30, default=10),
        "video": _boolean("Joindre une vidéo (WebM) de la recherche dans le navigateur."),
        "useHostProxy": _boolean("Utiliser le proxy de l'instance.", default=True),
    },
    required=["origin", "destination", "departDate"],
)

FLIGHT = _object(
    {
        "price": {"type": ["integer", "null"], "description": "Prix total, tous passagers (aller-retour compris)."},
        "airlines": _string("Compagnie(s)."),
        "stops": _integer("Nombre d'escales."),
        "departureAirport": _string("Aéroport de départ."),
        "departure": _string("Départ, heure locale."),
        "arrivalAirport": _string("Aéroport d'arrivée."),
        "arrival": _string("Arrivée, heure locale."),
        "durationMinutes": _integer("Durée totale en minutes."),
        "description": _string("Libellé complet de Google (escales comprises)."),
    }
)

SEARCH_OUTPUT = _object(
    {
        "url": _string("Page Google Flights consultée."),
        "currency": _string("Devise des prix."),
        "count": _integer("Nombre de vols renvoyés."),
        "flights": {
            "type": "array",
            "items": FLIGHT,
            "description": "Vols dans l'ordre de Google. En aller-retour : les vols aller.",
        },
        "videoUrl": {"type": ["string", "null"], "description": "Vidéo de la recherche, lien public valable 1 h."},
    }
)

# Mêmes passagers et filtres que la recherche, pour un mois entier.
CALENDAR_INPUT = _object(
    {
        "month": _string("Mois à afficher, AAAA-MM.", pattern=r"^\d{4}-(0[1-9]|1[0-2])$"),
        "tripDays": _integer(
            "Aller-retour : nombre de jours entre l'aller et le retour. Absent : aller simple.",
            minimum=0,
            maximum=90,
        ),
        **{
            name: rule
            for name, rule in SEARCH_INPUT["properties"].items()
            if name not in ("departDate", "returnDate", "maxResults")
        },
        "video": _boolean("Joindre une vidéo (WebM) de la recherche de la date la moins chère."),
    },
    required=["origin", "destination", "month"],
)

CALENDAR_OUTPUT = _object(
    {
        "month": _string("Mois affiché."),
        "currency": _string("Devise des prix."),
        "days": {
            "type": "array",
            "items": _object(
                {
                    "date": _string("Date de départ."),
                    "price": {"type": ["integer", "null"], "description": "Prix le plus bas ; null si aucun vol."},
                }
            ),
            "description": "Jours à venir dont le tarif a été obtenu.",
        },
        "cheapestPrice": {"type": ["integer", "null"], "description": "Prix le plus bas du mois."},
        "cheapestDates": {"type": "array", "items": {"type": "string"}, "description": "Dates à ce prix."},
        "failedDates": {"type": "array", "items": {"type": "string"}, "description": "Dates non obtenues."},
        "warning": {"type": ["string", "null"], "description": "Raison d'un calendrier incomplet."},
        "calendar": _string("Calendrier en texte ; « * » marque le moins cher."),
        "videoUrl": {
            "type": ["string", "null"],
            "description": "Vidéo de la recherche de la date la moins chère, lien public valable 1 h.",
        },
    }
)


def build_worker() -> WarmWorker:
    worker = WarmWorker(
        worker_id=os.getenv("WORKER_ID", "google-flights"),
        grpc_address=os.getenv("PLATFORM_GRPC_ADDRESS", "127.0.0.1:50051"),
        worker_key=os.getenv("PLATFORM_WORKER_KEY", ""),
    )
    browser = FlightBrowser()
    worker.browser = browser  # fermé par __main__ à l'arrêt

    async def desktop_url(context: PlatformContext) -> str:
        result = await context.request("desktop.open", {"display": DISPLAY})
        return result["url"]

    async def captcha_error(exc: CaptchaRequired, context: PlatformContext) -> str:
        try:
            link = await desktop_url(context)
        except Exception:  # noqa: BLE001
            LOGGER.warning("Lien noVNC indisponible", exc_info=True)
            link = "(ouvrez le bureau de l'instance depuis le dashboard)"
        return f"{exc} Résolvez-la ici : {link} puis relancez la recherche."

    def search_params(payload: dict[str, Any]) -> dict[str, Any]:
        """Vérifie passagers et filtres, et les traduit pour `search_url`."""
        adults = int(payload.get("adults", 1))
        children = int(payload.get("children", 0))
        infants_in_seat = int(payload.get("infantsInSeat", 0))
        infants_on_lap = int(payload.get("infantsOnLap", 0))
        if adults + children + infants_in_seat + infants_on_lap > 9:
            raise WorkerError("Le nombre total de passagers ne peut pas dépasser 9.")
        if infants_on_lap > adults:
            raise WorkerError("Il faut au moins un adulte par nourrisson sur les genoux.")

        earliest_departure = payload.get("earliestDepartureHour")
        latest_departure = payload.get("latestDepartureHour")
        earliest_arrival = payload.get("earliestArrivalHour")
        latest_arrival = payload.get("latestArrivalHour")
        if (
            earliest_departure is not None
            and latest_departure is not None
            and earliest_departure > latest_departure
        ):
            raise WorkerError("earliestDepartureHour doit être inférieur ou égal à latestDepartureHour.")
        if (
            earliest_arrival is not None
            and latest_arrival is not None
            and earliest_arrival > latest_arrival
        ):
            raise WorkerError("earliestArrivalHour doit être inférieur ou égal à latestArrivalHour.")
        min_layover = payload.get("minLayoverMinutes")
        max_layover = payload.get("maxLayoverMinutes")
        if min_layover is not None and max_layover is not None and min_layover > max_layover:
            raise WorkerError("minLayoverMinutes doit être inférieur ou égal à maxLayoverMinutes.")

        return dict(
            origin=payload["origin"].upper(),
            destination=payload["destination"].upper(),
            adults=adults,
            children=children,
            infants_in_seat=infants_in_seat,
            infants_on_lap=infants_on_lap,
            cabin=payload.get("cabin", "economy"),
            max_stops=payload.get("maxStops"),
            airlines=payload.get("airlines"),
            exclude_airlines=payload.get("excludeAirlines"),
            earliest_departure_hour=earliest_departure,
            latest_departure_hour=latest_departure,
            earliest_arrival_hour=earliest_arrival,
            latest_arrival_hour=latest_arrival,
            max_duration_minutes=payload.get("maxDurationMinutes"),
            connecting_airports=payload.get("connectingAirports"),
            exclude_connecting_airports=payload.get("excludeConnectingAirports"),
            min_layover_minutes=min_layover,
            max_layover_minutes=max_layover,
            less_emissions_only=bool(payload.get("lessEmissionsOnly", False)),
            max_price=payload.get("maxPrice"),
            carry_on_bags=int(payload.get("carryOnBags", 0)),
            checked_bags=int(payload.get("checkedBags", 0)),
            hide_separate_and_self_transfer=bool(payload.get("hideSeparateAndSelfTransfer", False)),
            exclude_basic_economy=bool(payload.get("excludeBasicEconomy", False)),
            currency=payload.get("currency", "EUR"),
        )

    async def host_proxy(payload: dict[str, Any], context: PlatformContext) -> dict[str, str] | None:
        if payload.get("useHostProxy", True):
            assigned = await context.proxy.get()
            if assigned["url"]:
                return {"server": assigned["url"], "username": assigned["token"] or "", "password": ""}
        return None

    async def store_video(video: bytes, context: PlatformContext) -> str | None:
        key = f"videos/{uuid.uuid4()}.webm"
        try:
            await context.kv.set_value(key, video, content_type="video/webm")
            # Les écritures KV de la plateforme sont bufferisées (flush ~20 ms) :
            # PublicUrl peut ne pas voir la clé immédiatement après Set.
            for attempt in range(10):
                try:
                    return (await context.kv.get_public_url(key, expires_in=3600))["url"]
                except Exception:
                    if attempt == 9:
                        raise
                    await asyncio.sleep(0.2)
        except Exception:  # noqa: BLE001
            LOGGER.warning("Vidéo non stockée dans le KV public", exc_info=True)
        return None

    async def search_flights(payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        depart = payload["departDate"]
        raw_back = payload.get("returnDate")
        back = raw_back.strip() if isinstance(raw_back, str) else None
        back = back or None
        if date.fromisoformat(depart) < date.today():
            raise WorkerError(f"La date de départ {depart} est passée.")
        if back and date.fromisoformat(back) < date.fromisoformat(depart):
            raise WorkerError("La date de retour précède la date de départ.")

        params = search_params(payload)
        proxy = await host_proxy(payload, context)
        try:
            url, flights, video = await browser.search(
                proxy=proxy,
                max_results=payload.get("maxResults", 10),
                video=payload.get("video", False),
                depart_date=depart,
                return_date=back,
                **params,
            )
        except CaptchaRequired as exc:
            raise WorkerError(await captcha_error(exc, context)) from exc

        return {
            "url": url,
            "currency": params["currency"],
            "count": len(flights),
            "flights": flights,
            "videoUrl": await store_video(video, context) if video else None,
        }

    async def price_calendar(payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        month = payload["month"]
        today = date.today()
        if month < today.isoformat()[:7]:
            raise WorkerError(f"Le mois {month} est passé.")
        started = time.monotonic()
        params = search_params(payload)
        proxy = await host_proxy(payload, context)
        prices, failed, captcha = await fetch_month(
            browser, month, trip_days=payload.get("tripDays"), proxy=proxy, **params
        )
        warning = None
        if captcha is not None:
            warning = await captcha_error(captcha, context)
        elif failed:
            warning = f"{len(failed)} date(s) sans tarif (erreur Google ou délai dépassé)."
        if not prices:
            raise WorkerError(warning or "Aucun tarif obtenu.")

        currency = params["currency"]
        best = cheapest_dates(prices)
        video = None
        remaining = CALENDAR_VIDEO_DEADLINE - (time.monotonic() - started)
        if payload.get("video", False) and best and captcha is None and remaining > 5:
            # Une page par jour : on ne filme que la recherche de la date la moins chère.
            trip_days = payload.get("tripDays")
            back = None
            if trip_days is not None:
                back = (date.fromisoformat(best[0]) + timedelta(days=trip_days)).isoformat()
            try:
                _, _, video = await asyncio.wait_for(
                    browser.search(proxy=proxy, video=True, depart_date=best[0], return_date=back, **params),
                    timeout=remaining,
                )
            except (asyncio.TimeoutError, RuntimeError, PlaywrightError):
                LOGGER.warning("Vidéo du calendrier non enregistrée.", exc_info=True)
        return {
            "month": month,
            "currency": currency,
            "days": [{"date": day, "price": price} for day, price in prices.items()],
            "cheapestPrice": prices[best[0]] if best else None,
            "cheapestDates": best,
            "failedDates": failed,
            "warning": warning,
            "calendar": render_text(month, prices, currency),
            "videoUrl": await store_video(video, context) if video else None,
        }

    async def open_desktop(_payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        return {"url": await desktop_url(context)}

    async def test_search(_payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        depart = (date.today() + timedelta(days=45)).isoformat()
        result = await search_flights(
            {"origin": "CDG", "destination": "JFK", "departDate": depart}, context
        )
        if not any(flight["price"] is not None for flight in result["flights"]):
            raise WorkerError("Aucun vol avec un prix.")
        return {"count": result["count"]}

    worker.expose(
        "search_flights",
        "Cherche des vols sur Google Flights avec tous les filtres (compagnies, escales, horaires, durée, prix, bagages, émissions) et renvoie prix, horaires, escales et vidéo en option.",
        SEARCH_INPUT,
        SEARCH_OUTPUT,
        search_flights,
    )
    worker.expose(
        "price_calendar",
        "Calendrier des tarifs d'un mois : le prix le plus bas de chaque jour de départ, en données et en texte, avec vidéo en option.",
        CALENDAR_INPUT,
        CALENDAR_OUTPUT,
        price_calendar,
    )
    worker.expose(
        "open_desktop",
        "Lien noVNC (1 h) pour voir le navigateur en direct et résoudre un CAPTCHA à la main.",
        _object({}),
        _object({"url": _string("Adresse noVNC à ouvrir.")}),
        open_desktop,
    )
    worker.expose(
        "test_search",
        "Vérifie qu'une recherche Paris → New York dans 45 jours renvoie des vols avec un prix.",
        _object({}),
        _object({"count": _integer("Nombre de vols trouvés.")}),
        test_search,
        is_test=True,
    )
    return worker
