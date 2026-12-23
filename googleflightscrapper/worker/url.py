"""Construction de l'URL de recherche Google Flights.

La recherche est portée par le paramètre `tfs` : un message protobuf encodé en
base64url. Quelques champs suffisent, on l'écrit à la main.
"""

from __future__ import annotations

import base64
from urllib.parse import urlencode

CABINS = {"economy": 1, "premium_economy": 2, "business": 3, "first": 4}


def _varint(value: int) -> bytes:
    out = bytearray()
    while value > 0x7F:
        out.append((value & 0x7F) | 0x80)
        value >>= 7
    out.append(value)
    return bytes(out)


def _int(field: int, value: int) -> bytes:
    return _varint(field << 3) + _varint(value)


def _bytes(field: int, value: str | bytes) -> bytes:
    payload = value.encode() if isinstance(value, str) else value
    return _varint((field << 3) | 2) + _varint(len(payload)) + payload


def _leg(date: str, origin: str, destination: str, max_stops: int | None) -> bytes:
    """Un trajet : date (2), escales max (5), départ (13), arrivée (14)."""
    stops = b"" if max_stops is None else _int(5, max_stops)
    return (
        _bytes(2, date)
        + stops
        + _bytes(13, _int(1, 1) + _bytes(2, origin))  # 1 = aéroport
        + _bytes(14, _int(1, 1) + _bytes(2, destination))
    )


def search_url(
    origin: str,
    destination: str,
    depart_date: str,
    return_date: str | None = None,
    adults: int = 1,
    cabin: str = "economy",
    max_stops: int | None = None,
    currency: str = "EUR",
) -> str:
    message = _int(1, 28) + _int(2, 2) + _bytes(3, _leg(depart_date, origin, destination, max_stops))
    if return_date:
        message += _bytes(3, _leg(return_date, destination, origin, max_stops))
    message += _int(8, 1) * adults
    message += _int(9, CABINS[cabin])
    message += _int(14, 1)
    # Aucun plafond de prix (int64 -1), comme le fait l'interface web.
    message += _bytes(16, b"\x08" + b"\xff" * 9 + b"\x01")
    message += _int(19, 1 if return_date else 2)  # 1 = aller-retour, 2 = aller simple

    query = urlencode(
        {
            "tfs": base64.urlsafe_b64encode(message).decode().rstrip("="),
            # Interface en anglais : les libellés analysés restent stables.
            "hl": "en",
            "curr": currency,
        }
    )
    return f"https://www.google.com/travel/flights/search?{query}"
