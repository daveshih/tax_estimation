#!/usr/bin/env python3
"""2026 Tax Forecast Webapp -- dividend schedule fetch + projection script.

Run manually (`python3 scripts/fetch_dividend_schedule.py holdings.csv`).
Not part of the browser app: this is the one piece of the project that
makes outbound network calls, so it's kept as a separate script you run
on your own schedule, rather than something the zero-server webapp does
on its own. Its output CSV drops into the webapp's existing drag-and-drop
import box and is auto-detected like any brokerage export (see
adapter-dividend-schedule.js).

This script fetches each symbol's trailing dividend history and infers a
cadence from it (same projection logic this project has always used) to
decide, per symbol, the next distribution's date and whether it lands
before or after the given tax year's end. What it deliberately does NOT
do is know about your portfolio: holdings.csv only needs a Symbol column
here -- Shares/Value columns, if present, are ignored -- and the output
carries a per-share amount, never a dollar total. Multiplying that by
however many shares you currently hold happens in the browser (see
dividends.js), using whatever's in the app's Dividend Projection Holdings
table at the moment you apply imports -- so changing your share count
never requires re-running this script, only a changed dividend history
or a new tax year does.

It also reports each symbol's inferred distribution frequency (Monthly/
Quarterly/.../Annual), a trailing annualized yield (last known per-share
distribution x distributions/year, over the current price), and the
DistributionsThisYear column: every distribution for the WHOLE tax year,
not just from today forward -- an already-occurred one straight from the
real trailing history (tagged "occurred"), plus every future occurrence
the cadence projects through year-end (not just the next one -- e.g. a
monthly fund in January projects ~11 more) -- all derivable from the same
history/price this script already fetches, with no share count needed
either. The webapp shows these in a Dividend Yield & Schedule table AND
sums every one of them into the tax totals (see dividends.js's
projectHoldings) -- the actual list of ex/pay dates is the source of
truth, not just a single next-occurrence guess. Including the
already-occurred ones (even for a symbol whose NEXT occurrence is
unprojectable or lands next year) lets the webapp's own Dividend
Projection Start Date field be set earlier in the year to preview, as a
rough stand-in, a dividend you already received in real life but haven't
yet imported the actual brokerage transaction for.

All third-party-website specifics (URLs, auth headers, response parsing,
retry/backoff) live in dividend_sources.py, not here.

For a symbol an issuer-direct source covers (see fetch_history and
dividend_sources.py's module docstring -- currently some iShares and
Invesco funds), that source's own real distribution history is used
instead of Yahoo's, falling back to Yahoo for every other symbol or if
the issuer source's own fetch fails. By default, the Yahoo fallback
goes straight to scraping its history out of a local headless browser
(dividend_sources.fetch_chart_data_via_browser) -- Yahoo's
unauthenticated chart API's crumb/cookie workaround is believed dead
(the user, 2026-12-06), not just rate-limited, so this script no longer
wastes a request on it by default. That means this needs the optional
`playwright` package (`pip install playwright && playwright install
chromium`, one-time, ~100MB) for any symbol that actually falls back to
Yahoo -- not needed at all for a run where every symbol is covered by
an issuer-direct source. Pass --try-yahoo-api to give the old crumb/API
route a try again first (falling back to the browser per-symbol as
before) in case Yahoo's API becomes usable in the future.
"""

import concurrent.futures
import csv
import datetime
import statistics
import sys
import time

import dividend_sources

# How many trailing distributions to use when inferring cadence. Fewer than
# this and the pattern isn't trustworthy enough to project from.
MIN_HISTORY_FOR_CADENCE = 3

# Human labels for the common distribution cadences, keyed by distributions/year.
FREQUENCY_LABELS = {12: "Monthly", 4: "Quarterly", 2: "Semiannual", 1: "Annual"}


def frequency_label(distributions_per_year):
    return FREQUENCY_LABELS.get(distributions_per_year, "~%d/year" % distributions_per_year)


# Yahoo's trailing dividend history reports each distribution's EX-
# dividend date, not its pay date -- the actual cash typically posts a
# business day or two later. Tagging a distribution "occurred" (which
# the webapp reads as "already happened in real life -- go check your
# import") the instant its ex-date is in the past would be premature for
# one still inside this lag window: the real brokerage transaction
# can't exist yet. See project_symbol's use of this below.
PAY_DATE_LAG_BUSINESS_DAYS = 2


def add_business_days(start, n):
    """Adds n business days (Mon-Fri, no holiday calendar -- a holiday-
    aware calendar would be overkill for what's just a rough buffer)."""
    current = start
    remaining = n
    while remaining > 0:
        current += datetime.timedelta(days=1)
        if current.weekday() < 5:
            remaining -= 1
    return current


