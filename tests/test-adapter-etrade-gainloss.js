// Tests for adapter-etrade-gainloss.js. Both CSVs below are the real
// sample rows the user provided 2026-12-09 (account labels/some figures
// redacted by the user, so totals intentionally don't foot) — one is the
// "detail" variant (per-lot "Sell" sub-rows under an aggregate row per
// symbol), the other the "summary" variant (aggregate row only, no
// sub-rows) — see the module comment in adapter-etrade-gainloss.js for
// why one parser handles both shapes.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var AdapterEtradeGainLoss = (typeof module !== 'undefined' && module.exports) ? require('../adapters/adapter-etrade-gainloss.js') : global.AdapterEtradeGainLoss;

  var DETAIL_CSV =
    'Account Summary\n' +
    'Account,Net Account Value,Total Gain $,Total Gain %,Day\'s Gain Unrealized $,Day\'s Gain Unrealized %,Available For Withdrawal,Cash Purchasing Power\n' +
    '"Cap 1(-2673) -5037",.00,.00,.00,.00,.00,.00,.00\n' +
    '\n' +
    'SEARCH CRITERIA\n' +
    'Account,Start Date,End  Date,Symbol,Security Type,Covered,Term\n' +
    '"Cap 1(-2673) -5037",01/01/2026,12/09/2026,All,Stocks  Options  Mutual Funds  Bonds  ETFs  ,All,All,\n' +
    '\n' +
    '\n' +
    'TAXABLE G&L SUMMARY\n' +
    'Total Gain Realized,Short-Term Gain Realized,Long-Term Gain Realized,Deferred Loss,Total Commissions & Fees\n' +
    '1153.20,-586.02,1739.22,.00,6.83,\n' +
    'TAXABLE G&L DETAILS\n' +
    'Symbol,Quantity,Date,Cost/Share $,Total Cost $,Date,Price/Share $,Proceeds $,Gain $,Deferred Loss $,Term,Lot Selection\n' +
    'MCD,13.556,--,--,3333.10,--,--,9304.530002574,5971.43,--,Long,--\n' +
    '    Sell,14.478,11/25/2009,65.10,942.49,07/02/2026,277.28,4014.51000627,3072.02,.00,Long,FIFO,\n' +
    '    Sell,0.184,06/18/2018,166.52,30.64,07/02/2026,277.28,51.020000056,20.38,.00,Long,FIFO,\n' +
    '    Sell,0.221,03/17/2014,97.69,21.59,07/02/2026,277.29,61.280000028,39.69,.00,Long,FIFO,\n' +
    '    Sell,0.172,06/20/2023,295.00,50.74,07/02/2026,277.27,47.690000024,-3.05,.00,Long,FIFO,\n' +
    'PWZ,516,--,--,205721.91,--,--,204761.335834,-960.57,--,Short,--\n' +
    '    Sell,8472,01/29/2026,24.16,204663.19,04/07/2026,24.04,203703.385848,-959.80,.00,Short,FIFO,\n' +
    '    Sell,36,04/01/2026,23.99,863.64,04/07/2026,24.04,865.599984,1.96,.00,Short,FIFO,\n' +
    'SBUX,83.893,--,--,3049.37,--,--,8800.590036358,5751.22,--,Long,--\n' +
    '    Sell,69.037,04/09/2012,29.05,2005.62,07/02/2026,104.90,7242.160036793,5236.54,.00,Long,FIFO,\n' +
    '    Sell,0.418,05/22/2020,76.67,32.05,07/02/2026,104.90,43.849999908,11.80,.00,Long,FIFO,\n' +
    'VBIL,2707,--,--,204309.58,--,--,204684.128719,374.55,--,Short,--\n' +
    '    Sell,314,03/05/2025,75.20,23614.37,01/29/2026,75.61,23742.449972,128.08,.00,Short,FIFO,\n' +
    '    Sell,126,08/21/2025,75.52,9516.15,01/29/2026,75.61,9527.229936,11.08,.00,Short,FIFO,\n' +
    'Total,,,,416431.20,,,427584.39,11153.20,.00,\n' +
    'Generated at Dec 9 2026 06:23 PM ET\n';

  var SUMMARY_CSV =
    'Account Summary\n' +
    'Account,Net Account Value,Total Gain $,Total Gain %,Day\'s Gain Unrealized $,Day\'s Gain Unrealized %,Available For Withdrawal,Cash Purchasing Power\n' +
    '"Individual Brokerage -3909",.00,.00,.00,.00,.00,.00,.00\n' +
    '\n' +
    'SEARCH CRITERIA\n' +
    'Account,Start Date,End  Date,Symbol,Security Type,Covered,Term\n' +
    '"Individual Brokerage -3909",01/01/2026,12/09/2026,All,Stocks  Options  Mutual Funds  Bonds  ETFs  ,All,All,\n' +
    '\n' +
    '\n' +
    'TAXABLE G&L SUMMARY\n' +
    'Total Gain Realized,Short-Term Gain Realized,Long-Term Gain Realized,Deferred Loss,Total Commissions & Fees\n' +
    '482.91,.00,482.91,.00,.00,\n' +
    'TAXABLE G&L DETAILS\n' +
    'Symbol,Quantity,Date,Cost/Share $,Total Cost $,Date,Price/Share $,Proceeds $,Gain $,Deferred Loss $,Term,Lot Selection\n' +
    'AAPL,0.559,--,--,10.39,--,--,209.929999912,249.54,--,Long,--\n' +
    'VXUS,0.01,--,--,.54,--,--,0.83,.29,--,Long,--\n' +
    'Total,,,,18888.33,,,20371.24,1482.91,.00,\n' +
    'Generated at Dec 9 2026 06:25 PM ET\n';

  // --- detail variant: aggregate rows discarded in favor of their "Sell" sub-rows ---

  var detailResult = AdapterEtradeGainLoss.parseEtradeGainLoss(DETAIL_CSV);

  Assert.assertEqual(detailResult.lots.length, 10, 'parseEtradeGainLoss: 4 MCD + 2 PWZ + 2 SBUX + 2 VBIL sub-lots, aggregate rows and the Total row excluded');

  var mcdLots = detailResult.lots.filter(function (l) { return l.symbol === 'MCD'; });
  Assert.assertEqual(mcdLots.length, 4, 'parseEtradeGainLoss: all four MCD "Sell" sub-rows kept, its aggregate row dropped');

  var firstMcd = mcdLots[0];
  Assert.assertEqual(firstMcd.brokerage, 'morganstanley-etrade', 'parseEtradeGainLoss: brokerage tag is morganstanley-etrade');
  Assert.assertEqual(firstMcd.dateAcquired, '11/25/2009', 'parseEtradeGainLoss: per-lot dateAcquired comes from the "Sell" sub-row, not "--"');
  Assert.assertEqual(firstMcd.dateSold, '07/02/2026', 'parseEtradeGainLoss: per-lot dateSold comes from the "Sell" sub-row');
  Assert.assertClose(firstMcd.costBasis, 942.49, 'parseEtradeGainLoss: costBasis is the sub-row\'s Total Cost $, not the per-share figure');
  Assert.assertClose(firstMcd.proceeds, 4014.51000627, 'parseEtradeGainLoss: proceeds parsed from Proceeds $');
  Assert.assertEqual(firstMcd.term, 'LT', 'parseEtradeGainLoss: "Long" term maps to LT');
  Assert.assertClose(firstMcd.shares, 14.478, 'parseEtradeGainLoss: shares parsed from Quantity');

  var pwzLots = detailResult.lots.filter(function (l) { return l.symbol === 'PWZ'; });
  Assert.assertEqual(pwzLots.length, 2, 'parseEtradeGainLoss: both PWZ "Sell" sub-rows kept');
  Assert.assertEqual(pwzLots[0].term, 'ST', 'parseEtradeGainLoss: "Short" term maps to ST');

  // --- summary variant: no "Sell" sub-rows, so the aggregate row itself becomes the one lot ---

  var summaryResult = AdapterEtradeGainLoss.parseEtradeGainLoss(SUMMARY_CSV);

  Assert.assertEqual(summaryResult.lots.length, 2, 'parseEtradeGainLoss: AAPL + VXUS aggregate rows kept as single lots, Total row excluded');

  var aaplLot = summaryResult.lots.filter(function (l) { return l.symbol === 'AAPL'; })[0];
  Assert.assertEqual(aaplLot.dateAcquired, null, 'parseEtradeGainLoss: an aggregate-only row has no single acquisition date — "--" becomes null, not a fabricated date');
  Assert.assertEqual(aaplLot.dateSold, null, 'parseEtradeGainLoss: same for dateSold');
  Assert.assertClose(aaplLot.costBasis, 10.39, 'parseEtradeGainLoss: aggregate row\'s Total Cost $ used directly as this one lot\'s cost basis');
  Assert.assertClose(aaplLot.proceeds, 209.929999912, 'parseEtradeGainLoss: aggregate row\'s Proceeds $ used directly');
  Assert.assertEqual(aaplLot.term, 'LT', 'parseEtradeGainLoss: aggregate row\'s own Term column still applies');

  // --- no "Lot Selection" column anywhere: not this format ---

  var noHeaderResult = AdapterEtradeGainLoss.parseEtradeGainLoss('Some,Random,Csv\n1,2,3\n');
  Assert.assertEqual(noHeaderResult.lots.length, 0, 'parseEtradeGainLoss: a file with no "Lot Selection" column anywhere produces no lots');
  Assert.assertEqual(noHeaderResult.warnings.length, 1, 'parseEtradeGainLoss: a file with no "Lot Selection" column anywhere is flagged, not silently skipped');

  // --- formats registry (see adapter-fidelity.js's FORMATS comment) ---

  Assert.assertEqual(AdapterEtradeGainLoss.formats.length, 1, 'AdapterEtradeGainLoss.formats: registers the one format');
  Assert.assertEqual(AdapterEtradeGainLoss.formats[0].detect({ 'Lot Selection': true, 'Deferred Loss $': true }), true, 'etrade-gainloss format detects its two-cell signature');
  Assert.assertEqual(AdapterEtradeGainLoss.formats[0].detect({ 'Lot Selection': true }), false, 'etrade-gainloss format needs both signature cells, not just one');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
