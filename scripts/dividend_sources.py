"""Third-party data sources for fetch_dividend_schedule.py.

Everything that talks to an external website lives here -- URLs, auth
headers, response-shape parsing, and the rate-limit/retry handling those
sites force on an unauthenticated caller. fetch_dividend_schedule.py
itself only takes the plain dicts/dates these functions return and never
constructs a URL or parses a JSON response itself, so a data source can be
swapped, added, or removed here without touching that script, and these
functions can be (and already are, in test_fetch_dividend_schedule.py)
monkeypatched out for tests with no network access at all.

Three kinds of source, serving different roles rather than being
interchangeable:
- Issuer-direct history sources (fetch_ishares_history, fetch_invesco_
  history, fetch_vanguard_history, ...): each covers a specific set of
  symbols (see that function's own *_FUNDS registry, or for
  fetch_vanguard_history, every symbol Vanguard's own site recognizes --
  see its docstring) and, for those symbols, is the
  PREFERRED source -- the fund issuer's own declared distribution
  figures straight from their site/API, with no Yahoo reporting delay.
  fetch_dividend_schedule.py's fetch_history tries each of these (cheap:
  each one's own registry check is a no-op, no network call, for a
  symbol it doesn't cover) before falling back to fetch_chart_data
  (Yahoo) -- both for a symbol no issuer source covers, and for one a
  covering source's own fetch fails on (a changed page layout, a down
  API, a network hiccup): a transient issuer-side problem degrades to
  Yahoo's slower, more lag-prone data rather than taking the symbol down
  entirely. Each such function returns the same (events, price) shape
  fetch_chart_data does, or None when it doesn't cover the symbol or its
  own fetch/parse failed.
- fetch_chart_data (Yahoo): dividend history + current price, for every
  symbol -- the universal fallback described above, and still the only
  source at all for a symbol no issuer-direct source covers. By default
  goes straight to driving a local headless browser to the same history
  page a person would see and reading the dividend table + price
  straight out of the rendered DOM (see fetch_chart_data_via_browser) --
  confirmed by repeated direct testing that Yahoo's unauthenticated
  chart API's crumb/cookie workaround (see _get_yahoo_crumb) no longer
  reliably works at all (the user, 2026-12-06: "pretty confident the
  breadcrumb fetch approach isn't going to work"), not just that it's
  IP-rate-limited: Yahoo's server sends genuinely different (data-
  stripped) HTML to a plain HTTP client than to a real browser engine,
  before any JavaScript even runs, so only a real browser gets the real
  content. The old crumb/API attempt is still here, opt-in via
  TRY_YAHOO_API (see fetch_dividend_schedule.py's --try-yahoo-api flag)
  in case Yahoo's API becomes usable again -- when enabled, a failed
  attempt still falls back to the browser, and once 2 symbols in a row
  have failed the API, the rest of the run skips it entirely rather than
  paying that retry cost again only to fall back anyway. The browser
  fallback needs the optional `playwright` package (`pip install
  playwright && playwright install chromium`, one-time, ~100MB).
- fetch_nasdaq_confirmed (Nasdaq): an opportunistic secondary source,
  layered on top of whichever history source above was actually used,
  that overrides the NEXT projected distribution's date/amount when it
  has a real declared one close by (see project_symbol's `confirmed`
  parameter) -- used only when it has a real declared next ex/pay date
  for Nasdaq-listed symbols (confirmed by testing: covers individual
  stocks, not most ETFs/mutual funds, so in practice this rarely fires
  for a symbol an issuer-direct source already covers).
- fetch_official_calendar (Vanguard/SPDR/iShares annual distribution-
  schedule PDFs): a date-only counterpart to fetch_nasdaq_confirmed,
  layered on top the same way (see project_symbol's `scheduled`
  parameter) -- these three issuers each publish their own PDF laying
  out every fund's ex-date/record-date/payable-date months (iShares:
  through 2028) in advance, with no dollar amount attached (confirmed by
  direct testing, 2026-12-07, after initially -- wrongly -- assuming no
  issuer published anything like this; see project_dividend_source_
  investigation in project memory for how that got corrected). So this
  only ever improves the NEXT projected distribution's DATE, never its
  amount, which still comes from the ordinary cadence estimate --
  tagged "scheduled" confidence rather than "confirmed" (which is
  reserved for a source, like Nasdaq, that's confirmed the amount too).
  Parsed with pdf_text.py (this project's own minimal PDF-text-
  extraction module -- see its docstring for why: no pypdf/poppler
  dependency available to this project). Each issuer's own PDF is
  fetched and parsed at most once per script run, lazily on first use,
  then cached (see _load_official_calendars) -- unlike the history
  sources above, there's no per-symbol registry to check first, since
  the whole point is building one combined symbol -> dates lookup out
  of each PDF's full table in a single pass.

Deliberately NOT a browser/Playwright dependency for the issuer-direct
sources: fetch_ishares_history reads a plain SSR'd HTML page,
fetch_invesco_history calls a plain JSON API Invesco's own product page
happens to call, and fetch_vanguard_history reads a plain SSR'd HTML page
too (Vanguard's fund-profile pages render as an empty shell to a plain
fetch -- real content is injected via a lot of shadow-DOM web
components -- but the underlying data is still server-rendered into the
initial HTML response itself, in a `data-vgn-funds-profile` attribute, so
no browser/JS execution is needed to read it) -- all three confirmed
reachable via an ordinary unauthenticated request, unlike Yahoo's chart
page. Schwab's and
Fidelity's own fund pages were checked too (2026-12-07) and do carry the
same kind of real per-fund distribution data, but both sit behind bot
detection that blocks even a plain headless-browser request outright
(Schwab: an explicit "Access Denied"; Fidelity: the request just hangs
and times out) -- getting past either would mean deliberately working
around that detection, which this project doesn't do, so neither is
implemented as a source here.

Every real request (not the ones test_fetch_dividend_schedule.py
monkeypatches out) prints its own progress to stderr -- what's being
fetched, what came back, and any retry/sleep/crumb-lookup/browser-
fallback along the way -- so a slow or stuck run is visible rather than
silent.
"""

