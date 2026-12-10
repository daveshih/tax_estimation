#!/usr/bin/env python3
"""Known-answer tests for fetch_dividend_schedule.py's pure logic (cadence
inference, projection) -- no network calls, so these don't depend on
Yahoo/Nasdaq being reachable or rate-limit-friendly right now. Built
against real dividend history pulled from Yahoo Finance for VTI, SCHD,
VCADX, and AAPL on 2026-12-02 (see tax_webapp_spec memory for the raw
data), same spirit as the engine's own known-answer tests.

project_symbol takes no share count -- it only ever decides a status, a
per-share amount, and (when enough history exists) a distribution
frequency/annualized yield; dividends.js in the browser does the
multiplication against whatever's currently in the Dividend Projection
Holdings table.

Run: python3 scripts/test_fetch_dividend_schedule.py
"""

import datetime
import html
import json
import statistics
import sys
import tempfile
import urllib.error

import dividend_sources
import fetch_dividend_schedule as fds

failures = []


def check(actual, expected, label):
    if actual != expected:
        failures.append(f"FAIL: {label} -- expected {expected!r}, got {actual!r}")
    else:
        print(f"ok: {label}")


def check_close(actual, expected, label, tol=0.0005):
    if actual is None or abs(actual - expected) > tol:
        failures.append(f"FAIL: {label} -- expected ~{expected!r}, got {actual!r}")
    else:
        print(f"ok: {label}")


def d(s):
    return datetime.date.fromisoformat(s)


def ev(date_str, amount):
    return {"date": d(date_str), "amount": amount}


YEAR_END = d("2026-12-31")

# --- VTI: quarterly, last ex-date close to year-end -> borderline-but-included ---
vti_events = [
    ev("2024-12-23", 0.941), ev("2025-03-27", 0.985), ev("2025-06-30", 0.913),
    ev("2025-09-29", 0.907), ev("2025-12-22", 0.951), ev("2026-03-27", 0.998),
    ev("2026-06-26", 1.044), ev("2026-09-28", 0.956),
]
vti_row = fds.project_symbol("VTI", vti_events, None, YEAR_END)
check(vti_row["status"] in ("included", "next-year"), True, "VTI: row has a real status")
# The median ~91-95d step from 2026-09-28 lands right around year-end --
# whichever side it falls on, it must be internally consistent with the
# pay_date actually computed.
if vti_row["status"] == "included":
    check(vti_row["pay_date"] <= YEAR_END, True, "VTI: included row's pay date is <= year-end")
else:
    check(vti_row["pay_date"] > YEAR_END, True, "VTI: next-year row's pay date is > year-end")
check(round(vti_row["amount_per_share"], 3), 0.956, "VTI: projected amount uses the last known per-share amount")
check("shares" not in vti_row, True, "VTI: no share count anywhere in the row -- this script never sees one")
check(vti_row["distributions_per_year"], 4, "VTI: quarterly cadence inferred as 4 distributions/year")
check(vti_row["frequency"], "Quarterly", "VTI: frequency label is Quarterly")

# "upcoming" now spans the WHOLE tax year, not just today onward: every
# already-occurred 2026 distribution straight from the trailing history
# (tagged occurred=True), in order, regardless of status -- real history
# needs no cadence to be valid.
vti_occurred_dates = [d("2026-03-27"), d("2026-06-26"), d("2026-09-28")]
vti_occurred_entries = vti_row["upcoming"][:len(vti_occurred_dates)]
check([e["date"] for e in vti_occurred_entries], vti_occurred_dates,
      "VTI: upcoming's already-occurred entries are every 2026 distribution from the trailing history, in order")
check(all(e["occurred"] for e in vti_occurred_entries), True, "VTI: every already-occurred entry is tagged occurred=True")
check(all(e["payDateEstimated"] for e in vti_occurred_entries), True,
      "VTI: no issuer-direct pay_date on these synthetic events (no confirmed/scheduled either), so every "
      "payDate is a guess -- payDateEstimated=True on each, not silently presented as a confirmed fact")

# --- An event with its own real pay_date (as Vanguard/iShares/Invesco's
#     issuer-direct history now provides -- see dividend_sources.py)
#     should be reported as NOT estimated. ---
real_pay_date_events = [
    {"date": d("2026-03-27"), "amount": 0.998, "pay_date": d("2026-03-30")},
    {"date": d("2026-06-26"), "amount": 1.044, "pay_date": d("2026-06-29")},
    {"date": d("2026-09-28"), "amount": 0.956, "pay_date": d("2026-10-01")},
]
real_pay_date_row = fds.project_symbol("REALPAYDATE", real_pay_date_events, None, YEAR_END)
real_pay_date_occurred = [e for e in real_pay_date_row["upcoming"] if e["occurred"]]
check(len(real_pay_date_occurred) > 0, True, "REALPAYDATE: has at least one occurred entry to check")
check(all(not e["payDateEstimated"] for e in real_pay_date_occurred), True,
      "REALPAYDATE: an event with its own real pay_date is reported as NOT estimated")
check([e["payDate"] for e in real_pay_date_occurred], [e["pay_date"] for e in real_pay_date_events],
      "REALPAYDATE: the real pay_date is passed through as payDate, unchanged")

if vti_row["status"] == "included":
    check(len(vti_row["upcoming"]) > len(vti_occurred_dates), True,
          "VTI: included row has at least one projected occurrence appended after the occurred-this-year ones")
    vti_projected_entries = vti_row["upcoming"][len(vti_occurred_dates):]
    check(all(not e["occurred"] for e in vti_projected_entries), True, "VTI: every entry after the occurred-this-year ones is tagged occurred=False")
    check(vti_projected_entries[0]["date"], vti_row["pay_date"], "VTI: the first projected entry matches the single next-occurrence pay_date")
    check(all(e["date"] <= YEAR_END for e in vti_row["upcoming"]), True, "VTI: every upcoming entry (occurred or projected) falls within the tax year")
else:
    check(len(vti_row["upcoming"]), len(vti_occurred_dates), "VTI: next-year row's upcoming list is JUST the occurred-this-year history, nothing projected")

# The actual override that matters most in practice: a confirmed source
# revealing the real pay date lands the *other* side of year-end from
# what the cadence estimate alone would have said. Built against
# whichever side VTI's own cadence estimate landed on, so this stays
# meaningful regardless of what "today" is when the test runs.
estimated_next_vti = vti_events[-1]["date"] + datetime.timedelta(days=statistics.median(
    [(vti_events[i]["date"] - vti_events[i - 1]["date"]).days for i in range(1, len(vti_events))]
))
if estimated_next_vti <= YEAR_END:
    pushed_confirmed = {"ex_date": d("2027-01-04"), "pay_date": d("2027-01-08"), "amount": 0.96, "source_label": "Nasdaq"}
    expected_flip = "next-year"
else:
    pushed_confirmed = {"ex_date": d("2026-12-15"), "pay_date": d("2026-12-19"), "amount": 0.96, "source_label": "Nasdaq"}
    expected_flip = "included"
vti_pushed_row = fds.project_symbol("VTI", vti_events, pushed_confirmed, YEAR_END)
check(vti_pushed_row["status"], expected_flip,
      "VTI: a confirmed date on the other side of year-end from the cadence estimate actually flips the status")
check(vti_pushed_row["confidence"], "confirmed", "VTI: the flip is visible in the output, not a silent override")
vti_pushed_occurred_entries = vti_pushed_row["upcoming"][:len(vti_occurred_dates)]
check([e["date"] for e in vti_pushed_occurred_entries], vti_occurred_dates,
      "VTI+confirmed: the occurred-this-year entries are unaffected by the Nasdaq override")
if vti_pushed_row["status"] == "included":
    vti_pushed_projected = vti_pushed_row["upcoming"][len(vti_occurred_dates):]
    check(len(vti_pushed_projected) >= 1, True, "VTI+confirmed: at least one projected entry follows the occurred-this-year ones")
    check(vti_pushed_projected[0]["date"], vti_pushed_row["pay_date"], "VTI+confirmed: first projected entry's date matches the confirmed pay_date")
    check(vti_pushed_projected[0]["amount"], pushed_confirmed["amount"], "VTI+confirmed: first projected entry uses the confirmed amount")
    if len(vti_pushed_projected) > 1:
        check(vti_pushed_projected[1]["amount"], vti_events[-1]["amount"],
              "VTI+confirmed: a second projected entry (if any) falls back to the flat trailing amount, not the confirmed one")
