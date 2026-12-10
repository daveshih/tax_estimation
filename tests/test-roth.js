// Regression tests for roth.js — specifically targeting the known bug
// history called out in the handoff spec: the old model's "with
// conversion" and "without conversion" scenarios drifted apart because
// they were computed by different code paths (LTCG stacked differently;
// CA path missing the MHST). Here both scenarios run through the exact
// same engine functions, so at $0 conversion the two must be identical.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var RothConversion = (typeof module !== 'undefined' && module.exports) ? require('../roth.js') : global.RothConversion;

  var federalInputZero = {
    filingStatus: 'single',
    wages: 80000,
    rothConversionAmount: 0,
    qualifiedDividends: 58077,
    nonQualifiedDividends: 14729,
    taxableInterest: 0,
    netRentalIncome: 15856,
    otherOrdinaryIncome: 0,
    capitalGainDistributions: 0,
    shortTermCapitalGainLoss: 0,
    longTermCapitalGainLoss: 55000,
    stLossCarryover: 0,
    ltLossCarryover: 50000,
    itemizedDeductionInputs: { mortgageInterest: 45000, propertyTax: 12000, salesTaxDeduction: 2900 }
  };

  var caInputZero = {
    filingStatus: 'single',
    wages: 80000,
    rothConversionAmount: 0,
    qualifiedDividends: 58077,
    nonQualifiedDividends: 14729,
    taxableInterest: 0,
    caTaxableOutOfStateMuniAndPAB: 13900,
    netRentalIncome: 15856,
    otherOrdinaryIncome: 0,
    capitalGainDistributions: 0,
    shortTermCapitalGainLoss: 0,
    longTermCapitalGainLoss: 55000,
    stLossCarryover: 0,
    ltLossCarryover: 50000,
    itemizedDeductionInputs: { mortgageInterest: 45000, propertyTax: 12000 },
    dependents: 0
  };

  // At $0 conversion, "with" and "without" must be identical — this is
  // the core regression test for the bug.
  var zeroComparison = RothConversion.computeConversionComparison(federalInputZero, caInputZero);
  Assert.assertClose(zeroComparison.federal.cost, 0, 'Roth @ $0 conversion: federal cost is zero');
  Assert.assertClose(zeroComparison.ca.cost, 0, 'Roth @ $0 conversion: CA cost is zero');
  Assert.assertClose(zeroComparison.combinedCost, 0, 'Roth @ $0 conversion: combined cost is zero');
  Assert.assertClose(
    zeroComparison.federal.withConversion.totalTax, zeroComparison.federal.withoutConversion.totalTax,
    'Roth @ $0 conversion: federal totalTax identical with vs. without'
  );
  Assert.assertClose(
    zeroComparison.ca.withConversion.totalTax, zeroComparison.ca.withoutConversion.totalTax,
    'Roth @ $0 conversion: CA totalTax identical with vs. without'
  );

  // With an actual conversion amount, cost should be strictly positive and
  // the combined effective rate should be a plausible marginal-ish rate
  // (not zero, not absurdly over 100%).
  var federalInputWithConversion = Object.assign({}, federalInputZero, { rothConversionAmount: 41000 });
  var caInputWithConversion = Object.assign({}, caInputZero, { rothConversionAmount: 41000 });
  var withComparison = RothConversion.computeConversionComparison(federalInputWithConversion, caInputWithConversion);

  Assert.assertEqual(withComparison.federal.cost > 0, true, 'Roth @ $41,000 conversion: federal cost is positive');
  Assert.assertEqual(withComparison.ca.cost > 0, true, 'Roth @ $41,000 conversion: CA cost is positive');
  Assert.assertEqual(
    withComparison.combinedEffectiveRate > 0 && withComparison.combinedEffectiveRate < 0.5,
    true,
    'Roth @ $41,000 conversion: combined effective rate is a plausible fraction'
  );

  // --- computeConversionHeadroom: sanity checks ---

  var headroom = RothConversion.computeConversionHeadroom(federalInputZero);
  Assert.assertEqual(headroom.roomToNextOrdinaryBracket >= 0, true, 'Headroom: room to next ordinary bracket is non-negative');
  Assert.assertEqual(headroom.roomToLtcgNextTier >= 0, true, 'Headroom: room to LTCG 15% tier is non-negative');
  Assert.assertEqual(headroom.roomToNiitThreshold >= 0, true, 'Headroom: room to NIIT threshold is non-negative');
  Assert.assertEqual(headroom.deductionBuffer >= 0, true, 'Headroom: deduction buffer is non-negative');

  // A scenario with income well below the standard deduction should show
  // a nonzero deduction buffer (unused deduction absorbs conversion first).
  var lowIncomeInput = {
    filingStatus: 'single',
    wages: 5000,
    rothConversionAmount: 0,
    qualifiedDividends: 0,
    nonQualifiedDividends: 0,
    taxableInterest: 0,
    netRentalIncome: 0,
    otherOrdinaryIncome: 0,
    capitalGainDistributions: 0,
    shortTermCapitalGainLoss: 0,
    longTermCapitalGainLoss: 0,
    stLossCarryover: 0,
    ltLossCarryover: 0
  };
  var lowIncomeHeadroom = RothConversion.computeConversionHeadroom(lowIncomeInput);
  // Standard deduction $16,100 - wages $5,000 = $11,100 of unused deduction.
  Assert.assertClose(lowIncomeHeadroom.deductionBuffer, 11100, 'Headroom: unused standard deduction shows up as buffer');

  // --- computeConversionRoomInCurrentBrackets: sanity checks ---

  // At $0 conversion, room in the current federal bracket should equal
  // the $0-conversion headroom's room to the next bracket -- there's
  // nothing yet converted to have used any of it up.
  var roomAtZero = RothConversion.computeConversionRoomInCurrentBrackets(federalInputZero, caInputZero);
  Assert.assertClose(roomAtZero.roomInFederalBracket, headroom.roomToNextOrdinaryBracket, 'Room in current brackets @ $0 conversion: federal matches the $0-conversion headroom');
  Assert.assertEqual(roomAtZero.roomInCaBracket >= 0, true, 'Room in current brackets: CA room is non-negative');
  Assert.assertEqual(roomAtZero.roomInLtcgBracket >= 0, true, 'Room in current brackets: LTCG room is non-negative');

  // A real conversion should use up exactly that much of the federal
  // room that existed beforehand (the conversion itself is ordinary
  // income, so it eats into roomInFederalBracket dollar-for-dollar,
  // unless it also crosses a bracket ceiling along the way -- not the
  // case for this fixture's $41,000).
  var roomAfterConversion = RothConversion.computeConversionRoomInCurrentBrackets(federalInputWithConversion, caInputWithConversion);
  Assert.assertClose(
    roomAtZero.roomInFederalBracket - roomAfterConversion.roomInFederalBracket, 41000,
    'Room in current brackets @ $41,000 conversion: federal room shrank by exactly the conversion amount'
  );
  Assert.assertEqual(roomAfterConversion.roomInFederalBracket >= 0, true, 'Room in current brackets after conversion: federal room is non-negative');
  Assert.assertEqual(roomAfterConversion.roomInCaBracket >= 0, true, 'Room in current brackets after conversion: CA room is non-negative');
  Assert.assertEqual(roomAfterConversion.roomInLtcgBracket >= 0, true, 'Room in current brackets after conversion: LTCG room is non-negative');

  // A conversion large enough to reach the top bracket should report
  // Infinity, not a finite (and wrong) "room."
  var topBracketInput = Object.assign({}, federalInputZero, { rothConversionAmount: 10000000 });
  var topBracketRoom = RothConversion.computeConversionRoomInCurrentBrackets(topBracketInput, caInputZero);
  Assert.assertEqual(topBracketRoom.roomInFederalBracket, Infinity, 'Room in current brackets: Infinity once already in the top federal bracket');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
