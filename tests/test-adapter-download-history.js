// Tests for adapter-download-history.js. Both CSVs below are modeled on
// the real sample rows the user provided (figures/account label replaced
// with placeholders) — the version with no footer disclaimer exercises
// the generic default label, and the version with the real Morgan
// Stanley/E*TRADE footer text (discovered 2026-12-03, see the module
// comment in adapter-download-history.js) exercises brokerage detection
// from that footer.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var AdapterDownloadHistory = (typeof module !== 'undefined' && module.exports) ? require('../adapters/adapter-download-history.js') : global.AdapterDownloadHistory;

  var PREAMBLE_AND_ROWS =
    'All Transactions Activity Types\n' +
    '\n' +
    'Account Activity for Example Bank(-0000) -0000 from Current Year\n' +
    '\n' +
    'Total:,-318.20\n' +
    'Activity/Trade Date,Transaction Date,Settlement Date,Activity Type,Description,Symbol,Cusip,Quantity #,Price $,Amount $,Commission,Category,Note\n' +
    '11/17/2026,11/17/2026,11/17/2026,Online Transfer,TRANSFER TO XXXXXX0000  REFID:00000000000,--,--,,,-38.60,0.0,--,--\n' +
    '11/16/2026,11/16/2026,11/16/2026,Qualified Dividend,ABBVIE INC COM,ABBV,--,,,64.20,0.0,--,--\n' +
    '11/16/2026,11/16/2026,11/16/2026,Dividend,STATE STREET SPDR DOW JONES,DIA,--,,,0.35,0.0,--,--\n' +
    '11/10/2026,11/10/2026,11/10/2026,Interest Income,CORE ACCOUNT INTEREST,--,--,,,2.14,0.0,--,--\n' +
    '11/05/2026,11/05/2026,11/05/2026,Some New Activity Type,MYSTERY ROW,QQQ,--,,,10.00,0.0,--,--\n' +
    '\n';

  // --- no identifying footer: falls back to the generic default ---

  var genericCsv = PREAMBLE_AND_ROWS + 'The data and information in this spreadsheet is provided to you solely for your use.\n';
  var genericResult = AdapterDownloadHistory.parseDownloadTransactionHistory(genericCsv);

  Assert.assertEqual(genericResult.incomeEvents.length, 4, 'parseDownloadTransactionHistory: Online Transfer ignored, trailing disclaimer skipped, four income rows kept');
  Assert.assertEqual(genericResult.detectedLabel, 'Fidelity/E*TRADE — Download Transaction History', 'parseDownloadTransactionHistory: no brokerage-identifying footer falls back to the generic default label');

  var qualifiedEvent = genericResult.incomeEvents[0];
  Assert.assertEqual(qualifiedEvent.category, 'qualified_dividend', 'parseDownloadTransactionHistory: "Qualified Dividend" activity type maps to qualified_dividend');
  Assert.assertEqual(qualifiedEvent.symbol, 'ABBV', 'parseDownloadTransactionHistory: Symbol column parsed');
  Assert.assertClose(qualifiedEvent.amount, 64.20, 'parseDownloadTransactionHistory: Amount $ parsed correctly');
  Assert.assertEqual(qualifiedEvent.brokerage, 'fidelity-etrade', 'parseDownloadTransactionHistory: default brokerage tag is fidelity-etrade');

  var ordinaryEvent = genericResult.incomeEvents[1];
  Assert.assertEqual(ordinaryEvent.category, 'ordinary_dividend', 'parseDownloadTransactionHistory: plain "Dividend" activity type maps to ordinary_dividend (goes through Symbol Map)');

  var interestEvent = genericResult.incomeEvents[2];
  Assert.assertEqual(interestEvent.category, 'interest', 'parseDownloadTransactionHistory: "Interest Income" activity type maps to interest');

  var unrecognizedEvent = genericResult.incomeEvents[3];
  Assert.assertEqual(unrecognizedEvent.category, 'unrecognized', 'parseDownloadTransactionHistory: an activity type matching none of the known labels is unrecognized, not guessed at');
  Assert.assertEqual(genericResult.warnings.length, 1, 'parseDownloadTransactionHistory: unrecognized activity type produces exactly one warning');
  Assert.assertEqual(/^Fidelity\/E\*TRADE /.test(genericResult.warnings[0]), true, 'parseDownloadTransactionHistory: warning text is prefixed with the resolved brokerage label');

  var noHeaderResult = AdapterDownloadHistory.parseDownloadTransactionHistory('Some,Random,Csv\n1,2,3\n');
  Assert.assertEqual(noHeaderResult.incomeEvents.length, 0, 'parseDownloadTransactionHistory: a file with no "Activity Type" column anywhere produces no events');
  Assert.assertEqual(noHeaderResult.warnings.length, 1, 'parseDownloadTransactionHistory: a file with no "Activity Type" column anywhere is flagged, not silently skipped');

  // --- real Morgan Stanley/E*TRADE footer: brokerage identified from it ---

  var morganStanleyCsv = PREAMBLE_AND_ROWS +
    'E*TRADE from Morgan Stanley credits and offers may be subject to U.S. withholding taxes and reporting at retail value.\n';
  var morganStanleyResult = AdapterDownloadHistory.parseDownloadTransactionHistory(morganStanleyCsv);

  Assert.assertEqual(morganStanleyResult.detectedLabel, 'Morgan Stanley/E*TRADE — Download Transaction History', 'parseDownloadTransactionHistory: "Morgan Stanley" footer text resolves to the specific brokerage label');
  Assert.assertEqual(morganStanleyResult.incomeEvents[0].brokerage, 'morganstanley-etrade', 'parseDownloadTransactionHistory: brokerage tag reflects the footer-identified brokerage');
  Assert.assertEqual(/^Morgan Stanley\/E\*TRADE /.test(morganStanleyResult.warnings[0]), true, 'parseDownloadTransactionHistory: warning text uses the footer-identified brokerage label too');

  // --- formats registry (see adapter-fidelity.js's FORMATS comment) ---

  Assert.assertEqual(AdapterDownloadHistory.formats.length, 1, 'AdapterDownloadHistory.formats: registers the one shared format');
  Assert.assertEqual(AdapterDownloadHistory.formats[0].detect({ 'Activity Type': true, 'Cusip': true, 'Amount $': true }), true, 'download-history format detects its three-cell signature');
  Assert.assertEqual(AdapterDownloadHistory.formats[0].detect({ 'Activity Type': true }), false, 'download-history format needs all three signature cells, not just one');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
