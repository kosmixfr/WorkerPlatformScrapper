"""Point d'entrée : `python -m worker`."""

from __future__ import annotations

import asyncio
import logging

from .functions import build_worker
from .platform_worker import run_worker


async def main() -> None:
    worker = build_worker()
    try:
        await run_worker(worker)
    finally:
        await worker.browser.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="[google-flights] %(asctime)s %(levelname)s %(message)s")
    asyncio.run(main())
