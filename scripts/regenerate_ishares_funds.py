#!/usr/bin/env python3
"""Regenerates ishares_funds.json from iShares' own public product-screener
catalog -- a single unauthenticated endpoint that lists every US-listed
iShares ETF (528 as of 2026-12-07), each with its ticker and portfolioId
(the numeric id in the fund's own product-page URL, e.g.
ishares.com/us/products/239454/... for TLT). Covering every fund this way,
rather than only ones actually held, means the registry itself can't
reveal which specific funds a holder of this repo's data owns -- see
dividend_sources.py's ISHARES_FUNDS comment.

Run this occasionally to pick up newly-launched iShares ETFs:
    python3 regenerate_ishares_funds.py
"""

import json
import os
import urllib.request

CATALOG_URL = (
    "https://www.ishares.com/us/product-screener/product-screener-v3.1.jsn"
    "?dcrPath=/templatedata/config/product-screener-v3/data/en/us-ishares/ishares-product-screener-backend-config"
    "&siteEntryPassthrough=true"
)
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)


def main():
    req = urllib.request.Request(CATALOG_URL, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as resp:
        catalog = json.load(resp)

    funds = {}
    for portfolio_id, row in catalog.items():
        ticker = (row.get("localExchangeTicker") or "").strip()
        if ticker:
            funds[ticker] = portfolio_id

    out_path = os.path.join(os.path.dirname(__file__), "ishares_funds.json")
    with open(out_path, "w") as f:
        json.dump(funds, f, indent=2, sort_keys=True)
        f.write("\n")
    print(f"Wrote {len(funds)} funds to {out_path}")


if __name__ == "__main__":
    main()
