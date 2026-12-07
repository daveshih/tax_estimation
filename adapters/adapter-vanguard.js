// 2026 Tax Forecast Webapp — adapter-vanguard.js
//
// Parses Vanguard's "OFX Download" CSV. That file stacks two tables: a
// current-holdings snapshot (skipped — not needed for tax computation)
// followed by a transaction history, found by locating the row containing
// "Trade Date" rather than assuming a fixed row index.
//
// Unlike Fidelity/Schwab, the user couldn't find a way to export Vanguard's
// realized gain/loss report, so "Sell" rows here carry proceeds but no
// cost basis at all. Rather than guess at a cost basis (which could wildly
// misstate the gain) or silently drop the sale, those rows come back as
// `needsCostBasis` for manual entry once the UI exists — same spirit as
// `needsMapping` in transactions.js. The user also asked more generally for
// the ability to manually enter/override any computed value, e.g. to
// project figures for the part of the year an export doesn't cover yet;
// that's a UI-level (step 3) feature, not implemented here, but
// `needsCostBasis` is this adapter's piece of that story.

(function (global) {
  'use strict';

  var Csv = (typeof module !== 'undefined' && module.exports) ? require('../csv.js') : global.Csv;

  function findTransactionsHeaderRow(rows) {
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].indexOf('Trade Date') !== -1) return i;
    }
    return -1;
  }

  function parseVanguardTransactions(csvText) {
    var rows = Csv.parseCsv(csvText);
    var headerRowIndex = findTransactionsHeaderRow(rows);

    if (headerRowIndex === -1) {
      return {
        incomeEvents: [],
        needsCostBasis: [],
        warnings: ['Vanguard: could not find the transaction table header ("Trade Date" column) in this export.']
      };
    }

    var records = Csv.rowsToObjects(rows, headerRowIndex);

    var incomeEvents = [];
    var needsCostBasis = [];
    var warnings = [];

    records.forEach(function (record) {
      var transactionType = (record['Transaction Type'] || '').trim();
      var symbol = (record['Symbol'] || '').trim();
      var date = record['Trade Date'];
      var amount = Csv.parseMoney(record['Net Amount']);

      if (transactionType === 'Dividend') {
        incomeEvents.push({ brokerage: 'vanguard', date: date, symbol: symbol, action: transactionType, amount: amount, category: 'ordinary_dividend', sourceRowIndex: record.__rowIndex });
        return;
      }

      if (transactionType === 'Sell') {
        needsCostBasis.push({
          brokerage: 'vanguard',
          symbol: symbol,
          dateSold: date,
          // Vanguard's own Shares column is negative for a Sell (a
          // decrease in the position) -- taken as a positive share count
          // here, same as every other brokerage's "how many shares sold"
          // field (Fidelity/Schwab's Quantity), since ui.js's pending-
          // cost-basis math (deriveLotsFromPendingItem, pendingItemErrors)
          // assumes a positive count throughout. Left negative, a sale
          // with no child lots entered yet silently drops out of the real
          // totals and the Capital Gains chart entirely instead of
          // counting at its $0-basis default -- caught 2026-12-06 when a
          // pending Vanguard sale went missing from both.
          shares: Math.abs(Csv.parseMoney(record['Shares'])),
          proceeds: amount,
          sourceRowIndex: record.__rowIndex
        });
        return;
      }

      // Internal cash movement, not income: money-market sweeps and cash
      // withdrawals/transfers. "Buy" isn't income either, but IS a
      // potential cost-basis source for a later Sell — not reconstructed
      // here since the user asked for manual entry instead (see module
      // comment), not FIFO matching.
      if (transactionType === 'Sweep out' || transactionType === 'Sweep in' || transactionType === 'Withdrawal' || transactionType === 'Buy') {
        return;
      }

      warnings.push(
        'Vanguard: unrecognized transaction type "' + transactionType + '" (' + date + ', ' + symbol +
        ', $' + amount.toFixed(2) + ') — not included in any income total.'
      );
      incomeEvents.push({ brokerage: 'vanguard', date: date, symbol: symbol, action: transactionType, amount: amount, category: 'unrecognized', sourceRowIndex: record.__rowIndex });
    });

    return { incomeEvents: incomeEvents, needsCostBasis: needsCostBasis, warnings: warnings };
  }

  // See adapter-fidelity.js's FORMATS comment for how ui.js uses this.
  var FORMATS = [
    {
      key: 'vanguard',
      label: 'Vanguard — Activity/Transactions',
      detect: function (cells) { return !!(cells['Trade Date'] && cells['Net Amount']); },
      parse: parseVanguardTransactions
    }
  ];

  var AdapterVanguard = {
    parseVanguardTransactions: parseVanguardTransactions,
    formats: FORMATS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AdapterVanguard;
  } else {
    global.AdapterVanguard = AdapterVanguard;
  }
})(typeof window !== 'undefined' ? window : globalThis);
