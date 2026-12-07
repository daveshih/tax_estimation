// 2026 Tax Forecast Webapp — adapter-schwab.js
//
// Parses Schwab's two exports into the normalized shapes transactions.js
// consumes. Built against real sample rows from both exports.

(function (global) {
  'use strict';

  var Csv = (typeof module !== 'undefined' && module.exports) ? require('../csv.js') : global.Csv;

  // Actions that never represent income and are safe to drop — cash
  // transfers, internal share movements, and the redundant
  // "Full Redemption Adj" line (same dollar amount as "Full Redemption",
  // just posted as an account-level cash entry).
  var IGNORED_ACTIONS = /^(BUY|SELL|MONEYLINK TRANSFER|JOURNALED SHARES|JOURNAL|SECURITY TRANSFER|FULL REDEMPTION ADJ)$/;

  // Matches "US TREASURY BILL..." and the truncated "US TREASURY BILXXX
  // **MATURED**" form Schwab uses once a bill has matured.
  function isTreasuryDescription(description) {
    return /TREASURY BIL/i.test(description || '');
  }

  // Transfer-style rows carry dates like "11/27/2026 as of 11/25/2026" —
  // the first date is what we want.
  function firstDate(dateField) {
    return (dateField || '').trim().split(' ')[0];
  }

  // Parses the transactions export. Header is row 0.
  //
  // - "Qualified Dividend" is trusted at face value (100% qualified,
  //   bypasses the Symbol Map) per the confirmed design decision.
  // - "Cash Dividend" routes through the Symbol Map, since Schwab uses it
  //   for everything else — ordinary dividends AND muni/Treasury fund
  //   distributions alike.
  // - Direct Treasury bill buys/transfers-in and redemptions are pulled
  //   out separately for transactions.js's match-and-flag logic, rather
  //   than treated as income events here.
  function parseSchwabTransactions(csvText) {
    var rows = Csv.parseCsv(csvText);
    var records = Csv.rowsToObjects(rows, 0);

    var incomeEvents = [];
    var treasuryBuys = [];
    var treasuryRedemptions = [];
    var warnings = [];

    records.forEach(function (record) {
      var dateField = (record['Date'] || '').trim();
      if (dateField === '') return; // blank row

      var date = firstDate(dateField);
      var action = (record['Action'] || '').trim();
      var upperAction = action.toUpperCase();
      var symbol = (record['Symbol'] || '').trim();
      var description = record['Description'] || '';
      var amount = Csv.parseMoney(record['Amount']);
      var quantity = Csv.parseMoney(record['Quantity']);
      var price = Csv.parseMoney(record['Price']);

      if (upperAction === 'QUALIFIED DIVIDEND') {
        incomeEvents.push({ brokerage: 'schwab', date: date, symbol: symbol, action: action, amount: amount, category: 'qualified_dividend', sourceRowIndex: record.__rowIndex });
        return;
      }
      if (upperAction === 'CASH DIVIDEND') {
        incomeEvents.push({ brokerage: 'schwab', date: date, symbol: symbol, action: action, amount: amount, category: 'ordinary_dividend', sourceRowIndex: record.__rowIndex });
        return;
      }

      if (upperAction === 'BUY' && isTreasuryDescription(description)) {
        treasuryBuys.push({ brokerage: 'schwab', cusip: symbol, date: date, quantity: Math.abs(quantity), costBasis: Math.abs(amount), sourceRowIndex: record.__rowIndex });
        return;
      }
      if (upperAction === 'JOURNALED SHARES' && isTreasuryDescription(description)) {
        // No cash moves on a journal/transfer-in, so cost basis comes
        // from quantity x price (T-bill prices are quoted per $100 face).
        treasuryBuys.push({ brokerage: 'schwab', cusip: symbol, date: date, quantity: Math.abs(quantity), costBasis: Math.abs(quantity) * price / 100, sourceRowIndex: record.__rowIndex });
        return;
      }
      if (upperAction === 'FULL REDEMPTION') {
        // Quantity is stated in face-value dollars for a direct T-bill.
        treasuryRedemptions.push({ brokerage: 'schwab', cusip: symbol, date: date, quantity: Math.abs(quantity), faceValue: Math.abs(quantity), sourceRowIndex: record.__rowIndex });
        return;
      }

      if (IGNORED_ACTIONS.test(upperAction)) {
        return;
      }

      warnings.push(
        'Schwab: unrecognized activity "' + action + '" (' + date + ', ' + symbol +
        ', $' + amount.toFixed(2) + ') — not included in any income total.'
      );
      incomeEvents.push({ brokerage: 'schwab', date: date, symbol: symbol, action: action, amount: amount, category: 'unrecognized', sourceRowIndex: record.__rowIndex });
    });

    return { incomeEvents: incomeEvents, treasuryBuys: treasuryBuys, treasuryRedemptions: treasuryRedemptions, warnings: warnings };
  }

  // Parses the realized gain/loss export. Row 0 is a report-title line,
  // not a header — the real header is row 1. Unlike Fidelity, Schwab
  // gives an explicit Term column and explicit Wash Sale?/Disallowed Loss
  // columns, so wash-sale adjustment is implemented here.
  function parseSchwabGainLoss(csvText) {
    var rows = Csv.parseCsv(csvText);
    var records = Csv.rowsToObjects(rows, 1);

    var lots = [];

    records.forEach(function (record) {
      var symbol = (record['Symbol'] || '').trim();
      if (symbol === '') return; // blank trailing row

      var term = (record['Term'] || '').trim() === 'Short Term' ? 'ST' : 'LT';
      var isWashSale = (record['Wash Sale?'] || '').trim().toUpperCase() === 'YES';
      var disallowedLoss = isWashSale ? Csv.parseMoney(record['Disallowed Loss']) : 0;

      // Schwab shows "Cost Basis (CB)" as blank or '--' when it wasn't
      // reported to the IRS for this lot (e.g. shares transferred in from
      // elsewhere) — left as `null`, not defaulted to 0, so ui.js can show
      // it as an assumed-$0 gain, translucent, same as adapter-fidelity.js.
      var costBasisCell = (record['Cost Basis (CB)'] || '').trim();
      var costBasis = (costBasisCell === '' || costBasisCell === '-' || costBasisCell === '--') ? null : Csv.parseMoney(costBasisCell);

      lots.push({
        brokerage: 'schwab',
        symbol: symbol,
        dateAcquired: record['Opened Date'],
        dateSold: record['Closed Date'],
        proceeds: Csv.parseMoney(record['Proceeds']),
        costBasis: costBasis,
        term: term,
        washSaleDisallowed: disallowedLoss,
        source: 'schwab-gain-loss',
        sourceRowIndex: record.__rowIndex
      });
    });

    return { lots: lots };
  }

  // See adapter-fidelity.js's FORMATS comment for how ui.js uses this.
  var FORMATS = [
    {
      key: 'schwab-gainloss',
      label: 'Schwab — Realized Gain/Loss',
      detect: function (cells) { return !!cells['Cost Basis (CB)']; },
      parse: parseSchwabGainLoss
    },
    {
      key: 'schwab-transactions',
      label: 'Schwab — Transactions',
      detect: function (cells) { return !!cells['Fees & Comm']; },
      parse: parseSchwabTransactions
    }
  ];

  var AdapterSchwab = {
    parseSchwabTransactions: parseSchwabTransactions,
    parseSchwabGainLoss: parseSchwabGainLoss,
    formats: FORMATS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AdapterSchwab;
  } else {
    global.AdapterSchwab = AdapterSchwab;
  }
})(typeof window !== 'undefined' ? window : globalThis);