def is_spillover_dividend(ex_date, pay_date, year_end):
    """IRC Β§852(b)(7)'s "spillover dividend" rule: a RIC (any fund, not just
    individual stocks) distribution declared with a record/ex-date in
    October-December is still taxed as if paid on December 31 of that year,
    even when the actual cash doesn't land until January -- so it counts
    toward year_end's tax year despite pay_date being after it. Ordinary
    open-end ETFs/mutual funds usually have only a few days' ex-to-pay lag,
    so this rarely matters for them -- it's legacy Unit Investment Trust
    ETFs (SPY, DIA, MDY) where a 3-6 week lag routinely pushes a
    Q4-declared distribution's pay date into January (the user, 2026-12-06:
    "I've never seen [ex/pay] over 2 weeks apart" -- confirmed real, not a
    data error: UIT funds process distributions far slower than a typical
    '40 Act open-end ETF)."""
    if pay_date <= year_end:
        return False
    q4_start = datetime.date(year_end.year, 10, 1)
    next_january_end = datetime.date(year_end.year + 1, 1, 31)
    return q4_start <= ex_date <= year_end and pay_date <= next_january_end


def estimate_historical_pay_date(ex_date, confirmed, scheduled):
    """Best-effort real-or-estimated pay date for an already-happened
    distribution, used only to decide whether it genuinely spilled into
    January (see project_symbol's prior_year_spillover_ex_date comment
    below) -- NOT a projection of anything still to come. Checked in
    order of how directly each source speaks to this EXACT past
    distribution, most direct first. Returns (pay_date, is_estimate) --
    is_estimate is False only for tier 1 (a real fact tied to this exact
    distribution); the webapp surfaces is_estimate to the user (a
    historical "Pay" date, or a spillover exclusion, that rests on tier
    2/3 is a best guess, not a confirmed fact, and shouldn't be shown as
    one -- the user, 2026-12-08: "ensure that dates/dividends that are
    estimated/extrapolated are flagged as noted as such in the UI").
    1. Nasdaq's own historical_pay_dates record for this exact ex-date
       (see fetch_nasdaq_confirmed's docstring) -- a real fact, but only
       ever present for Nasdaq-*exchange*-listed symbols.
    2. This symbol's own observed ex-to-pay lag from its official-issuer
       calendar (`scheduled` -- Vanguard/SPDR/iShares). Not a fact about
       THIS past distribution specifically, but the same fund's own
       pattern is highly consistent release to release (confirmed
       2026-12-08 against SPDR's live 2026 calendar: SPY's ex-to-pay gap
       is 41-43 days in every one of its four 2026 quarters) -- applying
       that observed gap to a historical ex-date is a far better-
       grounded estimate than assuming a universal short lag, especially
       for exactly the legacy UIT ETFs (SPY, DIA, MDY) this whole
       spillover mechanism exists for, which have no issuer-direct
       history source of their own (unlike iShares/Invesco/Vanguard) and
       whose own site never publishes a prior year's calendar once the
       current year's replaces it at the same fixed URL.
    3. Otherwise, the generic PAY_DATE_LAG_BUSINESS_DAYS short-lag
       assumption -- correct for the vast majority of ordinary (non-UIT)
       payers, and importantly never OVER-claims a spillover on its own:
       a couple of business days practically never crosses the Dec
       31/Jan 1 boundary unless the ex-date itself is in the last few
       days of December, so this fallback stays safely conservative for
       every other symbol rather than assuming the worst."""
    if confirmed:
        historical = confirmed.get("historical_pay_dates") or {}
        if ex_date in historical:
            return historical[ex_date], False
    if scheduled:
        lags = [(s["pay_date"] - s["ex_date"]).days for s in scheduled
                if s.get("pay_date") and s.get("ex_date")]
        if lags:
            return ex_date + datetime.timedelta(days=round(statistics.median(lags))), True
    return add_business_days(ex_date, PAY_DATE_LAG_BUSINESS_DAYS), True


def infer_cadence(events):
    """From trailing ex-dividend dates, infers the typical interval between
    distributions (median, to resist one-off irregular gaps) plus the
    min/max observed, so callers can tell a confident projection from a
    borderline one. Returns None when there isn't enough history to trust
    a pattern -- the caller must flag that symbol rather than guess at
    a cadence from too little data."""
    if len(events) < MIN_HISTORY_FOR_CADENCE:
        return None
    # Trailing ~8 intervals is enough to see the real cadence without
    # being thrown off by a multi-year-old one-time special distribution.
    trailing = events[-9:]
    intervals = [
        (trailing[i]["date"] - trailing[i - 1]["date"]).days
        for i in range(1, len(trailing))
    ]
    return {
        "median_days": statistics.median(intervals),
        "min_days": min(intervals),
        "max_days": max(intervals),
        "count": len(intervals),
    }