else:
    check(len(vti_pushed_row["upcoming"]), len(vti_occurred_dates), "VTI+confirmed: next-year row's upcoming is just the occurred-this-year history")

# --- AAPL: quarterly, last ex-date 2026-11-12 -> next lands ~Feb 2027, excluded ---
aapl_events = [
    ev("2025-02-10", 0.25), ev("2025-05-12", 0.26), ev("2025-08-11", 0.26),
    ev("2025-11-10", 0.26), ev("2026-02-09", 0.26), ev("2026-05-11", 0.27),
    ev("2026-08-10", 0.27), ev("2026-11-12", 0.27),
]
aapl_row = fds.project_symbol("AAPL", aapl_events, None, YEAR_END)
check(aapl_row["status"], "next-year", "AAPL: next distribution correctly falls outside this tax year")
check(aapl_row["pay_date"] > YEAR_END, True, "AAPL: flagged pay date is actually after year-end")
aapl_occurred_dates = [d("2026-02-09"), d("2026-05-11"), d("2026-08-10"), d("2026-11-12")]
check([e["date"] for e in aapl_row["upcoming"]], aapl_occurred_dates,
      "AAPL: a next-year row's upcoming is still every 2026 distribution from history")
check(all(e["occurred"] for e in aapl_row["upcoming"]), True,
      "AAPL: every entry here is occurred=True (nothing projected, since the next one lands next year)")

# --- AAPL with a Nasdaq-confirmed date that *disagrees* with the cadence
#     estimate -- the confirmed figure must win, and the disagreement must
#     be visible in the note (so nothing is a silent override). ---
confirmed_sooner = {"ex_date": d("2027-02-05"), "pay_date": d("2027-02-09"), "amount": 0.28, "source_label": "Nasdaq"}
aapl_confirmed_row = fds.project_symbol("AAPL", aapl_events, confirmed_sooner, YEAR_END)
check(aapl_confirmed_row["status"], "next-year", "AAPL+confirmed: still correctly excluded (Feb 2027)")

# --- An official calendar (Vanguard/SPDR/iShares) only ever confirms the
#     DATE, never the amount -- unlike Nasdaq's `confirmed`, which has
#     both. AAPL's own cadence here is tight (91-94 day gaps), so its
#     valid range is just 2027-02-11..2027-02-14 -- scheduled_in_range
#     sits inside it. ---
scheduled_in_range = [{"ex_date": d("2027-02-12"), "pay_date": d("2027-02-16"), "source_label": "iShares"}]
aapl_scheduled_row = fds.project_symbol("AAPL", aapl_events, None, YEAR_END, scheduled=scheduled_in_range)
check(aapl_scheduled_row["confidence"], "scheduled", "AAPL+scheduled: a close official-calendar date is used, tagged 'scheduled' not 'confirmed'")
check(aapl_scheduled_row["ex_date"], d("2027-02-12"), "AAPL+scheduled: the calendar's ex-date is used in place of the cadence estimate")
check(aapl_scheduled_row["pay_date"], d("2027-02-16"), "AAPL+scheduled: the calendar's pay-date is used too")
check(aapl_scheduled_row["amount_per_share"], aapl_row["amount_per_share"],
      "AAPL+scheduled: the amount is still the flat cadence estimate -- the calendar has no amount to use")
check("iShares" in aapl_scheduled_row["note"] and "amount" in aapl_scheduled_row["note"].lower(),
      True, "AAPL+scheduled: the note names the source and says the amount is still an estimate")

# --- A scheduled date too far from the cadence estimate (beyond the same
#     20-day tolerance `confirmed` uses) is correctly ignored. ---
scheduled_too_far = [{"ex_date": d("2027-04-01"), "pay_date": d("2027-04-05"), "source_label": "iShares"}]
aapl_scheduled_far_row = fds.project_symbol("AAPL", aapl_events, None, YEAR_END, scheduled=scheduled_too_far)
check(aapl_scheduled_far_row["confidence"], "estimated", "AAPL+scheduled (too far): outside tolerance, so it's ignored -- stays a plain estimate")

# --- A scheduled date that's within the flat 20-day tolerance but OUTSIDE
#     this symbol's own observed historical gap range is also ignored --
#     this is the fix for the real TLT case (2026-12-07): iShares' shared
#     generic calendar listed a date only 17 days after TLT's last known
#     distribution, never once seen in TLT's own 29-33 day history, and
#     it would have passed a flat-tolerance-only check. 2027-02-04 is 7
#     days from AAPL's estimate (within 20) but before its 02-11..02-14
#     historical range (AAPL has never had a sub-91-day gap). ---
scheduled_outside_history = [{"ex_date": d("2027-02-04"), "pay_date": d("2027-02-06"), "source_label": "iShares"}]
aapl_scheduled_outside_history_row = fds.project_symbol("AAPL", aapl_events, None, YEAR_END, scheduled=scheduled_outside_history)
check(aapl_scheduled_outside_history_row["confidence"], "estimated",
      "AAPL+scheduled (outside this symbol's historical range): within the flat 20-day tolerance but not within AAPL's own observed gap range, so it's ignored")

# --- When both a (date+amount) Nasdaq confirmation AND a date-only
#     official calendar apply, the strictly-more-informative Nasdaq one
#     wins -- `scheduled` must never override `confirmed`. ---
aapl_both_row = fds.project_symbol("AAPL", aapl_events, confirmed_sooner, YEAR_END, scheduled=scheduled_in_range)
check(aapl_both_row["confidence"], "confirmed", "AAPL+both: a real (date+amount) confirmation takes priority over a date-only scheduled one")
check(aapl_both_row["amount_per_share"], confirmed_sooner["amount"], "AAPL+both: the confirmed amount is used, not the cadence estimate")

# --- Among multiple scheduled candidates that all pass both filters, the
#     EARLIEST wins, not the one numerically closest to the cadence
#     estimate -- the fix for the real VTI case (2026-12-07): Vanguard's
#     calendar listed VTI's own regular Q4 distribution AND a later,
#     shared "additional... if necessary" placeholder that several
#     unrelated Vanguard funds share verbatim, and nearest-to-estimate
#     picked the shared placeholder just because it was a couple of days
#     closer. Synthetic events below give a wider, VTI-like cadence range
#     (84-95 day gaps) so both a plausibly-early and plausibly-late
#     candidate can coexist within it. ---
wide_events = [ev("2026-01-01", 1.0), ev("2026-03-26", 1.0), ev("2026-06-24", 1.0), ev("2026-09-27", 1.0)]
wide_cadence = fds.infer_cadence(wide_events)
check(wide_cadence, {"median_days": 90, "min_days": 84, "max_days": 95, "count": 3},
      "synthetic wide-cadence fixture: gaps are 84/90/95 days, as intended")
earlier_regular = {"ex_date": d("2026-12-21"), "pay_date": d("2026-12-23"), "source_label": "TestIssuer"}
later_generic = {"ex_date": d("2026-12-30"), "pay_date": d("2027-01-05"), "source_label": "TestIssuer"}
wide_row = fds.project_symbol("WIDE", wide_events, None, YEAR_END, scheduled=[later_generic, earlier_regular])
check(wide_row["confidence"], "scheduled", "WIDE+scheduled (two candidates): a scheduled match is still used")
check(wide_row["ex_date"], d("2026-12-21"),
      "WIDE+scheduled (two candidates): the earlier candidate wins even though the later one (2026-12-30) is numerically closer to the 2026-12-26 cadence estimate")
check(wide_row["pay_date"], d("2026-12-23"), "WIDE+scheduled (two candidates): its pay_date comes along with the chosen (earlier) candidate")

