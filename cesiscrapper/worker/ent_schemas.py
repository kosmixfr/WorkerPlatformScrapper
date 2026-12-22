"""Contrats JSON Schema des fonctions « ENT » (voir `ent_functions.py`)."""

from __future__ import annotations

from .schemas import (
    _KV_STORE,
    _PASSWORD,
    _PUBLIC_URL_EXPIRES,
    _SESSION,
    _STORE_IN_KV,
    _USE_PROXY,
    _USERNAME,
    DOWNLOAD_FILE_OUTPUT,
    JSONSchema,
    _nullable,
    _obj,
)

_AUTH: dict[str, JSONSchema] = {
    "entUsername": _USERNAME,
    "entPassword": _PASSWORD,
    "useHostProxy": _USE_PROXY,
}

_STRING: JSONSchema = {"type": "string"}
_STRINGS: JSONSchema = {"type": "array", "items": _STRING}
_COUNT: JSONSchema = {"type": "integer", "minimum": 0}
_DATE: JSONSchema = {"type": "string", "pattern": "^$|^\\d{4}-\\d{2}-\\d{2}$", "default": ""}
_META: dict[str, JSONSchema] = {"proxyUsed": {"type": "boolean"}, "durationMs": _COUNT}


def _record(properties: dict[str, JSONSchema]) -> JSONSchema:
    """Objet de sortie dont toutes les propriétés sont obligatoires."""
    return _obj(properties, required=list(properties))


def _array(items: JSONSchema) -> JSONSchema:
    return {"type": "array", "items": items}


# ------------------------------------------------------------------ sessions

LIST_SESSIONS_INPUT = _obj({**_AUTH, "storeInKv": _STORE_IN_KV})

_SESSION_ITEM = _record(
    {
        "slug": _nullable({**_STRING, "description": "Slug de session (null si la session n'a pas de site)."}),
        "label": _STRING,
        "code": _nullable({**_STRING, "description": "Code promo, ex. NR6DP201."}),
        "sessionId": _nullable({**_STRING, "description": "Identifiant numérique ENT."}),
        "url": _nullable(_STRING),
        "documentsUrl": _nullable(_STRING),
        "active": {"type": ["boolean", "null"]},
        "semesters": _STRINGS,
    }
)

LIST_SESSIONS_OUTPUT = _record(
    {"count": _COUNT, "slugs": _STRINGS, "sessions": _array(_SESSION_ITEM), **_META}
)

GET_SESSION_INPUT = _obj({"session": _SESSION, **_AUTH}, required=["session"])

GET_SESSION_OUTPUT = _record(
    {
        "session": _STRING,
        "url": _STRING,
        "pages": _array(_record({"title": _STRING, "url": _STRING})),
        **_META,
    }
)

# -------------------------------------------------------------------- agenda

GET_SCHEDULE_INPUT = _obj(
    {
        "startDate": {**_DATE, "description": "Premier jour (AAAA-MM-JJ). Vide = aujourd'hui."},
        "endDate": {**_DATE, "description": "Dernier jour inclus. Vide = 14 jours. Période max 366 jours."},
        **_AUTH,
        "storeInKv": _STORE_IN_KV,
    }
)

_EVENT = _record(
    {
        "id": _STRING,
        "title": _STRING,
        "start": _STRING,
        "end": _STRING,
        "allDay": {"type": "boolean"},
        "module": _STRING,
        "subject": _STRING,
        "theme": _STRING,
        "rooms": _STRINGS,
        "teachers": _STRINGS,
        "sessionIds": _STRINGS,
    }
)

GET_SCHEDULE_OUTPUT = _record(
    {"startDate": _STRING, "endDate": _STRING, "count": _COUNT, "events": _array(_EVENT), **_META}
)

# ------------------------------------------------------- dossier de synthèse

DOWNLOAD_TRANSCRIPT_INPUT = _obj(
    {
        "semester": {"type": "integer", "minimum": 1, "maximum": 20, "description": "Numéro de semestre."},
        "sessionId": {
            "type": "string",
            "default": "",
            "description": "Identifiant de session (voir list_sessions), requis si le semestre est ambigu.",
        },
        **_AUTH,
        "storeInKv": _STORE_IN_KV,
        "kvStore": _KV_STORE,
        "publicUrlExpiresIn": _PUBLIC_URL_EXPIRES,
    },
    required=["semester"],
)

DOWNLOAD_TRANSCRIPT_OUTPUT = _record(
    {
        **DOWNLOAD_FILE_OUTPUT["properties"],
        "sessionId": _STRING,
        "session": _STRING,
        "semester": _STRING,
    }
)

# ------------------------------------------------------------- notifications

LIST_NOTIFICATIONS_INPUT = _obj({**_AUTH, "storeInKv": _STORE_IN_KV})

_NOTIFICATION = _record(
    {
        "title": _STRING,
        "url": _nullable(_STRING),
        "category": _STRING,
        "author": _STRING,
        "date": {**_STRING, "description": "Date telle qu'affichée par l'ENT."},
        "session": _STRING,
    }
)

LIST_NOTIFICATIONS_OUTPUT = _record(
    {"count": _COUNT, "notifications": _array(_NOTIFICATION), **_META}
)

# ---------------------------------------------------------------------- page

READ_PAGE_INPUT = _obj(
    {
        "url": {"type": "string", "minLength": 1, "description": "URL ou chemin d'une page https://ent.cesi.fr."},
        **_AUTH,
    },
    required=["url"],
)

READ_PAGE_OUTPUT = _record(
    {
        "url": _STRING,
        "title": _STRING,
        "text": _STRING,
        "links": _array(_record({"text": _STRING, "url": _STRING})),
        "files": _array(_record({"filename": _STRING, "url": _STRING})),
        **_META,
    }
)
