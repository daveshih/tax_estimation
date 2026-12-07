// Tests for transactions.js.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var Transactions = (typeof module !== 'undefined' && module.exports) ? require('../transactions.js') : global.Transactions;

  // --- aggregateSaleLots ---

  var lots = Transactions.aggregateSaleLots([
    { proceeds: 5000, costBasis: 3000, term: 'LT' }, // +2000 LT
    { proceeds: 1000, costBasis: 1500, term: 'ST' }, // -500 ST
    { proceeds: 2000, costBasis: 4000, term: 'LT' }  // -2000 LT
  ]);
  Assert.assertClose(lots.shortTermCapitalGainLoss, -500, 'aggregateSaleLots: ST lots sum');
  Assert.assertClose(lots.longTermCapitalGainLoss, 0, 'aggregateSaleLots: LT lots sum (2000 - 2000)');

  var washSaleLots = Transactions.aggregateSaleLots([
    { proceeds: 1000, costBasis: 1500, term: 'ST', washSaleDisallowed: 200 } // -500 loss, 200 disallowed -> -300 recognized
  ]);
  Assert.assertClose(washSaleLots.shortTermCapitalGainLoss, -300, 'aggregateSaleLots: wash-sale disallowed loss reduces the recognized loss');

  var washSaleOnGain = Transactions.aggregateSaleLots([
    { proceeds: 2000, costBasis: 1000, term: 'ST', washSaleDisallowed: 200 } // a gain; disallowed loss shouldn't apply
  ]);
  Assert.assertClose(washSaleOnGain.shortTermCapitalGainLoss, 1000, 'aggregateSaleLots: washSaleDisallowed has no effect on an actual gain');

  // --- recognizedLotGain ---
  // Pulled out of aggregateSaleLots so the monthly capital-gains chart
  // (ui.js) can use the exact same per-lot number — verified here
  // against the same wash-sale cases above, one lot at a time.
  Assert.assertClose(Transactions.recognizedLotGain({ proceeds: 1000, costBasis: 1500, washSaleDisallowed: 200 }), -300, 'recognizedLotGain: matches aggregateSaleLots\' wash-sale-on-a-loss case');
  Assert.assertClose(Transactions.recognizedLotGain({ proceeds: 2000, costBasis: 1000, washSaleDisallowed: 200 }), 1000, 'recognizedLotGain: matches aggregateSaleLots\' wash-sale-on-a-gain case');

  // A `null` costBasis means "not reported" (see adapter-fidelity.js/
  // adapter-schwab.js) -- counted as a $0 basis here (full proceeds as
  // the gain), same as a real $0 cost basis would be, so these lots
  // still land in the real totals instead of silently being left out.
  Assert.assertClose(Transactions.recognizedLotGain({ proceeds: 2500, costBasis: null }), 2500, 'recognizedLotGain: null cost basis treated as $0');
  var missingBasisLots = Transactions.aggregateSaleLots([
    { proceeds: 2500, costBasis: null, term: 'ST' },
    { proceeds: 1000, costBasis: 1500, term: 'ST' } // -500 ST
  ]);
  Assert.assertClose(missingBasisLots.shortTermCapitalGainLoss, 2000, 'aggregateSaleLots: a lot with no reported cost basis still counts, at $0 basis');

  // --- parseDateFlexible / computeHoldingTerm ---

  Assert.assertEqual(Transactions.parseDateFlexible('02/10/2026').getTime(), new Date(2026, 1, 10).getTime(), 'parseDateFlexible: MM/DD/YYYY');
  Assert.assertEqual(Transactions.parseDateFlexible('2026-02-10').getTime(), new Date(2026, 1, 10).getTime(), 'parseDateFlexible: YYYY-MM-DD');
  Assert.assertEqual(Transactions.parseDateFlexible('not a date'), null, 'parseDateFlexible: unparseable returns null');
  Assert.assertEqual(Transactions.parseDateFlexible(''), null, 'parseDateFlexible: empty returns null');

  Assert.assertEqual(Transactions.computeHoldingTerm('02/10/2025', '02/10/2026'), 'ST', 'computeHoldingTerm: exactly one year is still short-term');
  Assert.assertEqual(Transactions.computeHoldingTerm('02/10/2025', '02/11/2026'), 'LT', 'computeHoldingTerm: one year and a day is long-term');
  Assert.assertEqual(Transactions.computeHoldingTerm('02/10/2025', '02/09/2026'), 'ST', 'computeHoldingTerm: just under one year is short-term');
  Assert.assertEqual(Transactions.computeHoldingTerm('', '02/10/2026'), null, 'computeHoldingTerm: missing acquired date returns null (caller picks the fallback)');
  Assert.assertEqual(Transactions.computeHoldingTerm('02/10/2025', ''), null, 'computeHoldingTerm: missing sold date returns null');

  // --- splitIncomeEventBySymbolMap ---
  // The per-event function applySymbolMap sums and the (planned) per-
  // transaction detail view will call directly, so it's tested on its own.

  var pabEntry = { pabPct: 0.2, outOfStateMuniPct: 0.1 };
  var pabSplit = Transactions.splitIncomeEventBySymbolMap(
    { symbol: 'MUNI', amount: 1000, category: 'ordinary_dividend' },
    { MUNI: pabEntry }
  );
  Assert.assertClose(pabSplit.caTaxableOutOfStateMuniAndPAB, 300, 'splitIncomeEventBySymbolMap: out-of-state muni + PAB pct both land in the CA-taxable bucket');
  Assert.assertClose(pabSplit.pabAmtPreferenceIncome, 200, 'splitIncomeEventBySymbolMap: PAB pct alone drives the AMT-preference bucket');
  Assert.assertClose(pabSplit.nonQualifiedDividends, 700, 'splitIncomeEventBySymbolMap: remainder after all pcts defaults to non-qualified ordinary');

  Assert.assertEqual(
    Transactions.splitIncomeEventBySymbolMap({ symbol: 'X', amount: 100, category: 'ignore' }, {}),
    null,
    'splitIncomeEventBySymbolMap: "ignore" category returns null — nothing to show in a detail view'
  );
  Assert.assertEqual(
    Transactions.splitIncomeEventBySymbolMap({ symbol: 'Y', amount: 100, category: 'unrecognized' }, {}),
    null,
    'splitIncomeEventBySymbolMap: "unrecognized" category returns null'
  );

  var capGainSplit = Transactions.splitIncomeEventBySymbolMap({ symbol: 'FXAIX', amount: 50, category: 'capital_gain_distribution' }, {});
  Assert.assertClose(capGainSplit.capitalGainDistributions, 50, 'splitIncomeEventBySymbolMap: capital_gain_distribution bypasses the Symbol Map entirely, same as qualified_dividend');

  // --- applySymbolMap ---

  var mappedEvents = [
    { symbol: 'CAMUNI', amount: 1000, category: 'ordinary_dividend' }, // CA muni fund: 100% CA-exempt
    { symbol: 'TLT', amount: 500, category: 'ordinary_dividend' },  // Treasury fund: 100% US gov't obligation
    { symbol: 'AAPL', amount: 79.11, category: 'qualified_dividend' }, // bypasses the map
    { symbol: 'UNKNOWN', amount: 300, category: 'ordinary_dividend' }  // not in the map
  ];
  var symbolMap = {
    CAMUNI: { caExemptMuniPct: 1.0 },
    TLT: { usGovtObligationPct: 1.0 }
  };

  var mapped = Transactions.applySymbolMap(mappedEvents, symbolMap);
  Assert.assertClose(mapped.totals.qualifiedDividends, 79.11, 'applySymbolMap: qualified_dividend events bypass the map entirely');
  Assert.assertClose(mapped.totals.caExemptMuniAndTreasuryIncome, 1000 + 500, 'applySymbolMap: CA-exempt muni + Treasury both land in the informational CA-exempt bucket');
  Assert.assertClose(mapped.totals.taxableInterest, 500, 'applySymbolMap: Treasury fund distribution is federally taxable interest');
  Assert.assertClose(mapped.totals.nonQualifiedDividends, 300, 'applySymbolMap: unmapped symbol defaults to 100% non-qualified ordinary');
  Assert.assertEqual(mapped.needsMapping.length, 1, 'applySymbolMap: exactly one symbol needs mapping');
  Assert.assertEqual(mapped.needsMapping[0].symbol, 'UNKNOWN', 'applySymbolMap: needsMapping names the unmapped symbol');
  Assert.assertClose(mapped.needsMapping[0].ytdAmount, 300, 'applySymbolMap: needsMapping totals that symbol\'s YTD amount');

  var ignoredAndUnrecognized = Transactions.applySymbolMap([
    { symbol: 'X', amount: 100, category: 'ignore' },
    { symbol: 'Y', amount: 100, category: 'unrecognized' }
  ], {});
  Assert.assertClose(ignoredAndUnrecognized.totals.nonQualifiedDividends, 0, 'applySymbolMap: ignore/unrecognized events contribute nothing');
  Assert.assertEqual(ignoredAndUnrecognized.needsMapping.length, 0, 'applySymbolMap: ignore/unrecognized events never appear in needsMapping');

  // --- matchTreasuryRedemptions ---

  var fullMatch = Transactions.matchTreasuryRedemptions(
    [{ cusip: 'ABC123', date: '07/02/2026', quantity: 30000, faceValue: 30000 }],
    [{ cusip: 'ABC123', quantity: 30000, costBasis: 29500 }]
  );
  Assert.assertClose(fullMatch.resolvedInterest, 500, 'matchTreasuryRedemptions: face value minus matched cost basis');
  Assert.assertEqual(fullMatch.unresolved.length, 0, 'matchTreasuryRedemptions: fully matched redemption has no unresolved entries');
  Assert.assertEqual(fullMatch.resolved.length, 1, 'matchTreasuryRedemptions: fully matched redemption appears in the resolved detail list');
  Assert.assertClose(fullMatch.resolved[0].interest, 500, 'matchTreasuryRedemptions: resolved detail entry carries the same interest figure as the summed total');
  Assert.assertClose(fullMatch.resolved[0].matchedCostBasis, 29500, 'matchTreasuryRedemptions: resolved detail entry carries the matched cost basis for a detail view to show');

  var partialAcrossTwoBuys = Transactions.matchTreasuryRedemptions(
    [{ cusip: 'ABC123', date: '07/02/2026', quantity: 30000, faceValue: 30000 }],
    [
      { cusip: 'ABC123', quantity: 18000, costBasis: 17909.66 },
      { cusip: 'ABC123', quantity: 12000, costBasis: 11931.91 }
    ]
  );
  Assert.assertClose(partialAcrossTwoBuys.resolvedInterest, 30000 - 17909.66 - 11931.91, 'matchTreasuryRedemptions: matches across multiple buy/transfer-in records');

  var noMatch = Transactions.matchTreasuryRedemptions(
    [{ cusip: 'ZZZ999', date: '10/01/2026', quantity: 30000, faceValue: 30000 }],
    []
  );
  Assert.assertEqual(noMatch.unresolved.length, 1, 'matchTreasuryRedemptions: no buy record at all -> flagged unresolved');
  Assert.assertClose(noMatch.resolvedInterest, 0, 'matchTreasuryRedemptions: no interest computed for an unresolved redemption');

  // --- detectDuplicateSaleLotGroups ---

  var sameLotTwoFiles = [
    { symbol: 'AAPL', dateAcquired: '01/15/2024', dateSold: '06/01/2026', proceeds: 2000, costBasis: 1500, sourceFileKey: 'fileA' },
    { symbol: 'AAPL', dateAcquired: '01/15/2024', dateSold: '06/01/2026', proceeds: 2000, costBasis: 1500, sourceFileKey: 'fileB' },
    { symbol: 'MSFT', dateAcquired: '02/01/2024', dateSold: '06/15/2026', proceeds: 900, costBasis: 1000, sourceFileKey: 'fileA' }
  ];
  var crossFileGroups = Transactions.detectDuplicateSaleLotGroups(sameLotTwoFiles);
  Assert.assertEqual(crossFileGroups.length, 1, 'detectDuplicateSaleLotGroups: only the signature spanning two different files is flagged');
  Assert.assertEqual(crossFileGroups[0].lots.length, 2, 'detectDuplicateSaleLotGroups: the flagged group carries both matching lots');

  var sameLotOneFile = [
    { symbol: 'AAPL', dateAcquired: '01/15/2024', dateSold: '06/01/2026', proceeds: 2000, costBasis: 1500, sourceFileKey: 'fileA' },
    { symbol: 'AAPL', dateAcquired: '01/15/2024', dateSold: '06/01/2026', proceeds: 2000, costBasis: 1500, sourceFileKey: 'fileA' }
  ];
  Assert.assertEqual(
    Transactions.detectDuplicateSaleLotGroups(sameLotOneFile).length, 0,
    'detectDuplicateSaleLotGroups: matching lots from the SAME file are never flagged (e.g. one trade split across tax lots)'
  );

  var slightlyDifferentLots = [
    { symbol: 'AAPL', dateAcquired: '01/15/2024', dateSold: '06/01/2026', proceeds: 2000, costBasis: 1500, sourceFileKey: 'fileA' },
    { symbol: 'AAPL', dateAcquired: '01/15/2024', dateSold: '06/01/2026', proceeds: 2000.01, costBasis: 1500, sourceFileKey: 'fileB' }
  ];
  Assert.assertEqual(
    Transactions.detectDuplicateSaleLotGroups(slightlyDifferentLots).length, 0,
    'detectDuplicateSaleLotGroups: proceeds off by even a cent is not treated as a duplicate'
  );

  // --- aggregateTransactions: end-to-end ---

  var result = Transactions.aggregateTransactions({
    saleLots: [{ proceeds: 4551.03, costBasis: 3132.27, term: 'LT' }],
    incomeEvents: [
      { symbol: 'CAMUNI', amount: 1000, category: 'ordinary_dividend' },
      { symbol: 'AAPL', amount: 79.11, category: 'qualified_dividend' }
    ],
    symbolMap: { CAMUNI: { caExemptMuniPct: 1.0 } },
    treasuryBuys: [],
    treasuryRedemptions: [{ cusip: 'ZZZ999', date: '10/01/2026', quantity: 30000, faceValue: 30000 }],
    warnings: ['Schwab: unrecognized activity "Something Weird" — not included in any income total.']
  });

  Assert.assertClose(result.longTermCapitalGainLoss, 4551.03 - 3132.27, 'aggregateTransactions: passes through sale-lot netting');
  Assert.assertClose(result.qualifiedDividends, 79.11, 'aggregateTransactions: passes through qualified dividends');
  Assert.assertClose(result.caExemptMuniAndTreasuryIncome, 1000, 'aggregateTransactions: passes through CA-exempt income');
  Assert.assertEqual(result.warnings.length, 2, 'aggregateTransactions: combines adapter warnings with its own (unresolved Treasury redemption)');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
