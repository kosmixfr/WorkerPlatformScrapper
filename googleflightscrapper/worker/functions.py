"""Fonctions exposées par le worker Google Flights."""

from __future__ import annotations

import asyncio
import logging
import os
import uuid
from datetime import date, timedelta
from typing import Any

from .flights import CaptchaRequired, FlightBrowser
from .platform_worker import PlatformContext, WarmWorker, WorkerError

LOGGER = logging.getLogger("google-flights")
DISPLAY = 99


def _string(description: str, **rules: Any) -> dict[str, Any]:
    return {"type": "string", "description": description, **rules}


def _integer(description: str, **rules: Any) -> dict[str, Any]:
    return {"type": "integer", "description": description, **rules}


def _object(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties) if required is None else required,
        "additionalProperties": False,
    }


AIRPORT = "^[A-Za-z]{3}$"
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
        "cabin": _string("Classe.", enum=["economy", "premium_economy", "business", "first"], default="economy"),
        "maxStops": _integer("Nombre maximal d'escales (0 = direct).", minimum=0, maximum=2),
        "currency": _string("Devise des prix (ISO 4217).", pattern="^[A-Z]{3}$", default="EUR"),
        "maxResults": _integer("Nombre maximal de vols.", minimum=1, maximum=30, default=10),
        "screenshot": {"type": "boolean", "description": "Joindre une capture de la page.", "default": True},
        "useHostProxy": {"type": "boolean", "description": "Utiliser le proxy de l'instance.", "default": True},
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
        "screenshotUrl": {"type": ["string", "null"], "description": "Capture, lien valable 1 h."},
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

    async def search_flights(payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        depart = payload["departDate"]
        raw_back = payload.get("returnDate")
        back = raw_back.strip() if isinstance(raw_back, str) else None
        back = back or None
        if date.fromisoformat(depart) < date.today():
            raise WorkerError(f"La date de départ {depart} est passée.")
        if back and date.fromisoformat(back) < date.fromisoformat(depart):
            raise WorkerError("La date de retour précède la date de départ.")

        proxy = None
        if payload.get("useHostProxy", True):
            assigned = await context.proxy.get()
            if assigned["url"]:
                proxy = {"server": assigned["url"], "username": assigned["token"] or "", "password": ""}

        currency = payload.get("currency", "EUR")
        try:
            url, flights, image = await browser.search(
                proxy=proxy,
                max_results=payload.get("maxResults", 10),
                screenshot=payload.get("screenshot", True),
                origin=payload["origin"].upper(),
                destination=payload["destination"].upper(),
                depart_date=depart,
                return_date=back,
                adults=payload.get("adults", 1),
                cabin=payload.get("cabin", "economy"),
                max_stops=payload.get("maxStops"),
                currency=currency,
            )
        except CaptchaRequired as exc:
            try:
                link = await desktop_url(context)
            except Exception:  # noqa: BLE001
                LOGGER.warning("Lien noVNC indisponible", exc_info=True)
                link = "(ouvrez le bureau de l'instance depuis le dashboard)"
            raise WorkerError(f"{exc} Résolvez-la ici : {link} puis relancez la recherche.") from exc

        screenshot_url = None
        if image:
            key = f"captures/{uuid.uuid4()}.png"
            try:
                await context.kv.set_value(key, image, content_type="image/png")
                # Les écritures KV de la plateforme sont bufferisées (flush ~20 ms) :
                # PublicUrl peut ne pas voir la clé immédiatement après Set.
                for attempt in range(10):
                    try:
                        screenshot_url = (await context.kv.get_public_url(key, expires_in=3600))["url"]
                        break
                    except Exception:
                        if attempt == 9:
                            raise
                        await asyncio.sleep(0.2)
            except Exception:  # noqa: BLE001
                LOGGER.warning("Capture non stockée dans le KV public", exc_info=True)
                screenshot_url = None
        return {
            "url": url,
            "currency": currency,
            "count": len(flights),
            "flights": flights,
            "screenshotUrl": screenshot_url,
        }

    async def open_desktop(_payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        return {"url": await desktop_url(context)}

    async def test_search(_payload: dict[str, Any], context: PlatformContext) -> dict[str, Any]:
        depart = (date.today() + timedelta(days=45)).isoformat()
        result = await search_flights(
            {"origin": "CDG", "destination": "JFK", "departDate": depart, "screenshot": False}, context
        )
        if not any(flight["price"] is not None for flight in result["flights"]):
            raise WorkerError("Aucun vol avec un prix.")
        return {"count": result["count"]}

    worker.expose(
        "search_flights",
        "Cherche des vols sur Google Flights et renvoie prix, horaires, escales et capture.",
        SEARCH_INPUT,
        SEARCH_OUTPUT,
        search_flights,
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
