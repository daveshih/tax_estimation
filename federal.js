// 2026 Tax Forecast Webapp — federal.js
//
// Federal tax engine. Pure functions only — nothing here reads the DOM or
// touches brokerage data directly; `ui.js` and `transactions.js` build the
// input objects these functions take.

(function (global) {
  'use strict';

  var TaxConfig = (typeof module !== 'undefined' && module.exports)
    ? require('./rules/2026.js')
    : global.TaxConfig;

  // Walks an ascending, cumulative bracket table (each entry's `upTo` is the
  // top of that bracket) and returns the tax on `taxableIncome`.
  function computeBracketTax(taxableIncome, brackets) {
    return computeStackedBracketTax(0, taxableIncome, brackets);
  }

  // Same bracket walk, but for an amount of income that sits on top of
  // `baseIncome` rather than starting from zero — this is how qualified
  // dividends / LTCG stack on top of ordinary taxable income on the IRS
  // Qualified Dividends and Capital Gain Tax Worksheet.
  function computeStackedBracketTax(baseIncome, stackedAmount, brackets) {
    if (stackedAmount <= 0) return 0;

    var tax = 0;
    var remaining = stackedAmount;
    var floor = Math.max(0, baseIncome);

    for (var i = 0; i < brackets.length; i++) {
      if (remaining <= 0) break;
      var bracket = brackets[i];
      if (floor >= bracket.upTo) continue; // baseIncome already fills this bracket

      var roomInBracket = bracket.upTo - floor;
      var amountHere = Math.min(remaining, roomInBracket);
      tax += amountHere * bracket.rate;
      remaining -= amountHere;
      floor += amountHere;
    }

    return tax;
  }

  // 3.8% Net Investment Income Tax: applies to the lesser of net investment
  // income or the amount AGI exceeds the filing-status threshold.
  function computeNIIT(magi, netInvestmentIncome, filingStatus) {
    var threshold = TaxConfig.federal.niit.threshold[filingStatus];
    var excessMagi = Math.max(0, magi - threshold);
    var niiTaxable = Math.max(0, Math.min(netInvestmentIncome, excessMagi));
    return niiTaxable * TaxConfig.federal.niit.rate;
  }

  // ST and LT capital gains/losses offset each other before anything else
  // happens. Whichever category is net-positive after that offset keeps its
  // own character (ordinary rates for ST, LTCG rates for LT); if the
  // overall result is a loss, up to $3,000 offsets ordinary income and the
  // rest carries forward to next year.
  function netCapitalGainsAndLosses(shortTermNet, longTermNet) {
    var totalNet = shortTermNet + longTermNet;

    var ordinaryRateGain = 0;
    var ltcgRateGain = 0;

    if (totalNet >= 0) {
      if (shortTermNet >= 0 && longTermNet >= 0) {
        ordinaryRateGain = shortTermNet;
        ltcgRateGain = longTermNet;
      } else if (shortTermNet < 0) {
        ltcgRateGain = totalNet; // ST loss absorbed into the LT gain first
      } else {
        ordinaryRateGain = totalNet; // LT loss absorbed into the ST gain first
      }
    }

    var ordinaryIncomeOffset = 0;
    var carryforwardLoss = 0;
    if (totalNet < 0) {
      var lossAvailable = -totalNet;
      ordinaryIncomeOffset = Math.min(lossAvailable, TaxConfig.federal.capitalLossOrdinaryOffsetCap);
      carryforwardLoss = lossAvailable - ordinaryIncomeOffset;
    }

    return {
      ordinaryRateGain: ordinaryRateGain,
      ltcgRateGain: ltcgRateGain,
      ordinaryIncomeOffset: ordinaryIncomeOffset,
      carryforwardLoss: carryforwardLoss
    };
  }

  // SALT: property tax (primary + second home) plus whichever of (state
  // income tax paid, estimated sales tax deduction) is larger — never
  // both — capped combined. Mortgage interest (primary + second home)
  // and charitable contributions sit outside the SALT cap entirely. No
  // $750k combined-acquisition-debt limit is modeled for mortgage
  // interest or an AGI limit for charitable contributions — same
  // simplification as the rest of this app: enter an already-limited
  // number if yours exceeds either.
  function computeFederalItemizedDeduction(inputs) {
    inputs = inputs || {};
    var propertyTax = (inputs.propertyTax || 0) + (inputs.propertyTaxSecondHome || 0);
    var incomeOrSalesTax = Math.max(inputs.stateIncomeTaxPaid || 0, inputs.salesTaxDeduction || 0);
    var saltBeforeCap = propertyTax + incomeOrSalesTax;
    var saltDeductible = Math.min(saltBeforeCap, TaxConfig.federal.saltCap);
    var mortgageInterest = (inputs.mortgageInterest || 0) + (inputs.mortgageInterestSecondHome || 0);
    return mortgageInterest + saltDeductible + (inputs.charitableContributions || 0);
  }

  function computeFederalDeduction(itemizedInputs, filingStatus) {
    var standard = TaxConfig.federal.standardDeduction[filingStatus];
    var itemized = computeFederalItemizedDeduction(itemizedInputs);
    return {
      amountUsed: Math.max(standard, itemized),
      isItemizing: itemized > standard,
      standardDeduction: standard,
      itemizedDeduction: itemized
    };
  }

  /**
   * Master federal computation.
   *
   * input: {
   *   filingStatus: 'single' | 'mfj',
   *   wages, rothConversionAmount, qualifiedDividends, nonQualifiedDividends,
   *   taxableInterest, netRentalIncome, otherOrdinaryIncome,
   *   capitalGainDistributions,            // taxed at LTCG rates federally
   *   shortTermCapitalGainLoss, longTermCapitalGainLoss,  // this year's net, before carryover
   *   stLossCarryover, ltLossCarryover,    // positive = loss carried in from a prior year
   *   itemizedDeductionInputs: {...} | undefined
   * }
   *
   * NOTE: net rental income is treated as net investment income for NIIT
   * purposes (i.e. assumes the user is not a real-estate professional under
   * IRC 469(c)(7) — flag if that assumption is wrong).
   */
  function computeFederalTax(input) {
    var filingStatus = input.filingStatus;

    var capitalGains = netCapitalGainsAndLosses(
      (input.shortTermCapitalGainLoss || 0) - (input.stLossCarryover || 0),
      (input.longTermCapitalGainLoss || 0) - (input.ltLossCarryover || 0)
    );

    var ordinaryIncome =
      (input.wages || 0) +
      (input.rothConversionAmount || 0) +
      (input.nonQualifiedDividends || 0) +
      (input.taxableInterest || 0) +
      (input.netRentalIncome || 0) +
      (input.otherOrdinaryIncome || 0) +
      capitalGains.ordinaryRateGain -
      capitalGains.ordinaryIncomeOffset;

    var ltcgIncome =
      (input.qualifiedDividends || 0) +
      (input.capitalGainDistributions || 0) +
      capitalGains.ltcgRateGain;

    var agi = ordinaryIncome + ltcgIncome;

    var deduction = computeFederalDeduction(input.itemizedDeductionInputs, filingStatus);

    var ordinaryTaxableIncome = Math.max(0, ordinaryIncome - deduction.amountUsed);
    // Deduction left over after zeroing out ordinary income reduces the
    // income LTCG stacks on top of (same worksheet logic as above).
    var leftoverDeduction = Math.max(0, deduction.amountUsed - ordinaryIncome);
    var ltcgTaxableIncome = Math.max(0, ltcgIncome - leftoverDeduction);

    var ordinaryBrackets = TaxConfig.federal.ordinaryBrackets[filingStatus];
    var ltcgBrackets = TaxConfig.federal.ltcgBrackets[filingStatus];

    var ordinaryTax = computeBracketTax(ordinaryTaxableIncome, ordinaryBrackets);
    var ltcgTax = computeStackedBracketTax(ordinaryTaxableIncome, ltcgTaxableIncome, ltcgBrackets);

    var netInvestmentIncome = Math.max(0,
      (input.nonQualifiedDividends || 0) +
      (input.taxableInterest || 0) +
      (input.qualifiedDividends || 0) +
      (input.capitalGainDistributions || 0) +
      (input.netRentalIncome || 0) +
      capitalGains.ordinaryRateGain +
      capitalGains.ltcgRateGain -
      capitalGains.ordinaryIncomeOffset
    );
    var niit = computeNIIT(agi, netInvestmentIncome, filingStatus);

    var totalTax = ordinaryTax + ltcgTax + niit;

    return {
      agi: agi,
      ordinaryIncome: ordinaryIncome,
      ltcgIncome: ltcgIncome,
      deduction: deduction,
      ordinaryTaxableIncome: ordinaryTaxableIncome,
      ltcgTaxableIncome: ltcgTaxableIncome,
      ordinaryTax: ordinaryTax,
      ltcgTax: ltcgTax,
      netInvestmentIncome: netInvestmentIncome, // exposed so ui.js can show NIIT's derivation without re-deriving this formula itself
      niit: niit,
      totalTax: totalTax,
      capitalGains: capitalGains
    };
  }

  var FederalTax = {
    computeBracketTax: computeBracketTax,
    computeStackedBracketTax: computeStackedBracketTax,
    computeNIIT: computeNIIT,
    netCapitalGainsAndLosses: netCapitalGainsAndLosses,
    computeFederalItemizedDeduction: computeFederalItemizedDeduction,
    computeFederalDeduction: computeFederalDeduction,
    computeFederalTax: computeFederalTax
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = FederalTax;
  } else {
    global.FederalTax = FederalTax;
  }
})(typeof window !== 'undefined' ? window : globalThis);
