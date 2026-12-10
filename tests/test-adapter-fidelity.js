// Tests for adapter-fidelity.js. The activity-export test uses the real
// header layout the user provided (figures replaced with placeholders); the
// closed-lots test uses a constructed row since no real data row was
// available at build time (see the module comment in adapter-fidelity.js).

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var AdapterFidelity = (typeof module !== 'undefined' && module.exports) ? require('../adapters/adapter-fidelity.js') : global.AdapterFidelity;

  // --- parseFidelityActivity ---

  var activityCsv =
    'Run Date,Account,Account Number,Action,Symbol,Description,Type,Exchange Quantity,Exchange Currency,Currency,Price,Quantity,Exchange Rate,Commission,Fees,Accrued Interest,Amount,Settlement Date\n' +
    '09/30/2026,Individual,X00000001,DIVIDEND RECEIVED VANGUARD INDEX FUNDS VANGUARD MORNIN... (VTI) (Cash),VTI,VANGUARD INDEX FUNDS VANGUARD MORNINGSTAR TOTAL STOCK MARKET ETF,Cash,0,"",USD,"",0,0,"","","",643.50,""\n' +
    '09/29/2026,Individual,X00000001,SOME BRAND NEW ACTIVITY TYPE,XYZ,SOME FUND,Cash,0,"",USD,"",0,0,"","","",187.25,""\n' +
    '\n' +
    'The data and information in this spreadsheet is provided to you solely for your use and is not for distribution.\n' +
    'Date downloaded 12/01/2026 11:19 pm\n';

  var activityResult = AdapterFidelity.parseFidelityActivity(activityCsv);
  Assert.assertEqual(activityResult.incomeEvents.length, 2, 'parseFidelityActivity: footer/disclaimer lines are skipped, two real rows parsed');

  var dividendEvent = activityResult.incomeEvents[0];
  Assert.assertEqual(dividendEvent.category, 'ordinary_dividend', 'parseFidelityActivity: "DIVIDEND RECEIVED" classified as ordinary_dividend (no qualified distinction for Fidelity)');
  Assert.assertEqual(dividendEvent.symbol, 'VTI', 'parseFidelityActivity: uses the Symbol column, not text parsed out of Action');
  Assert.assertClose(dividendEvent.amount, 643.50, 'parseFidelityActivity: amount parsed correctly');

  var unknownEvent = activityResult.incomeEvents[1];
  Assert.assertEqual(unknownEvent.category, 'unrecognized', 'parseFidelityActivity: an action matching no keyword is unrecognized');
  Assert.assertEqual(activityResult.warnings.length, 1, 'parseFidelityActivity: unrecognized activity produces a warning');

  // Real sample from a different account/download of this same export,
  // found 2026-12-03 when it silently produced zero income events: two
  // blank lines before the header (not row 0), no Account/Account Number
  // columns, an extra Cash Balance column, and REINVESTMENT rows (the
  // cash-outflow side of a dividend buying more shares — not itself
  // income; the paired DIVIDEND RECEIVED row already counts it).
  var noHeaderOffsetCsv =
    '\n\n' +
    'Run Date,Action,Symbol,Description,Type,Exchange Quantity,Exchange Currency,Currency,Price,Quantity,Exchange Rate,Commission,Fees,Accrued Interest,Amount,Cash Balance,Settlement Date\n' +
    '10/30/2026,DIVIDEND RECEIVED FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (Cash),SPAXX,FIDELITY GOVERNMENT MONEY MARKET,Cash,0,"",USD,"",0,0,"","","",2.38,612.90,""\n' +
    '10/30/2026,REINVESTMENT FIDELITY GOVERNMENT MONEY MARKET (SPAXX) (Cash),SPAXX,FIDELITY GOVERNMENT MONEY MARKET,Cash,0,"",USD,1,2.38,0,"","","","-2.38",612.90,""\n' +
    '\n' +
    'The data and information in this spreadsheet is provided to you solely for your use and is not for distribution.\n';

  var noHeaderOffsetResult = AdapterFidelity.parseFidelityActivity(noHeaderOffsetCsv);
  Assert.assertEqual(noHeaderOffsetResult.incomeEvents.length, 2, 'parseFidelityActivity: finds the header past leading blank lines instead of assuming row 0');
  Assert.assertEqual(noHeaderOffsetResult.incomeEvents[0].category, 'ordinary_dividend', 'parseFidelityActivity: DIVIDEND RECEIVED still classified correctly with the header offset');
  Assert.assertClose(noHeaderOffsetResult.incomeEvents[0].amount, 2.38, 'parseFidelityActivity: amount parsed correctly with the header offset');
  Assert.assertEqual(noHeaderOffsetResult.incomeEvents[1].category, 'ignore', 'parseFidelityActivity: REINVESTMENT is ignored, not double-counted as income on top of its paired dividend');
  Assert.assertEqual(noHeaderOffsetResult.warnings.length, 0, 'parseFidelityActivity: no spurious "unrecognized" warnings for REINVESTMENT');

  var noRunDateAtAllResult = AdapterFidelity.parseFidelityActivity('Some,Random,Csv\n1,2,3\n');
  Assert.assertEqual(noRunDateAtAllResult.incomeEvents.length, 0, 'parseFidelityActivity: a file with no "Run Date" column anywhere produces no events');
  Assert.assertEqual(noRunDateAtAllResult.warnings.length, 1, 'parseFidelityActivity: a file with no "Run Date" column anywhere is flagged, not silently skipped');

  // --- parseFidelityClosedLots ---

  var closedLotsCsv =
    'Symbol(CUSIP),Security description,Date acquired,Date sold,Quantity,Cost basis,Proceeds,Short-term gain/loss,Long-term gain/loss\n' +
    'AAPL (037833100),APPLE INC,01/15/2024,06/01/2026,10,"$1,500.00","$2,000.00","","$500.00"\n' +
    'MSFT,MICROSOFT CORP,03/01/2026,06/15/2026,5,"$1,000.00","$900.00","-$100.00",""\n' +
    'Total,,,,,"$2,500.00","$2,900.00","-$100.00","$500.00"\n' +
    '\n';

  var closedLotsResult = AdapterFidelity.parseFidelityClosedLots(closedLotsCsv);
  Assert.assertEqual(closedLotsResult.lots.length, 2, 'parseFidelityClosedLots: two lots parsed, blank row skipped, a trailing "Total" grand-total row excluded (defensive -- see adapter-schwab.js\'s real-world version of this)');
  Assert.assertEqual(closedLotsResult.lots.some(function (l) { return l.symbol === 'Total'; }), false, 'parseFidelityClosedLots: no lot is ever the grand-total row itself');

  var ltLot = closedLotsResult.lots[0];
  Assert.assertEqual(ltLot.symbol, 'AAPL', 'parseFidelityClosedLots: symbol parsed out of the combined Symbol(CUSIP) field');
  Assert.assertEqual(ltLot.cusip, '037833100', 'parseFidelityClosedLots: CUSIP parsed out of the combined field');
  Assert.assertEqual(ltLot.term, 'LT', 'parseFidelityClosedLots: term inferred from the populated Long-term gain/loss column');
  Assert.assertClose(ltLot.shares, 10, 'parseFidelityClosedLots: shares parsed from the Quantity column');

  var stLot = closedLotsResult.lots[1];
  Assert.assertEqual(stLot.symbol, 'MSFT', 'parseFidelityClosedLots: symbol with no parenthesized CUSIP parses cleanly');
  Assert.assertEqual(stLot.term, 'ST', 'parseFidelityClosedLots: term inferred from the populated Short-term gain/loss column');
  Assert.assertClose(stLot.proceeds - stLot.costBasis, -100, 'parseFidelityClosedLots: proceeds/cost basis parsed as numbers');
  Assert.assertClose(stLot.shares, 5, 'parseFidelityClosedLots: a later lot\'s shares are parsed too');

  // A blank or '-' Cost basis cell means Fidelity didn't report it (e.g.
  // shares transferred in from elsewhere) -- left as `null`, not defaulted
  // to 0, so ui.js can show it as an assumed-$0 gain rather than a real one.
  var noBasisCsv =
    'Symbol(CUSIP),Security description,Date acquired,Date sold,Quantity,Cost basis,Proceeds,Short-term gain/loss,Long-term gain/loss\n' +
    'GME (36467W109),GAMESTOP CORP,01/15/2024,06/01/2026,10,"","$2,000.00","","$2,000.00"\n' +
    'AMC,AMC ENTERTAINMENT,01/15/2024,06/01/2026,10,-,"$500.00","","$500.00"\n';
  var noBasisResult = AdapterFidelity.parseFidelityClosedLots(noBasisCsv);
  Assert.assertEqual(noBasisResult.lots[0].costBasis, null, 'parseFidelityClosedLots: blank Cost basis parses as null, not 0');
  Assert.assertEqual(noBasisResult.lots[1].costBasis, null, 'parseFidelityClosedLots: a bare "-" Cost basis also parses as null');

  // No Quantity column at all (an older/narrower export) -- shares parses
  // as null, not 0, so ui.js shows "--" rather than a fabricated count.
  var noQuantityCsv =
    'Symbol(CUSIP),Security description,Date acquired,Date sold,Cost basis,Proceeds,Short-term gain/loss,Long-term gain/loss\n' +
    'GME (36467W109),GAMESTOP CORP,01/15/2024,06/01/2026,"$1,500.00","$2,000.00","","$500.00"\n';
  var noQuantityResult = AdapterFidelity.parseFidelityClosedLots(noQuantityCsv);
  Assert.assertEqual(noQuantityResult.lots[0].shares, null, 'parseFidelityClosedLots: no Quantity column at all parses shares as null');

  // --- parseFidelityTaxSummary ---
  // Modeled on a real "Tax Summary" export's shape (named
  // Tax_Summary_2026_Account_X00000001.csv, figures replaced with
  // placeholders). By design this is cross-check-only — see the module
  // comment on parseFidelityTaxSummary for why.

  var taxSummaryCsv =
    '﻿Description,Amount\n' +
    ',\n' +
    '>> Total Income,"$3,140.82",\n' +
    '> Total Taxable Income,"$3,140.82",\n' +
    '> Ordinary dividends and distributions,"$3,140.82",\n' +
    'Ordinary dividends,"$3,140.82",\n' +
    'Non-qualified dividends,"$3,140.82",\n' +
    'Qualified dividends,$0.00,\n' +
    'Capital gain distributions,$0.00,\n' +
    'Foreign country or U.S. possession,N/A,\n' +
    'Some unknown line,Unknown,\n';

  var taxSummaryResult = AdapterFidelity.parseFidelityTaxSummary(taxSummaryCsv);
  Assert.assertEqual(typeof taxSummaryResult.incomeEvents, 'undefined', 'parseFidelityTaxSummary: result carries no incomeEvents key — cannot accidentally feed the engine\'s totals');
  Assert.assertClose(taxSummaryResult.crossCheck.nonQualifiedDividends, 3140.82, 'parseFidelityTaxSummary: Non-qualified dividends line item parsed, BOM stripped from the first column');
  Assert.assertClose(taxSummaryResult.crossCheck.qualifiedDividends, 0, 'parseFidelityTaxSummary: Qualified dividends line item parsed as zero');
  Assert.assertClose(taxSummaryResult.crossCheck.capitalGainDistributions, 0, 'parseFidelityTaxSummary: Capital gain distributions line item parsed as zero');
  Assert.assertEqual(taxSummaryResult.crossCheck.source, 'fidelity-tax-summary', 'parseFidelityTaxSummary: source tag identifies this as the Tax Summary cross-check format');
  Assert.assertEqual(
    taxSummaryResult.crossCheck.lineItems.filter(function (i) { return i.description === 'Foreign country or U.S. possession'; }).length,
    0,
    'parseFidelityTaxSummary: a non-numeric ("N/A") line item is skipped, not parsed as zero'
  );
  Assert.assertEqual(
    taxSummaryResult.crossCheck.lineItems.filter(function (i) { return i.description === 'Some unknown line'; }).length,
    0,
    'parseFidelityTaxSummary: an "Unknown" line item is skipped, not parsed as zero'
  );

  // --- formats registry (ui.js's batch importer reads this instead of
  // hardcoding per-brokerage detection logic itself — see the FORMATS
  // comment in adapter-fidelity.js) ---

  Assert.assertEqual(AdapterFidelity.formats.length, 3, 'AdapterFidelity.formats: registers all three Fidelity-specific formats');

  var fidelityKeys = AdapterFidelity.formats.map(function (f) { return f.key; });
  ['fidelity-lots', 'fidelity-tax-summary', 'fidelity-activity'].forEach(function (key) {
    Assert.assertEqual(fidelityKeys.indexOf(key) !== -1, true, 'AdapterFidelity.formats: includes "' + key + '"');
  });

  function detectFor(key, cells) {
    var format = AdapterFidelity.formats.filter(function (f) { return f.key === key; })[0];
    return format.detect(cells);
  }
  Assert.assertEqual(detectFor('fidelity-lots', { 'Symbol(CUSIP)': true }), true, 'fidelity-lots format detects its own signature cell');
  Assert.assertEqual(detectFor('fidelity-lots', { 'Trade Date': true }), false, 'fidelity-lots format does not detect an unrelated cell');
  Assert.assertEqual(detectFor('fidelity-activity', { 'Run Date': true, 'Action': true }), true, 'fidelity-activity format detects its two-cell signature');
  Assert.assertEqual(detectFor('fidelity-activity', { 'Run Date': true }), false, 'fidelity-activity format needs both signature cells, not just one');
  Assert.assertEqual(detectFor('fidelity-tax-summary', { 'Non-qualified dividends': true, 'Qualified dividends': true }), true, 'fidelity-tax-summary format detects its two-cell signature');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
