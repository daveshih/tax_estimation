#!/usr/bin/env python3
"""Regenerates invesco_funds.json from Invesco's own public Solr-backed
product-search API -- the same endpoint (dng-api.invesco.com/product/search)
their ETF listing page (invesco.com/us/en/financial-products/etfs.html)
calls, found by reading that page's own embedded config for its
"solrApiUrl". Lists every US-listed Invesco ETF (251 as of 2026-12-07),
each with its ticker and CUSIP (dng-api.invesco.com's distribution/price
APIs are keyed by CUSIP, not ticker). Covering every fund this way, rather
than only ones actually held, means the registry itself can't reveal which
specific funds a holder of this repo's data owns -- see
dividend_sources.py's INVESCO_FUNDS comment.

Run this occasionally to pick up newly-launched Invesco ETFs:
    python3 regenerate_invesco_funds.py
"""

import json
import os
import urllib.parse
import urllib.request

SEARCH_URL = (
    "https://dng-api.invesco.com/product/search"
    "?q=*:*"
    "&fq=countryCode:%22US%22"
    "&fq=language:%22en_us%22"
    "&fq=accountType:%22ETF%22"
    "&fq=contentType:%22Product%22"
    "&fl=ticker,cusip"
    "&rows=2000&start=0"
)
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)


def main():
    req = urllib.request.Request(SEARCH_URL, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.load(resp)

    funds = {}
    for doc in payload["response"]["docs"]:
        ticker = (doc.get("ticker") or "").strip()
        cusip = doc.get("cusip")
        if ticker and cusip:
            funds[ticker] = cusip

    out_path = os.path.join(os.path.dirname(__file__), "invesco_funds.json")
    with open(out_path, "w") as f:
        json.dump(funds, f, indent=2, sort_keys=True)
        f.write("\n")
    print(f"Wrote {len(funds)} funds to {out_path}")


if __name__ == "__main__":
    main()
