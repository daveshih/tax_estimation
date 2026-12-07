// Tests for dividends.js's projectHoldings: multiplying an already-
// decided dividend schedule (see scripts/fetch_dividend_schedule.py,
// which owns the cadence inference/projection decision — it needs no
// share count, so that logic lives there, not here) by the app's live
// Dividend Projection Holdings table.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var Dividends = (typeof module !== 'undefined' && module.exports) ? require('../dividends.js') : global.Dividends;

  // Exact shares: amount is schedule's per-share rate times the holding's shares.
  var schedule1 = {
    VTI: { status: 'included', payDate: '2026-12-29', amountPerShare: 0.956, confidence: 'estimated', price: 364.47, note: '', sourceFile: 'dividend_schedule.csv', sourceFileKey: 'k1' }
  };
  var result1 = Dividends.projectHoldings(schedule1, [{ symbol: 'VTI', shares: 500, value: null }]);
  Assert.assertEqual(result1.incomeEvents.length, 1, 'projectHoldings: exact-shares holding with an included schedule entry produces one income event');
  Assert.assertEqual(result1.incomeEvents[0].symbol, 'VTI', 'projectHoldings: event is tagged with the right symbol');
  Assert.assertEqual(result1.incomeEvents[0].brokerage, 'projected', "projectHoldings: event is tagged brokerage: 'projected'");
  Assert.assertEqual(result1.incomeEvents[0].date, '2026-12-29', 'projectHoldings: event uses the schedule\'s pay date');
  Assert.assertEqual(result1.incomeEvents[0].sourceFileKey, 'k1', 'projectHoldings: event carries the schedule entry\'s sourceFileKey through');
  Assert.assertClose(result1.incomeEvents[0].amount, 0.956 * 500, 'projectHoldings: amount is per-share rate times exact shares', 0.5);

  // Value-only holding: converted to shares using the schedule's price.
  var result2 = Dividends.projectHoldings(schedule1, [{ symbol: 'VTI', shares: null, value: 182235 }]);
  Assert.assertEqual(result2.incomeEvents.length, 1, 'projectHoldings: value-only holding still projects using the schedule price to derive shares');
  Assert.assertClose(result2.incomeEvents[0].amount, 0.956 * (182235 / 364.47), 'projectHoldings: value/price conversion matches manual math', 0.5);

  // Value-only holding with no price available anywhere -- flagged, not guessed.
  var scheduleNoPrice = { NEWCO: { status: 'included', payDate: '2026-11-01', amountPerShare: 0.5, confidence: 'estimated', price: null, note: '' } };
  var result3 = Dividends.projectHoldings(scheduleNoPrice, [{ symbol: 'NEWCO', shares: null, value: 5000 }]);
  Assert.assertEqual(result3.incomeEvents.length, 0, 'projectHoldings: value-only with no price produces no income event');
  Assert.assertEqual(result3.warnings.length, 1, 'projectHoldings: value-only with no price is flagged, not silently skipped');
  Assert.assertEqual(result3.warnings[0].indexOf('NEWCO') !== -1, true, 'projectHoldings: the warning names the symbol');

  // Holding with no schedule data imported at all.
  var result4 = Dividends.projectHoldings({}, [{ symbol: 'UNIMPORTED', shares: 10, value: null }]);
  Assert.assertEqual(result4.incomeEvents.length, 0, 'projectHoldings: missing schedule entry produces no income event');
  Assert.assertEqual(result4.warnings[0].indexOf('UNIMPORTED') !== -1, true, 'projectHoldings: missing-schedule warning names the symbol');

  // Schedule entry flagged unprojectable (covers both a genuine fetch
  // error and "no history" -- the script collapses both into one status
  // with an explanatory note, see fetch_dividend_schedule.py).
  var scheduleUnprojectable = { BROKEN: { status: 'unprojectable', note: 'Fetch failed: timed out', price: null } };
  var result5 = Dividends.projectHoldings(scheduleUnprojectable, [{ symbol: 'BROKEN', shares: 10, value: null }]);
  Assert.assertEqual(result5.incomeEvents.length, 0, 'projectHoldings: an unprojectable schedule entry produces no income event');
  Assert.assertEqual(result5.warnings[0].indexOf('timed out') !== -1, true, 'projectHoldings: the schedule\'s own note is surfaced verbatim');

  // A symbol whose projection lands next year is a warning, not an income event.
  var scheduleNextYear = { AAPL: { status: 'next-year', note: 'Estimated to land on 2027-02-09, after 2026-12-31 -- not counted toward this tax year.', amountPerShare: 0.28, payDate: '2027-02-09', confidence: 'confirmed', price: 240 } };
  var result6 = Dividends.projectHoldings(scheduleNextYear, [{ symbol: 'AAPL', shares: 50, value: null }]);
  Assert.assertEqual(result6.incomeEvents.length, 0, 'projectHoldings: a next-year schedule entry is excluded from income events');
  Assert.assertEqual(result6.warnings.length, 1, 'projectHoldings: ...but still surfaced as a warning');
  Assert.assertEqual(result6.warnings[0].indexOf('2027-02-09') !== -1, true, 'projectHoldings: the warning carries the schedule\'s own note');

  // Multiple holdings in one call -- only the included ones produce events.
  var result7 = Dividends.projectHoldings(
    Object.assign({}, schedule1, scheduleNextYear),
    [{ symbol: 'VTI', shares: 100, value: null }, { symbol: 'AAPL', shares: 50, value: null }]
  );
  Assert.assertEqual(result7.incomeEvents.length, 1, 'projectHoldings: mixed holdings -- only VTI (included) produces an event');
  Assert.assertEqual(result7.warnings.length, 1, 'projectHoldings: mixed holdings -- AAPL (next-year) produces a warning instead');

  // A monthly-cadence symbol with several distributions still ahead of
  // year-end: every entry in the schedule's upcoming list becomes its
  // own income event, not just the first one -- the actual list of
  // ex/pay dates drives the total, so a high-frequency fund isn't
  // undercounted (the user, 2026-12-05: "get the actual list of ex/pay-
  // dates for the applicable calendar year... leaves less room for
  // error").
  var scheduleMonthly = {
    DIA: {
      status: 'included', payDate: '2026-10-21', amountPerShare: 0.5, price: 500, note: '',
      sourceFile: 'dividend_schedule.csv', sourceFileKey: 'k2',
      upcoming: [
        { date: '2026-10-21', amount: 0.5 },
        { date: '2026-11-18', amount: 0.5 },
        { date: '2026-12-18', amount: 0.546 }
      ]
    }
  };
  var result8 = Dividends.projectHoldings(scheduleMonthly, [{ symbol: 'DIA', shares: 100, value: null }]);
  Assert.assertEqual(result8.incomeEvents.length, 3, 'projectHoldings: one income event per upcoming entry, not just the first');
  Assert.assertEqual(result8.incomeEvents[0].date, '2026-10-21', 'projectHoldings: first event uses the first upcoming date');
  Assert.assertClose(result8.incomeEvents[0].amount, 0.5 * 100, 'projectHoldings: first event amount matches its own upcoming entry');
  Assert.assertEqual(result8.incomeEvents[2].date, '2026-12-18', 'projectHoldings: last event uses the last upcoming date');
  Assert.assertClose(result8.incomeEvents[2].amount, 0.546 * 100, 'projectHoldings: a later upcoming entry can carry its own distinct amount');
  var totalDia = result8.incomeEvents.reduce(function (sum, e) { return sum + e.amount; }, 0);
  Assert.assertClose(totalDia, 0.5 * 100 + 0.5 * 100 + 0.546 * 100, 'projectHoldings: the sum across events is every remaining distribution, not just one');
  Assert.assertEqual(result8.incomeEvents[0].occurred, false, 'projectHoldings: an upcoming entry with no occurred flag set defaults to occurred: false on the income event');

  // --- Dividend Projection Start Date (startDate param) ---
  // A distribution dated before startDate is dropped entirely, not just
  // hidden -- see projectHoldings' own comment on why (the schedule CSV's
  // "upcoming" list is relative to whenever fetch_dividend_schedule.py
  // happened to run, which can be stale by the time it's imported).
  var result9 = Dividends.projectHoldings(scheduleMonthly, [{ symbol: 'DIA', shares: 100, value: null }], '2026-11-01');
  Assert.assertEqual(result9.incomeEvents.length, 2, 'projectHoldings: startDate drops any occurrence dated before it');
  Assert.assertEqual(result9.incomeEvents[0].date, '2026-11-18', 'projectHoldings: the earliest surviving occurrence is the first on/after startDate');
  Assert.assertEqual(result9.incomeEvents[1].date, '2026-12-18', 'projectHoldings: a later surviving occurrence is kept too');

  // startDate on the exact date of an occurrence keeps it (>=, not >).
  var result10 = Dividends.projectHoldings(scheduleMonthly, [{ symbol: 'DIA', shares: 100, value: null }], '2026-12-18');
  Assert.assertEqual(result10.incomeEvents.length, 1, 'projectHoldings: startDate is inclusive of its own date');
  Assert.assertEqual(result10.incomeEvents[0].date, '2026-12-18', 'projectHoldings: the kept occurrence is the one dated exactly on startDate');

  // startDate set past every occurrence -- flagged, not silently zeroed.
  // This warning is specifically about the Dividend Projection Start Date
  // field, so it's surfaced via its own startDateWarnings list, not the
  // general warnings list (ui.js renders it right below that field).
  var result11 = Dividends.projectHoldings(scheduleMonthly, [{ symbol: 'DIA', shares: 100, value: null }], '2027-01-01');
  Assert.assertEqual(result11.incomeEvents.length, 0, 'projectHoldings: startDate past every occurrence produces no income events');
  Assert.assertEqual(result11.warnings.length, 0, 'projectHoldings: ...the general warnings list stays empty');
  Assert.assertEqual(result11.startDateWarnings.length, 1, 'projectHoldings: ...but is flagged via startDateWarnings, not silently dropped');
  Assert.assertEqual(result11.startDateWarnings[0].indexOf('DIA') !== -1, true, 'projectHoldings: the warning names the symbol');
  Assert.assertEqual(result11.startDateWarnings[0].indexOf('2027-01-01') !== -1, true, 'projectHoldings: the warning carries the start date');

  // No startDate (falsy) behaves exactly as before this parameter existed.
  var result12 = Dividends.projectHoldings(scheduleMonthly, [{ symbol: 'DIA', shares: 100, value: null }], '');
  Assert.assertEqual(result12.incomeEvents.length, 3, 'projectHoldings: an empty startDate counts every occurrence, same as omitting it');

  // startDate also applies to the single-ex/pay-date fallback path (no upcoming list).
  var result13 = Dividends.projectHoldings(schedule1, [{ symbol: 'VTI', shares: 500, value: null }], '2027-01-01');
  Assert.assertEqual(result13.incomeEvents.length, 0, 'projectHoldings: startDate filters the single-occurrence fallback too, not just the upcoming-list path');

  // --- Already-occurred history survives regardless of status (the user,
  // 2026-12-05: "I want to see what the new transactions roughly look
  // like while they're awaiting an import") -- status is only about
  // whether the NEXT future occurrence can be projected, not whether
  // real history exists; moving startDate back into the year reveals it. ---
  var scheduleNextYearWithHistory = {
    ABBV: {
      status: 'next-year',
      note: 'Estimated to land on 2027-01-14, after 2026-12-31 -- not counted toward this tax year.',
      amountPerShare: 1.73, payDate: '2027-01-14', price: 289.55,
      upcoming: [
        { date: '2026-04-14', amount: 1.69, occurred: true },
        { date: '2026-07-14', amount: 1.69, occurred: true },
        { date: '2026-10-14', amount: 1.73, occurred: true }
      ]
    }
  };
  // Default, forward-looking start date (after every historical payment) -- nothing counted, same as before this feature.
  var resultHist1 = Dividends.projectHoldings(scheduleNextYearWithHistory, [{ symbol: 'ABBV', shares: 10, value: null }], '2026-12-01');
  Assert.assertEqual(resultHist1.incomeEvents.length, 0, 'projectHoldings: next-year symbol with history -- nothing counted once startDate is past every occurred entry');
  Assert.assertEqual(resultHist1.warnings.length, 1, 'projectHoldings: ...just the one status note, not a second redundant startDate warning');

  // Moving the start date back into the year reveals the already-
  // happened, not-yet-imported distributions as a rough preview.
  var resultHist2 = Dividends.projectHoldings(scheduleNextYearWithHistory, [{ symbol: 'ABBV', shares: 10, value: null }], '2026-01-01');
  Assert.assertEqual(resultHist2.incomeEvents.length, 3, 'projectHoldings: moving startDate back reveals every already-occurred distribution this year');
  Assert.assertEqual(resultHist2.incomeEvents[0].occurred, true, 'projectHoldings: an already-occurred distribution is tagged occurred: true');
  Assert.assertClose(resultHist2.incomeEvents[0].amount, 1.69 * 10, 'projectHoldings: its amount still multiplies by the held shares like any other occurrence');
  Assert.assertEqual(resultHist2.warnings.length, 1, 'projectHoldings: still just the one status note, now alongside real income events');

  // An unprojectable (stale-cadence) symbol behaves the same way -- it's
  // the NEXT occurrence that's unprojectable, not the already-real history.
  var scheduleUnprojectableWithHistory = {
    TLT: {
      status: 'unprojectable',
      note: 'Cadence projection (2026-12-02) is already in the past -- distribution history may be stale or cadence has shifted.',
      amountPerShare: 0.343, price: 80.51,
      upcoming: [
        { date: '2026-10-02', amount: 0.343, occurred: true },
        { date: '2026-11-02', amount: 0.343, occurred: true }
      ]
    }
  };
  var resultHist3 = Dividends.projectHoldings(scheduleUnprojectableWithHistory, [{ symbol: 'TLT', shares: 20, value: null }], '2026-01-01');
  Assert.assertEqual(resultHist3.incomeEvents.length, 2, 'projectHoldings: an unprojectable symbol still surfaces its already-occurred history when startDate reaches back far enough');
  Assert.assertEqual(resultHist3.incomeEvents.every(function (e) { return e.occurred; }), true, 'projectHoldings: every surfaced event here is tagged occurred: true (nothing projected forward for an unprojectable symbol)');

  // --- actualDividendActivitySinceWarnings ---
  var actualEvents = [
    { brokerage: 'fidelity', symbol: 'VTI', date: '2026-09-30', amount: 1000, category: 'ordinary_dividend' },
    { brokerage: 'schwab', symbol: 'DIA', date: '2026-11-20', amount: 50, category: 'ordinary_dividend' },
    { brokerage: 'fidelity', symbol: 'IGNORED', date: '2026-12-01', amount: 999, category: 'interest' }, // not a dividend category
    { brokerage: 'fidelity', symbol: 'REMOVED', date: '2026-12-01', amount: 999, category: 'ordinary_dividend', _removed: true },
    { brokerage: 'projected', symbol: 'QQQ', date: '2026-12-15', amount: 75, category: 'ordinary_dividend' } // projected, not actual
  ];
  var sinceWarnings1 = Dividends.actualDividendActivitySinceWarnings(actualEvents, '2026-11-01');
  Assert.assertEqual(sinceWarnings1.length, 1, 'actualDividendActivitySinceWarnings: only the actual dividend on/after startDate is flagged');
  Assert.assertEqual(sinceWarnings1[0].indexOf('DIA') !== -1, true, 'actualDividendActivitySinceWarnings: names the symbol');
  Assert.assertEqual(sinceWarnings1[0].indexOf('2026-11-20') !== -1, true, 'actualDividendActivitySinceWarnings: names the date');
  Assert.assertEqual(sinceWarnings1[0].indexOf('$50.00') !== -1, true, 'actualDividendActivitySinceWarnings: names the amount');

  var sinceWarnings2 = Dividends.actualDividendActivitySinceWarnings(actualEvents, '2026-09-01');
  Assert.assertEqual(sinceWarnings2.length, 2, 'actualDividendActivitySinceWarnings: an earlier startDate catches both real dividends, excluding the removed/non-dividend/projected ones');
  Assert.assertEqual(sinceWarnings2[0].indexOf('VTI') !== -1, true, 'actualDividendActivitySinceWarnings: sorted earliest-first');

  Assert.assertEqual(Dividends.actualDividendActivitySinceWarnings(actualEvents, '').length, 0, 'actualDividendActivitySinceWarnings: an empty startDate produces no warnings at all');
  Assert.assertEqual(Dividends.actualDividendActivitySinceWarnings([], '2026-01-01').length, 0, 'actualDividendActivitySinceWarnings: no income events at all produces no warnings');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = true;
  }
})(typeof window !== 'undefined' ? window : globalThis);
