// 2026 Tax Forecast Webapp — adapter-dividend-schedule.js
//
// Parses the CSV written by scripts/fetch_dividend_schedule.py (run
// manually, outside the browser — see that script's own docstring for
// why). Not a brokerage export; this is this app's own generated
// format, detected by ui.js the same way as the brokerage ones so it
// drops into the same drag-and-drop import box.
//
// Unlike every other adapter here, this one doesn't produce income
// events directly — the script already decided each symbol's status
// (included/next-year/unprojectable) and the actual list of ex/pay dates
// (and per-share amount) landing before year-end, but has no idea how
// many shares you hold. The parsed schedule is stored as-is in
// state.imports.dividendSchedule, and ui.js's applyImports() multiplies
// each "included" symbol's per-share amount by the live Dividend
// Projection Holdings table (via dividends.js's projectHoldings), once
// per remaining distribution date, on every recompute, not just at
// import time — so editing a holding's shares/value takes effect
// immediately without re-running the script.

(function (global) {
  'use strict';

  var Csv = (typeof module !== 'undefined' && module.exports) ? require('../csv.js') : global.Csv;

  // No warnings come back from parsing itself — a non-'included' status
  // (next-year/unprojectable/fetch error) is only worth surfacing for a
  // symbol you actually hold, and dividends.js's projectHoldings already
  // does that, live, every time applyImports() runs. Warning about it
  // here too, for every symbol in the fetch regardless of whether it's
  // one of your holdings, would just double up the same message.
  function parseDividendSchedule(csvText) {
    var rows = Csv.parseCsv(csvText);
    var records = Csv.rowsToObjects(rows, 0);

    var schedule = {};

    records.forEach(function (record) {
      var symbol = (record['Symbol'] || '').trim().toUpperCase();
      if (symbol === '') return; // blank row

      var priceStr = (record['Price'] || '').trim();
      var amountStr = (record['AmountPerShare'] || '').trim();
      var yieldStr = (record['AnnualizedYield'] || '').trim();
      // DistributionsThisYear is the current column name; UpcomingDistributions
      // (pre-2026-12-05) is still accepted so a not-yet-regenerated CSV on
      // disk still parses, just without any already-occurred entries (it
      // never collected those) until it's re-run.
      var upcomingStr = (record['DistributionsThisYear'] || record['UpcomingDistributions'] || '').trim();

      // "date:amount:occurred[:exDate:payDate:payDateEstimated]" -- EVERY
      // distribution for the whole tax year, not just from today
      // forward: occurred=true ones are real history (already happened
      // in real life, however recently), occurred=false ones are this
      // cadence's projection of what's still to come. This is the
      // authoritative list for both the Dividend Yield & Schedule table
      // AND the tax totals -- dividends.js's projectHoldings sums every
      // entry here (falling back to the single ex/pay-date fields below
      // only when this list is empty), filtered by the app's own
      // Dividend Projection Start Date field -- moving that date earlier
      // in the year reveals an occurred=true entry as a rough stand-in
      // preview for a real transaction not yet imported. `date` itself
      // keeps meaning exactly what it always has (ex-date when occurred,
      // pay-date when projected -- see dividends.js's projectHoldings,
      // which only ever reads `date`); the trailing exDate/payDate
      // fields (added 2026-12-08) are purely a display-only extra -- the
      // OTHER date, when it's actually known and differs from `date` --
      // so ui.js can show both (the user, 2026-12-08: "we only list Pay
      // Date, which can be confusing"). payDateEstimated (added
      // 2026-12-08) is "1" when payDate is a best guess rather than a
      // real issuer/Nasdaq fact (see fetch_dividend_schedule.py's
      // estimate_historical_pay_date) -- ui.js shows it as such rather
      // than a confirmed date (the user, 2026-12-08: "ensure that dates/
      // dividends that are estimated/extrapolated are flagged as noted
      // as such in the UI"). The trailing ":occurred" segment, and every
      // field after it, are optional -- an older 3-field export on disk
      // still parses exactly as it always has.
      var upcoming = upcomingStr === '' ? [] : upcomingStr.split(';').map(function (pair) {
        var parts = pair.split(':');
        var entry = { date: parts[0], amount: Csv.parseMoney(parts[1]), occurred: parts[2] === '1' };
        if (parts[3]) entry.exDate = parts[3];
        if (parts[4]) entry.payDate = parts[4];
        if (parts[4] && parts[5]) entry.payDateEstimated = parts[5] === '1';
        return entry;
      });

      // Every column is parsed unconditionally (blank -> null), rather than
      // gated by status -- fetch_dividend_schedule.py already only fills in
      // a given column when it has something real to say (e.g. an
      // unprojectable-due-to-staleness row still carries a frequency/
      // amount/yield even with no ex/pay date). dividends.js's
      // projectHoldings is the only consumer that cares about status, for
      // deciding whether to multiply by shares at all.
      schedule[symbol] = {
        status: (record['Status'] || '').trim(),
        note: (record['Note'] || '').trim(),
        price: priceStr === '' ? null : Csv.parseMoney(priceStr),
        frequency: (record['Frequency'] || '').trim() || null,
        exDate: (record['ExDate'] || '').trim() || null,
        payDate: (record['PayDate'] || '').trim() || null, // plain date string, same convention as every other adapter's income events
        amountPerShare: amountStr === '' ? null : Csv.parseMoney(amountStr),
        annualizedYield: yieldStr === '' ? null : Csv.parseMoney(yieldStr),
        confidence: (record['Confidence'] || '').trim() || null,
        upcoming: upcoming,
        // The prior tax year's own Q4 ex-date, when trailing history has
        // one (blank otherwise) -- see fetch_dividend_schedule.py's
        // project_symbol docstring on prior_year_spillover_ex_date.
        // ui.js matches this against an imported brokerage transaction's
        // January pay date to tell a real distribution that's actually
        // the PRIOR year's spillover income apart from this year's own.
        priorYearSpilloverExDate: (record['PriorYearSpilloverExDate'] || '').trim() || null,
        // Whether the exclusion above rests on a real pay-date fact or
        // an estimate (calendar-derived lag, or the generic short-lag
        // guess -- see estimate_historical_pay_date) -- only meaningful
        // when priorYearSpilloverExDate itself is set. ui.js flags an
        // estimated exclusion rather than presenting it as confirmed.
        priorYearSpilloverEstimated: (record['PriorYearSpilloverEstimated'] || '').trim() === '1'
      };
    });

    return { dividendSchedule: schedule, warnings: [] };
  }

  // See adapter-fidelity.js's FORMATS comment for how ui.js uses this.
  var FORMATS = [
    {
      key: 'dividend-schedule',
      label: 'Dividend Schedule (scripts/fetch_dividend_schedule.py output)',
      detect: function (cells) { return !!(cells['Status'] && cells['AmountPerShare'] && cells['Confidence']); },
      parse: parseDividendSchedule
    }
  ];

  var AdapterDividendSchedule = {
    parseDividendSchedule: parseDividendSchedule,
    formats: FORMATS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AdapterDividendSchedule;
  } else {
    global.AdapterDividendSchedule = AdapterDividendSchedule;
  }
})(typeof window !== 'undefined' ? window : globalThis);