# --- Spillover dividend rule (IRC 852(b)(7)): a legacy Unit Investment
# Trust ETF (SPY/DIA/MDY-style) can run a multi-week ex-to-pay lag, unlike
# the few-day lag this script otherwise assumes -- so a Q4-declared
# distribution's pay date can genuinely land in January. It still counts
# toward THIS tax year, not next year's, despite the cadence estimate (or
# an unconfirmed assumption) landing pay_date after year_end. ---
spy_events = [
    ev("2024-12-19", 1.75), ev("2025-03-20", 1.70), ev("2025-06-19", 1.78),
    ev("2025-09-18", 1.80), ev("2025-12-18", 1.82), ev("2026-03-19", 1.75),
    ev("2026-06-18", 1.85), ev("2026-09-18", 1.88),
]
spy_spillover_confirmed = {"ex_date": d("2026-12-18"), "pay_date": d("2027-01-29"), "amount": 1.90, "source_label": "Nasdaq"}
# SPY's own real 2026 SPDR calendar (pulled live 2026-12-08): a
# consistent ~41-43 day ex-to-pay lag every quarter. Used below to
# confirm prior_year_spillover_ex_date can derive the SAME kind of
# long lag for the PRIOR year's Q4 distribution, which Yahoo's trailing
# history alone never reports a real pay date for (see
# estimate_historical_pay_date's docstring).
spy_scheduled = [
    {"ex_date": d("2026-03-19"), "pay_date": d("2026-04-29"), "source_label": "SPDR"},
    {"ex_date": d("2026-06-18"), "pay_date": d("2026-07-30"), "source_label": "SPDR"},
    {"ex_date": d("2026-09-18"), "pay_date": d("2026-10-29"), "source_label": "SPDR"},
    {"ex_date": d("2026-12-18"), "pay_date": d("2027-01-29"), "source_label": "SPDR"},
]
spy_row = fds.project_symbol("SPY", spy_events, spy_spillover_confirmed, YEAR_END, scheduled=spy_scheduled)
check(spy_row["status"], "included",
      "SPY: Q4 ex-date with a January pay date still counts toward this tax year (spillover rule), not excluded as next-year")
check(spy_row["pay_date"], d("2027-01-29"), "SPY: the real (post-year-end) pay date is still reported as-is")
check("spillover" in spy_row["note"].lower(), True, "SPY: note explains why a post-year-end pay date is still included")
check(spy_row["upcoming"][-1]["date"], d("2027-01-29"), "SPY: the spillover occurrence is appended to upcoming (so dividends.js still sums it in)")
check(spy_row["upcoming"][-1]["amount"], 1.90, "SPY: spillover occurrence carries the confirmed amount")
check(spy_row["upcoming"][-1]["occurred"], False, "SPY: spillover occurrence is still a projection (not yet actually paid)")

# --- Same ex-date, but pushed past January -- no longer a spillover case
# (the rule only covers January pay dates), so this one IS excluded. ---
spy_too_late_confirmed = {"ex_date": d("2026-12-18"), "pay_date": d("2027-02-10"), "amount": 1.90, "source_label": "Nasdaq"}
spy_too_late_row = fds.project_symbol("SPY", spy_events, spy_too_late_confirmed, YEAR_END)
check(spy_too_late_row["status"], "next-year", "SPY: a Q4 ex-date with a pay date past January is NOT a spillover case -- correctly excluded")

# --- prior_year_spillover_ex_date: the mirror case, looking backward --
# does trailing history show a distribution ex-dated in the PRIOR tax
# year's Q4 whose pay date -- real when an issuer-direct source or
# Nasdaq's historical_pay_dates has it, else estimated from this
# symbol's own official-calendar lag, else the generic short-lag
# fallback (see estimate_historical_pay_date) -- actually landed in
# January of year_end.year, meaning an imported brokerage transaction
# dated then would be that prior year's income, not this one's. A Q4
# ex-date alone is NOT enough on its own -- that was the bug (the user,
# 2026-12-08: "when I switch the dividend chart to ex-date... there are
# no entries at all in January"): nearly every symbol has SOME Q4
# distribution, so flagging every one wrongly excluded ordinary January
# payments (ABBV-style quick-turnaround stocks) right alongside the
# genuine long-lag UIT spillover cases (SPY/DIA/MDY) this exists for. ---
check(spy_row["prior_year_spillover_ex_date"], d("2025-12-18"),
      "SPY: its own calendar-derived ~42-day lag, applied to the Dec-2025 ex-date, lands in January -- genuinely flagged")
check(spy_row["prior_year_spillover_estimated"], True,
      "SPY: the spillover above rests on a calendar-derived ESTIMATE, not a real pay-date fact -- the webapp "
      "must flag it as such rather than a confirmed exclusion")
check(vti_row["prior_year_spillover_ex_date"], None,
      "VTI: no real/estimated pay-date support for a spillover here -- the generic short-lag fallback keeps an "
      "ordinary quick-turnaround fund's Dec-2025 ex-date from being wrongly flagged (this was the bug: it used to "
      "be flagged just because SOME Q4 ex-date existed)")

# --- A genuine spillover backed by a REAL historical pay-date fact
# (Nasdaq's historical_pay_dates, for a Nasdaq-listed stock), not an
# estimate -- prior_year_spillover_estimated should be False here. ---
real_spillover_confirmed = {"historical_pay_dates": {d("2025-12-18"): d("2026-01-15")}}
real_spillover_events = [ev("2025-10-01", 1.0), ev("2025-12-18", 1.0), ev("2026-03-15", 1.0)]
real_spillover_row = fds.project_symbol("REALSPILL", real_spillover_events, real_spillover_confirmed, YEAR_END)
check(real_spillover_row["prior_year_spillover_ex_date"], d("2025-12-18"),
      "REALSPILL: a real historical pay-date fact confirms this Dec-2025 ex-date genuinely spilled into January")
check(real_spillover_row["prior_year_spillover_estimated"], False,
      "REALSPILL: backed by a real fact (Nasdaq's historical_pay_dates), not an estimate")

# --- The exact ABBV-style false positive the bug caused: an ordinary
# quarterly stock whose Q4 ex-date is comfortably mid-quarter, nowhere
# close to spilling into January, with no confirmed/scheduled data at
# all (most holdings). Must NOT be flagged. ---
abbv_style_events = [ev("2025-10-15", 1.0), ev("2026-01-14", 1.0)]
abbv_style_row = fds.project_symbol("ABBVSTYLE", abbv_style_events, None, YEAR_END)
check(abbv_style_row["prior_year_spillover_ex_date"], None,
      "An ordinary stock's Oct-2025 ex-date (short lag assumed) is NOT a prior-year spillover candidate")

boundary_events = [ev("2025-09-30", 1.0), ev("2026-03-15", 1.0)]
boundary_row = fds.project_symbol("BOUNDARY", boundary_events, None, YEAR_END)
check(boundary_row["prior_year_spillover_ex_date"], None,
      "An ex-date of 2025-09-30 (one day before Q4) is NOT counted as a prior-year spillover candidate")

boundary_in_events = [ev("2025-10-01", 1.0), ev("2026-03-15", 1.0)]
boundary_in_row = fds.project_symbol("BOUNDARYIN", boundary_in_events, None, YEAR_END)
check(boundary_in_row["prior_year_spillover_ex_date"], None,
      "An ex-date of 2025-10-01 (the first day of Q4), with no real/estimated pay-date support, is NOT flagged -- "
      "a short generic lag from the first week of October lands nowhere near January")

boundary_two_events = [ev("2025-10-15", 1.0), ev("2025-12-30", 1.0), ev("2026-03-15", 1.0)]
boundary_two_row = fds.project_symbol("BOUNDARYTWO", boundary_two_events, None, YEAR_END)
check(boundary_two_row["prior_year_spillover_ex_date"], d("2025-12-30"),
      "Two Q4-2025 ex-dates on record: the LATEST one (2025-12-30) is the candidate, and even the generic "
      "short-lag fallback pushes it past Dec 31 into January -- genuinely flagged, unlike the earlier one")

