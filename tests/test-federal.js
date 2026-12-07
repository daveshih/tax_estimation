// Known-answer tests for federal.js.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var FederalTax = (typeof module !== 'undefined' && module.exports) ? require('../federal.js') : global.FederalTax;
  var TaxConfig = (typeof module !== 'undefined' && module.exports) ? require('../rules/2026.js') : global.TaxConfig;

  var single = TaxConfig.federal.ordinaryBrackets.single;
  var singleLtcg = TaxConfig.federal.ltcgBrackets.single;

  // --- computeBracketTax: basic bracket walking ---

  Assert.assertClose(
    FederalTax.computeBracketTax(0, single), 0,
    'computeBracketTax: zero income owes zero tax'
  );

  Assert.assertClose(
    FederalTax.computeBracketTax(10000, single), 1000,
    'computeBracketTax: fully inside the 10% bracket'
  );

  // Exactly at the first threshold ($12,400): all of it at 10%.
  Assert.assertClose(
    FederalTax.computeBracketTax(12400, single), 1240.00,
    'computeBracketTax: exactly at a bracket boundary'
  );

  // $1 into the 12% bracket.
  Assert.assertClose(
    FederalTax.computeBracketTax(12401, single), 1240.12,
    'computeBracketTax: one dollar past a bracket boundary'
  );

  // --- computeStackedBracketTax: LTCG stacking on top of ordinary income ---

  Assert.assertClose(
    FederalTax.computeStackedBracketTax(0, 10000, singleLtcg), 0,
    'computeStackedBracketTax: stacked amount alone, inside 0% tier'
  );

  // Base income already fills the 0% tier; stacked amount is taxed at 15%.
  Assert.assertClose(
    FederalTax.computeStackedBracketTax(49450, 10000, singleLtcg), 1500,
    'computeStackedBracketTax: stacked amount entirely in 15% tier'
  );

  // Base income partway through the 0% tier; stacked amount straddles the
  // 0%/15% boundary.
  Assert.assertClose(
    FederalTax.computeStackedBracketTax(40000, 10000, singleLtcg),
    (49450 - 40000) * 0 + (10000 - (49450 - 40000)) * 0.15,
    'computeStackedBracketTax: stacked amount straddles a boundary'
  );

  // --- computeNIIT ---

  Assert.assertClose(
    FederalTax.computeNIIT(150000, 50000, 'single'), 0,
    'computeNIIT: below threshold owes no NIIT'
  );

  // AGI $220,000, threshold $200,000 (single) -> $20,000 over. NII is
  // $50,000, so the lesser of the two ($20,000) is taxed at 3.8%.
  Assert.assertClose(
    FederalTax.computeNIIT(220000, 50000, 'single'), 760,
    'computeNIIT: capped at the lesser of excess MAGI or NII'
  );

  // --- netCapitalGainsAndLosses ---

  var bothGains = FederalTax.netCapitalGainsAndLosses(1000, 2000);
  Assert.assertEqual(bothGains.ordinaryRateGain, 1000, 'netCapitalGains: both gains, ST stays ordinary-rate');
  Assert.assertEqual(bothGains.ltcgRateGain, 2000, 'netCapitalGains: both gains, LT stays LTCG-rate');
  Assert.assertEqual(bothGains.ordinaryIncomeOffset, 0, 'netCapitalGains: both gains, no offset');

  var stLossOffsetsLt = FederalTax.netCapitalGainsAndLosses(-1000, 5000);
  Assert.assertEqual(stLossOffsetsLt.ordinaryRateGain, 0, 'netCapitalGains: ST loss absorbed into LT gain (ordinary side zeroed)');
  Assert.assertEqual(stLossOffsetsLt.ltcgRateGain, 4000, 'netCapitalGains: ST loss absorbed into LT gain (net stays LTCG-rate)');

  var ltLossOffsetsSt = FederalTax.netCapitalGainsAndLosses(5000, -1000);
  Assert.assertEqual(ltLossOffsetsSt.ordinaryRateGain, 4000, 'netCapitalGains: LT loss absorbed into ST gain (net stays ordinary-rate)');
  Assert.assertEqual(ltLossOffsetsSt.ltcgRateGain, 0, 'netCapitalGains: LT loss absorbed into ST gain (LTCG side zeroed)');

  var bothLosses = FederalTax.netCapitalGainsAndLosses(-2000, -10000);
  Assert.assertEqual(bothLosses.ordinaryIncomeOffset, 3000, 'netCapitalGains: net loss capped at $3,000 against ordinary income');
  Assert.assertEqual(bothLosses.carryforwardLoss, 9000, 'netCapitalGains: excess loss carries forward ($12,000 - $3,000)');

  var smallLoss = FederalTax.netCapitalGainsAndLosses(-500, -1000);
  Assert.assertEqual(smallLoss.ordinaryIncomeOffset, 1500, 'netCapitalGains: loss under $3,000 fully offsets ordinary income');
  Assert.assertEqual(smallLoss.carryforwardLoss, 0, 'netCapitalGains: loss under $3,000 leaves nothing to carry forward');

  // --- computeFederalItemizedDeduction: SALT cap ---

  Assert.assertClose(
    FederalTax.computeFederalItemizedDeduction({ mortgageInterest: 20000, propertyTax: 50000, stateIncomeTaxPaid: 10000 }),
    20000 + 40000, // SALT (50,000 + 10,000 = 60,000) capped at $40,000
    'computeFederalItemizedDeduction: SALT capped at $40,000'
  );

  Assert.assertClose(
    FederalTax.computeFederalItemizedDeduction({ mortgageInterest: 10000, propertyTax: 5000, stateIncomeTaxPaid: 1000, salesTaxDeduction: 2900 }),
    10000 + 5000 + 2900, // elects sales tax over state income tax since it's larger
    'computeFederalItemizedDeduction: elects the larger of income tax vs. sales tax'
  );

  Assert.assertClose(
    FederalTax.computeFederalItemizedDeduction({
      mortgageInterest: 10000, mortgageInterestSecondHome: 4000,
      propertyTax: 5000, propertyTaxSecondHome: 3000,
      stateIncomeTaxPaid: 1000, charitableContributions: 2000
    }),
    10000 + 4000 + (5000 + 3000 + 1000) + 2000, // second-home interest/property tax fold into the same buckets as primary; charity sits outside the SALT cap
    'computeFederalItemizedDeduction: second-home mortgage interest/property tax and charitable contributions all count'
  );

  // --- computeFederalTax: real-world known-answer scenario ---
  //
  // Pulled from the user's prior Google Sheets model (2026 Tax Model, Summary
  // Dashboard / Inputs / Brokerage Inputs tabs), Single filer:
  //   Roth conversion $41,000; qualified dividends $58,077; non-qualified
  //   dividends $14,729; net rental income $15,856 (gross $50,256 less
  //   mortgage interest ~$3,689, insurance $800, HOA $10,800, repairs
  //   $1,000, property mgmt $4,020, depreciation $14,091); stock sale
  //   proceeds $110,000 at 50% LT gain / 50% return of basis -> $55,000 LT
  //   gain this year, netted against a $50,000 LT loss carryover -> net
  //   LTCG $5,000; primary mortgage interest $45,000 + primary property
  //   tax $12,000 + sales tax deduction $2,900 -> itemized $59,900.
  //
  // The old sheet reported TOTAL FEDERAL TAX of $4,380 — but it shows
  // "Federal Tax – Net LTCG: -" (i.e. it taxed the $5,000 net LTCG at 0%
  // instead of stacking it on top of the qualified dividends already
  // sitting in the 15% tier). That's the "LTCG stacked differently" bug
  // the handoff spec called out. This test asserts the correct number
  // (ordinary tax + 15% on whatever LTCG falls above the stacked 0%
  // bracket's ceiling), not the old sheet's buggy one — it exists
  // specifically to make sure this bug can't come back. The expected
  // total below moves with rules/2026.js's LTCG brackets (ordinary
  // taxable income $11,685 + the single LTCG 0% ceiling, times 15% on
  // the LTCG above that, plus the $1,168.50 ordinary tax) -- it isn't
  // independent of which tax year's thresholds are in effect.
  var scenario = {
    filingStatus: 'single',
    wages: 0,
    rothConversionAmount: 41000,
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
    itemizedDeductionInputs: {
      mortgageInterest: 45000,
      propertyTax: 12000,
      salesTaxDeduction: 2900
    }
  };

  var result = FederalTax.computeFederalTax(scenario);

  Assert.assertClose(result.ordinaryIncome, 71585, 'scenario: ordinary income matches prior sheet\'s Federal AGI line');
  Assert.assertClose(result.ltcgIncome, 63077, 'scenario: LTCG income (qualified div + net LTCG)');
  Assert.assertClose(result.deduction.amountUsed, 59900, 'scenario: itemized deduction matches prior sheet exactly');
  Assert.assertEqual(result.deduction.isItemizing, true, 'scenario: itemizing beats the $16,100 standard deduction');
  Assert.assertClose(result.ordinaryTaxableIncome, 11685, 'scenario: ordinary taxable income matches prior sheet');
  Assert.assertClose(result.ordinaryTax, 1168.50, 'scenario: tax on ordinary income matches prior sheet\'s $1,168');
  Assert.assertClose(result.netInvestmentIncome, 93662, 'scenario: net investment income (non-qual div + qual div + net rental + net LTCG gain)');
  Assert.assertClose(result.niit, 0, 'scenario: AGI is under the NIIT threshold');
  Assert.assertClose(result.totalTax, 4965.30, 'scenario: total federal tax, correctly taxing the net LTCG (fixes the old sheet\'s bug)');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