def project_symbol(symbol, events, confirmed, year_end, scheduled=None):
    """Decides the next distribution between today and year-end (status
    "included"), a next distribution that looks likely to land after
    year-end (status "next-year", excluded from totals but reported so
    nothing is a silent surprise), or "unprojectable" when the history
    doesn't support a cadence at all. Never fabricates an amount or date
    beyond what the trailing history / confirmed source implies, and
    never needs a share count -- the per-share amount is as far as this
    goes; the browser multiplies it by whatever's currently held.
    `confirmed`, if given, is {ex_date, pay_date, amount, source_label}
    from whichever opportunistic secondary source fetch_and_project found
    one from (see dividend_sources.fetch_ishares_confirmed/
    fetch_nasdaq_confirmed) -- source_label (e.g. "Nasdaq", "iShares")
    names it in the note text below, so this function itself never favors
    one source's wording over another's.

    `scheduled`, if given, is a list of {ex_date, pay_date, source_label}
    entries from dividend_sources.fetch_official_calendar -- an issuer-
    published annual calendar (Vanguard/SPDR/iShares) that confirms a
    distribution's DATE months in advance but never its amount (see that
    function's own docstring). Used the same way `confirmed` is, but
    only when no (date+amount) `confirmed` hit already applies, since
    that's strictly more informative. Only ever moves the NEXT
    occurrence's date; the per-share amount still comes from the
    cadence's flat-amount assumption either way.

    A scheduled candidate is only trusted if it's both (a) within 20
    days of the cadence estimate (the original sanity check -- see
    note on that constant elsewhere) AND (b) within this symbol's own
    *observed* historical gap range (earliest_next..latest_next below),
    not just the flat 20-day window -- and of whatever survives both
    filters, the EARLIEST is used, not just whichever is numerically
    closest to the estimate. Confirmed 2026-12-07 against two real
    cases that pull in opposite directions:
    - VTI: Vanguard's calendar lists both VTI's regular Q4 distribution
      (ex 12/22, 85 days after its last known one -- within VTI's own
      84-95 day observed range) and a later "additional late-December
      distribution... if necessary" placeholder (ex 12/30) that several
      *unrelated* Vanguard equity funds (VOO, VT, VUG, ...) share
      verbatim, per that document's own footnote. Both land within 20
      days of the estimate, and nearest-to-estimate picked the shared
      placeholder over VTI's own real regular distribution just because
      it was a couple of days closer. Both also pass the historical-
      range filter, so earliest-within-tolerance is what correctly
      prefers the regular one here.
    - TLT: iShares' calendar entry is one generic monthly declaration
      table shared verbatim across its whole family of monthly-paying
      bond ETFs (TLT, AGG, IEF, SHY, TLH, GOVT, LQD, ...) -- expected,
      per _parse_ishares_calendar's own docstring. That table's December
      entries are ex 12/18 (only 17 days after TLT's last known
      distribution -- never once observed in TLT's own 29-33 day
      history) and ex 12/30 (29 days after -- squarely inside it). Both
      are within 20 days of the estimate, so earliest-within-tolerance
      ALONE would wrongly prefer 12/18; the historical-range filter is
      what correctly excludes it here, leaving 12/30 as the only
      survivor. (That PDF's declaration-schedule table also turned out
      to be duplicated verbatim in the extracted text, with one copy
      missing the 12/18 entry -- see _parse_ishares_calendar's own fix
      for that; irrelevant to which date wins here, since deduping
      doesn't change which dates exist, only how many times each does.)
    Neither filter alone handles both cases; both together do, since
    they fail closed in different, complementary ways -- the range
    filter catches a candidate that fails this symbol's OWN history
    (TLT), the earliest-tiebreak catches a candidate that's real but
    generic/conditional rather than this fund's own confirmed one (VTI).

    Whenever a cadence could be inferred (even for an otherwise-stale,
    unprojectable result), also attaches distributions_per_year/frequency
    so callers can report each symbol's distribution schedule and yield,
    not just its next payment -- still no share count involved.

    The returned "upcoming" list always covers the WHOLE tax year, not
    just today onward: every already-occurred real distribution this
    year (straight from the trailing history, tagged occurred=True once
    its likely pay date -- ex-date plus a small buffer, see
    PAY_DATE_LAG_BUSINESS_DAYS -- has passed) is always included,
    regardless of status -- real history needs no cadence to be valid,
    and status is only ever about whether the NEXT future occurrence can
    be confidently projected. Any still-to-come occurrence this cadence
    projects (tagged occurred=False) is appended after it. This lets the
    webapp roughly preview a dividend you
    already received in real life but haven't yet imported the actual
    brokerage transaction for -- set its own Dividend Projection Start
    Date earlier in the year to reveal it (the user, 2026-12-05: "I want to
    see what the new transactions roughly look like while they're
    awaiting an import")."""
    today = datetime.date.today()
    year_start = datetime.date(year_end.year, 1, 1)

    # The mirror image of is_spillover_dividend, looking backward instead
    # of forward: a real distribution with an ex-date in the PRIOR year's
    # Q4 may not have actually paid out until January of year_end.year --
    # meaning an imported brokerage transaction dated in that January is
    # that prior year's income, not year_end.year's, under the same IRC
    # Β§852(b)(7) rule (the user, 2026-12-07: dividends paid in the early
    # part of the year shouldn't be counted toward this tax year if their
    # declaration was really the prior year's).
    #
    # Unlike is_spillover_dividend, this can't just trust a REAL known
    # pay date for THIS distribution -- Yahoo's trailing history (the one
    # source that covers every symbol) only ever reports the ex-date, so
    # whether this one actually spilled has to be resolved via
    # estimate_historical_pay_date (real issuer data when available,
    # else a same-fund calendar-derived estimate, else the generic
    # short-lag assumption -- see its own docstring). This was previously
    # skipped entirely: ANY Q4 ex-date was reported as a spillover
    # candidate regardless of whether its pay date was ever actually
    # likely to land in January, which wrongly excluded a January
    # transaction from this year's totals for literally any symbol with
    # a Q4 distribution (i.e. nearly every holding) -- not just the
    # legacy UIT ETFs (SPY, DIA, MDY) this mechanism exists for (the
    # user, 2026-12-08: "when I switch the dividend chart to ex-date...
    # there are no entries at all in January").
    prior_year_q4_start = datetime.date(year_end.year - 1, 10, 1)
    prior_year_q4_end = datetime.date(year_end.year - 1, 12, 31)
    prior_year_next_january_end = datetime.date(year_end.year, 1, 31)
    prior_year_candidate = max(
        (e for e in events if prior_year_q4_start <= e["date"] <= prior_year_q4_end),
        key=lambda e: e["date"],
        default=None,
    )
    prior_year_spillover_ex_date = None
    # Only meaningful when prior_year_spillover_ex_date above is actually
    # set -- True when that determination rests on a calendar-derived or
    # generic-lag ESTIMATE rather than a real pay-date fact (tier 1 of
    # estimate_historical_pay_date), so the webapp can flag it rather
    # than presenting a guess as a confirmed exclusion (the user,
    # 2026-12-08: "ensure that dates/dividends that are estimated/
    # extrapolated are flagged as noted as such in the UI").
    prior_year_spillover_estimated = False
    if prior_year_candidate is not None:
        candidate_pay_date = prior_year_candidate.get("pay_date")
        candidate_pay_date_is_estimate = candidate_pay_date is None
        if candidate_pay_date is None:
            candidate_pay_date, candidate_pay_date_is_estimate = estimate_historical_pay_date(
                prior_year_candidate["date"], confirmed, scheduled
            )
        if prior_year_q4_end < candidate_pay_date <= prior_year_next_january_end:
            prior_year_spillover_ex_date = prior_year_candidate["date"]
            prior_year_spillover_estimated = candidate_pay_date_is_estimate

    occurred_this_year = []
    for e in events:
        if not (year_start <= e["date"] <= year_end):
            continue
        # Real when an issuer-direct source gave one for this exact
        # distribution, else the same real-or-estimated resolution
        # prior_year_spillover_ex_date above uses -- not just the flat
        # short-lag guess every entry used to get regardless of whether
        # a real pay date was actually known for it.
        pay_date = e.get("pay_date")
        pay_date_is_estimate = pay_date is None
        if pay_date is None:
            pay_date, pay_date_is_estimate = estimate_historical_pay_date(e["date"], confirmed, scheduled)
        occurred_this_year.append({
            "date": e["date"], "amount": e["amount"],
            # Not just "is the ex-date in the past" -- see
            # PAY_DATE_LAG_BUSINESS_DAYS above for why this needs its
            # likely pay date, not its ex-date, to have passed.
            "occurred": pay_date <= today,
            # `date` above keeps meaning exactly what it always has (the
            # real ex-date, straight from trailing history -- used as-is
            # by project_symbol's own callers, e.g. dividends.js's
            # projectHoldings for dating the income event). `payDate` is
            # an additional display-only date -- the webapp shows both
            # when they differ, so a distribution near a tax-year
            # boundary shows which date actually governs it (the user,
            # 2026-12-08: "right now we only list Pay Date, which can be
            # confusing"). `payDateEstimated` tells the webapp whether
            # that date is a real issuer/Nasdaq fact or a best guess, so
            # it can be shown as such rather than as settled fact.
            "payDate": pay_date,
            "payDateEstimated": pay_date_is_estimate,
        })

    if not events:
        return {
            "symbol": symbol, "status": "unprojectable", "upcoming": [],
            "prior_year_spillover_ex_date": prior_year_spillover_ex_date,
            "prior_year_spillover_estimated": prior_year_spillover_estimated,
            "note": "No dividend history found for this symbol via Yahoo Finance -- "
                    "either it doesn't distribute, or the symbol wasn't recognized.",
        }

    cadence = infer_cadence(events)
    last = events[-1]

    if cadence is None:
        return {
            "symbol": symbol, "status": "unprojectable", "upcoming": occurred_this_year,
            "prior_year_spillover_ex_date": prior_year_spillover_ex_date,
            "prior_year_spillover_estimated": prior_year_spillover_estimated,
            "note": f"Only {len(events)} distribution(s) in trailing history -- not enough to "
                    "infer a reliable cadence. Last seen: " + last["date"].isoformat() +
                    f" (${last['amount']:.4f}/share). Enter an estimate manually if needed.",
        }

    distributions_per_year = round(365.25 / cadence["median_days"])
    frequency = frequency_label(distributions_per_year)

    amount_per_share = last["amount"]  # flat-amount assumption -- no per-distribution growth modeled
    estimated_next = last["date"] + datetime.timedelta(days=cadence["median_days"])
    earliest_next = last["date"] + datetime.timedelta(days=cadence["min_days"])
    latest_next = last["date"] + datetime.timedelta(days=cadence["max_days"])

    # Only the next occurrence after the last *known* one is in scope --
    # anything beyond that is too speculative (compounding cadence
    # uncertainty) to be worth projecting for a single tax year's estimate.
    if estimated_next < today:
        # The trailing history's "next" step is already in the past relative
        # to today, meaning a distribution likely already happened that
        # isn't reflected in this 2y chart pull yet, or cadence drifted.
        # Don't guess at a second step forward -- flag it instead (though
        # whatever already-occurred history falls within this tax year is
        # still reported in "upcoming", same as every other branch here).
        return {
            "symbol": symbol, "status": "unprojectable", "upcoming": occurred_this_year,
            "amount_per_share": amount_per_share, "distributions_per_year": distributions_per_year, "frequency": frequency,
            "prior_year_spillover_ex_date": prior_year_spillover_ex_date,
            "prior_year_spillover_estimated": prior_year_spillover_estimated,
            "note": f"Cadence projection ({estimated_next.isoformat()}) is already in the past -- "
                    "distribution history may be stale or cadence has shifted. Last seen: " +
                    last["date"].isoformat() + ". Not projected; re-run this script or check manually.",
        }

    ex_date, pay_date, amount_per_share, confidence, confirmation_note = (
        estimated_next, estimated_next, amount_per_share, "estimated", None
    )

    if confirmed and abs((confirmed["ex_date"] - estimated_next).days) <= 20:
        source_label = confirmed["source_label"]
        confirmed_amount = confirmed["amount"]
        amount_note = (
            f"{source_label} confirms ${confirmed_amount:.4f}/share vs. the ${amount_per_share:.4f}/share "
            "cadence estimate -- using the confirmed figure."
            if abs(confirmed_amount - amount_per_share) > 0.0005 else None
        )
        date_note = (
            f"{source_label} confirms the pay date as {confirmed['pay_date'].isoformat()} vs. an "
            f"estimated {estimated_next.isoformat()} -- using the confirmed date."
            if confirmed["pay_date"] != estimated_next else None
        )
        ex_date, pay_date, amount_per_share = (
            confirmed["ex_date"], confirmed["pay_date"], confirmed_amount
        )
        confidence = "confirmed"
        confirmation_note = " ".join(n for n in (amount_note, date_note) if n) or None
    elif scheduled:
        # Only candidates still ahead of the last known actual distribution,
        # within 20 days of the cadence estimate, AND within this symbol's
        # OWN observed historical gap range are eligible -- see this
        # function's docstring for why both filters are needed together.
        candidates = [
            s for s in scheduled
            if s["ex_date"] > last["date"]
            and abs((s["ex_date"] - estimated_next).days) <= 20
            and earliest_next <= s["ex_date"] <= latest_next
        ]
        if candidates:
            # Earliest among the survivors, not nearest-by-absolute-
            # distance: see this function's docstring for why (a fund's
            # regular distribution is always the earlier of two real
            # candidates near year-end).
            chosen = min(candidates, key=lambda s: s["ex_date"])
            source_label = chosen["source_label"]
            date_note = (
                f"{source_label}'s published distribution calendar schedules the ex-date as "
                f"{chosen['ex_date'].isoformat()} vs. an estimated {estimated_next.isoformat()} -- "
                f"using the scheduled date. The amount is still a cadence estimate -- {source_label}'s "
                f"calendar publishes dates only, not amounts, which issuers don't declare this far ahead."
                if chosen["ex_date"] != estimated_next else
                f"{source_label}'s published distribution calendar confirms this date. The amount is "
                f"still a cadence estimate -- {source_label}'s calendar publishes dates only, not "
                f"amounts, which issuers don't declare this far ahead."
            )
            ex_date, pay_date = chosen["ex_date"], chosen["pay_date"]
            confidence = "scheduled"
            confirmation_note = date_note
        else:
            pay_date = estimated_next  # no real pay-date source -- assumed == ex-date
    else:
        pay_date = estimated_next  # no real pay-date source -- assumed == ex-date

    cadence_note = (
        f"Cadence: ~{cadence['median_days']}d between distributions "
        f"(observed range {cadence['min_days']}-{cadence['max_days']}d over {cadence['count']} gaps)."
    )
    uncertain_near_year_end = earliest_next <= year_end < latest_next

    if confidence == "estimated" and uncertain_near_year_end:
        timing_note = (
            f"Timing is uncertain near year-end: historical range would put this anywhere from "
            f"{earliest_next.isoformat()} to {latest_next.isoformat()}, straddling {year_end.isoformat()}."
        )
    else:
        timing_note = None

    note_parts = [cadence_note, confirmation_note, timing_note,
                  None if confidence in ("confirmed", "scheduled") else "Pay date assumed same as ex-date (no confirmed pay-date source for this symbol) -- adjust if your broker's actual lag differs."]
    note = " ".join(p for p in note_parts if p)

    spillover = is_spillover_dividend(ex_date, pay_date, year_end)

    # Every future occurrence through year-end, not just the next one --
    # this is the authoritative list the webapp sums into its tax totals
    # (see dividends.js's projectHoldings), not just a "what's coming"
    # display. Naturally comes out empty for a "next-year" result, since
    # the first cursor_date (pay_date) is already past year_end -- leaving
    # "upcoming" as just occurred_this_year in that case. Only the first
    # occurrence can carry a Nasdaq-confirmed amount; later ones fall back
    # to the same flat trailing-amount assumption as the rest of this
    # function.
    # `date` on each entry below keeps meaning exactly what it always has
    # (the pay date -- see project_symbol's own callers, e.g.
    # dividends.js's projectHoldings, which dates the income event by
    # this field). `exDate` is added only on the very first occurrence,
    # and only display-only when it actually differs from `date` --
    # that's the one occurrence this function resolves a real ex_date
    # for (via `confirmed`/`scheduled`/the cadence estimate, all captured
    # in the outer `ex_date` local above); every later cadence-stepped
    # occurrence has no separate ex-date tracking at all, so there's
    # nothing truthful to show beyond `date` itself (same "assumed same
    # as ex-date" limitation already noted elsewhere in this function).
    projected_future = []
    cursor_date, cursor_amount = pay_date, amount_per_share
    is_first = True
    if spillover:
        # cursor_date (pay_date) is after year_end, so the while loop below
        # would otherwise skip this occurrence entirely -- but it still
        # counts toward year_end's tax year under the spillover rule (see
        # is_spillover_dividend), so it's added here explicitly. The loop
        # that follows naturally adds nothing further: the next cadence
        # step is later still, with no spillover rule covering it.
        entry = {"date": cursor_date, "amount": cursor_amount, "occurred": False}
        if ex_date != cursor_date:
            entry["exDate"] = ex_date
        projected_future.append(entry)
        cursor_date = cursor_date + datetime.timedelta(days=cadence["median_days"])
        cursor_amount = last["amount"]
        is_first = False
    while cursor_date <= year_end:
        entry = {"date": cursor_date, "amount": cursor_amount, "occurred": False}
        if is_first and ex_date != cursor_date:
            entry["exDate"] = ex_date
        projected_future.append(entry)
        cursor_date = cursor_date + datetime.timedelta(days=cadence["median_days"])
        cursor_amount = last["amount"]
        is_first = False

    # occurred_this_year's dates are all <= today (real history) and
    # projected_future's are all >= today (estimated_next, or a
    # Nasdaq-confirmed date close to it) -- concatenating keeps the whole
    # list in chronological order with no overlap.
    upcoming = occurred_this_year + projected_future

    if pay_date > year_end and not spillover:
        return {
            "symbol": symbol, "status": "next-year", "ex_date": ex_date, "pay_date": pay_date,
            "amount_per_share": amount_per_share, "confidence": confidence,
            "distributions_per_year": distributions_per_year, "frequency": frequency, "upcoming": upcoming,
            "prior_year_spillover_ex_date": prior_year_spillover_ex_date,
            "prior_year_spillover_estimated": prior_year_spillover_estimated,
            "note": f"Estimated to land on {pay_date.isoformat()}, after {year_end.isoformat()} -- "
                    f"not counted toward this tax year. {note}",
        }
    if spillover:
        note = (
            f"Pay date {pay_date.isoformat()} is after {year_end.isoformat()}, but its ex-date "
            f"{ex_date.isoformat()} falls in {year_end.year} Q4 -- the IRS spillover-dividend rule "
            f"(RIC distributions declared in Oct-Dec, paid by the following January) still counts "
            f"this toward {year_end.year}. {note}"
        )
    return {
        "symbol": symbol, "status": "included", "ex_date": ex_date, "pay_date": pay_date,
        "amount_per_share": amount_per_share, "confidence": confidence,
        "distributions_per_year": distributions_per_year, "frequency": frequency, "upcoming": upcoming, "note": note,
        "prior_year_spillover_ex_date": prior_year_spillover_ex_date,
        "prior_year_spillover_estimated": prior_year_spillover_estimated,
    }