# --- Monthly fund with a *recent* last distribution (relative to whatever
#     "today" actually is when this test runs, not a hardcoded date). ---
today = datetime.date.today()
recent_monthly_events = [
    {"date": today - datetime.timedelta(days=10 + 30 * (8 - i)), "amount": 0.030 + 0.0002 * i}
    for i in range(9)
]
monthly_row = fds.project_symbol("MONTHLYFUND", recent_monthly_events, None, YEAR_END)
check(monthly_row["status"], "included", "Monthly fund: next distribution ~20 days out is within this tax year")
check(monthly_row["confidence"], "estimated", "Monthly fund: no Nasdaq coverage for mutual funds -- stays an estimate")
check(monthly_row["distributions_per_year"], 12, "Monthly fund: monthly cadence inferred as 12 distributions/year")
check(monthly_row["frequency"], "Monthly", "Monthly fund: frequency label is Monthly")
check(all(e["date"] <= YEAR_END for e in monthly_row["upcoming"]), True, "Monthly fund: every entry (occurred or projected) falls within the tax year")

monthly_occurred = [e for e in monthly_row["upcoming"] if e["occurred"]]
monthly_projected = [e for e in monthly_row["upcoming"] if not e["occurred"]]
check(len(monthly_occurred) >= 1, True, "Monthly fund: at least one already-occurred entry carried through from the trailing history")
check(len(monthly_projected) >= 1, True, "Monthly fund: at least one projected entry appended after it")
check(all(abs(e["amount"] - recent_monthly_events[-1]["amount"]) < 0.0005 for e in monthly_projected), True,
      "Monthly fund: every PROJECTED entry uses the flat trailing-amount assumption (no confirmed source here)")
monthly_events_by_date = {e["date"]: e["amount"] for e in recent_monthly_events}
check(all(abs(e["amount"] - monthly_events_by_date[e["date"]]) < 0.0005 for e in monthly_occurred), True,
      "Monthly fund: every already-occurred entry's amount matches its real historical record, not the flat trailing amount")

# --- The real, slightly-stale VCADX history pulled live earlier in this
#     project (last known distribution already > one cadence-step old by
#     the time this test runs) -- must flag rather than guess two steps
#     forward from stale data. ---
stale_vcadx_events = [
    ev("2026-01-30", 0.030), ev("2026-02-27", 0.031), ev("2026-03-31", 0.030),
    ev("2026-04-30", 0.031), ev("2026-05-29", 0.031), ev("2026-06-30", 0.031),
    ev("2026-07-31", 0.031), ev("2026-08-31", 0.031), ev("2026-09-30", 0.032),
    ev("2026-10-30", 0.032),
]
if (stale_vcadx_events[-1]["date"] + datetime.timedelta(days=30)) < today:
    stale_row = fds.project_symbol("VCADX", stale_vcadx_events, None, YEAR_END)
    check(stale_row["status"], "unprojectable", "Stale VCADX history: flagged rather than projected two steps forward")
    check(stale_row["distributions_per_year"], 12, "Stale VCADX: cadence (and so frequency/yield) still reported even though unprojectable")
    check(round(stale_row["amount_per_share"], 3), 0.032, "Stale VCADX: last known per-share amount still reported for yield purposes")
    check(len(stale_row["upcoming"]), len(stale_vcadx_events),
          "Stale VCADX: upcoming still carries every already-occurred 2026 distribution from history, even though the NEXT one is unprojectable")
    check(all(e["occurred"] for e in stale_row["upcoming"]), True, "Stale VCADX: every entry here is occurred=True (nothing projected forward since the next step is stale)")
    check([e["date"] for e in stale_row["upcoming"]], [e["date"] for e in stale_vcadx_events],
          "Stale VCADX: occurred entries match the trailing history's dates in order")
else:
    print("skip: stale-VCADX scenario not applicable to today's actual date")

# --- Pay-date lag buffer: Yahoo's trailing history reports each
#     distribution's ex-date, not its pay date, and the real cash
#     typically posts a business day or two later -- a distribution
#     whose ex-date is very recent (inside that lag window) must NOT be
#     tagged occurred=True yet, since the real brokerage transaction
#     can't possibly exist until its actual pay date arrives. ---
lag_events = [
    {"date": today - datetime.timedelta(days=30), "amount": 0.50},  # well past any plausible lag
    {"date": today, "amount": 0.50},  # ex-date is today -- pay date almost certainly hasn't posted
]
lag_row = fds.project_symbol("LAGTEST", lag_events, None, YEAR_END)
lag_by_date = {e["date"]: e for e in lag_row["upcoming"]}
check(lag_by_date[today - datetime.timedelta(days=30)]["occurred"], True,
      "Pay-date lag: an ex-date well past the buffer is occurred=True")
check(lag_by_date[today]["occurred"], False,
      "Pay-date lag: an ex-date of today itself is occurred=False -- its likely pay date hasn't arrived yet")
check(fds.add_business_days(d("2026-12-03"), 2), d("2026-12-07"),
      "add_business_days: a Thursday + 2 business days skips the weekend to land on Monday")
check(fds.add_business_days(d("2026-12-01"), 2), d("2026-12-03"),
      "add_business_days: within a work week, no weekend to skip")

# --- estimate_historical_pay_date: the three fallback tiers, each
#     checked in isolation so a failure here points straight at which
#     tier broke rather than needing project_symbol's full pipeline to
#     diagnose it. ---
nasdaq_confirmed_with_history = {
    "ex_date": d("2027-02-05"), "pay_date": d("2027-02-09"), "amount": 0.28, "source_label": "Nasdaq",
    "historical_pay_dates": {d("2025-11-10"): d("2025-11-13")},
}
check(fds.estimate_historical_pay_date(d("2025-11-10"), nasdaq_confirmed_with_history, None), (d("2025-11-13"), False),
      "estimate_historical_pay_date: tier 1 -- Nasdaq's own historical record for this exact ex-date wins, "
      "and is_estimate=False since it's a real fact")
check(fds.estimate_historical_pay_date(d("2025-10-01"), nasdaq_confirmed_with_history, None),
      (fds.add_business_days(d("2025-10-01"), fds.PAY_DATE_LAG_BUSINESS_DAYS), True),
      "estimate_historical_pay_date: an ex-date NOT in Nasdaq's historical_pay_dates map falls through tier 1 "
      "to the generic estimate (is_estimate=True)")

spdr_style_scheduled = [
    {"ex_date": d("2026-03-19"), "pay_date": d("2026-04-29"), "source_label": "SPDR"},
    {"ex_date": d("2026-06-18"), "pay_date": d("2026-07-30"), "source_label": "SPDR"},
    {"ex_date": d("2026-09-18"), "pay_date": d("2026-10-29"), "source_label": "SPDR"},
    {"ex_date": d("2026-12-18"), "pay_date": d("2027-01-29"), "source_label": "SPDR"},
]
check(fds.estimate_historical_pay_date(d("2025-12-18"), None, spdr_style_scheduled), (d("2026-01-29"), True),
      "estimate_historical_pay_date: tier 2 -- this fund's own observed calendar lag (median ~42 days here), "
      "applied to a historical ex-date with no direct source of its own (is_estimate=True)")
check(fds.estimate_historical_pay_date(d("2025-10-15"), None, None),
      (fds.add_business_days(d("2025-10-15"), fds.PAY_DATE_LAG_BUSINESS_DAYS), True),
      "estimate_historical_pay_date: tier 3 -- no confirmed/scheduled data at all falls back to the generic "
      "short lag (is_estimate=True)")

# --- Too little history to trust a cadence ---
sparse_row = fds.project_symbol("NEWFUND", [ev("2026-11-01", 1.0)], None, YEAR_END)
check(sparse_row["status"], "unprojectable", "Single data point: correctly refuses to project rather than guess")
check("distributions_per_year" not in sparse_row, True, "Single data point: no cadence at all, so no frequency/yield either")
check(len(sparse_row["upcoming"]), 1, "Single data point: the one real distribution still carries through to upcoming")
check(sparse_row["upcoming"][0]["date"], d("2026-11-01"), "Single data point: upcoming entry's date matches the real distribution")
check(sparse_row["upcoming"][0]["occurred"], True, "Single data point: it's tagged occurred=True (real history, not a guess)")

# --- No dividend history at all ---
empty_row = fds.project_symbol("NODIVCO", [], None, YEAR_END)
check(empty_row["status"], "unprojectable", "No history: correctly refuses to project")
check("distributions_per_year" not in empty_row, True, "No history: no frequency/yield to report")
check(empty_row["upcoming"], [], "No history: upcoming list is present but empty")
check(empty_row["prior_year_spillover_ex_date"], None, "No history: nothing to report for prior_year_spillover_ex_date either")


