// Tests for adapter-vanguard.js, modeled on the user's real Vanguard "OFX
// Download" export — including its stacked holdings + transactions
// tables (figures replaced with placeholders).

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var AdapterVanguard = (typeof module !== 'undefined' && module.exports) ? require('../adapters/adapter-vanguard.js') : global.AdapterVanguard;

  var csvText =
    'Account Number,Investment Name,Symbol,Shares,Share Price,Total Value,\n' +
    '10000001,VANGUARD MORNINGSTAR TOTAL STOCK MARKET ETF,VTI,1500.000,210.35,315525.00,\n' +
    '10000001,VANGUARD CALIFORNIA INTERM TERM TAX EXEMPT ADMIRAL CL,VCADX,9000.000,11.85,106650.00,\n' +
    '\n\n\n' +
    'Account Number,Trade Date,Settlement Date,Transaction Type,Transaction Description,Investment Name,Symbol,Shares,Share Price,Principal Amount,Commissions and Fees,Net Amount,Accrued Interest,Account Type,\n' +
    '10000001,2026-11-02,2026-11-02,Dividend,Dividend Received,VANGUARD CALIFORNIA INTERM TERM TAX EXEMPT ADMIRAL CL,VCADX,0.00000,0.0,612.40,0.0,612.40,0.0,CASH,\n' +
    '10000001,2026-12-01,2026-12-01,Dividend,Dividend Received,VANGUARD CALIFORNIA INTERM TERM TAX EXEMPT ADMIRAL CL,VCADX,0.00000,0.0,628.75,0.0,628.75,0.0,CASH,\n' +
    '10000001,2026-11-23,2026-11-24,Sell,Sell,VANGUARD CALIFORNIA LONG TERM TAX EXEMPT ADMIRAL CL,VCLAX,-8500.00000,14.75,125375.00,0.0,125375.00,0.0,CASH,\n' +
    '10000001,2026-11-02,2026-11-02,Sweep out,Sweep Out Of Settlement Fund,VANGUARD FEDERAL MONEY MARKET INVESTOR CL,VMFXX,0.00000,1.0,0.08,0.0,0.08,0.0,CASH,\n' +
    '10000001,2026-12-01,2026-12-01,Sweep in,Sweep Into Settlement Fund,VANGUARD FEDERAL MONEY MARKET INVESTOR CL,VMFXX,0.00000,1.0,-892.15,0.0,-892.15,0.0,CASH,\n' +
    '10000001,2026-11-02,2026-11-02,Withdrawal,Withdrawal via Electronic Bank Transfer,CASH,,0.00000,0.0,-1420.30,0.0,-1420.30,0.0,CASH,\n' +
    '10000001,2026-10-15,2026-10-15,Reinvestment,Some New Thing,CASH,VXUS,0.00000,0.0,15.60,0.0,15.60,0.0,CASH,\n' +
    '\n\n\n';

  var result = AdapterVanguard.parseVanguardTransactions(csvText);

  Assert.assertEqual(result.incomeEvents.length, 3, 'parseVanguardTransactions: 2 dividends + 1 unrecognized ("Reinvestment") counted as income events');
  Assert.assertEqual(result.incomeEvents[0].category, 'ordinary_dividend', 'parseVanguardTransactions: "Dividend" classified as ordinary_dividend (no qualified distinction, same as Fidelity)');
  Assert.assertEqual(result.incomeEvents[0].symbol, 'VCADX', 'parseVanguardTransactions: symbol captured for Symbol Map lookup');
  Assert.assertClose(result.incomeEvents[0].amount, 612.40, 'parseVanguardTransactions: dividend amount parsed from Net Amount');

  Assert.assertEqual(result.incomeEvents[2].category, 'unrecognized', 'parseVanguardTransactions: "Reinvestment" (not in the known-type list) is unrecognized');
  Assert.assertEqual(result.warnings.length, 1, 'parseVanguardTransactions: exactly one warning for the unrecognized type');

  Assert.assertEqual(result.needsCostBasis.length, 1, 'parseVanguardTransactions: the Sell with no cost-basis data is flagged, not guessed at');
  var sell = result.needsCostBasis[0];
  Assert.assertEqual(sell.symbol, 'VCLAX', 'parseVanguardTransactions: needsCostBasis names the symbol');
  Assert.assertClose(sell.proceeds, 125375.00, 'parseVanguardTransactions: needsCostBasis carries the known proceeds');
  // The CSV's own Shares column is negative (-8500.00000, a decrease in
  // the position) -- taken as a positive count here, same as every other
  // brokerage's "shares sold" field, since ui.js's pending-cost-basis math
  // assumes a positive count (a negative one silently dropped the whole
  // sale out of the real totals/chart -- caught 2026-12-06 when a pending
  // Vanguard sale went missing from both).
  Assert.assertClose(sell.shares, 8500.00, 'parseVanguardTransactions: needsCostBasis carries the share count as a positive magnitude, not the CSV\'s signed value');

  // Sweep out/in and Withdrawal must produce nothing at all.
  var totalEvents = result.incomeEvents.length + result.needsCostBasis.length;
  Assert.assertEqual(totalEvents, 3 + 1, 'parseVanguardTransactions: sweeps and withdrawals produce no events of any kind');

  // --- formats registry (see adapter-fidelity.js's FORMATS comment) ---

  Assert.assertEqual(AdapterVanguard.formats.length, 1, 'AdapterVanguard.formats: registers the one Vanguard format');
  Assert.assertEqual(AdapterVanguard.formats[0].detect({ 'Trade Date': true, 'Net Amount': true }), true, 'vanguard format detects its two-cell signature');
  Assert.assertEqual(AdapterVanguard.formats[0].detect({ 'Trade Date': true }), false, 'vanguard format needs both signature cells, not just one');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
