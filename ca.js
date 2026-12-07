// 2026 Tax Forecast Webapp — ca.js
//
// California tax engine. Reuses FederalTax's generic bracket walker since
// CA's Schedule X/Y brackets work the same way as the federal ones — CA
// just has no preferential rate for capital gains, no SALT cap (and no
// income/sales tax deduction at all), and adds the MHST surcharge +
// exemption credits that federal doesn't have.

(function (global) {
  'use strict';

  var TaxConfig = (typeof module !== 'undefined' && module.exports)
    ? require('./rules/2026.js')
    : global.TaxConfig;
  var FederalTax = (typeof module !== 'undefined' && module.exports)
    ? require('./federal.js')
    : global.FederalTax;

  // CA doesn't distinguish ST from LT — everything nets into one pool, taxed
  // as ordinary income. CA conforms to the federal $3,000 loss-against-
  // ordinary-income cap and carryforward.
  function netCapitalGainsForCA(shortTermNet, longTermNet) {
    var totalNet = shortTermNet + longTermNet;
    var netGain = Math.max(0, totalNet);

    var ordinaryIncomeOffset = 0;
    var carryforwardLoss = 0;
    if (totalNet < 0) {
      var lossAvailable = -totalNet;
      ordinaryIncomeOffset = Math.min(lossAvailable, TaxConfig.federal.capitalLossOrdinaryOffsetCap);
      carryforwardLoss = lossAvailable - ordinaryIncomeOffset;
    }

    return { netGain: netGain, ordinaryIncomeOffset: ordinaryIncomeOffset, carryforwardLoss: carryforwardLoss };
  }

  // CA allows mortgage interest (primary + second home), property tax
  // (primary + second home), and charitable contributions; it does NOT
  // allow deducting state income tax or sales tax paid (no SALT
  // deduction at all on the CA return), so there's no cap to apply.
  function computeCaliforniaItemizedDeduction(inputs) {
    inputs = inputs || {};
    var mortgageInterest = (inputs.mortgageInterest || 0) + (inputs.mortgageInterestSecondHome || 0);
    var propertyTax = (inputs.propertyTax || 0) + (inputs.propertyTaxSecondHome || 0);
    return mortgageInterest + propertyTax + (inputs.charitableContributions || 0);
  }

  function computeCaliforniaDeduction(itemizedInputs, filingStatus) {
    var standard = TaxConfig.ca.standardDeduction[filingStatus];
    var itemized = computeCaliforniaItemizedDeduction(itemizedInputs);
    return {
      amountUsed: Math.max(standard, itemized),
      isItemizing: itemized > standard,
      standardDeduction: standard,
      itemizedDeduction: itemized
    };
  }

  // 1% Mental Health Services Tax surcharge on taxable income over $1M.
  // Confirmed with the user: this threshold is NOT doubled for MFJ.
  function computeMentalHealthSurcharge(caTaxableIncome) {
    var excess = Math.max(0, caTaxableIncome - TaxConfig.ca.mentalHealthSurcharge.threshold);
    return excess * TaxConfig.ca.mentalHealthSurcharge.rate;
  }

  /**
   * Master CA computation.
   *
   * input: {
   *   filingStatus: 'single' | 'mfj',
   *   wages, rothConversionAmount, qualifiedDividends, nonQualifiedDividends,
   *   taxableInterest, netRentalIncome, otherOrdinaryIncome,
   *   caTaxableOutOfStateMuniAndPAB,       // out-of-state muni + PAB interest: fed-exempt, CA-taxable
   *   capitalGainDistributions,
   *   shortTermCapitalGainLoss, longTermCapitalGainLoss,
   *   stLossCarryover, ltLossCarryover,
   *   itemizedDeductionInputs: {...} | undefined,
   *   dependents: number                  // count, for the dependent exemption credit
   * }
   *
   * CA-exempt income (in-state muni, Treasury/gov't-obligation interest
   * from a fund clearing the 50% asset threshold) is simply never passed
   * in here — it never touches caGrossIncome.
   */
  function computeCaliforniaTax(input) {
    var filingStatus = input.filingStatus;

    var capitalGains = netCapitalGainsForCA(
      (input.shortTermCapitalGainLoss || 0) - (input.stLossCarryover || 0),
      (input.longTermCapitalGainLoss || 0) - (input.ltLossCarryover || 0)
    );

    var caGrossIncome =
      (input.wages || 0) +
      (input.rothConversionAmount || 0) +
      (input.qualifiedDividends || 0) +
      (input.nonQualifiedDividends || 0) +
      (input.taxableInterest || 0) +
      (input.caTaxableOutOfStateMuniAndPAB || 0) +
      (input.netRentalIncome || 0) +
      (input.otherOrdinaryIncome || 0) +
      (input.capitalGainDistributions || 0) +
      capitalGains.netGain -
      capitalGains.ordinaryIncomeOffset;

    var deduction = computeCaliforniaDeduction(input.itemizedDeductionInputs, filingStatus);
    var caTaxableIncome = Math.max(0, caGrossIncome - deduction.amountUsed);

    var brackets = TaxConfig.ca.brackets[filingStatus];
    var bracketTax = FederalTax.computeBracketTax(caTaxableIncome, brackets);

    var exemptionCredit =
      TaxConfig.ca.exemptionCredit[filingStatus] +
      TaxConfig.ca.exemptionCredit.dependent * (input.dependents || 0);

    var taxAfterCredit = Math.max(0, bracketTax - exemptionCredit);
    var mentalHealthSurcharge = computeMentalHealthSurcharge(caTaxableIncome);
    var totalTax = taxAfterCredit + mentalHealthSurcharge;

    return {
      caGrossIncome: caGrossIncome,
      deduction: deduction,
      caTaxableIncome: caTaxableIncome,
      bracketTax: bracketTax,
      exemptionCredit: exemptionCredit,
      taxAfterCredit: taxAfterCredit,
      mentalHealthSurcharge: mentalHealthSurcharge,
      totalTax: totalTax,
      capitalGains: capitalGains
    };
  }

  var CaliforniaTax = {
    netCapitalGainsForCA: netCapitalGainsForCA,
    computeCaliforniaItemizedDeduction: computeCaliforniaItemizedDeduction,
    computeCaliforniaDeduction: computeCaliforniaDeduction,
    computeMentalHealthSurcharge: computeMentalHealthSurcharge,
    computeCaliforniaTax: computeCaliforniaTax
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CaliforniaTax;
  } else {
    global.CaliforniaTax = CaliforniaTax;
  }
})(typeof window !== 'undefined' ? window : globalThis);