# --- read_symbols: only the Symbol column matters, Shares/Value ignored ---
with tempfile.NamedTemporaryFile(mode="w", suffix=".csv", delete=False) as f:
    f.write("symbol,shares,value\nVTI,500,\nvcadx,,100000\nVTI,500,\n,,\n")
    holdings_path = f.name
symbols = fds.read_symbols(holdings_path)
check(symbols, ["VTI", "VCADX"], "read_symbols: uppercases, dedupes, skips blank symbols, ignores shares/value")


# --- parse_distribution_amount_cell: the history table's amount-cell
#     label varies by fund type ("Dividend" for stocks/ETFs, "Distribution"
#     for mutual funds) -- every mutual fund row was silently dropped
#     before this took the leading numeric token instead of stripping one
#     specific label word. ---
check(dividend_sources.parse_distribution_amount_cell("0.27 Dividend"), 0.27,
      "parse_distribution_amount_cell: stock/ETF 'Dividend' label")
check(dividend_sources.parse_distribution_amount_cell("0.032 Distribution"), 0.032,
      "parse_distribution_amount_cell: mutual fund 'Distribution' label")
try:
    dividend_sources.parse_distribution_amount_cell("")
    failures.append("FAIL: parse_distribution_amount_cell: empty cell should raise ValueError")
except ValueError:
    print("ok: parse_distribution_amount_cell: empty cell raises ValueError")


# --- _ishares_formatted_values: pulls a named field's formattedValue
#     array out of the page's (already-unescaped) embedded JSON blob,
#     ignoring whatever other fields/noise surround it. ---
fake_ishares_blob = (
    '{"name":"exDate","formattedValue":["Dec 01, 2026","Nov 03, 2026"]},'
    '{"name":"payableDate","formattedValue":["Dec 04, 2026","Nov 06, 2026"]},'
    '{"name":"incomeAmount","formattedValue":["0.325283","0.318"]}'
)
check(dividend_sources._ishares_formatted_values(fake_ishares_blob, "exDate"),
      ["Dec 01, 2026", "Nov 03, 2026"], "_ishares_formatted_values: finds and extracts the named field's array")
check(dividend_sources._ishares_formatted_values(fake_ishares_blob, "returnOnCapital"), None,
      "_ishares_formatted_values: a field not present in the blob returns None")


# --- fetch_ishares_history: symbol not in ISHARES_FUNDS short-circuits
#     before any network call at all. ---
def _boom_if_fetched(*a, **k):
    raise AssertionError("fetch_ishares_history should not fetch anything for an uncovered symbol")


real_opener_open = dividend_sources._opener.open
dividend_sources._opener.open = _boom_if_fetched
check(dividend_sources.fetch_ishares_history("AAPL"), None,
      "fetch_ishares_history: a symbol outside ISHARES_FUNDS returns None without fetching")
dividend_sources._opener.open = real_opener_open


class _FakeIsharesResponse:
    def __init__(self, html_text):
        self._bytes = html_text.encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._bytes


dividend_sources.ISHARES_FUNDS["TESTFUND"] = "123456"
good_html = (
    "<html>...&quot;name&quot;:&quot;exDate&quot;,&quot;formattedValue&quot;:"
    "[&quot;Dec 01, 2026&quot;,&quot;Nov 03, 2026&quot;]..."
    "&quot;name&quot;:&quot;incomeAmount&quot;,&quot;formattedValue&quot;:"
    "[&quot;0.325283&quot;,&quot;0.318&quot;]..."
    "&quot;closingPrice&quot;:{&quot;formattedValue&quot;:&quot;80.51&quot;,&quot;name&quot;:&quot;closingPrice&quot;}"
    "...</html>"
)
dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse(good_html)
ishares_history_events, ishares_history_price = dividend_sources.fetch_ishares_history("TESTFUND")
check(ishares_history_events, [{"date": d("2026-11-03"), "amount": 0.318}, {"date": d("2026-12-01"), "amount": 0.325283}],
      "fetch_ishares_history: parses every row in the table, ascending (oldest first)")
check(ishares_history_price, 80.51, "fetch_ishares_history: closing price parsed too")

# --- Same page, but with a payableDate column too (as the real TLT page
#     has) -- each event should carry its own real pay_date. ---
html_with_payable_date = (
    "<html>...&quot;name&quot;:&quot;exDate&quot;,&quot;formattedValue&quot;:"
    "[&quot;Dec 01, 2026&quot;,&quot;Nov 03, 2026&quot;]..."
    "&quot;name&quot;:&quot;incomeAmount&quot;,&quot;formattedValue&quot;:"
    "[&quot;0.325283&quot;,&quot;0.318&quot;]..."
    "&quot;name&quot;:&quot;payableDate&quot;,&quot;formattedValue&quot;:"
    "[&quot;Dec 04, 2026&quot;,&quot;Nov 05, 2026&quot;]..."
    "&quot;closingPrice&quot;:{&quot;formattedValue&quot;:&quot;80.51&quot;,&quot;name&quot;:&quot;closingPrice&quot;}"
    "...</html>"
)
dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse(html_with_payable_date)
ishares_payable_events, _ = dividend_sources.fetch_ishares_history("TESTFUND")
check(ishares_payable_events, [
    {"date": d("2026-11-03"), "amount": 0.318, "pay_date": d("2026-11-05")},
    {"date": d("2026-12-01"), "amount": 0.325283, "pay_date": d("2026-12-04")},
], "fetch_ishares_history: a payableDate column is read into each event's real pay_date")

# --- payableDate missing or mismatched-length: optional, so the events
#     (and their required date/amount) still come through, just without
#     a pay_date -- same as the original good_html fixture above, which
#     has no payableDate at all. ---
dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse(good_html)
ishares_no_payable_events, _ = dividend_sources.fetch_ishares_history("TESTFUND")
check(all("pay_date" not in e for e in ishares_no_payable_events), True,
      "fetch_ishares_history: no payableDate column -- events still parse, just without pay_date")

missing_field_html = "<html>...&quot;name&quot;:&quot;exDate&quot;,&quot;formattedValue&quot;:[&quot;Dec 01, 2026&quot;]...</html>"
dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse(missing_field_html)
check(dividend_sources.fetch_ishares_history("TESTFUND"), None,
      "fetch_ishares_history: a page missing an expected field returns None rather than raising")


def _boom_opener_open(*a, **k):
    raise RuntimeError("connection reset")


dividend_sources._opener.open = _boom_opener_open
check(dividend_sources.fetch_ishares_history("TESTFUND"), None,
      "fetch_ishares_history: a fetch failure returns None rather than raising")
dividend_sources._opener.open = real_opener_open
del dividend_sources.ISHARES_FUNDS["TESTFUND"]


# --- _ishares_scalar_value: pulls a field whose own formattedValue is a
#     plain scalar (name comes AFTER formattedValue here, unlike the
#     array fields above -- this matches on the field's own key instead). ---
fake_scalar_blob = '"closingPrice":{"visible":true,"label":"Closing Price","formattedValue":"80.51","name":"closingPrice"}'
check(dividend_sources._ishares_scalar_value(fake_scalar_blob, "closingPrice"), "80.51",
      "_ishares_scalar_value: finds the field's scalar formattedValue")
check(dividend_sources._ishares_scalar_value(fake_scalar_blob, "navPerShare"), None,
      "_ishares_scalar_value: a field not present returns None")


# --- fetch_invesco_history: symbol not in INVESCO_FUNDS short-circuits
#     before any network call at all. ---
def _boom_fetch_json_invesco(*a, **k):
    raise AssertionError("fetch_invesco_history should not fetch anything for an uncovered symbol")


real_fetch_json = dividend_sources.fetch_json
dividend_sources.fetch_json = _boom_fetch_json_invesco
check(dividend_sources.fetch_invesco_history("AAPL"), None,
      "fetch_invesco_history: a symbol outside INVESCO_FUNDS returns None without fetching")

dividend_sources.INVESCO_FUNDS["TESTFUND"] = "00000000"