def read_symbols(path):
    """Reads the Symbol column of the given holdings CSV, deduplicated,
    in file order. Shares/Value columns, if present, are ignored -- this
    script never computes a dollar amount, so it has no use for them."""
    symbols = []
    seen = set()
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            symbol = (row.get("symbol") or "").strip().upper()
            if symbol and symbol not in seen:
                seen.add(symbol)
                symbols.append(symbol)
    return symbols


# Each issuer-direct history source is tried in turn (see each
# function's own docstring and *_FUNDS registry in dividend_sources.py
# for exactly which symbols it covers) -- the fund issuer's own figures,
# preferred over Yahoo's often-delayed trailing-history scrape wherever
# available. Checking iShares/Invesco costs nothing for a symbol neither
# covers: each one's registry check is a plain dict lookup, no network
# call, before it returns None. fetch_vanguard_history is different -- it
# has no registry at all (see its own docstring), so checking it always
# costs one real request; listed last so that one wasted request only
# happens for a symbol neither iShares nor Invesco already claimed, never
# as well as a real iShares/Invesco fetch. Order doesn't matter for
# *correctness* -- a symbol belongs to at most one issuer, so there's
# never real competition between these, just a search for whichever one
# (if any) covers it.
ISSUER_HISTORY_SOURCES = (
    ("iShares", "fetch_ishares_history"),
    ("Invesco", "fetch_invesco_history"),
    ("Vanguard", "fetch_vanguard_history"),
)


