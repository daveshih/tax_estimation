// 2026 Tax Forecast Webapp — transactions.js
//
// Brokerage-agnostic transaction processing. The per-brokerage adapters
// (adapter-fidelity.js, adapter-schwab.js, ...) turn each brokerage's own
// CSV columns into these normalized shapes; nothing in this file knows
// about Fidelity- or Schwab-specific formats.
//
//   saleLot:        { brokerage, symbol, dateAcquired, dateSold, proceeds,
//                     costBasis, term: 'ST'|'LT', washSaleDisallowed, source }
//   incomeEvent:    { brokerage, date, symbol, action, amount, category }
//                   category: 'qualified_dividend' | 'ordinary_dividend' |
//                     'interest' | 'capital_gain_distribution' | 'ignore' |
//                     'unrecognized'
//   treasuryBuy:        { brokerage, cusip, date, quantity, costBasis }
//   treasuryRedemption: { brokerage, cusip, date, quantity, faceValue }

(function (global) {
  'use strict';

  // Parses either brokerage date format this app sees (MM/DD/YYYY or
  // YYYY-MM-DD — see ui.js's parseEventYearMonth for the same two
  // formats) into a Date, or null if it doesn't match either. Shared by
  // computeHoldingTerm below and by ui.js's pending-lot-detail validation
  // (acquired-after-sold), so both use the exact same parsing.
  function parseDateFlexible(str) {
    if (!str) return null;
    var mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str);
    if (mdy) return new Date(parseInt(mdy[3], 10), parseInt(mdy[1], 10) - 1, parseInt(mdy[2], 10));
    var ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(str);
    if (ymd) return new Date(parseInt(ymd[1], 10), parseInt(ymd[2], 10) - 1, parseInt(ymd[3], 10));
    return null;
  }

  // IRS rule: held more than one year (strictly) is long-term; exactly
  // one year or less is short-term. Returns null when either date is
  // missing/unparseable — the caller decides the fallback (this app
  // defaults an unknown holding period to 'ST', the higher-tax
  // assumption, per the user 2026-12-03).
  function computeHoldingTerm(dateAcquiredStr, dateSoldStr) {
    var acquired = parseDateFlexible(dateAcquiredStr);
    var sold = parseDateFlexible(dateSoldStr);
    if (!acquired || !sold) return null;
    var oneYearLater = new Date(acquired.getFullYear() + 1, acquired.getMonth(), acquired.getDate());
    return sold > oneYearLater ? 'LT' : 'ST';
  }

  // A single lot's recognized gain/loss after the wash-sale adjustment —
  // pulled out of aggregateSaleLots so the monthly capital-gains chart
  // (ui.js) can show the exact same per-lot number the real ST/LT totals
  // below it are built from, rather than a parallel computation that
  // could drift from it.
  function recognizedLotGain(lot) {
    var gain = lot.proceeds - lot.costBasis;
    if (lot.washSaleDisallowed) {
      // A disallowed wash-sale loss isn't deductible this year (it adds
      // to the replacement shares' basis instead, which this app
      // doesn't track forward — see spec's "wash-sale disallowed
      // (optional)"). Only reduces an actual loss, never adds to a gain.
      gain += Math.min(lot.washSaleDisallowed, Math.max(0, -gain));
    }
    return gain;
  }

  // Sums this year's sale lots into net ST/LT capital gain or loss.
  // FederalTax.computeFederalTax / CaliforniaTax.computeCaliforniaTax take
  // it from there (netting ST against LT, the $3,000 cap, carryforward).
  function aggregateSaleLots(lots) {
    var shortTermNet = 0;
    var longTermNet = 0;

    lots.forEach(function (lot) {
      var gain = recognizedLotGain(lot);
      if (lot.term === 'ST') {
        shortTermNet += gain;
      } else {
        longTermNet += gain;
      }
    });

    return { shortTermCapitalGainLoss: shortTermNet, longTermCapitalGainLoss: longTermNet };
  }

  // Splits a single income event by the Symbol Map's percentages. Pulled
  // out of applySymbolMap so the per-transaction detail view (ui.js) can
  // show exactly how one row's dollars broke down, using the literal same
  // math the aggregate totals use — no separate "display version" of this
  // logic to drift out of sync.
  //
  // symbolMap: { [symbol]: { qualifiedPct, usGovtObligationPct,
  //   caExemptMuniPct, outOfStateMuniPct, pabPct } }. A symbol missing
  // from the map defaults to 0% everywhere (100% non-qualified ordinary)
  // — the conservative default per spec, since that's the most-taxed
  // characterization. Returns null for 'ignore'/'unrecognized' events,
  // which have no tax impact to show.
  function splitIncomeEventBySymbolMap(event, symbolMap) {
    symbolMap = symbolMap || {};
    var zero = {
      qualifiedDividends: 0, nonQualifiedDividends: 0, taxableInterest: 0,
      capitalGainDistributions: 0, caExemptMuniAndTreasuryIncome: 0,
      caTaxableOutOfStateMuniAndPAB: 0, pabAmtPreferenceIncome: 0
    };

    if (event.category === 'ignore' || event.category === 'unrecognized') return null;

    if (event.category === 'qualified_dividend') {
      return Object.assign({}, zero, { qualifiedDividends: event.amount });
    }
    if (event.category === 'capital_gain_distribution') {
      return Object.assign({}, zero, { capitalGainDistributions: event.amount });
    }

    // 'ordinary_dividend' and 'interest' both route through the Symbol
    // Map — a bond fund's "dividend" is mostly interest in substance,
    // so the raw action label isn't what decides the split.
    var mapEntry = symbolMap[event.symbol];
    var qualifiedPct = mapEntry ? (mapEntry.qualifiedPct || 0) : 0;
    var usGovtPct = mapEntry ? (mapEntry.usGovtObligationPct || 0) : 0;
    var caExemptPct = mapEntry ? (mapEntry.caExemptMuniPct || 0) : 0;
    var outOfStatePct = mapEntry ? (mapEntry.outOfStateMuniPct || 0) : 0;
    var pabPct = mapEntry ? (mapEntry.pabPct || 0) : 0;
    var nonQualifiedPct = Math.max(0, 1 - qualifiedPct - usGovtPct - caExemptPct - outOfStatePct - pabPct);

    return {
      qualifiedDividends: event.amount * qualifiedPct,
      nonQualifiedDividends: event.amount * nonQualifiedPct,
      taxableInterest: event.amount * usGovtPct, // Treasury/gov't obligation: fed-taxable, CA-exempt
      capitalGainDistributions: 0,
      caExemptMuniAndTreasuryIncome: event.amount * (caExemptPct + usGovtPct),
      caTaxableOutOfStateMuniAndPAB: event.amount * (outOfStatePct + pabPct),
      pabAmtPreferenceIncome: event.amount * pabPct
    };
  }

  // Sums splitIncomeEventBySymbolMap across all events, and separately
  // tracks which unmapped symbols contributed to the total (the "needs
  // mapping" list) — qualified_dividend/capital_gain_distribution events
  // bypass the Symbol Map entirely regardless of symbol (see
  // splitIncomeEventBySymbolMap's own comment for why), so they never
  // appear there.
  function applySymbolMap(incomeEvents, symbolMap) {
    symbolMap = symbolMap || {};

    var totals = {
      qualifiedDividends: 0,
      nonQualifiedDividends: 0,
      taxableInterest: 0,
      capitalGainDistributions: 0,
      caExemptMuniAndTreasuryIncome: 0, // informational only — never fed into either tax engine
      caTaxableOutOfStateMuniAndPAB: 0,
      pabAmtPreferenceIncome: 0 // informational — flagged for AMT review, not computed here
    };

    var ytdBySymbol = {}; // unmapped symbols, for the "needs mapping" list

    incomeEvents.forEach(function (event) {
      var split = splitIncomeEventBySymbolMap(event, symbolMap);
      if (!split) return;

      if ((event.category === 'ordinary_dividend' || event.category === 'interest') && !symbolMap[event.symbol]) {
        ytdBySymbol[event.symbol] = (ytdBySymbol[event.symbol] || 0) + event.amount;
      }

      Object.keys(totals).forEach(function (key) { totals[key] += split[key]; });
    });

    var needsMapping = Object.keys(ytdBySymbol)
      .map(function (symbol) { return { symbol: symbol, ytdAmount: ytdBySymbol[symbol] }; })
      .sort(function (a, b) { return b.ytdAmount - a.ytdAmount; });

    return { totals: totals, needsMapping: needsMapping };
  }

  // Matches each Treasury-bill redemption to earlier buy/transfer-in
  // records for the same CUSIP (FIFO), to compute the interest/OID income
  // = face value redeemed − matched cost basis. A redemption whose
  // quantity can't be fully matched against the available buy history is
  // left unresolved and flagged, rather than guessed at — see the
  // "match-and-flag" decision in the project notes.
  function matchTreasuryRedemptions(redemptions, buys) {
    var remainingBuys = (buys || []).map(function (b) {
      return { cusip: b.cusip, quantity: b.quantity, costBasis: b.costBasis };
    });

    var resolvedInterest = 0;
    var resolved = []; // per-redemption detail, for the transaction detail view — resolvedInterest is just this list's sum
    var unresolved = [];

    (redemptions || []).forEach(function (redemption) {
      var remainingQuantity = redemption.quantity;
      var matchedCostBasis = 0;
      var matchedQuantity = 0;

      for (var i = 0; i < remainingBuys.length && remainingQuantity > 0; i++) {
        var buy = remainingBuys[i];
        if (buy.cusip !== redemption.cusip || buy.quantity <= 0) continue;

        var takeQuantity = Math.min(remainingQuantity, buy.quantity);
        var costForTake = (buy.costBasis / buy.quantity) * takeQuantity;

        matchedCostBasis += costForTake;
        matchedQuantity += takeQuantity;
        buy.costBasis -= costForTake;
        buy.quantity -= takeQuantity;
        remainingQuantity -= takeQuantity;
      }

      if (remainingQuantity > 0) {
        unresolved.push({
          cusip: redemption.cusip,
          date: redemption.date,
          faceValue: redemption.faceValue,
          matchedQuantity: matchedQuantity,
          unmatchedQuantity: remainingQuantity
        });
      } else {
        var interest = redemption.faceValue - matchedCostBasis;
        resolvedInterest += interest;
        resolved.push({
          cusip: redemption.cusip,
          date: redemption.date,
          faceValue: redemption.faceValue,
          matchedCostBasis: matchedCostBasis,
          interest: interest
        });
      }
    });

    return { resolvedInterest: resolvedInterest, resolved: resolved, unresolved: unresolved };
  }

  // The signature a possible-duplicate check matches sale lots on: same
  // symbol, same acquired/sold dates, same proceeds, same cost basis.
  // Doesn't use quantity/share price directly (adapters don't currently
  // carry them through to a saleLot), but proceeds + cost basis matching
  // to the cent already implies both, short of an astronomically
  // unlikely coincidence.
  function duplicateLotSignature(lot) {
    return [
      lot.symbol || '',
      lot.dateAcquired || '',
      lot.dateSold || '',
      (lot.proceeds || 0).toFixed(2),
      (lot.costBasis || 0).toFixed(2)
    ].join('|');
  }

  // Groups sale lots that look like the same real-world trade reported
  // more than once — e.g. two overlapping realized-gain/loss exports
  // both covering the same date range. Only cross-file matches count:
  // several lots with the same signature from the SAME file are left
  // alone (a single export legitimately splitting one trade across
  // multiple tax-lot rows is normal, not a duplicate — per the user,
  // 2026-12-03). Returns one entry per signature that spans 2+ distinct
  // files; ui.js decides which lot(s) to keep vs. flag and renders the
  // override control, since that's a display/state concern, not a
  // transaction-processing one.
  function detectDuplicateSaleLotGroups(lots) {
    var byKey = {};
    var order = [];
    (lots || []).forEach(function (lot) {
      var key = duplicateLotSignature(lot);
      if (!byKey[key]) { byKey[key] = []; order.push(key); }
      byKey[key].push(lot);
    });

    var groups = [];
    order.forEach(function (key) {
      var groupLots = byKey[key];
      var fileKeys = {};
      groupLots.forEach(function (lot) { fileKeys[lot.sourceFileKey || 'unknown'] = true; });
      if (Object.keys(fileKeys).length < 2) return; // same file (or no file at all) -> not a duplicate
      groups.push({ key: key, lots: groupLots });
    });
    return groups;
  }

  /**
   * Master transaction aggregator. input: {
   *   saleLots, incomeEvents, symbolMap, treasuryBuys, treasuryRedemptions,
   *   warnings (any the adapters already collected, e.g. unrecognized
   *   activity strings)
   * }
   *
   * Returns a flat object whose keys line up with FederalTax/CaliforniaTax's
   * input shape (shortTermCapitalGainLoss, longTermCapitalGainLoss,
   * qualifiedDividends, nonQualifiedDividends, taxableInterest,
   * capitalGainDistributions, caTaxableOutOfStateMuniAndPAB), plus
   * needsMapping and warnings for the UI's check-warnings panel.
   */
  function aggregateTransactions(input) {
    input = input || {};

    var lots = aggregateSaleLots(input.saleLots || []);
    var symbolMapResult = applySymbolMap(input.incomeEvents || [], input.symbolMap || {});
    var treasuryResult = matchTreasuryRedemptions(input.treasuryRedemptions || [], input.treasuryBuys || []);

    var warnings = (input.warnings || []).slice();
    treasuryResult.unresolved.forEach(function (u) {
      warnings.push(
        'Could not match Treasury redemption for CUSIP ' + u.cusip + ' on ' + u.date +
        ' (face value $' + u.faceValue.toFixed(2) + ') to a purchase record in the available ' +
        'transaction history — interest income not computed for this redemption.'
      );
    });

    return {
      shortTermCapitalGainLoss: lots.shortTermCapitalGainLoss,
      longTermCapitalGainLoss: lots.longTermCapitalGainLoss,
      qualifiedDividends: symbolMapResult.totals.qualifiedDividends,
      nonQualifiedDividends: symbolMapResult.totals.nonQualifiedDividends,
      taxableInterest: symbolMapResult.totals.taxableInterest + treasuryResult.resolvedInterest,
      capitalGainDistributions: symbolMapResult.totals.capitalGainDistributions,
      caTaxableOutOfStateMuniAndPAB: symbolMapResult.totals.caTaxableOutOfStateMuniAndPAB,
      caExemptMuniAndTreasuryIncome: symbolMapResult.totals.caExemptMuniAndTreasuryIncome,
      pabAmtPreferenceIncome: symbolMapResult.totals.pabAmtPreferenceIncome,
      needsMapping: symbolMapResult.needsMapping,
      warnings: warnings
    };
  }

  var Transactions = {
    parseDateFlexible: parseDateFlexible,
    computeHoldingTerm: computeHoldingTerm,
    recognizedLotGain: recognizedLotGain,
    aggregateSaleLots: aggregateSaleLots,
    splitIncomeEventBySymbolMap: splitIncomeEventBySymbolMap,
    applySymbolMap: applySymbolMap,
    matchTreasuryRedemptions: matchTreasuryRedemptions,
    detectDuplicateSaleLotGroups: detectDuplicateSaleLotGroups,
    aggregateTransactions: aggregateTransactions
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Transactions;
  } else {
    global.Transactions = Transactions;
  }
})(typeof window !== 'undefined' ? window : globalThis);
