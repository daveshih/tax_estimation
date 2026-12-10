// Tests for adapter-dividend-schedule.js, which parses
// scripts/fetch_dividend_schedule.py's output CSV into the raw
// per-symbol schedule shape dividends.js's projectHoldings consumes.
// Unlike the other adapters, this one's "result" isn't income events --
// see adapter-dividend-schedule.js's own module comment for why.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var AdapterDividendSchedule = (typeof module !== 'undefined' && module.exports) ? require('../adapters/adapter-dividend-schedule.js') : global.AdapterDividendSchedule;

  var csvText =
    'Symbol,Status,Frequency,ExDate,PayDate,AmountPerShare,AnnualizedYield,Price,Confidence,DistributionsThisYear,PriorYearSpilloverExDate,PriorYearSpilloverEstimated,Note\n' +
    'VTI,included,Quarterly,2026-12-29,2026-12-29,0.956,0.010494,364.47,estimated,2026-09-29:0.956:1::2026-10-02:0;2026-12-29:0.956:0,2025-12-22,0,Cadence: ~94d between distributions.\n' +
    'AAPL,next-year,Quarterly,2027-02-09,2027-02-09,0.28,0.004665,240.10,confirmed,,,,Estimated to land on 2027-02-09 -- not counted toward this tax year.\n' +
    'VCADX,unprojectable,Monthly,,,0.032,0.009882,38.86,,,,,Cadence projection is already in the past -- distribution history may be stale.\n' +
    'NEWFUND,unprojectable,,,,,,50.0,,,,,Only 1 distribution(s) in trailing history -- not enough to infer a reliable cadence.\n';

  var result = AdapterDividendSchedule.parseDividendSchedule(csvText);

  Assert.assertEqual(Object.keys(result.dividendSchedule).length, 4, 'parseDividendSchedule: one entry per symbol');
  Assert.assertEqual(result.warnings.length, 0, 'parseDividendSchedule: never warns at parse time -- only a held symbol\'s own recompute does');

  var vti = result.dividendSchedule.VTI;
  Assert.assertEqual(vti.status, 'included', 'parseDividendSchedule: status parsed');
  Assert.assertEqual(vti.frequency, 'Quarterly', 'parseDividendSchedule: frequency label parsed');
  Assert.assertEqual(vti.exDate, '2026-12-29', 'parseDividendSchedule: ex date parsed as a plain date string');
  Assert.assertEqual(vti.payDate, '2026-12-29', 'parseDividendSchedule: pay date parsed as a plain date string');
  Assert.assertClose(vti.amountPerShare, 0.956, 'parseDividendSchedule: per-share amount parsed');
  Assert.assertClose(vti.annualizedYield, 0.010494, 'parseDividendSchedule: annualized yield parsed');
  Assert.assertClose(vti.price, 364.47, 'parseDividendSchedule: price parsed (for value-only holdings to convert against)');
  Assert.assertEqual(vti.confidence, 'estimated', 'parseDividendSchedule: confidence parsed');
  Assert.assertEqual(vti.upcoming.length, 2, 'parseDividendSchedule: distributions-this-year list has one entry per occurrence');
  Assert.assertEqual(vti.upcoming[0].date, '2026-09-29', 'parseDividendSchedule: entry date parsed as a plain date string');
  Assert.assertClose(vti.upcoming[0].amount, 0.956, 'parseDividendSchedule: entry amount parsed');
  Assert.assertEqual(vti.upcoming[0].occurred, true, 'parseDividendSchedule: an already-occurred entry (":1") parses occurred: true');
  Assert.assertEqual(vti.upcoming[1].date, '2026-12-29', 'parseDividendSchedule: a later entry is parsed too, not just the first');
  Assert.assertClose(vti.upcoming[1].amount, 0.956, 'parseDividendSchedule: a later entry\'s amount is parsed too');
  Assert.assertEqual(vti.upcoming[1].occurred, false, 'parseDividendSchedule: a still-projected entry (":0") parses occurred: false');
  Assert.assertEqual(vti.priorYearSpilloverExDate, '2025-12-22', 'parseDividendSchedule: prior-year spillover ex-date parsed as a plain date string');
  Assert.assertEqual(vti.priorYearSpilloverEstimated, false, 'parseDividendSchedule: "0" in PriorYearSpilloverEstimated parses as false (backed by a real pay-date fact)');
  Assert.assertEqual(vti.upcoming[0].payDateEstimated, false, 'parseDividendSchedule: a 6-field entry\'s trailing "0" parses payDateEstimated as false');

  // Backward compatibility: the old column name, and entries with no
  // trailing ":occurred" segment at all, both still parse.
  var legacyCsvText =
    'Symbol,Status,Frequency,ExDate,PayDate,AmountPerShare,AnnualizedYield,Price,Confidence,UpcomingDistributions,Note\n' +
    'QQQ,included,Quarterly,2026-12-21,2026-12-21,0.751,0.004590,654.41,estimated,2026-12-21:0.751,Cadence: ~91d between distributions.\n';
  var legacyResult = AdapterDividendSchedule.parseDividendSchedule(legacyCsvText);
  var qqq = legacyResult.dividendSchedule.QQQ;
  Assert.assertEqual(qqq.upcoming.length, 1, 'parseDividendSchedule: the old UpcomingDistributions column name still parses');
  Assert.assertEqual(qqq.upcoming[0].date, '2026-12-21', 'parseDividendSchedule: legacy entry date parsed');
  Assert.assertClose(qqq.upcoming[0].amount, 0.751, 'parseDividendSchedule: legacy entry amount parsed');
  Assert.assertEqual(qqq.upcoming[0].occurred, false, 'parseDividendSchedule: a legacy entry with no ":occurred" segment defaults to occurred: false');
  Assert.assertEqual(qqq.priorYearSpilloverExDate, null, 'parseDividendSchedule: a CSV with no PriorYearSpilloverExDate column at all (pre-2026-12-07) still parses, as null');
  Assert.assertEqual(qqq.priorYearSpilloverEstimated, false, 'parseDividendSchedule: a CSV with no PriorYearSpilloverEstimated column at all (pre-2026-12-08) still parses, as false');
  Assert.assertEqual(qqq.upcoming[0].exDate, undefined, 'parseDividendSchedule: a legacy 3-field entry has no exDate at all');
  Assert.assertEqual(qqq.upcoming[0].payDate, undefined, 'parseDividendSchedule: a legacy 3-field entry has no payDate at all');
  Assert.assertEqual(qqq.upcoming[0].payDateEstimated, undefined, 'parseDividendSchedule: a legacy 3-field entry has no payDateEstimated at all');

  // A 5-field entry (added 2026-12-08, before payDateEstimated existed)
  // carries the OTHER date alongside the original ambiguous `date`
  // field, for the Dividend Yield & Schedule table to show both when
  // they differ -- still parses fine with no 6th field.
  var csvWithBothDates =
    'Symbol,Status,Frequency,ExDate,PayDate,AmountPerShare,AnnualizedYield,Price,Confidence,DistributionsThisYear,PriorYearSpilloverExDate,Note\n' +
    'SPY,included,Quarterly,2026-12-19,2027-01-29,1.90,0.004321,620.00,confirmed,2027-01-29:1.90:0:2026-12-19:2027-01-29,,Spillover note.\n';
  var bothDatesResult = AdapterDividendSchedule.parseDividendSchedule(csvWithBothDates);
  var spy = bothDatesResult.dividendSchedule.SPY;
  Assert.assertEqual(spy.upcoming[0].date, '2027-01-29', 'parseDividendSchedule: the 5-field entry\'s primary date is unchanged (still the pay date for a projected entry)');
  Assert.assertEqual(spy.upcoming[0].exDate, '2026-12-19', 'parseDividendSchedule: the 5-field entry\'s exDate is parsed');
  Assert.assertEqual(spy.upcoming[0].payDate, '2027-01-29', 'parseDividendSchedule: the 5-field entry\'s payDate is parsed');
  Assert.assertEqual(spy.upcoming[0].payDateEstimated, undefined, 'parseDividendSchedule: a 5-field entry (no 6th segment) has no payDateEstimated at all');

  // A 6-field entry (added 2026-12-08) carries payDateEstimated: "1"
  // when payDate above is a best guess, not a real issuer/Nasdaq fact --
  // the Dividend Yield & Schedule table flags it as such rather than
  // presenting a guess as a confirmed date.
  var csvWithEstimatedPayDate =
    'Symbol,Status,Frequency,ExDate,PayDate,AmountPerShare,AnnualizedYield,Price,Confidence,DistributionsThisYear,PriorYearSpilloverExDate,PriorYearSpilloverEstimated,Note\n' +
    'MDY,included,Quarterly,2026-12-18,2027-01-29,1.60,0.003912,420.00,confirmed,2027-01-29:1.60:0:2026-12-18:2027-01-29:1,2025-12-18,1,Spillover note.\n';
  var estimatedResult = AdapterDividendSchedule.parseDividendSchedule(csvWithEstimatedPayDate);
  var mdy = estimatedResult.dividendSchedule.MDY;
  Assert.assertEqual(mdy.upcoming[0].payDateEstimated, true, 'parseDividendSchedule: a 6-field entry\'s trailing "1" parses payDateEstimated as true');
  Assert.assertEqual(mdy.priorYearSpilloverEstimated, true, 'parseDividendSchedule: PriorYearSpilloverEstimated "1" parses as true (an estimate, not a confirmed exclusion)');

  var aapl = result.dividendSchedule.AAPL;
  Assert.assertEqual(aapl.status, 'next-year', 'parseDividendSchedule: next-year status parsed');
  Assert.assertEqual(aapl.note.indexOf('2027-02-09') !== -1, true, 'parseDividendSchedule: next-year note carried through verbatim');
  Assert.assertEqual(aapl.upcoming.length, 0, 'parseDividendSchedule: a next-year row has no upcoming distributions this tax year');
  Assert.assertEqual(aapl.priorYearSpilloverExDate, null, 'parseDividendSchedule: a blank PriorYearSpilloverExDate cell parses as null');

  var vcadx = result.dividendSchedule.VCADX;
  Assert.assertEqual(vcadx.status, 'unprojectable', 'parseDividendSchedule: unprojectable status parsed');
  Assert.assertEqual(vcadx.frequency, 'Monthly', 'parseDividendSchedule: an unprojectable-due-to-staleness row still carries its frequency');
  Assert.assertEqual(vcadx.payDate, null, 'parseDividendSchedule: no pay date for a row that was never dated');
  Assert.assertClose(vcadx.amountPerShare, 0.032, 'parseDividendSchedule: an unprojectable-due-to-staleness row still carries its last known amount');
  Assert.assertClose(vcadx.annualizedYield, 0.009882, 'parseDividendSchedule: an unprojectable-due-to-staleness row still carries its trailing yield');
  Assert.assertEqual(vcadx.upcoming.length, 0, 'parseDividendSchedule: an unprojectable row has no upcoming distributions');

  var newfund = result.dividendSchedule.NEWFUND;
  Assert.assertEqual(newfund.status, 'unprojectable', 'parseDividendSchedule: unprojectable status parsed');
  Assert.assertEqual(newfund.frequency, null, 'parseDividendSchedule: no cadence at all means no frequency');
  Assert.assertEqual(newfund.amountPerShare, null, 'parseDividendSchedule: no history means no per-share amount either');
  Assert.assertEqual(newfund.annualizedYield, null, 'parseDividendSchedule: no history means no yield either');
  Assert.assertClose(newfund.price, 50.0, 'parseDividendSchedule: price is still carried even when unprojectable');
  Assert.assertEqual(newfund.upcoming.length, 0, 'parseDividendSchedule: no history means no upcoming distributions either');

  // --- formats registry (see adapter-fidelity.js's FORMATS comment) ---

  Assert.assertEqual(AdapterDividendSchedule.formats.length, 1, 'AdapterDividendSchedule.formats: registers the one dividend-schedule format');
  Assert.assertEqual(AdapterDividendSchedule.formats[0].detect({ 'Status': true, 'AmountPerShare': true, 'Confidence': true }), true, 'dividend-schedule format detects its signature cells');
  Assert.assertEqual(AdapterDividendSchedule.formats[0].detect({ 'Status': true }), false, 'dividend-schedule format needs all three signature cells, not just one');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = true;
  }
})(typeof window !== 'undefined' ? window : globalThis);
