// 2026 Tax Forecast Webapp — roth.js
//
// Roth conversion analyzer. Built on top of federal.js / ca.js rather than
// duplicating their logic, specifically to avoid the old model's bug where
// the "with conversion" and "without conversion" scenarios were computed
// by two different code paths that could drift apart (LTCG stacked
// differently between them; CA path was missing the MHST). Here both
// scenarios run through the exact same computeFederalTax / computeCaliforniaTax
// functions, so they can't drift — see tests/test-roth.js for the
// regression test (at $0 conversion, with === without).

(function (global) {
  'use strict';

  var TaxConfig = (typeof module !== 'undefined' && module.exports)
    ? require('./rules/2026.js')
    : global.TaxConfig;
  var FederalTax = (typeof module !== 'undefined' && module.exports)
    ? require('./federal.js')
    : global.FederalTax;
  var CaliforniaTax = (typeof module !== 'undefined' && module.exports)
    ? require('./ca.js')
    : global.CaliforniaTax;

  function withZeroConversion(input) {
    var copy = {};
    for (var key in input) {
      if (Object.prototype.hasOwnProperty.call(input, key)) copy[key] = input[key];
    }
    copy.rothConversionAmount = 0;
    return copy;
  }

  // federalInput and caInput should describe the same scenario (same
  // rothConversionAmount) via each engine's own input shape.
  function computeConversionComparison(federalInput, caInput) {
    var fedWith = FederalTax.computeFederalTax(federalInput);
    var fedWithout = FederalTax.computeFederalTax(withZeroConversion(federalInput));
    var caWith = CaliforniaTax.computeCaliforniaTax(caInput);
    var caWithout = CaliforniaTax.computeCaliforniaTax(withZeroConversion(caInput));

    var conversionAmount = federalInput.rothConversionAmount || 0;
    var federalCost = fedWith.totalTax - fedWithout.totalTax;
    var caCost = caWith.totalTax - caWithout.totalTax;
    var combinedCost = federalCost + caCost;

    return {
      federal: { withConversion: fedWith, withoutConversion: fedWithout, cost: federalCost },
      ca: { withConversion: caWith, withoutConversion: caWithout, cost: caCost },
      conversionAmount: conversionAmount,
      combinedCost: combinedCost,
      combinedEffectiveRate: conversionAmount > 0 ? combinedCost / conversionAmount : 0
    };
  }

  function findNextCeiling(taxableIncome, brackets) {
    for (var i = 0; i < brackets.length; i++) {
      if (taxableIncome < brackets[i].upTo) {
        return brackets[i].upTo === Infinity ? null : brackets[i].upTo;
      }
    }
    return null;
  }

  // How much MORE Roth conversion (ordinary income) could be added before
  // crossing each threshold, holding everything else in federalInput fixed.
  // Computed against the $0-conversion baseline so the amount reported is
  // "headroom before this conversion", not headroom from wherever the
  // current conversionAmount already landed.
  function computeConversionHeadroom(federalInput) {
    var filingStatus = federalInput.filingStatus;
    var baseline = FederalTax.computeFederalTax(withZeroConversion(federalInput));

    var ordinaryBrackets = TaxConfig.federal.ordinaryBrackets[filingStatus];
    var nextOrdinaryCeiling = findNextCeiling(baseline.ordinaryTaxableIncome, ordinaryBrackets);
    var roomToNextOrdinaryBracket = nextOrdinaryCeiling === null
      ? Infinity
      : nextOrdinaryCeiling - baseline.ordinaryTaxableIncome;

    // Qualified dividends / LTCG already sitting on top of ordinary taxable
    // income use up part of the 0% tier before any conversion dollar does.
    var ltcgBrackets = TaxConfig.federal.ltcgBrackets[filingStatus];
    var zeroPercentCeiling = ltcgBrackets[0].upTo;
    var stackTop = baseline.ordinaryTaxableIncome + baseline.ltcgTaxableIncome;
    var roomToLtcgNextTier = Math.max(0, zeroPercentCeiling - stackTop);

    var niitThreshold = TaxConfig.federal.niit.threshold[filingStatus];
    var roomToNiitThreshold = Math.max(0, niitThreshold - baseline.agi);

    // Leftover deduction (deduction bigger than ordinary income) absorbs
    // conversion dollars before any bracket fills at all.
    var deductionBuffer = Math.max(0, baseline.deduction.amountUsed - baseline.ordinaryIncome);

    return {
      deductionBuffer: deductionBuffer,
      roomToNextOrdinaryBracket: roomToNextOrdinaryBracket,
      roomToLtcgNextTier: roomToLtcgNextTier,
      roomToNiitThreshold: roomToNiitThreshold
    };
  }

  var RothConversion = {
    computeConversionComparison: computeConversionComparison,
    computeConversionHeadroom: computeConversionHeadroom
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = RothConversion;
  } else {
    global.RothConversion = RothConversion;
  }
})(typeof window !== 'undefined' ? window : globalThis);
