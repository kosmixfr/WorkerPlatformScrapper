"""Construction de l'URL de recherche Google Flights.

La recherche est portée par le paramètre `tfs` : un message protobuf encodé en
base64url. Les champs de filtres (escales, compagnies, horaires, durée, prix,
bagages, etc.) suivent le schéma reverse-engineered de l'interface web.
"""

from __future__ import annotations

import base64
from typing import Iterable
from urllib.parse import urlencode

CABINS = {"economy": 1, "premium_economy": 2, "business": 3, "first": 4}
PASSENGERS = {"adult": 1, "child": 2, "infant_in_seat": 3, "infant_on_lap": 4}


def _varint(value: int) -> bytes:
    out = bytearray()
    while value > 0x7F:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def _int(field: int, value: int) -> bytes:
    return _varint(field << 3) + _varint(value)


def _bool(field: int, value: bool) -> bytes:
    return _int(field, 1 if value else 0)


def _bytes(field: int, value: str | bytes) -> bytes:
    payload = value.encode() if isinstance(value, str) else value
    return _varint((field << 3) | 2) + _varint(len(payload)) + payload


def _codes(values: Iterable[str] | None) -> list[str]:
    return [value.strip().upper() for value in (values or []) if value and value.strip()]


def _leg(
    date: str,
    origin: str,
    destination: str,
    *,
    max_stops: int | None = None,
    airlines: Iterable[str] | None = None,
    exclude_airlines: Iterable[str] | None = None,
    earliest_departure_hour: int | None = None,
    latest_departure_hour: int | None = None,
    earliest_arrival_hour: int | None = None,
    latest_arrival_hour: int | None = None,
    max_duration_minutes: int | None = None,
    connecting_airports: Iterable[str] | None = None,
    exclude_connecting_airports: Iterable[str] | None = None,
    min_layover_minutes: int | None = None,
    max_layover_minutes: int | None = None,
    less_emissions_only: bool = False,
) -> bytes:
    """Un trajet avec tous ses filtres (champs protobuf de `FlightData`)."""
    parts: list[bytes] = [_bytes(2, date)]

    if max_stops is not None:
        parts.append(_int(5, max_stops))
    for code in _codes(airlines):
        parts.append(_bytes(6, code))
    for code in _codes(exclude_airlines):
        parts.append(_bytes(7, code))

    for field, value in (
        (8, earliest_departure_hour),
        (9, latest_departure_hour),
        (10, earliest_arrival_hour),
        (11, latest_arrival_hour),
        (12, max_duration_minutes),
    ):
        if value is not None:
            parts.append(_int(field, value))

    # 13/14 : aéroports de départ et d'arrivée (type 1 = code IATA).
    parts.append(_bytes(13, _int(1, 1) + _bytes(2, origin.upper())))
    parts.append(_bytes(14, _int(1, 1) + _bytes(2, destination.upper())))

    for code in _codes(connecting_airports):
        parts.append(_bytes(15, code))
    for code in _codes(exclude_connecting_airports):
        parts.append(_bytes(16, code))

    if min_layover_minutes is not None:
        parts.append(_int(17, min_layover_minutes))
    if max_layover_minutes is not None:
        parts.append(_int(18, max_layover_minutes))

    # 19 : flags d'émissions, encodés en repeated packed varint (LESS_EMISSIONS = 1).
    if less_emissions_only:
        parts.append(_bytes(19, _varint(1)))

    return b"".join(parts)


def search_url(
    origin: str,
    destination: str,
    depart_date: str,
    return_date: str | None = None,
    adults: int = 1,
    children: int = 0,
    infants_in_seat: int = 0,
    infants_on_lap: int = 0,
    cabin: str = "economy",
    max_stops: int | None = None,
    currency: str = "EUR",
    airlines: Iterable[str] | None = None,
    exclude_airlines: Iterable[str] | None = None,
    earliest_departure_hour: int | None = None,
    latest_departure_hour: int | None = None,
    earliest_arrival_hour: int | None = None,
    latest_arrival_hour: int | None = None,
    max_duration_minutes: int | None = None,
    connecting_airports: Iterable[str] | None = None,
    exclude_connecting_airports: Iterable[str] | None = None,
    min_layover_minutes: int | None = None,
    max_layover_minutes: int | None = None,
    less_emissions_only: bool = False,
    max_price: int | None = None,
    carry_on_bags: int = 0,
    checked_bags: int = 0,
    hide_separate_and_self_transfer: bool = False,
    exclude_basic_economy: bool = False,
) -> str:
    leg_filters = {
        "max_stops": max_stops,
        "airlines": airlines,
        "exclude_airlines": exclude_airlines,
        "earliest_departure_hour": earliest_departure_hour,
        "latest_departure_hour": latest_departure_hour,
        "earliest_arrival_hour": earliest_arrival_hour,
        "latest_arrival_hour": latest_arrival_hour,
        "max_duration_minutes": max_duration_minutes,
        "connecting_airports": connecting_airports,
        "exclude_connecting_airports": exclude_connecting_airports,
        "min_layover_minutes": min_layover_minutes,
        "max_layover_minutes": max_layover_minutes,
        "less_emissions_only": less_emissions_only,
    }

    message = _int(1, 28) + _int(2, 2)
    message += _bytes(3, _leg(depart_date, origin, destination, **leg_filters))
    if return_date:
        message += _bytes(3, _leg(return_date, destination, origin, **leg_filters))

    for passenger, count in (
        ("adult", adults),
        ("child", children),
        ("infant_in_seat", infants_in_seat),
        ("infant_on_lap", infants_on_lap),
    ):
        message += _int(8, PASSENGERS[passenger]) * count

    message += _int(9, CABINS[cabin])
    if max_price is not None:
        message += _int(12, max_price)
    if carry_on_bags or checked_bags:
        message += _bytes(13, _int(2, carry_on_bags) + _int(3, checked_bags))
    message += _int(14, 1)
    # Aucun plafond de prix (int64 -1), comme le fait l'interface web.
    message += _bytes(16, b"\x08" + b"\xff" * 9 + b"\x01")
    if hide_separate_and_self_transfer:
        message += _bool(17, True)
    message += _int(19, 1 if return_date else 2)  # 1 = aller-retour, 2 = aller simple
    if exclude_basic_economy:
        message += _bool(25, True)

    query = urlencode(
        {
            "tfs": base64.urlsafe_b64encode(message).decode().rstrip("="),
            # Interface en anglais : les libellés analysés restent stables.
            "hl": "en",
            "curr": currency,
        }
    )
    return f"https://www.google.com/travel/flights/search?{query}"