def fetch_history(symbol):
    """Tries each issuer-direct history source in ISSUER_HISTORY_SOURCES
    first, falling back to Yahoo (dividend_sources.fetch_chart_data) when
    none of them covers this symbol, or when a covering source fails for
    ANY reason -- not just its own documented "doesn't cover this
    symbol" None, but also an unexpected exception (a changed page
    layout, a down API, a network hiccup) -- caught here rather than
    trusting every source to follow its own catch-internally-and-return-
    None convention perfectly. A transient issuer-side problem should
    always degrade to Yahoo's (slower, more lag-prone) data rather than
    taking the whole symbol down. Returns (events, price), same shape as
    fetch_chart_data itself."""
    for source_label, fn_name in ISSUER_HISTORY_SOURCES:
        try:
            result = getattr(dividend_sources, fn_name)(symbol)
        except Exception as e:
            print(f"  {symbol}: {source_label} history fetch raised ({e}) -- falling back",
                  file=sys.stderr, flush=True)
            continue
        if result is not None:
            print(f"  {symbol}: using {source_label}'s own distribution history (issuer-direct)",
                  file=sys.stderr, flush=True)
            return result
    return dividend_sources.fetch_chart_data(symbol)


def fetch_and_project(symbol, year_end):
    """Fetches one symbol's history/price/confirmed-next and returns its
    projection row, with price attached (for the browser's value->shares
    conversion when exact shares aren't entered) regardless of whether a
    projection was possible. Also derives a trailing annualized yield
    (last known per-share distribution x distributions/year, over price)
    whenever both a cadence and a price are available -- still nothing
    here depends on how many shares are actually held.

    The three fetches below -- history, Nasdaq's confirmation, and the
    official-calendar PDFs -- each hit a different, unrelated source and
    none needs another's result (project_symbol just combines whatever
    came back), so Nasdaq and the calendar are kicked off on background
    threads to run concurrently with the history fetch instead of paying
    for all three one after another. This doesn't increase the request
    rate to any single host -- same one request to each host as before,
    just overlapping in wall-clock time rather than queued -- so it
    doesn't trade away the politeness REQUEST_DELAY_SECONDS exists for
    (that delay is about pacing requests to the SAME host across
    consecutive symbols, not these three different hosts within one).
    The history fetch itself stays on this (the caller's) thread rather
    than also going on a background one: it's the one call that can fall
    back to a local headless browser (fetch_chart_data_via_browser), and
    Playwright's sync API isn't safe to drive from more than one thread --
    since fetch_and_project is itself always called for one symbol at a
    time (see main()'s loop), that keeps every browser interaction on a
    single thread for the whole run."""
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        # Nasdaq is an opportunistic override on top of whichever history
        # source gets used below (see project_symbol's `confirmed`
        # parameter) -- it mostly only fires for individual Nasdaq-listed
        # stocks, not the funds the issuer-direct sources cover, so this
        # rarely overlaps with them in practice.
        nasdaq_future = pool.submit(dividend_sources.fetch_nasdaq_confirmed, symbol)
        # Date-only counterpart to the (date+amount) confirmation above --
        # see dividend_sources.fetch_official_calendar's own docstring.
        # Checked regardless of whether Nasdaq already confirmed
        # something: cheap once the three issuer PDFs are cached (a dict
        # lookup), and project_symbol itself prefers `confirmed` over
        # `scheduled` when both apply.
        calendar_future = pool.submit(dividend_sources.fetch_official_calendar, symbol)

        try:
            events, price = fetch_history(symbol)
        except Exception as e:
            # One symbol's fetch failing (bad ticker, network hiccup, rate
            # limit exhausted after retries, an unexpected response shape)
            # must never take down the rest of the batch -- flag this
            # symbol and keep going. The two background lookups above are
            # already in flight regardless (started before this fetch, not
            # after it, to actually run concurrently) and this `with`
            # block waits for them on the way out either way -- their
            # results just go unused here.
            print(f"  {symbol}: dividend history fetch failed -- {e}", file=sys.stderr, flush=True)
            return {"symbol": symbol, "status": "unprojectable", "note": f"Fetch failed: {e}"}

        confirmed = nasdaq_future.result()
        scheduled = calendar_future.result()

    # Printed after the fact, in the same order as before, rather than
    # inline as each fetch finishes -- the three above now genuinely
    # overlap in time, so interleaving their progress lines with each
    # other (and with whichever one dividend_sources.py itself prints
    # mid-fetch) would read as a shuffled mess instead of a clear trace.
    price_note = f"${price:.2f}" if price is not None else "no price available"
    print(f"  {symbol}: got {len(events)} distribution(s) of history, {price_note}", file=sys.stderr, flush=True)
    print(f"  {symbol}: confirmation {'found (' + confirmed['source_label'] + ')' if confirmed else 'not available'}",
          file=sys.stderr, flush=True)
    print(f"  {symbol}: official calendar {'found (' + scheduled[0]['source_label'] + ')' if scheduled else 'not available'}",
          file=sys.stderr, flush=True)

    print(f"  {symbol}: sleeping {dividend_sources.REQUEST_DELAY_SECONDS}s before the next request...", file=sys.stderr, flush=True)
    time.sleep(dividend_sources.REQUEST_DELAY_SECONDS)

    row = project_symbol(symbol, events, confirmed, year_end, scheduled=scheduled)
    row["price"] = price
    if row.get("distributions_per_year") and row.get("amount_per_share") and price:
        row["annualized_yield"] = row["amount_per_share"] * row["distributions_per_year"] / price
    return row