import datetime
import html
import http.cookiejar
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import pdf_text

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"
)
REQUEST_TIMEOUT_SECONDS = 15
REQUEST_DELAY_SECONDS = 1.0  # be polite to an unauthenticated public endpoint (it does 429 under bursts)

# A single cookie-jar-backed opener, reused for every request this module
# makes (chart, crumb lookup, Nasdaq) -- Yahoo's crumb workaround below
# only works if the session cookie it sets is actually carried on the
# later chart request, which a plain urlopen() call wouldn't do.
_cookie_jar = http.cookiejar.CookieJar()
_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(_cookie_jar))

_yahoo_crumb = None  # cached per script run once fetched (or given up on) -- see _get_yahoo_crumb


def _get_yahoo_crumb():
    """Yahoo's unauthenticated chart endpoint has increasingly been seen
    (community reports, not just this script's own usage) returning 429
    on the very first request of a run, not just under a burst -- the
    fix in wide use (e.g. the yfinance project) is priming a session
    cookie against fc.yahoo.com, then exchanging it for a crumb token at
    an undocumented getcrumb endpoint, and sending both on every chart
    request after that. Best-effort and cached for the run: if Yahoo
    changes this again and it fails, callers fall back to no crumb
    rather than erroring out before even trying the real request."""
    global _yahoo_crumb
    if _yahoo_crumb is not None:
        return _yahoo_crumb
    try:
        print("  (priming a Yahoo session cookie + crumb before the first fetch...)", file=sys.stderr, flush=True)
        # fc.yahoo.com's actual page 404s -- that's normal and fine, all
        # we want from it is the Set-Cookie header, which HTTPCookieProcessor
        # already captured into _cookie_jar before urlopen raises on the
        # status. Only a connection-level failure here should give up on
        # the crumb entirely, not this expected 404.
        try:
            _opener.open(
                urllib.request.Request("https://fc.yahoo.com", headers={"User-Agent": USER_AGENT}),
                timeout=REQUEST_TIMEOUT_SECONDS,
            ).read()
        except urllib.error.HTTPError:
            pass
        with _opener.open(
            urllib.request.Request("https://query1.finance.yahoo.com/v1/test/getcrumb",
                                    headers={"User-Agent": USER_AGENT}),
            timeout=REQUEST_TIMEOUT_SECONDS,
        ) as resp:
            crumb = resp.read().decode("utf-8").strip()
        if crumb and "<html" not in crumb.lower():
            print(f"  (got a Yahoo crumb: {crumb[:8]}...)", file=sys.stderr, flush=True)
            _yahoo_crumb = crumb
        else:
            print("  (Yahoo crumb lookup returned nothing usable -- continuing without one)", file=sys.stderr, flush=True)
            _yahoo_crumb = ""
    except Exception as e:
        print(f"  (Yahoo crumb lookup failed ({e}) -- continuing without one)", file=sys.stderr, flush=True)
        _yahoo_crumb = ""
    return _yahoo_crumb