def _fake_invesco_fetch_json(url, label=None):
    if "distribution" in url:
        return {"distributions": [
            {"exDate": "2026-12-01", "distributionAmountPerUnit": 0.325283},
            {"exDate": "2026-11-03", "distributionAmountPerUnit": 0.318},
        ]}
    return {"closingPrice": 80.51}


dividend_sources.fetch_json = _fake_invesco_fetch_json
invesco_history_events, invesco_history_price = dividend_sources.fetch_invesco_history("TESTFUND")
check(invesco_history_events, [{"date": d("2026-11-03"), "amount": 0.318}, {"date": d("2026-12-01"), "amount": 0.325283}],
      "fetch_invesco_history: parses every row in the API response, ascending (oldest first)")
check(invesco_history_price, 80.51, "fetch_invesco_history: price parsed from the separate prices endpoint")


def _fake_invesco_fetch_json_with_pay_date(url, label=None):
    if "distribution" in url:
        return {"distributions": [
            {"exDate": "2026-12-01", "payDate": "2026-12-08", "distributionAmountPerUnit": 0.325283},
            {"exDate": "2026-11-03", "payDate": "2026-11-10", "distributionAmountPerUnit": 0.318},
            {"exDate": "2026-10-01", "distributionAmountPerUnit": 0.300},  # no payDate on this row
        ]}
    return {"closingPrice": 80.51}


dividend_sources.fetch_json = _fake_invesco_fetch_json_with_pay_date
invesco_payable_events, _ = dividend_sources.fetch_invesco_history("TESTFUND")
check(invesco_payable_events, [
    {"date": d("2026-10-01"), "amount": 0.300},
    {"date": d("2026-11-03"), "amount": 0.318, "pay_date": d("2026-11-10")},
    {"date": d("2026-12-01"), "amount": 0.325283, "pay_date": d("2026-12-08")},
], "fetch_invesco_history: a row's own payDate is read into pay_date; a row missing it still parses without one")


def _boom_invesco_distribution(url, label=None):
    if "distribution" in url:
        raise RuntimeError("503")
    return {"closingPrice": 80.51}


dividend_sources.fetch_json = _boom_invesco_distribution
check(dividend_sources.fetch_invesco_history("TESTFUND"), None,
      "fetch_invesco_history: a distribution-fetch failure returns None rather than raising")


def _invesco_price_fails(url, label=None):
    if "distribution" in url:
        return {"distributions": [{"exDate": "2026-12-01", "distributionAmountPerUnit": 0.325283}]}
    raise RuntimeError("503")


dividend_sources.fetch_json = _invesco_price_fails
invesco_events_no_price, invesco_price_none = dividend_sources.fetch_invesco_history("TESTFUND")
check(invesco_events_no_price, [{"date": d("2026-12-01"), "amount": 0.325283}],
      "fetch_invesco_history: events are still returned when only the price fetch fails")
check(invesco_price_none, None, "fetch_invesco_history: price is None rather than raising when its own fetch fails")

dividend_sources.fetch_json = real_fetch_json
del dividend_sources.INVESCO_FUNDS["TESTFUND"]


# --- fetch_vanguard_history: no registry at all -- a 404 means "not a
#     Vanguard ticker" (None, not a failure), any other fetch/parse
#     problem falls back the same way an uncovered registry symbol
#     would. ---
def _fake_vanguard_html(profile_dict):
    encoded = html.escape(json.dumps(profile_dict), quote=True).replace("&#x27;", "&#39;")
    return f"<html><div data-vgn-funds-profile='{encoded}'></div></html>"


def _vanguard_404(*a, **k):
    raise urllib.error.HTTPError("https://investor.vanguard.com/x", 404, "Not Found", {}, None)


dividend_sources._opener.open = _vanguard_404
check(dividend_sources.fetch_vanguard_history("AAPL"), None,
      "fetch_vanguard_history: a 404 (ticker Vanguard doesn't recognize) returns None")

good_vanguard_profile = {
    "overview": {"marketPrice": "$359.90", "navPrice": "$360.06"},
    "distributions": {"incomeCapitalGains": [
        {"recordDate": "09/28/2026", "payableDate": "09/30/2026", "share": "$1.8226000000", "type": "Dividend"},
        {"recordDate": "06/26/2026", "payableDate": "06/30/2026", "share": "$1.9622000000", "type": "Dividend"},
    ]},
}
dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse(_fake_vanguard_html(good_vanguard_profile))
vanguard_events, vanguard_price = dividend_sources.fetch_vanguard_history("VTI")
check(vanguard_events, [
    {"date": d("2026-06-26"), "amount": 1.9622, "pay_date": d("2026-06-30")},
    {"date": d("2026-09-28"), "amount": 1.8226, "pay_date": d("2026-09-30")},
], "fetch_vanguard_history: parses every row (ascending, oldest first), including its real pay_date")
check(vanguard_price, 359.90, "fetch_vanguard_history: prefers marketPrice (ETF) when present")

vanguard_profile_missing_payable = {
    "overview": {"marketPrice": "$359.90", "navPrice": "$360.06"},
    "distributions": {"incomeCapitalGains": [
        {"recordDate": "09/28/2026", "share": "$1.8226000000", "type": "Dividend"},  # no payableDate
    ]},
}
dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse(_fake_vanguard_html(vanguard_profile_missing_payable))
vanguard_no_payable_events, _ = dividend_sources.fetch_vanguard_history("VTI")
check(vanguard_no_payable_events, [{"date": d("2026-09-28"), "amount": 1.8226}],
      "fetch_vanguard_history: a row missing payableDate still parses, just without pay_date")

mutual_fund_profile = {
    "overview": {"marketPrice": None, "navPrice": "$11.21"},
    "distributions": {"incomeCapitalGains": [
        {"recordDate": "11/30/2026", "payableDate": "12/01/2026", "share": "$0.0326727690", "type": "Dividend"},
    ]},
}
dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse(_fake_vanguard_html(mutual_fund_profile))
check(dividend_sources.fetch_vanguard_history("VCADX")[1], 11.21,
      "fetch_vanguard_history: falls back to navPrice when there's no marketPrice (mutual fund)")

dividend_sources._opener.open = lambda req, timeout=None: _FakeIsharesResponse("<html>no profile data here</html>")
check(dividend_sources.fetch_vanguard_history("VTI"), None,
      "fetch_vanguard_history: a page missing the embedded profile data returns None rather than raising")


def _vanguard_connection_reset(*a, **k):
    raise RuntimeError("connection reset")


dividend_sources._opener.open = _vanguard_connection_reset
check(dividend_sources.fetch_vanguard_history("VTI"), None,
      "fetch_vanguard_history: a fetch failure returns None rather than raising")
dividend_sources._opener.open = real_opener_open


# --- The three official-calendar table parsers, each against a small
#     synthetic snippet shaped like the real PDF's extracted text (see
#     each parser's own docstring for the real-document structure this
#     mirrors) -- no network, no real PDF bytes needed, since these are
#     pure text -> dict functions. ---
vanguard_calendar_text = (
    "S&P 500 ETF 922908363 VOO 03/27/26 03/27/26 03/31/26 06/26/26 06/26/26 06/30/26 "
    "12/21/26 12/21/26 12/23/26 Total Stock Market ETF 922908769 VTI 03/27/26 03/27/26 03/31/26"
)
vanguard_calendar = dividend_sources._parse_vanguard_calendar(vanguard_calendar_text)
check(vanguard_calendar["VOO"], [
    {"ex_date": d("2026-03-27"), "pay_date": d("2026-03-31")},
    {"ex_date": d("2026-06-26"), "pay_date": d("2026-06-30")},
    {"ex_date": d("2026-12-21"), "pay_date": d("2026-12-23")},
], "_parse_vanguard_calendar: every (ex-date, pay-date) triple anchored on this ticker's own CUSIP")
check(vanguard_calendar["VTI"], [{"ex_date": d("2026-03-27"), "pay_date": d("2026-03-31")}],
      "_parse_vanguard_calendar: a second CUSIP+ticker in the same text starts its own entry list")

