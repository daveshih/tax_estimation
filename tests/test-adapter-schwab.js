// Tests for adapter-schwab.js, modeled on real sample rows from the user's
// Schwab exports (figures replaced with placeholders).

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var AdapterSchwab = (typeof module !== 'undefined' && module.exports) ? require('../adapters/adapter-schwab.js') : global.AdapterSchwab;

  // --- parseSchwabGainLoss ---

  var gainLossCsv =
    '"Realized Gain/Loss - Lot Details for ...000 as of Wed Dec 02  02:44:01 EDT 2026 from 01/01/2026 to 12/02/2026","","","","","","","","","","","","","","","","","","","","","","","",""\n' +
    '"Symbol","Name","Closed Date","Opened Date","Quantity","Proceeds Per Share","Cost Per Share","Proceeds","Cost Basis (CB)","Gain/Loss ($)","Gain/Loss (%)","Long Term Gain/Loss","Short Term Gain/Loss","Term","Unadjusted Cost Basis","Wash Sale?","Disallowed Loss","Transaction Closed Date","Transaction Cost Basis","Total Transaction Gain/Loss ($)","Total Transaction Gain/Loss (%)","LT Transaction Gain/Loss ($)","LT Transaction Gain/Loss (%)","ST Transaction Gain/Loss ($)","ST Transaction Gain/Loss (%)"\n' +
    '"DASH","DOORDASH INC CLASS A","11/18/2026","02/20/2024","27","$178.54","$122.67","$4,820.50","$3,312.10","$1,508.40","45.54%","$1,508.40","","Long Term","$3,312.10","No","","11/18/2026","","","","","","",""\n' +
    '"VTEC","VANGUARD CALIFORNIA TAX-EXEMPT BOND ETF","10/14/2026","09/10/2026","2,500.00","$119.34","$121.37","$298,350.00","$303,425.00","-$5,075.00","-1.67%","","-$5,075.00","Short Term","$303,425.00","No","","10/14/2026","","","","","","",""\n' +
    '"WASH","SOME WASH SALE STOCK","06/01/2026","01/01/2026","10","$90.00","$100.00","$900.00","$1,000.00","-$100.00","-10.00%","","-$100.00","Short Term","$1,000.00","Yes","$40.00","06/01/2026","","","","","","",""\n' +
    '"Total","","","","","","","$304,070.50","$307,737.10","-$3,666.60","-1.21%","$1,508.40","","-$5,175.00","","","","","","","","","","",""\n' +
    '\n';

  var gainLossResult = AdapterSchwab.parseSchwabGainLoss(gainLossCsv);
  Assert.assertEqual(gainLossResult.lots.length, 3, 'parseSchwabGainLoss: title row skipped, three real lots parsed, trailing "Total" grand-total row excluded');
  Assert.assertEqual(gainLossResult.lots.some(function (l) { return l.symbol === 'Total'; }), false, 'parseSchwabGainLoss: no lot is ever the grand-total row itself');

  var dashLot = gainLossResult.lots[0];
  Assert.assertEqual(dashLot.term, 'LT', 'parseSchwabGainLoss: explicit "Long Term" Term column read directly');
  Assert.assertClose(dashLot.proceeds, 4820.50, 'parseSchwabGainLoss: proceeds parsed');
  Assert.assertClose(dashLot.costBasis, 3312.10, 'parseSchwabGainLoss: cost basis parsed');
  Assert.assertEqual(dashLot.washSaleDisallowed, 0, 'parseSchwabGainLoss: "No" wash sale -> zero disallowed');
  Assert.assertClose(dashLot.shares, 27, 'parseSchwabGainLoss: shares parsed from the Quantity column');

  var vtecLot = gainLossResult.lots[1];
  Assert.assertEqual(vtecLot.term, 'ST', 'parseSchwabGainLoss: explicit "Short Term" Term column read directly');
  Assert.assertClose(vtecLot.shares, 2500, 'parseSchwabGainLoss: a comma-formatted Quantity ("2,500.00") still parses');

  var washLot = gainLossResult.lots[2];
  Assert.assertEqual(washLot.washSaleDisallowed, 40, 'parseSchwabGainLoss: "Yes" wash sale carries the Disallowed Loss amount');

  // --- parseSchwabGainLoss: the real no-Term-column variant (2026-12-09) ---
  //
  // Modeled on a real sample: no "Term" or "Opened Date" column at all,
  // term split across "Long Term (LT) Gain/Loss ($)"/"Short Term (ST)
  // Gain/Loss ($)" instead -- the bug this was built to catch is PWZ (a
  // real short-term lot) silently coming back 'LT' because the old code
  // only ever checked a "Term" column that doesn't exist in this export.

  var noTermColumnCsv =
    '"Realized Gain/Loss for ...169 for 01/01/2026 to 12/09/2026 as of Wed Dec 09  18:12:13 EDT 2026","","","","","","","","","","","","","","","","","","","","","","",""\n' +
    '"Symbol","Name","Closed Date","Quantity","Closing Price","Cost Basis Method","Proceeds","Cost Basis (CB)","Total Gain/Loss ($)","Total Gain/Loss (%)","Long Term (LT) Gain/Loss ($)","Long Term (LT) Gain/Loss (%)","Short Term (ST) Gain/Loss ($)","Short Term (ST) Gain/Loss (%)","Wash Sale?","Disallowed Loss","Transaction Closed Date","Transaction Cost Basis","Total Transaction Gain/Loss ($)","Total Transaction Gain/Loss (%)","LT Transaction Gain/Loss ($)","LT Transaction Gain/Loss (%)","ST Transaction Gain/Loss ($)","ST Transaction Gain/Loss (%)"\n' +
    '"PWZ","INVESCO CALIFORNIA AMT-FREE MUNI BD ETF","09/10/2026","15,616","$23.08","FIFO","$360,414.62","$378,133.66","-$17,719.04","-4.69%","--","--","-$17,719.04","-4.69%","No","","09/10/2026","","","","","","",""\n' +
    '"DASH","DOORDASH INC CLASS A","11/18/2026","32","$168.56","Specific Lots","$5,393.81","$3,757.76","$1,636.05","43.54%","$1,636.05","43.54%","--","--","No","","11/18/2026","","","","","","",""\n' +
    '"Total","","","","","","$5,754,196.43","$5,886,296.39","-$40,167.41","-2.3790123865459374%","$3,098.74","44.66047122984417%","-$43,266.15","-2.573116906877036%","","","","","","","","","",""\n';

  var noTermColumnResult = AdapterSchwab.parseSchwabGainLoss(noTermColumnCsv);
  Assert.assertEqual(noTermColumnResult.lots.length, 2, 'parseSchwabGainLoss: no-Term-column variant still parses its two real lots and excludes the Total row');

  var pwzLot = noTermColumnResult.lots[0];
  Assert.assertEqual(pwzLot.term, 'ST', 'parseSchwabGainLoss: no Term column -- inferred ST from the populated Short Term (ST) Gain/Loss ($) column, not silently defaulted to LT');
  Assert.assertEqual(pwzLot.dateAcquired, null, 'parseSchwabGainLoss: no Opened Date column at all -- null, not a fabricated date');

  var dashLotNoTerm = noTermColumnResult.lots[1];
  Assert.assertEqual(dashLotNoTerm.term, 'LT', 'parseSchwabGainLoss: no Term column -- inferred LT from the populated Long Term (LT) Gain/Loss ($) column');

  // A blank or '--' Cost Basis (CB) cell means Schwab didn't report it --
  // left as `null`, not defaulted to 0, same reasoning as adapter-fidelity.js.
  var noBasisCsv =
    '"Realized Gain/Loss - Lot Details for ...000 as of Wed Dec 02  02:44:01 EDT 2026 from 01/01/2026 to 12/02/2026","","","","","","","","","","","","","","","","","","","","","","","",""\n' +
    '"Symbol","Name","Closed Date","Opened Date","Quantity","Proceeds Per Share","Cost Per Share","Proceeds","Cost Basis (CB)","Gain/Loss ($)","Gain/Loss (%)","Long Term Gain/Loss","Short Term Gain/Loss","Term","Unadjusted Cost Basis","Wash Sale?","Disallowed Loss","Transaction Closed Date","Transaction Cost Basis","Total Transaction Gain/Loss ($)","Total Transaction Gain/Loss (%)","LT Transaction Gain/Loss ($)","LT Transaction Gain/Loss (%)","ST Transaction Gain/Loss ($)","ST Transaction Gain/Loss (%)"\n' +
    '"GME","GAMESTOP CORP","11/18/2026","02/20/2024","10","$200.00","","$2,000.00","","$2,000.00","","$2,000.00","","Long Term","","No","","11/18/2026","","","","","","",""\n' +
    '"AMC","AMC ENTERTAINMENT","11/18/2026","02/20/2024","10","$50.00","","$500.00","--","$500.00","","$500.00","","Long Term","","No","","11/18/2026","","","","","","",""\n';
  var noBasisResult = AdapterSchwab.parseSchwabGainLoss(noBasisCsv);
  Assert.assertEqual(noBasisResult.lots[0].costBasis, null, 'parseSchwabGainLoss: blank Cost Basis (CB) parses as null, not 0');
  Assert.assertEqual(noBasisResult.lots[1].costBasis, null, 'parseSchwabGainLoss: a bare "--" Cost Basis (CB) also parses as null');

  // --- parseSchwabTransactions ---

  var transactionsCsv =
    '"Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"\n' +
    '"11/16/2026","Qualified Dividend","AAPL","APPLE INC","","","","$94.32"\n' +
    '"11/27/2026","Cash Dividend","CAMUNI","SAMPLE CALIFORNIA MUNICIPAL BOND FUND","","","","$1356.20"\n' +
    '"11/13/2026","Buy","912797VJ3","US TREASURY BILL26U S T BILL DUE 12/31/26","15,000","$99.3876","","-$14908.14"\n' +
    '"11/10/2026","Journaled Shares","912797VJ3","US TREASURY BILL26U S T BILL DUE 12/31/26","10,000","$99.3215","",""\n' +
    '"10/01/2026","Full Redemption","912797SA6","US TREASURY BILXXX**MATURED**","-25,000","","",""\n' +
    '"10/01/2026","Full Redemption Adj","912797SA6","US TREASURY BILXXX**MATURED**","","","","$25000.00"\n' +
    '"11/06/2026","MoneyLink Transfer","","Tfr SAMPLE BANK NAME, JOHN SAMPLE","","","","-$615.20"\n' +
    '"11/06/2026","Buy","VTI","VANGUARD MORNINGSTAR TOTAL STOCK MARKET ETF","7","$298.40","","-$2088.80"\n' +
    '"11/18/2026","Sell","DASH","DOORDASH INC CLASS CLASS A","45","$152.30","$0.15","$6853.35"\n' +
    '"11/01/2026","Some New Thing","QQQ","INVESCO QQQ TR","","","","$7.50"\n';

  var txResult = AdapterSchwab.parseSchwabTransactions(transactionsCsv);

  Assert.assertEqual(txResult.incomeEvents.length, 3, 'parseSchwabTransactions: 2 dividends + 1 unrecognized ("Some New Thing") counted as income events');

  var qualified = txResult.incomeEvents[0];
  Assert.assertEqual(qualified.category, 'qualified_dividend', 'parseSchwabTransactions: "Qualified Dividend" trusted at face value');
  Assert.assertClose(qualified.amount, 94.32, 'parseSchwabTransactions: qualified dividend amount parsed');

  var cashDiv = txResult.incomeEvents[1];
  Assert.assertEqual(cashDiv.category, 'ordinary_dividend', 'parseSchwabTransactions: "Cash Dividend" routes through the Symbol Map (ordinary_dividend category)');
  Assert.assertEqual(cashDiv.symbol, 'CAMUNI', 'parseSchwabTransactions: symbol captured for Symbol Map lookup');

  var unrecognized = txResult.incomeEvents[2];
  Assert.assertEqual(unrecognized.category, 'unrecognized', 'parseSchwabTransactions: an action matching nothing is unrecognized');
  Assert.assertEqual(txResult.warnings.length, 1, 'parseSchwabTransactions: exactly one warning for the unrecognized action');

  Assert.assertEqual(txResult.treasuryBuys.length, 2, 'parseSchwabTransactions: Buy + Journaled Shares for the Treasury CUSIP both captured');
  var cashBuy = txResult.treasuryBuys[0];
  Assert.assertClose(cashBuy.costBasis, 14908.14, 'parseSchwabTransactions: cash Buy cost basis comes straight from Amount');
  var journaledBuy = txResult.treasuryBuys[1];
  Assert.assertClose(journaledBuy.costBasis, 10000 * 99.3215 / 100, 'parseSchwabTransactions: journaled-in cost basis computed from quantity x price / 100');

  Assert.assertEqual(txResult.treasuryRedemptions.length, 1, 'parseSchwabTransactions: "Full Redemption" captured, "Full Redemption Adj" treated as redundant/ignored');
  Assert.assertClose(txResult.treasuryRedemptions[0].faceValue, 25000, 'parseSchwabTransactions: redemption face value taken from quantity');

  // Non-Treasury Buy/Sell/MoneyLink Transfer should all be silently ignored
  // (not counted as income events, not warned about).
  var ignoredCount = txResult.incomeEvents.length + txResult.treasuryBuys.length + txResult.treasuryRedemptions.length;
  Assert.assertEqual(ignoredCount, 3 + 2 + 1, 'parseSchwabTransactions: non-income rows (Buy VTI, Sell DASH, MoneyLink Transfer) produce no events at all');

  // --- formats registry (see adapter-fidelity.js's FORMATS comment) ---

  Assert.assertEqual(AdapterSchwab.formats.length, 2, 'AdapterSchwab.formats: registers both Schwab formats');
  var schwabGainLossFormat = AdapterSchwab.formats.filter(function (f) { return f.key === 'schwab-gainloss'; })[0];
  var schwabTransactionsFormat = AdapterSchwab.formats.filter(function (f) { return f.key === 'schwab-transactions'; })[0];
  Assert.assertEqual(schwabGainLossFormat.detect({ 'Cost Basis (CB)': true }), true, 'schwab-gainloss format detects its signature cell');
  Assert.assertEqual(schwabTransactionsFormat.detect({ 'Fees & Comm': true }), true, 'schwab-transactions format detects its signature cell');
  Assert.assertEqual(schwabTransactionsFormat.detect({ 'Cost Basis (CB)': true }), false, 'schwab-transactions format does not detect the gain/loss signature');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