def main():
    if len(sys.argv) < 2:
        print("Usage: python3 fetch_dividend_schedule.py <holdings.csv> [--out <output.csv>] [--year <YYYY>] [--try-yahoo-api]", file=sys.stderr)
        sys.exit(1)

    holdings_path = sys.argv[1]
    out_path = "dividend_schedule.csv"
    year = datetime.date.today().year
    args = sys.argv[2:]
    i = 0
    while i < len(args):
        if args[i] == "--out" and i + 1 < len(args):
            out_path = args[i + 1]
            i += 2
        elif args[i] == "--year" and i + 1 < len(args):
            year = int(args[i + 1])
            i += 2
        elif args[i] == "--try-yahoo-api":
            # Opt-in: give Yahoo's crumb/cookie API route a try before
            # falling back to the browser, instead of skipping straight
            # to the browser (the default -- see dividend_sources.py's
            # module docstring for why that route is believed dead).
            dividend_sources.TRY_YAHOO_API = True
            i += 1
        else:
            print(f"Unrecognized argument: {args[i]}", file=sys.stderr)
            sys.exit(1)

    year_end = datetime.date(year, 12, 31)
    symbols = read_symbols(holdings_path)
    if not symbols:
        print(f"No symbols found in {holdings_path}.", file=sys.stderr)
        sys.exit(1)

    rows = []
    for idx, symbol in enumerate(symbols, 1):
        print(f"[{idx}/{len(symbols)}] Fetching {symbol}...", file=sys.stderr, flush=True)
        # fetch_and_project already sleeps REQUEST_DELAY_SECONDS once its
        # own requests are done, so there's no second sleep needed here
        # between symbols.
        row = fetch_and_project(symbol, year_end)
        rows.append(row)
        if row["status"] == "unprojectable":
            print(f"  {symbol}: {row['note']}", file=sys.stderr)
        else:
            print(f"  {symbol}: {row['status']} ${row['amount_per_share']:.4f}/share on "
                  f"{row['pay_date'].isoformat()} ({row['confidence']})", file=sys.stderr)

    dividend_sources.close_browser()  # no-op unless a symbol above actually needed the headless-browser fallback

    with open(out_path, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(["Symbol", "Status", "Frequency", "ExDate", "PayDate", "AmountPerShare",
                          "AnnualizedYield", "Price", "Confidence", "DistributionsThisYear",
                          "PriorYearSpilloverExDate", "PriorYearSpilloverEstimated", "Note"])
        for r in rows:
            writer.writerow([
                r["symbol"],
                r["status"],
                r.get("frequency", ""),
                r.get("ex_date", ""),
                r.get("pay_date", ""),
                r.get("amount_per_share", ""),
                f"{r['annualized_yield']:.6f}" if r.get("annualized_yield") is not None else "",
                r.get("price", "") or "",
                r.get("confidence", ""),
                # "date:amount:occurred:exDate:payDate:payDateEstimated" per
                # entry -- occurred is "1" for a real, already-happened
                # distribution (straight from trailing history) or "0"
                # for one this cadence projects into the future. `date`
                # is unchanged from before exDate/payDate existed (see
                # project_symbol's own comment on each); the trailing
                # fields are optional/blank when not separately known --
                # an older CSV on disk still parses the same way (see
                # adapter-dividend-schedule.js's backward-compat note).
                # payDateEstimated is "1" when payDate (present only on
                # an occurred=1 entry) is a best guess rather than a real
                # issuer/Nasdaq fact (see estimate_historical_pay_date) --
                # blank whenever payDate itself is blank, since there's
                # nothing to qualify.
                ";".join(
                    f"{d['date'].isoformat()}:{d['amount']}:{1 if d.get('occurred') else 0}:" +
                    f"{d['exDate'].isoformat() if d.get('exDate') else ''}:" +
                    f"{d['payDate'].isoformat() if d.get('payDate') else ''}:" +
                    (("1" if d.get('payDateEstimated') else "0") if d.get('payDate') else '')
                    for d in r.get("upcoming", [])
                ),
                # The prior tax year's own Q4 ex-date, if trailing history
                # has one -- see project_symbol's own comment on
                # prior_year_spillover_ex_date. The webapp matches this
                # against an imported brokerage transaction's pay date to
                # tell a real January distribution that's actually last
                # year's spillover income apart from this year's own.
                r["prior_year_spillover_ex_date"].isoformat() if r.get("prior_year_spillover_ex_date") else "",
                # Whether the exclusion above rests on a real pay-date
                # fact or an estimate (see project_symbol's own comment
                # on prior_year_spillover_estimated) -- blank whenever
                # PriorYearSpilloverExDate itself is blank.
                ("1" if r.get("prior_year_spillover_estimated") else "0") if r.get("prior_year_spillover_ex_date") else "",
                r["note"],
            ])

    print(f"\nWrote {out_path} -- drop this into the webapp's import box; it's auto-detected.")
    flagged = sum(1 for r in rows if r["status"] in ("unprojectable", "next-year"))
    if flagged:
        print(f"{flagged} item(s) flagged (unprojectable or landing outside {year}) -- see the Note column in {out_path}.")


if __name__ == "__main__":
    main()