spdr_calendar_text = (
    "Ex Date Record Date  Payable Date March 3/20/2026 3/20/2026 4/30/2026 "
    "State Street SPDR S&P 500 ETF Trust (SPY) December 12/18/2026 12/18/2026 1/29/2027 "
    "State Street SPDR S&P MIDCAP 400 ETF Trust (MDY) "
    "Ex Date Record Date  Payable Date March 3/23/2026 3/23/2026 3/25/2026 "
    "State Street SPDR Portfolio S&P 400 Mid Cap ETF (SPMD)"
)
spdr_calendar = dividend_sources._parse_spdr_calendar(spdr_calendar_text)
check(spdr_calendar["SPY"], spdr_calendar["MDY"],
      "_parse_spdr_calendar: two tickers named in the same header-delimited block share identical dates")
check(spdr_calendar["SPY"], [
    {"ex_date": d("2026-03-20"), "pay_date": d("2026-04-30")},
    {"ex_date": d("2026-12-18"), "pay_date": d("2027-01-29")},
], "_parse_spdr_calendar: both of SPY's rows parsed correctly")
check(spdr_calendar["SPMD"], [{"ex_date": d("2026-03-23"), "pay_date": d("2026-03-25")}],
      "_parse_spdr_calendar: a ticker in a SECOND header-delimited block does not inherit the first block's dates")

ishares_calendar_text = (
    "December 2, 2026 February March "
    "DECLARATION DATE: 30-Nov-26 28-Dec-26 "
    "EX-DATE/RECORD DATE: 1-Dec-26 29-Dec-26 "
    "PAY DATE: 4-Dec-26 31-Dec-26 "
    "AGG iShares Core U.S. Aggregate Bond ETF TLT iShares 20+ Year Treasury Bond ETF "
    "BALI iShares U.S. Large Cap Premium Income Active ETF"
)
ishares_calendar = dividend_sources._parse_ishares_calendar(ishares_calendar_text)
check(set(ishares_calendar.keys()), {"AGG", "TLT"},
      "_parse_ishares_calendar: only tickers from the bond-fund legend block are covered, not BALI (its own separate table)")
check(ishares_calendar["TLT"], [
    {"ex_date": d("2026-12-01"), "pay_date": d("2026-12-04")},
    {"ex_date": d("2026-12-29"), "pay_date": d("2026-12-31")},
], "_parse_ishares_calendar: TLT gets the default monthly table's dates")

check(dividend_sources._parse_ishares_calendar("no matching anchor text at all"), {},
      "_parse_ishares_calendar: missing anchor text (e.g. a reissued PDF with different wording) degrades to {} rather than erroring")

# --- The real iShares PDF prints its declaration-schedule table TWICE in
#     the extracted text (confirmed 2026-12-07), and the two copies aren't
#     always identical -- the second below is missing the 29-Dec entry.
#     Each real date must still only appear once per symbol. ---
ishares_duplicated_text = (
    "December 2, 2026 February March "
    "DECLARATION DATE: 30-Nov-26 28-Dec-26 "
    "EX-DATE/RECORD DATE: 1-Dec-26 29-Dec-26 "
    "PAY DATE: 4-Dec-26 31-Dec-26 "
    "DECLARATION DATE: 30-Nov-26 "
    "EX-DATE/RECORD DATE: 1-Dec-26 "
    "PAY DATE: 4-Dec-26 "
    "AGG iShares Core U.S. Aggregate Bond ETF TLT iShares 20+ Year Treasury Bond ETF "
    "BALI iShares U.S. Large Cap Premium Income Active ETF"
)
ishares_duplicated_calendar = dividend_sources._parse_ishares_calendar(ishares_duplicated_text)
check(ishares_duplicated_calendar["TLT"], [
    {"ex_date": d("2026-12-01"), "pay_date": d("2026-12-04")},
    {"ex_date": d("2026-12-29"), "pay_date": d("2026-12-31")},
], "_parse_ishares_calendar: a table duplicated in the extracted text contributes each real date once, not once per copy")


# --- fetch_nasdaq_confirmed: covers both the "next dividend" fields and
#     the (independent) historical_pay_dates map built from the same
#     rows table -- either can be present without the other. ---
def _fake_nasdaq_fetch_json_full(url, label=None):
    return {"data": {
        "exDividendDate": "11/12/2026", "dividendPaymentDate": "11/16/2026",
        "dividends": {"rows": [
            {"exOrEffDate": "11/12/2026", "amount": "$0.27", "paymentDate": "11/16/2026"},
            {"exOrEffDate": "08/10/2026", "amount": "$0.27", "paymentDate": "08/13/2026"},
            {"exOrEffDate": "11/10/2025", "amount": "$0.26", "paymentDate": "11/13/2025"},
        ]},
    }}


dividend_sources.fetch_json = _fake_nasdaq_fetch_json_full
nasdaq_full = dividend_sources.fetch_nasdaq_confirmed("AAPL")
check(nasdaq_full["ex_date"], d("2026-11-12"), "fetch_nasdaq_confirmed: next dividend's ex_date")
check(nasdaq_full["pay_date"], d("2026-11-16"), "fetch_nasdaq_confirmed: next dividend's pay_date")
check(nasdaq_full["amount"], 0.27, "fetch_nasdaq_confirmed: next dividend's amount, matched off the rows table")
check(nasdaq_full["historical_pay_dates"], {
    d("2026-11-12"): d("2026-11-16"), d("2026-08-10"): d("2026-08-13"), d("2025-11-10"): d("2025-11-13"),
}, "fetch_nasdaq_confirmed: every historical row's own real pay date, independent of the next-dividend fields")


def _fake_nasdaq_fetch_json_history_only(url, label=None):
    # Top-level next-dividend fields are N/A, but the rows table still
    # has real history -- a caller after historical_pay_dates shouldn't
    # be denied it just because the "next dividend" portion is missing.
    return {"data": {
        "exDividendDate": "N/A", "dividendPaymentDate": "N/A",
        "dividends": {"rows": [{"exOrEffDate": "11/10/2025", "amount": "$0.26", "paymentDate": "11/13/2025"}]},
    }}


dividend_sources.fetch_json = _fake_nasdaq_fetch_json_history_only
nasdaq_history_only = dividend_sources.fetch_nasdaq_confirmed("AAPL")
check("ex_date" not in nasdaq_history_only, True,
      "fetch_nasdaq_confirmed: no next-dividend fields when they're N/A")
check(nasdaq_history_only["historical_pay_dates"], {d("2025-11-10"): d("2025-11-13")},
      "fetch_nasdaq_confirmed: historical_pay_dates is still returned even without a confirmed next dividend")


def _fake_nasdaq_not_available(url, label=None):
    return {"data": {"exDividendDate": "N/A", "dividendPaymentDate": "N/A", "dividends": {"rows": None}},
            "message": "Dividend History for Non-Nasdaq symbols is not available"}


dividend_sources.fetch_json = _fake_nasdaq_not_available
check(dividend_sources.fetch_nasdaq_confirmed("SPY"), None,
      "fetch_nasdaq_confirmed: a non-Nasdaq-listed symbol (e.g. SPY) returns None entirely")
dividend_sources.fetch_json = real_fetch_json


# --- fetch_official_calendar: builds its combined cache from
#     _OFFICIAL_CALENDAR_SOURCES once per run, and drops any entry whose
#     payable date is before its own ex-date (confirmed real in SPDR's
#     own PDF -- a year-off typo in their document, not a parsing bug
#     here; see _load_official_calendars' own comment). ---
real_official_calendar_sources = dividend_sources._OFFICIAL_CALENDAR_SOURCES
dividend_sources._official_calendar_cache = None
dividend_sources._fetch_pdf = lambda url, label: b"dummy-pdf-bytes"
dividend_sources._OFFICIAL_CALENDAR_SOURCES = (
    ("TestIssuer", "https://example.invalid/test.pdf", lambda text: {
        "GOOD": [{"ex_date": d("2026-12-01"), "pay_date": d("2026-12-04")}],
        "BADTYPO": [{"ex_date": d("2026-09-18"), "pay_date": d("2025-10-13")}],
    }),
)
good_calendar = dividend_sources.fetch_official_calendar("GOOD")
check(good_calendar, [{"ex_date": d("2026-12-01"), "pay_date": d("2026-12-04"), "source_label": "TestIssuer"}],
      "fetch_official_calendar: a valid entry comes back tagged with its source_label")
