// 2026 Tax Forecast Webapp — dividends.js
//
// Turns the dividend schedule pulled by scripts/fetch_dividend_schedule.py
// (which already decided, per symbol, the actual list of ex/pay dates for
// the WHOLE tax year -- already-occurred ones straight from real history,
// plus whatever a cadence still projects through year-end -- and each
// one's per-share amount; see that script's own docstring for the
// cadence/projection logic, which lives there, not here, since it never
// needs a share count) into projected dividend income, by multiplying
// each distribution's per-share amount by whatever's currently in the
// app's Dividend Projection Holdings table, once per distribution date
// (not just once per symbol). That's the ONLY thing this file does —
// which is also why it's this short: editing a holding's share count
// re-runs this multiplication immediately (see ui.js's applyImports),
// with no need to re-run the network script. Re-running that script is
// only ever needed to refresh the underlying dividend history or move to
// a new tax year.

(function (global) {
  'use strict';

  // Combines the imported dividend schedule with the app's current
  // Dividend Projection Holdings table into income events + warnings, in
  // the same shape every other adapter produces — see ui.js's
  // applyImports, which calls this on every recompute (not just at
  // import time). Returns { incomeEvents, warnings, startDateWarnings }:
  // startDateWarnings is split out from warnings because it's about the
  // Dividend Projection Start Date field specifically (a distribution
  // getting dropped entirely because it falls before that date) and
  // ui.js renders it right below that field instead of in the general
  // Warnings section — see renderStartDateWarnings in ui.js.
  //
  // scheduleBySymbol: { SYMBOL: { status: 'included'|'next-year'|
  // 'unprojectable', upcoming: [{date, amount, occurred}, ...], payDate,
  // amountPerShare, price, confidence, note, sourceFile, sourceFileKey } }
  // — see adapter-dividend-schedule.js. holdings: [{symbol, shares, value}].
  //
  // startDate (optional, plain 'YYYY-MM-DD' string): the app's Dividend
  // Projection Start Date field -- see ui.js. A distribution dated
  // before it is dropped entirely, not just display-filtered. This cuts
  // both ways: moved forward (its default, today), it drops anything
  // fetch_dividend_schedule.py's "upcoming" list projected that may have
  // already actually happened and shown up in a newer brokerage import
  // as real income by the time this schedule CSV got imported (the user,
  // 2026-12-05: "if it's the case that there have been dividends issued
  // between now and the last import, those dividends won't be
  // reflected..."). Moved BACKWARD, into the year's past, it instead
  // reveals schedule entries tagged occurred=true -- a real distribution
  // that already happened in real life but hasn't been imported yet --
  // as a rough preview of what that transaction will roughly look like
  // once it is (the user, 2026-12-05: "I want to see what the new
  // transactions roughly look like while they're awaiting an import").
  // Omitting startDate (or passing '', the field's state before ui.js
  // defaults it to today) counts every occurrence, same as before this
  // parameter existed.
  function projectHoldings(scheduleBySymbol, holdings, startDate) {
    var incomeEvents = [];
    var warnings = [];
    var startDateWarnings = [];

    (holdings || []).forEach(function (h) {
      var symbol = (h.symbol || '').trim().toUpperCase();
      if (!symbol) return;
      var schedule = scheduleBySymbol[symbol];

      if (!schedule) {
        warnings.push('Projected (' + symbol + '): no dividend schedule data imported for this symbol yet — ' +
          'run scripts/fetch_dividend_schedule.py and import its output.');
        return;
      }

      // A non-'included' status still gets its own note surfaced as a
      // warning (useful context -- e.g. "lands next year", "cadence
      // looks stale") even though, per below, already-occurred
      // distributions from earlier this year are still counted
      // regardless of status -- status is only ever about whether the
      // NEXT future occurrence can be confidently projected, not about
      // whether real history exists for this year at all.
      if (schedule.status !== 'included' && schedule.note) {
        warnings.push('Projected (' + symbol + '): ' + schedule.note);
      }

      var shares = h.shares;
      if (shares == null) {
        if (h.value != null && schedule.price) {
          shares = h.value / schedule.price;
        } else {
          warnings.push('Projected (' + symbol + '): no exact share count, and no price available to convert the ' +
            'approx. value — enter exact shares, or re-run the schedule fetch to get a current price.');
          return;
        }
      }

      // Every distribution for the whole tax year -- already-occurred
      // ones (real history, occurred=true) AND every still-to-come one
      // this cadence projects through year-end (occurred=false), not
      // just the single next occurrence (the user, 2026-12-05: "let's just
      // get the actual list of ex/pay-dates for the applicable calendar
      // year... leaves less room for error"). Falls back to the single
      // ex/pay-date fields, for an 'included' status only, when there's
      // no upcoming list at all -- an older schedule CSV from before
      // that field existed, or a hand-built test fixture; a non-included
      // status has no single occurrence worth falling back to (it's
      // either next year or wasn't projectable in the first place).
      var occurrences = (schedule.upcoming && schedule.upcoming.length)
        ? schedule.upcoming
        : (schedule.status === 'included' ? [{ date: schedule.payDate, amount: schedule.amountPerShare, occurred: false }] : []);

      var beforeFilterCount = occurrences.length;
      if (startDate) occurrences = occurrences.filter(function (o) { return o.date >= startDate; });

      if (occurrences.length === 0) {
        // Only worth a dedicated warning when startDate is actually what
        // emptied out an otherwise-nonempty list -- an 'included' symbol
        // with zero occurrences to begin with shouldn't happen, and a
        // non-included symbol's own note (pushed above) already explains
        // why nothing's counted by default, without a second, redundant
        // warning piling on every time (every non-included symbol would
        // otherwise warn twice under the field's own default, forward-
        // looking start date, since that date naturally excludes all of
        // a non-included symbol's purely-historical entries).
        if (schedule.status === 'included' && startDate && beforeFilterCount > 0) {
          startDateWarnings.push('Projected (' + symbol + '): every projected distribution falls before the Dividend ' +
            'Projection Start Date (' + startDate + ') -- nothing counted for this symbol. Move the start date ' +
            'earlier if that\'s not expected.');
        }
        return;
      }

      occurrences.forEach(function (occurrence) {
        incomeEvents.push({
          brokerage: 'projected',
          date: occurrence.date,
          symbol: symbol,
          action: 'Projected Dividend',
          amount: Math.round(occurrence.amount * shares * 100) / 100,
          category: 'ordinary_dividend',
          occurred: !!occurrence.occurred,
          sourceFile: schedule.sourceFile,
          sourceFileKey: schedule.sourceFileKey
        });
      });
    });

    return { incomeEvents: incomeEvents, warnings: warnings, startDateWarnings: startDateWarnings };
  }

  var DIVIDEND_INCOME_CATEGORIES = { ordinary_dividend: true, qualified_dividend: true };

  // Flags actual (already-imported, not 'projected') dividend activity
  // dated on or after the Dividend Projection Start Date -- see
  // projectHoldings' own comment above for why this matters: a real
  // brokerage import dated on/after the start date, sitting alongside a
  // projected occurrence for the same date range, is a sign the two
  // could be double-counting the same distribution. Doesn't try to
  // match it to a specific projected occurrence (different brokerages
  // label the same distribution differently) -- just surfaces every
  // overlapping real transaction so the date can be checked by hand
  // (the user, 2026-12-05: "add a warning that lists out any imported
  // dividend activity that has occurred since the currently entered
  // start date"). incomeEvents: the app's full state.imports.incomeEvents
  // (actual + projected mixed) -- 'projected' ones are excluded, since
  // this is about real, already-received income, not the projection
  // itself.
  function actualDividendActivitySinceWarnings(incomeEvents, startDate) {
    if (!startDate) return [];
    return (incomeEvents || [])
      .filter(function (e) {
        return !e._removed && e.brokerage !== 'projected' && DIVIDEND_INCOME_CATEGORIES[e.category] &&
          e.date && e.date >= startDate;
      })
      .sort(function (a, b) { return (a.date || '').localeCompare(b.date || ''); })
      .map(function (e) {
        return 'Dividend Projection Start Date (' + startDate + '): an imported dividend for ' + e.symbol +
          ' on ' + e.date + ' ($' + e.amount.toFixed(2) + ') already landed on or after this date -- double-check ' +
          'the projected schedule isn\'t also counting it.';
      });
  }

  var Dividends = {
    projectHoldings: projectHoldings,
    actualDividendActivitySinceWarnings: actualDividendActivitySinceWarnings
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Dividends;
  } else {
    global.Dividends = Dividends;
  }
})(typeof window !== 'undefined' ? window : globalThis);
