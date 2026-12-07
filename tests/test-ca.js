// Known-answer tests for ca.js.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var CaliforniaTax = (typeof module !== 'undefined' && module.exports) ? require('../ca.js') : global.CaliforniaTax;
  var TaxConfig = (typeof module !== 'undefined' && module.exports) ? require('../rules/2026.js') : global.TaxConfig;

  // --- netCapitalGainsForCA: CA pools ST + LT together, no rate split ---

  var gain = CaliforniaTax.netCapitalGainsForCA(1000, 2000);
  Assert.assertEqual(gain.netGain, 3000, 'netCapitalGainsForCA: ST and LT gains simply add together');
  Assert.assertEqual(gain.ordinaryIncomeOffset, 0, 'netCapitalGainsForCA: no offset when net is a gain');

  var loss = CaliforniaTax.netCapitalGainsForCA(-2000, -10000);
  Assert.assertEqual(loss.ordinaryIncomeOffset, 3000, 'netCapitalGainsForCA: net loss capped at $3,000 (CA conforms to federal cap)');
  Assert.assertEqual(loss.carryforwardLoss, 9000, 'netCapitalGainsForCA: excess loss carries forward');

  // --- computeMentalHealthSurcharge ---

  Assert.assertClose(
    CaliforniaTax.computeMentalHealthSurcharge(900000), 0,
    'MHST: no surcharge under the $1,000,000 threshold'
  );

  Assert.assertClose(
    CaliforniaTax.computeMentalHealthSurcharge(1500000), 5000,
    'MHST: 1% of the amount over $1,000,000'
  );

  // --- computeCaliforniaDeduction: standard vs. itemized, exemption credit ---

  var smallItemized = CaliforniaTax.computeCaliforniaDeduction({ mortgageInterest: 1000, propertyTax: 500 }, 'single');
  Assert.assertEqual(smallItemized.isItemizing, false, 'CA deduction: standard deduction wins when itemized is smaller');
  Assert.assertClose(smallItemized.amountUsed, TaxConfig.ca.standardDeduction.single, 'CA deduction: uses the standard deduction amount');

  Assert.assertClose(
    CaliforniaTax.computeCaliforniaItemizedDeduction({
      mortgageInterest: 10000, mortgageInterestSecondHome: 4000,
      propertyTax: 5000, propertyTaxSecondHome: 3000,
      stateIncomeTaxPaid: 999999, charitableContributions: 2000 // state income tax never deductible on CA return, even a huge amount
    }),
    10000 + 4000 + 5000 + 3000 + 2000,
    'computeCaliforniaItemizedDeduction: second-home mortgage interest/property tax and charity count; state income tax never does'
  );

  // --- computeCaliforniaTax: same real-world scenario as test-federal.js ---
  //
  // Cross-checked against the user's prior Google Sheets model: CA Gross
  // Income $148,562 and CA Deduction Used $57,000 (mortgage interest
  // $45,000 + property tax $12,000 — CA allows no SALT deduction beyond
  // that, and no cap). The prior sheet's TOTAL CA STATE TAX ($5,055) is
  // NOT cross-checked here, since it was computed with older CA brackets;
  // this app uses the FTB's confirmed 2026 Schedule X/Y figures instead.
  var scenario = {
    filingStatus: 'single',
    wages: 0,
    rothConversionAmount: 41000,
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

  var result = CaliforniaTax.computeCaliforniaTax(scenario);

  Assert.assertClose(result.caGrossIncome, 148562, 'scenario: CA gross income matches prior sheet exactly');
  Assert.assertClose(result.deduction.amountUsed, 57000, 'scenario: CA itemized deduction matches prior sheet exactly');
  Assert.assertEqual(result.deduction.isItemizing, true, 'scenario: itemizing beats the $5,900 CA standard deduction');
  Assert.assertClose(result.caTaxableIncome, 91562, 'scenario: CA taxable income matches prior sheet');
  Assert.assertClose(result.exemptionCredit, TaxConfig.ca.exemptionCredit.single, 'scenario: single exemption credit applied, no dependents');
  Assert.assertClose(result.mentalHealthSurcharge, 0, 'scenario: well under the $1M MHST threshold');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