def fetch_json(url, retries=3, label=None):
    """A 429 from this unauthenticated public endpoint happens under any
    real usage burst (confirmed while building this script -- a handful
    of back-to-back test runs was enough to trigger it), not a one-off
    fluke -- retried with backoff before giving up. Kept short (2 retries,
    3 attempts total, ~12s) rather than the minute-plus this endpoint can
    actually take to cool down: confirmed by testing that the 429 here is
    a persistent, request-signature-based block the backoff can't wait
    out anyway (see fetch_chart_data_via_browser's docstring), so a long
    per-symbol wait only slows down reaching the browser fallback that
    actually works. Any other error propagates immediately to the
    caller, which decides how to flag that symbol. `label`, if given, is
    just for the progress/retry messages printed to stderr -- it doesn't
    affect the request itself."""
    tag = f"{label}: " if label else ""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    for attempt in range(retries):
        try:
            with _opener.open(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < retries - 1:
                wait = 2 ** (attempt + 2)  # 4, 8s -- ~12s total before giving up
                print(f"  {tag}429 rate-limited -- retrying in {wait}s (attempt {attempt + 1}/{retries})...",
                      file=sys.stderr, flush=True)
                time.sleep(wait)
                continue
            if e.code == 429:
                raise RuntimeError(
                    "still rate-limited after retrying -- either this endpoint needs longer to "
                    "cool down than this script waits, or it's now requiring auth this script's "
                    "crumb/cookie workaround didn't satisfy."
                ) from e
            raise


# Opt-in: the Yahoo crumb/API route is believed dead (see the module
# docstring), so fetch_chart_data skips straight to the browser fallback
# by default. Set this True (fetch_dividend_schedule.py's
# --try-yahoo-api flag does this) to give the old API route a try again
# before falling back, in case Yahoo's API becomes usable in the future.
TRY_YAHOO_API = False

# Once 2 symbols in a row fail the API attempt, the API is almost
# certainly down for the rest of this run too (confirmed by testing: the
# 429 is a persistent block, not a per-symbol fluke) -- so rather than
# pay the ~12s retry cost again for every remaining symbol only to fall
# back anyway, fetch_chart_data skips straight to the browser once this
# trips. Reset to 0 on any success, in case the API recovers mid-run.
# Only relevant when TRY_YAHOO_API is True.
_consecutive_api_failures = 0
_api_disabled = False


def fetch_chart_data(symbol):
    """Dividend history (2y) + current price. By default (TRY_YAHOO_API
    False) goes straight to fetch_chart_data_via_browser -- a real
    browser engine -- without ever attempting Yahoo's unauthenticated
    chart API, since testing showed that route no longer reliably works
    (see the module docstring). When TRY_YAHOO_API is True, tries that
    API first (query1.finance.yahoo.com/v8/finance/chart, with a
    best-effort crumb/cookie -- see _get_yahoo_crumb), with fetch_json's
    own retry/backoff already built in, and only falls back to the
    browser if that whole attempt still fails. Returns (dividend_events,
    current_price) where dividend_events is a list of {date:
    datetime.date, amount: float}, ascending. Raises only if both the API
    call and the browser fallback fail -- caller decides whether to skip
    the symbol rather than silently treating it as "no dividends".

    When TRY_YAHOO_API is True, after 2 consecutive symbols have failed
    the API attempt, skips the API entirely for the rest of this run and
    goes straight to the browser fallback -- see _consecutive_api_failures
    above."""
    global _consecutive_api_failures, _api_disabled
    if not TRY_YAHOO_API:
        return fetch_chart_data_via_browser(symbol)

    if _api_disabled:
        print(f"  {symbol}: skipping Yahoo's API (2 symbols in a row already failed it) -- "
              "using the headless browser directly...", file=sys.stderr, flush=True)
        return fetch_chart_data_via_browser(symbol)

    crumb = _get_yahoo_crumb()
    crumb_param = f"&crumb={urllib.parse.quote(crumb)}" if crumb else ""
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?interval=1d&range=2y&events=div{crumb_param}"
    try:
        data = fetch_json(url, label=f"{symbol} (Yahoo chart)")
    except Exception as e:
        _consecutive_api_failures += 1
        print(f"  {symbol}: Yahoo chart API failed ({e}) -- falling back to a local headless browser...",
              file=sys.stderr, flush=True)
        if _consecutive_api_failures >= 2 and not _api_disabled:
            _api_disabled = True
            print("  (2 symbols in a row failed the API -- using the headless browser directly for "
                  "the rest of this run)", file=sys.stderr, flush=True)
        return fetch_chart_data_via_browser(symbol)
    _consecutive_api_failures = 0
    result = data["chart"]["result"][0]
    raw_divs = result.get("events", {}).get("dividends", {})
    events = sorted(
        (
            {
                "date": datetime.datetime.fromtimestamp(v["date"], datetime.timezone.utc).date(),
                "amount": float(v["amount"]),
            }
            for v in raw_divs.values()
        ),
        key=lambda e: e["date"],
    )
    price = result["meta"].get("regularMarketPrice")
    return events, price


# Lazily launched the first time a symbol actually needs the browser
# fallback, then reused for the rest of the run (launching headless
# Chromium takes a couple of seconds -- not worth paying per symbol).
# close_browser() shuts it down; fetch_dividend_schedule.py's main()
# calls that once at the end of a run.
_browser_playwright = None
_browser = None


def _get_browser():
    global _browser_playwright, _browser
    if _browser is None:
        print("  (launching a local headless browser for the first fallback this run...)",
              file=sys.stderr, flush=True)
        from playwright.sync_api import sync_playwright  # optional dep -- only needed for this fallback
        _browser_playwright = sync_playwright().start()
        _browser = _browser_playwright.chromium.launch(headless=True)
    return _browser


def close_browser():
    """Shuts down the headless browser if fetch_chart_data_via_browser
    ever launched one this run. Safe to call even if it never did."""
    global _browser_playwright, _browser
    if _browser is not None:
        _browser.close()
        _browser = None
    if _browser_playwright is not None:
        _browser_playwright.stop()
        _browser_playwright = None


def parse_distribution_amount_cell(text):
    """Parses the history table's amount cell, e.g. "0.27 Dividend" or
    "0.032 Distribution". Confirmed by testing: the label word varies by
    fund type (stocks/ETFs say "Dividend"; mutual funds -- e.g. VCADX,
    VTSAX -- say "Distribution"), which is why every mutual fund row was
    previously silently dropped: stripping the literal word "Dividend"
    left "0.032 Distribution" for float() to choke on. Taking the leading
    numeric token instead works regardless of the label. Raises
    ValueError (like float() would) if there's no leading number -- a
    pure function so this is unit-testable without a real browser."""
    token = text.strip().split(None, 1)
    if not token:
        raise ValueError(f"empty amount cell: {text!r}")
    return float(token[0])


def fetch_chart_data_via_browser(symbol):
    """Fallback for when fetch_chart_data's unauthenticated API call
    fails outright, even after its own retries. Confirmed by direct
    testing (not assumed): this isn't an IP-level rate limit that waiting
    clears -- a plain HTTP client (urllib/curl) gets genuinely different,
    dividend-data-stripped HTML from Yahoo's own history page than a real
    browser engine does, from the very same network, before any
    JavaScript runs. So instead of retrying the same blocked request,
    this drives a local headless Chromium (via the optional `playwright`
    package -- see the module docstring) to
    finance.yahoo.com/quote/{symbol}/history/?filter=div, the page a
    person would actually look at, and reads the dividend table and
    current price straight out of the rendered DOM. No crumb, no cookie,
    no API call involved at all."""
    # period1/period2 (unix timestamps) widen the page's default 1-year
    # window to match fetch_chart_data's own 2y range -- confirmed these
    # params work and still return correct history going back further.
    now = datetime.datetime.now(datetime.timezone.utc)
    period1 = int((now - datetime.timedelta(days=730)).timestamp())
    period2 = int(now.timestamp())

    page = _get_browser().new_page(user_agent=USER_AGENT)
    try:
        page.goto(f"https://finance.yahoo.com/quote/{symbol}/history/?filter=div&period1={period1}&period2={period2}",
                  wait_until="domcontentloaded", timeout=30000)
        try:
            page.wait_for_selector('[data-testid="history-table"], [data-testid="qsp-price"]', timeout=15000)
        except Exception:
            pass  # a symbol with no dividend history at all may never render the table -- fall through

        price = None
        price_el = page.query_selector('[data-testid="qsp-price"]')
        if price_el:
            try:
                price = float(price_el.inner_text().strip().replace(",", ""))
            except ValueError:
                price = None

        events = []
        for row in page.query_selector_all('[data-testid="history-table"] tbody tr'):
            cells = row.query_selector_all("td")
            if len(cells) < 2:
                continue
            date_text = cells[0].inner_text().strip()
            try:
                event_date = datetime.datetime.strptime(date_text, "%b %d, %Y").date()
                amount = parse_distribution_amount_cell(cells[1].inner_text())
            except ValueError:
                continue  # a row that isn't a plain date+amount distribution row (shouldn't happen on this filtered view)
            events.append({"date": event_date, "amount": amount})
        events.sort(key=lambda e: e["date"])
        print(f"  {symbol}: browser fallback got {len(events)} distribution(s), price {price}",
              file=sys.stderr, flush=True)
        return events, price
    finally:
        page.close()


def fetch_nasdaq_confirmed(symbol):
    """Opportunistic second source: Nasdaq's public dividends API, which
    covers Nasdaq-*exchange*-listed symbols (confirmed by testing: it's
    the listing exchange that gates this, not stock-vs-ETF -- AAPL/MSFT/
    GOOG (Nasdaq-listed) get full data, while SPY/DIA/VTI/ABBV (NYSE or
    NYSE Arca) come back "not available" even though some of those are
    individual stocks too) and sometimes carries a real declared
    ex-date + payment date for the next dividend, rather than an
    estimate.

    Returns None when unavailable for this symbol (not an error -- most
    holdings won't have this), or a dict with whichever of these two
    independent pieces Nasdaq's response actually supports:
    - {ex_date, pay_date, amount, source_label}, for the next dividend,
      when the top-level exDividendDate/dividendPaymentDate fields AND a
      matching per-distribution amount (from the same payload's
      dividends.rows table) are all present;
    - historical_pay_dates ({ex_date: pay_date} for every row in that
      same table whose own exOrEffDate/paymentDate both parse) -- a real
      historical fact for each already-happened distribution, not a
      projection, used by project_symbol's prior_year_spillover_ex_date
      check to confirm whether a PAST Q4 distribution's pay date
      genuinely landed in January instead of guessing from its ex-date
      alone.
    Either key can be present without the other (a changed top-level
    field doesn't mean every historical row failed to parse too), so a
    caller wanting one isn't denied it just because the other is
    missing."""
    for asset_class in ("stocks", "etf"):
        url = f"https://api.nasdaq.com/api/quote/{symbol}/dividends?assetclass={asset_class}"
        try:
            payload = fetch_json(url, label=f"{symbol} (Nasdaq {asset_class})")
        except Exception:
            continue
        data = payload.get("data") or {}
        rows = ((data.get("dividends") or {}).get("rows")) or []

        historical_pay_dates = {}
        for row in rows:
            try:
                row_ex_date = datetime.datetime.strptime(row["exOrEffDate"], "%m/%d/%Y").date()
                row_pay_date = datetime.datetime.strptime(row["paymentDate"], "%m/%d/%Y").date()
            except (KeyError, ValueError):
                continue
            historical_pay_dates[row_ex_date] = row_pay_date

        result = {}
        if historical_pay_dates:
            result["historical_pay_dates"] = historical_pay_dates

        ex_date_str = data.get("exDividendDate")
        pay_date_str = data.get("dividendPaymentDate")
        if ex_date_str and ex_date_str != "N/A" and pay_date_str and pay_date_str != "N/A":
            try:
                ex_date = datetime.datetime.strptime(ex_date_str, "%m/%d/%Y").date()
                pay_date = datetime.datetime.strptime(pay_date_str, "%m/%d/%Y").date()
            except ValueError:
                ex_date = None
            if ex_date is not None:
                # "annualizedDividend" isn't the per-distribution amount
                # -- pull the most recent actual row instead, which
                # Nasdaq does report per-distribution.
                per_distribution_amount = None
                for row in rows:
                    try:
                        row_ex_date = datetime.datetime.strptime(row["exOrEffDate"], "%m/%d/%Y").date()
                    except (KeyError, ValueError):
                        continue
                    if row_ex_date == ex_date:
                        try:
                            per_distribution_amount = float(str(row["amount"]).replace("$", "").replace(",", ""))
                        except (KeyError, ValueError):
                            pass
                        break
                if per_distribution_amount is not None:
                    result["ex_date"] = ex_date
                    result["pay_date"] = pay_date
                    result["amount"] = per_distribution_amount
                    result["source_label"] = "Nasdaq"

        if result:
            return result
        # Neither piece came out of this asset_class's response (e.g.
        # "Dividend History for Non-Nasdaq symbols is not available") --
        # try the other one before giving up.
    return None


# symbol -> iShares product page's portfolioId (e.g. TLT's is 239454, i.e.
# ishares.com/us/products/239454/ishares-20-year-treasury-bond-etf -- the
# URL's slug after the portfolioId is purely cosmetic, confirmed by
# requesting the same portfolioId with several different slugs, including
# none at all: the server returns identical content regardless). Loaded
# from ishares_funds.json, which covers every US-listed iShares ETF (not
# just ones actually held) -- see that file's own comment for why, and
# regenerate_ishares_funds.py for how it was built.
with open(os.path.join(os.path.dirname(__file__), "ishares_funds.json")) as _f:
    ISHARES_FUNDS = json.load(_f)


def _ishares_formatted_values(text, field_name):
    """Pulls a named field's "formattedValue" string array out of the
    page's embedded (HTML-entity-encoded) JSON, e.g. field_name="exDate"
    matches {"name":"exDate",...,"formattedValue":["Dec 01, 2026", ...]}.
    Regex rather than a full JSON parse: the blob is a large, non-standard-
    JSON (HTML-escaped, embedded in a larger non-JSON document) structure,
    and these three fields are all this caller needs, each independently
    locatable by name. Returns None if the field isn't found at all."""
    match = re.search(r'"name":"' + re.escape(field_name) + r'".*?"formattedValue":\[(.*?)\]', text)
    if not match:
        return None
    return re.findall(r'"([^"]*)"', match.group(1))


def _ishares_scalar_value(text, field_name):
    """Like _ishares_formatted_values, but for a field whose own
    formattedValue is a plain scalar string rather than an array, e.g.
    {"closingPrice":{...,"formattedValue":"80.51",...,"name":"closingPrice"}}
    -- note "name" comes after formattedValue here, unlike the
    distributions table's own fields, so this matches on the field's own
    object key instead. Returns None if the field isn't found."""
    match = re.search(r'"' + re.escape(field_name) + r'":\{[^}]*?"formattedValue":"([^"]*)"', text)
    return match.group(1) if match else None


def fetch_ishares_history(symbol):
    """Issuer-direct history source for funds in ISHARES_FUNDS: fetches
    the fund's own ishares.com product page and reads its FULL
    distribution table directly out of the page's embedded JSON
    (confirmed by direct testing against TLT, 2026-12-07 -- an SSR'd
    page, no browser/JavaScript needed, just HTML-entity-unescaping) --
    the issuer's own declared figures, not Yahoo's often-delayed
    trailing-history scrape, which can lag the real ex/pay date. Returns
    None when the symbol isn't in ISHARES_FUNDS, or if the page's shape
    doesn't match (so a page layout change degrades to "falls back to
    Yahoo" rather than erroring the whole run), or (events, price) in
    the same shape fetch_chart_data returns -- events is every
    distribution the page's table lists (ascending, oldest first, same
    convention as Yahoo's own events), each {date: ex_date, amount}, plus
    a real pay_date when the page's own payableDate column parses (it's
    reported for every entry seen so far, but treated as optional here
    since only date/amount are load-bearing for the cadence/projection
    logic -- a missing/unparseable payableDate just omits that one
    event's pay_date rather than dropping the event or the whole fetch).
    This real pay_date is what lets project_symbol's prior_year_spillover_
    ex_date check tell a genuine spillover apart from an ordinary quick-
    turnaround distribution instead of guessing from the ex-date alone."""
    if symbol not in ISHARES_FUNDS:
        return None
    portfolio_id = ISHARES_FUNDS[symbol]
    url = f"https://www.ishares.com/us/products/{portfolio_id}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with _opener.open(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
            raw_html = resp.read().decode("utf-8", errors="replace")
    except Exception as e:
        print(f"  {symbol}: iShares page fetch failed ({e}) -- falling back to Yahoo", file=sys.stderr, flush=True)
        return None

    text = html.unescape(raw_html)
    ex_dates = _ishares_formatted_values(text, "exDate")
    amounts = _ishares_formatted_values(text, "incomeAmount")
    if not ex_dates or not amounts or len(ex_dates) != len(amounts):
        print(f"  {symbol}: iShares page didn't have the expected distribution fields -- falling back to Yahoo",
              file=sys.stderr, flush=True)
        return None
    pay_dates = _ishares_formatted_values(text, "payableDate")
    if not pay_dates or len(pay_dates) != len(ex_dates):
        pay_dates = [None] * len(ex_dates)

    events = []
    for date_str, amount_str, pay_date_str in zip(ex_dates, amounts, pay_dates):
        try:
            event = {"date": datetime.datetime.strptime(date_str, "%b %d, %Y").date(), "amount": float(amount_str)}
        except ValueError:
            continue  # a row that doesn't parse as a plain date+amount (shouldn't happen, but skip rather than fail the whole fetch)
        if pay_date_str:
            try:
                event["pay_date"] = datetime.datetime.strptime(pay_date_str, "%b %d, %Y").date()
            except ValueError:
                pass
        events.append(event)
    events.sort(key=lambda e: e["date"])
    if not events:
        print(f"  {symbol}: iShares page's distribution fields didn't parse into any events -- falling back to Yahoo",
              file=sys.stderr, flush=True)
        return None

    price = None
    price_str = _ishares_scalar_value(text, "closingPrice")
    if price_str:
        try:
            price = float(price_str.replace(",", ""))
        except ValueError:
            price = None

    print(f"  {symbol}: iShares gave {len(events)} distribution(s) of real history, price {price}",
          file=sys.stderr, flush=True)
    return events, price


# symbol -> Invesco share-class CUSIP -- the dng-api.invesco.com JSON API
# below is keyed by CUSIP, not ticker. Loaded
# from invesco_funds.json, which covers every US-listed Invesco ETF (not
# just ones actually held) -- see that file's own comment for why, and
# regenerate_invesco_funds.py for how it was built. Includes QQQ itself
# (its CUSIP is in Invesco's own product catalog), even though QQQ lives
# on its own dedicated marketing microsite (invesco.com/qqq-etf/...) with
# no distributions page or API actually reachable at that CUSIP --
# fetch_invesco_history's own request failure for it falls back to Yahoo
# like any other issuer-side fetch failure, so this costs nothing.
with open(os.path.join(os.path.dirname(__file__), "invesco_funds.json")) as _f:
    INVESCO_FUNDS = json.load(_f)


def fetch_invesco_history(symbol):
    """Issuer-direct history source for funds in INVESCO_FUNDS: calls
    Invesco's own dng-api.invesco.com JSON API directly (confirmed by
    direct testing against a couple of Invesco ETFs, 2026-12-07 -- found
    by watching the network requests the fund's own product-detail page
    makes, then confirmed the same endpoint answers a plain
    unauthenticated request with no browser involved at all) -- clean
    JSON, ISO dates, no HTML
    scraping needed. Returns None when the symbol isn't in INVESCO_FUNDS
    or either API call fails/doesn't parse (falls back to Yahoo rather
    than erroring the whole run), or (events, price) in the same shape
    fetch_chart_data returns -- events is every distribution the API
    lists (ascending, oldest first), each {date: ex_date, amount}, plus
    a real pay_date from the row's own payDate field whenever it parses
    (optional -- only exDate/distributionAmountPerUnit are load-bearing,
    so a row missing/malformed payDate still keeps its event, just
    without pay_date). See fetch_ishares_history's docstring for why
    this real pay_date matters (project_symbol's prior_year_spillover_
    ex_date check)."""
    if symbol not in INVESCO_FUNDS:
        return None
    cusip = INVESCO_FUNDS[symbol]
    base = f"https://dng-api.invesco.com/cache/v1/accounts/en_US/shareclasses/{cusip}"
    try:
        payload = fetch_json(f"{base}/distribution?idType=cusip&productType=ETF&loadType=initial",
                              label=f"{symbol} (Invesco distributions)")
    except Exception as e:
        print(f"  {symbol}: Invesco distribution fetch failed ({e}) -- falling back to Yahoo", file=sys.stderr, flush=True)
        return None

    events = []
    for row in payload.get("distributions") or []:
        try:
            event = {
                "date": datetime.date.fromisoformat(row["exDate"]),
                "amount": float(row["distributionAmountPerUnit"]),
            }
        except (KeyError, ValueError, TypeError):
            continue  # a row missing exDate/amount (shouldn't happen) -- skip rather than fail the whole fetch
        try:
            event["pay_date"] = datetime.date.fromisoformat(row["payDate"])
        except (KeyError, ValueError, TypeError):
            pass
        events.append(event)
    events.sort(key=lambda e: e["date"])
    if not events:
        print(f"  {symbol}: Invesco's distribution API returned no usable rows -- falling back to Yahoo",
              file=sys.stderr, flush=True)
        return None

    price = None
    try:
        price_payload = fetch_json(
            f"{base}/prices?idType=cusip&variationType=priceListing&productType=ETF&productSubType=ETF",
            label=f"{symbol} (Invesco price)")
        price = price_payload.get("closingPrice")
    except Exception as e:
        print(f"  {symbol}: Invesco price fetch failed ({e}) -- continuing without a price", file=sys.stderr, flush=True)

    print(f"  {symbol}: Invesco gave {len(events)} distribution(s) of real history, price {price}",
          file=sys.stderr, flush=True)
    return events, price


_VANGUARD_PROFILE_RE = re.compile(r"data-vgn-funds-profile='(.*?)'", re.S)


def fetch_vanguard_history(symbol):
    """Issuer-direct history source for Vanguard funds (ETFs and mutual
    funds both): fetches the fund's own investor.vanguard.com profile
    page and reads its full distribution history directly out of the
    page's embedded JSON (confirmed by direct testing against a handful
    of Vanguard ETFs and Admiral-share mutual funds, 2026-12-07) -- no
    browser needed despite the page's own rendered content being built
    entirely out of shadow-DOM web components, because the data itself
    is server-rendered into the initial HTML response as a JSON blob in
    a `data-vgn-funds-profile` attribute, not fetched client-side.

    Unlike ISHARES_FUNDS/INVESCO_FUNDS, there's no registry here at all:
    Vanguard's URL is just `/investment-products/etfs/profile/<ticker>`,
    and confirmed by testing, that path works even for a mutual fund
    ticker (the server 302s to the equivalent .../mutual-funds/... URL
    and still 200s). A ticker that isn't a fund at all (an individual
    stock, or just not a real ticker) cleanly 404s, but a real ETF
    ticker some OTHER issuer manages (DIA, SCHF, SPY, ...) still 200s --
    Vanguard's own comparison tooling recognizes it enough to put its
    name in the page's <title>, it just never embeds a profile JSON for
    a fund it doesn't itself run. Both cases mean "not a Vanguard fund"
    and are treated identically: no embedded profile data at all (same
    as a 404) is a quiet, expected miss, not a fetch failure, so this
    prints nothing and just returns None, same as a registry miss for
    the other issuer-direct sources would. No curated list of tickers to
    worry about keeping privacy-safe (see feedback-public-repo-privacy in
    project memory) since there isn't one.

    Returns (events, price) in the same shape fetch_chart_data does --
    events is every distribution the page's `distributions.
    incomeCapitalGains` array lists (ascending, oldest first), each
    {date: recordDate, amount}, plus a real pay_date from the row's own
    payableDate whenever it parses. Vanguard's own JSON doesn't use the
    name "ex-date", but recordDate is the closest equivalent it reports
    (and is reported for literally every entry, unlike payableDate,
    which is still read here now -- see fetch_ishares_history's
    docstring for why this real pay_date matters: project_symbol's
    prior_year_spillover_ex_date check uses it instead of guessing from
    the ex-date alone). price is the current market price for an ETF,
    falling back to NAV price for a mutual fund (which has no market
    price at all, since it doesn't trade intraday)."""
    url = f"https://investor.vanguard.com/investment-products/etfs/profile/{symbol.lower()}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with _opener.open(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
            raw_html = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None  # not a Vanguard-recognized ticker at all -- not a fetch failure
        print(f"  {symbol}: Vanguard page fetch failed ({e}) -- falling back to Yahoo", file=sys.stderr, flush=True)
        return None
    except Exception as e:
        print(f"  {symbol}: Vanguard page fetch failed ({e}) -- falling back to Yahoo", file=sys.stderr, flush=True)
        return None

    match = _VANGUARD_PROFILE_RE.search(raw_html)
    if not match:
        return None  # not a Vanguard-run fund (e.g. another issuer's ETF) -- not a fetch failure
    try:
        profile = json.loads(html.unescape(match.group(1)))
    except json.JSONDecodeError as e:
        print(f"  {symbol}: Vanguard page's embedded profile data didn't parse ({e}) -- falling back to Yahoo",
              file=sys.stderr, flush=True)
        return None

    rows = (profile.get("distributions") or {}).get("incomeCapitalGains") or []
    events = []
    for row in rows:
        try:
            event_date = datetime.datetime.strptime(row["recordDate"], "%m/%d/%Y").date()
            amount = float(row["share"].replace("$", "").replace(",", ""))
        except (KeyError, ValueError, AttributeError):
            continue  # a row missing recordDate/share (shouldn't happen) -- skip rather than fail the whole fetch
        event = {"date": event_date, "amount": amount}
        try:
            event["pay_date"] = datetime.datetime.strptime(row["payableDate"], "%m/%d/%Y").date()
        except (KeyError, ValueError, AttributeError):
            pass
        events.append(event)
    events.sort(key=lambda e: e["date"])
    if not events:
        print(f"  {symbol}: Vanguard page's distribution data didn't parse into any events -- falling back to Yahoo",
              file=sys.stderr, flush=True)
        return None

    overview = profile.get("overview") or {}
    price = None
    price_str = overview.get("marketPrice") or overview.get("navPrice")
    if price_str:
        try:
            price = float(price_str.replace("$", "").replace(",", ""))
        except ValueError:
            price = None

    print(f"  {symbol}: Vanguard gave {len(events)} distribution(s) of real history, price {price}",
          file=sys.stderr, flush=True)
    return events, price


def _fetch_pdf(url, label):
    """Downloads a PDF's raw bytes. Returns None (not an exception) on
    any failure -- a missing/changed calendar PDF should degrade this
    whole opportunistic source to "unavailable", never take down a
    script run."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with _opener.open(req, timeout=REQUEST_TIMEOUT_SECONDS) as resp:
            return resp.read()
    except Exception as e:
        print(f"  (official calendar: {label} fetch failed ({e}) -- continuing without it)",
              file=sys.stderr, flush=True)
        return None


_MONTH_NAMES = (
    "January|February|March|April|May|June|July|August|September|October|November|December"
)


def _parse_vanguard_calendar(text):
    """Vanguard's PDF lists each fund as "<Fund Name> <CUSIP> <TICKER>"
    followed directly by that fund's own run of dates -- a (record,
    reinvest-or-ex-dividend, payable) triple per distribution this
    calendar year, 1 triple for an annual payer up to ~13 for a monthly
    one plus its December/excise distributions (confirmed by direct
    testing, 2026-12-07, against the real divdat-012026.pdf -- see
    project_dividend_source_investigation in project memory). CUSIP is
    always 9 characters, immediately before the ticker, which anchors
    the match -- ordinary prose in this document doesn't contain a bare
    9-character alphanumeric token, so this doesn't false-positive on
    the surrounding fund-name text."""
    calendar = {}
    pattern = re.compile(r"\b([0-9A-Z]{9})\s+([A-Z]{1,5})\s+((?:\d{1,2}/\d{1,2}/\d{2}\s+)+\d{1,2}/\d{1,2}/\d{2})")
    for m in pattern.finditer(text):
        ticker = m.group(2)
        triples = re.findall(r"(\d{1,2})/(\d{1,2})/(\d{2})", m.group(3))
        entries = []
        for i in range(0, len(triples) - len(triples) % 3, 3):
            _, ex, pay = triples[i:i + 3]
            entries.append({
                "ex_date": datetime.date(2000 + int(ex[2]), int(ex[0]), int(ex[1])),
                "pay_date": datetime.date(2000 + int(pay[2]), int(pay[0]), int(pay[1])),
            })
        calendar.setdefault(ticker, []).extend(entries)
    return calendar


def _parse_spdr_calendar(text):
    """SPDR's PDF groups funds by shared distribution cycle: a "Ex Date
    Record Date  Payable Date" header, then that cycle's own (month
    name, ex-date, record-date, payable-date) rows (one per quarter/
    month -- a "Potential Excise Distribution" row is a real extra
    payment too, but has no month name and so is harmlessly skipped by
    the month-anchored row pattern below), then every fund in that
    group named as "<Fund Name> (<TICKER>)" -- confirmed by direct
    testing, 2026-12-07, that funds named inside one such header-
    delimited block all share that block's exact dates (e.g. SPY and
    MDY both read verbatim from the same block), while a different
    group (different header occurrence) can have entirely different
    dates for the same quarter -- so splitting on the header and
    applying each block's own dates only to its own tickers is
    necessary, not just convenient."""
    calendar = {}
    blocks = re.split(r"Ex Date\s+Record Date\s+Payable Date", text)[1:]
    row_pattern = re.compile(
        rf"(?:{_MONTH_NAMES})\s+(\d{{1,2}}/\d{{1,2}}/\d{{4}})\s+(\d{{1,2}}/\d{{1,2}}/\d{{4}})\s+(\d{{1,2}}/\d{{1,2}}/\d{{4}})"
    )
    for block in blocks:
        entries = []
        for ex_s, _record_s, pay_s in row_pattern.findall(block):
            entries.append({
                "ex_date": datetime.datetime.strptime(ex_s, "%m/%d/%Y").date(),
                "pay_date": datetime.datetime.strptime(pay_s, "%m/%d/%Y").date(),
            })
        if not entries:
            continue
        for ticker in re.findall(r"\(([A-Z]{1,6})\)", block):
            calendar.setdefault(ticker, []).extend(entries)
    return calendar


def _parse_ishares_calendar(text):
    """iShares' PDF is a much larger, multi-category document than
    Vanguard's or SPDR's -- this only reads the one section confirmed by
    direct testing, 2026-12-07: the bond/fixed-income funds' alphabetical
    legend (TLT's section) and its "default" monthly distribution table
    (the one immediately preceding it, covering Feb 2026 - mid 2028,
    with no footnote marking it as a special case). Deliberately does
    NOT attempt the rest of the document (equity funds' quarterly
    tables, BALI/BALQ's and ETHB's own separately-tabled schedules,
    etc.) -- those would need their own verification against the actual
    PDF text the same way this section got, and guessing at an
    unverified table-to-fund mapping risks attaching a wrong date to a
    symbol with real money on the line. A symbol outside this section
    simply isn't in the returned dict, same as a miss for any other
    issuer-direct source -- it just falls back to the ordinary cadence
    estimate, no regression.

    The declaration-schedule table this reads is printed TWICE in the
    extracted text (confirmed 2026-12-07 -- apparently a rendering
    artifact of the real PDF, not this module's own extraction), and
    the two copies aren't always byte-identical: one had an extra
    mid-December entry the other lacked. Deduped below by (ex_date,
    pay_date), keeping first-seen order, so a symbol's entry list
    reflects each real distribution date once rather than once per
    copy of the table.

    The two anchor strings below
    ("December 2, 2026 February" / "AGG iShares Core U.S. Aggregate
    Bond ETF" / "BALI iShares") are literal text confirmed present in
    the real document; if a future reissue of this PDF changes its
    wording, this degrades to returning {} (falls back to cadence for
    every symbol) rather than parsing something wrong."""
    start = text.find("December 2, 2026 February")
    end = text.find("BALI iShares")
    if start == -1 or end == -1 or end <= start:
        return {}
    region = text[start:end]

    legend_start = region.find("AGG iShares Core U.S. Aggregate Bond ETF")
    if legend_start == -1:
        return {}
    tickers = sorted(set(re.findall(r"\b([A-Z]{2,6})\s+iShares", region[legend_start:])))

    ex_dates, pay_dates = [], []
    for m in re.finditer(r"EX-DATE/RECORD DATE:\s*((?:\d{1,2}-[A-Za-z]{3}-\d{2}\s*)+)", region):
        ex_dates.extend(re.findall(r"\d{1,2}-[A-Za-z]{3}-\d{2}", m.group(1)))
    for m in re.finditer(r"PAY DATE:\s*((?:\d{1,2}-[A-Za-z]{3}-\d{2}\s*)+)", region):
        pay_dates.extend(re.findall(r"\d{1,2}-[A-Za-z]{3}-\d{2}", m.group(1)))

    def parse_d(s):
        return datetime.datetime.strptime(s, "%d-%b-%y").date()

    entries = [{"ex_date": parse_d(e), "pay_date": parse_d(p)} for e, p in zip(ex_dates, pay_dates)]
    seen = set()
    deduped = []
    for entry in entries:
        key = (entry["ex_date"], entry["pay_date"])
        if key not in seen:
            seen.add(key)
            deduped.append(entry)
    return {ticker: list(deduped) for ticker in tickers}


# Each (label, url, parser) is fetched and parsed at most once per run,
# the first time fetch_official_calendar needs any symbol -- see
# _load_official_calendars. A parser gets {} (not an exception) from a
# failed fetch or a document whose expected anchor text isn't found, so
# one issuer's calendar breaking never takes the others down.
_OFFICIAL_CALENDAR_SOURCES = (
    ("Vanguard", "https://investor.vanguard.com/content/dam/retail/us/en/pdfs/taxes/divdat-012026.pdf",
     _parse_vanguard_calendar),
    ("SPDR", "https://www.ssga.com/library-content/products/fund-data/etfs/us/distribution/SPDR_Dividend_Distribution_Schedule.pdf",
     _parse_spdr_calendar),
    ("iShares", "https://www.ishares.com/us/literature/shareholder-letters/isharesandblackrocketfsdistributionschedule.pdf",
     _parse_ishares_calendar),
)

_official_calendar_cache = None  # {symbol: [{ex_date, pay_date, source_label}, ...]}, built once per run


def _load_official_calendars():
    global _official_calendar_cache
    if _official_calendar_cache is not None:
        return _official_calendar_cache

    combined = {}
    for source_label, url, parser in _OFFICIAL_CALENDAR_SOURCES:
        pdf_bytes = _fetch_pdf(url, source_label)
        if pdf_bytes is None:
            continue
        try:
            text = pdf_text.extract_text(pdf_bytes)
            per_symbol = parser(text)
        except Exception as e:
            print(f"  (official calendar: {source_label} PDF didn't parse ({e}) -- continuing without it)",
                  file=sys.stderr, flush=True)
            continue
        found = 0
        for symbol, entries in per_symbol.items():
            # A payable date before its own ex-date is physically
            # impossible -- confirmed by testing that SPDR's own PDF has
            # at least one such row (DIA's Sep-2026 row's payable date
            # prints as 10/13/2025, a year-off typo in their document,
            # not a parsing bug here) -- dropped rather than trusted.
            valid = [e for e in entries if e["pay_date"] >= e["ex_date"]]
            if not valid:
                continue
            combined.setdefault(symbol, []).extend(
                {**e, "source_label": source_label} for e in valid
            )
            found += 1
        print(f"  (official calendar: {source_label} covers {found} symbol(s))", file=sys.stderr, flush=True)

    _official_calendar_cache = combined
    return combined


def fetch_official_calendar(symbol):
    """Returns every (ex_date, pay_date, source_label) entry one of the
    three issuer-published annual calendars (see _OFFICIAL_CALENDAR_
    SOURCES) has for this symbol, across however many years that
    calendar covers, or None if no calendar covers this symbol at all.
    Builds (and caches) the combined lookup out of all three PDFs on the
    first call of a run -- see _load_official_calendars. project_symbol
    picks whichever returned entry's ex_date is closest to its own
    cadence estimate, the same way it already does for
    fetch_nasdaq_confirmed's single entry."""
    return _load_official_calendars().get(symbol)