check(dividend_sources.fetch_official_calendar("BADTYPO"), None,
      "fetch_official_calendar: an entry with pay_date before ex_date is dropped, not trusted")
check(dividend_sources.fetch_official_calendar("NOTCOVERED"), None,
      "fetch_official_calendar: a symbol no calendar covers returns None")
dividend_sources._official_calendar_cache = None
dividend_sources._OFFICIAL_CALENDAR_SOURCES = real_official_calendar_sources


# --- fetch_chart_data: by default (TRY_YAHOO_API left at its normal
#     False), goes straight to the browser fallback for every symbol,
#     without ever attempting the Yahoo API at all. ---
check(dividend_sources.TRY_YAHOO_API, False, "TRY_YAHOO_API: off by default -- the crumb/API route is opt-in")

default_browser_calls = []


def _fake_browser_fetch_default(symbol):
    default_browser_calls.append(symbol)
    return [ev("2026-09-28", 0.956)], 364.47


def _boom_fetch_json_if_called(*a, **k):
    raise AssertionError("fetch_json should not be called when TRY_YAHOO_API is False")


dividend_sources.fetch_chart_data_via_browser = _fake_browser_fetch_default
dividend_sources.fetch_json = _boom_fetch_json_if_called
default_events, default_price = dividend_sources.fetch_chart_data("VTI")
check(default_browser_calls, ["VTI"], "fetch_chart_data: with TRY_YAHOO_API False, goes straight to the browser fallback")
check(default_price, 364.47, "fetch_chart_data: default-path browser fallback's price is passed through")
check(default_events[0]["amount"], 0.956, "fetch_chart_data: default-path browser fallback's events are passed through")


# --- fetch_chart_data: with TRY_YAHOO_API on (--try-yahoo-api), falls
#     back to the local headless-browser scrape when the unauthenticated
#     API call fails outright. Testing this dispatch logic itself (not
#     the real browser), so fetch_json and _get_yahoo_crumb are mocked
#     instead of fetch_chart_data -- this must run before fetch_chart_data
#     itself gets monkeypatched below. ---
dividend_sources.TRY_YAHOO_API = True
dividend_sources._get_yahoo_crumb = lambda: ""


def _boom_fetch_json(*a, **k):
    raise RuntimeError("still rate-limited after ~60s of retries")


dividend_sources.fetch_json = _boom_fetch_json
browser_fallback_calls = []


def _fake_browser_fetch(symbol):
    browser_fallback_calls.append(symbol)
    return [ev("2026-09-28", 0.956)], 364.47


dividend_sources.fetch_chart_data_via_browser = _fake_browser_fetch
fallback_events, fallback_price = dividend_sources.fetch_chart_data("VTI")
check(browser_fallback_calls, ["VTI"], "fetch_chart_data: with TRY_YAHOO_API True, falls back to the headless-browser scrape when the API call fails")
check(fallback_price, 364.47, "fetch_chart_data: fallback's price is passed through")
check(fallback_events[0]["amount"], 0.956, "fetch_chart_data: fallback's events are passed through")


# --- fetch_chart_data: after 2 symbols in a row fail the API, the rest
#     of the run skips the API outright (no retry, not even one call)
#     and goes straight to the browser fallback. Reset the module's
#     counters first so this is independent of the single failure above. ---
dividend_sources._consecutive_api_failures = 0
dividend_sources._api_disabled = False
browser_fallback_calls.clear()
dividend_sources.fetch_chart_data("FAIL1")
dividend_sources.fetch_chart_data("FAIL2")
check(dividend_sources._api_disabled, True,
      "fetch_chart_data: 2 consecutive API failures disables the API for the rest of the run")

fetch_json_call_count = [0]


def _tracking_fetch_json(*a, **k):
    fetch_json_call_count[0] += 1
    raise RuntimeError("should not be reached once the API is disabled")


dividend_sources.fetch_json = _tracking_fetch_json
dividend_sources.fetch_chart_data("FAIL3")
check(fetch_json_call_count[0], 0, "fetch_chart_data: once disabled, skips the API call entirely rather than retrying it")
check(browser_fallback_calls, ["FAIL1", "FAIL2", "FAIL3"],
      "fetch_chart_data: all three symbols after the trip used the browser fallback")
dividend_sources._consecutive_api_failures = 0
dividend_sources._api_disabled = False
dividend_sources.TRY_YAHOO_API = False  # restore the real default for anything after this


# --- fetch_history: prefers an issuer-direct source over Yahoo when one
#     covers the symbol, tries them in ISSUER_HISTORY_SOURCES order, and
#     falls back to Yahoo when none covers the symbol or a covering
#     source fails for any reason (including an unexpected exception,
#     not just its own documented None). ---
dividend_sources.fetch_chart_data = lambda symbol: (vti_events, 364.47)
dividend_sources.fetch_ishares_history = lambda symbol: ([ev("2026-10-01", 0.40)], 88.0) if symbol == "ISHARESFUND" else None
dividend_sources.fetch_invesco_history = lambda symbol: ([ev("2026-09-01", 0.30)], 22.0) if symbol == "INVESCOFUND" else None
dividend_sources.fetch_vanguard_history = lambda symbol: None  # not exercised by this block -- see fetch_vanguard_history's own tests

ishares_hist_events, ishares_hist_price = fds.fetch_history("ISHARESFUND")
check(ishares_hist_events, [ev("2026-10-01", 0.40)], "fetch_history: uses the iShares source when it covers the symbol")
check(ishares_hist_price, 88.0, "fetch_history: the issuer source's own price is used too")

invesco_hist_events, invesco_hist_price = fds.fetch_history("INVESCOFUND")
check(invesco_hist_events, [ev("2026-09-01", 0.30)], "fetch_history: falls through to Invesco when iShares doesn't cover the symbol")
check(invesco_hist_price, 22.0, "fetch_history: Invesco's own price is used too")

yahoo_fallback_events, yahoo_fallback_price = fds.fetch_history("VTI")
check(yahoo_fallback_events, vti_events, "fetch_history: falls back to Yahoo when no issuer source covers the symbol")
check(yahoo_fallback_price, 364.47, "fetch_history: Yahoo's price is used in the fallback case")

dividend_sources.fetch_ishares_history = lambda symbol: (_ for _ in ()).throw(RuntimeError("iShares page changed shape"))
boomed_fallback_events, boomed_fallback_price = fds.fetch_history("VTI")
check(boomed_fallback_events, vti_events,
      "fetch_history: a covering source raising unexpectedly still falls back to Yahoo, not just its documented None")

dividend_sources.fetch_ishares_history = lambda symbol: None
dividend_sources.fetch_invesco_history = lambda symbol: None


# --- fetch_and_project: carries price through regardless of projectability,
#     and a fetch failure is flagged, not fabricated ---
dividend_sources.fetch_chart_data = lambda symbol: (vti_events, 364.47)
dividend_sources.fetch_nasdaq_confirmed = lambda symbol: None
dividend_sources.fetch_official_calendar = lambda symbol: None
fetched_row = fds.fetch_and_project("VTI", YEAR_END)
check(fetched_row["price"], 364.47, "fetch_and_project: price carried through alongside the projection")
check(fetched_row["status"] in ("included", "next-year"), True, "fetch_and_project: still projects using the fetched history")
check_close(fetched_row["annualized_yield"], fetched_row["amount_per_share"] * fetched_row["distributions_per_year"] / 364.47,
            "fetch_and_project: annualized yield is last-known-amount x distributions/year, over price")


def boom(symbol):
    raise RuntimeError("still rate-limited after ~60s of retries")


dividend_sources.fetch_chart_data = boom
error_row = fds.fetch_and_project("RATELIMITED", YEAR_END)
check(error_row["status"], "unprojectable", "RATELIMITED: a fetch failure is flagged as unprojectable, not silently skipped")
check("rate-limited" in error_row["note"], True, "RATELIMITED: the actual exception message is preserved")


if failures:
    print("\n".join(failures))
    print(f"\n{len(failures)} failed")
    sys.exit(1)
print("\nAll offline logic tests passed.")
