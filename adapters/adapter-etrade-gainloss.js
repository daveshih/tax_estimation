// 2026 Tax Forecast Webapp — adapter-etrade-gainloss.js
//
// Parses Morgan Stanley/E*TRADE's "Gains & Losses" export (preamble
// "Account Summary" and "SEARCH CRITERIA" tables, then a "TAXABLE G&L
// SUMMARY" total line, then the "TAXABLE G&L DETAILS" table this adapter
// actually reads). Two row-shapes were seen in real samples (2026-12-09)
// under the exact same header:
//
//   - A "detail" file: each symbol gets one aggregate row (Quantity/Date/
//     Cost/Share $ all "--", only the dollar totals filled in), followed
//     by one indented "Sell" row per individual lot (real acquired/sold
//     dates, Term given directly).
//   - A "summary" file: just the aggregate row per symbol, no "Sell" rows
//     under it at all — so no per-lot acquisition date exists for it.
//
// Both are handled by the same parse function rather than two separate
// formats: it groups rows under each symbol and uses the indented "Sell"
// rows when present (one lot each, discarding the aggregate so its
// dollars aren't double-counted), falling back to the aggregate row
// itself as a single lot (no dateAcquired) when none follow.
//
// The header has two columns both literally named "Date" (acquired, then
// sold) -- Csv.rowsToObjects keys by header name, so it would silently
// drop one under the other. This reads the raw rows by fixed column
// position instead, same reason adapter-download-history.js's "Amount $"
// handling exists.

(function (global) {
  'use strict';

  var Csv = (typeof module !== 'undefined' && module.exports) ? require('../csv.js') : global.Csv;

  var COL = {
    symbol: 0, quantity: 1, dateAcquired: 2, costPerShare: 3, totalCost: 4,
    dateSold: 5, pricePerShare: 6, proceeds: 7, gain: 8, deferredLoss: 9,
    term: 10, lotSelection: 11
  };

  function findDetailsHeaderRow(rows) {
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].indexOf('Lot Selection') !== -1) return i;
    }
    return -1;
  }

  function isBlankRow(row) {
    return !row || row.length === 0 || (row.length === 1 && row[0].trim() === '');
  }

  // '--' marks a column the aggregate row doesn't carry (no single date
  // applies to a rolled-up row covering multiple lots) — left as `null`,
  // same "don't fabricate a value" convention as a missing cost basis
  // elsewhere, so ui.js can tell "really unknown" apart from a real date.
  function cellOrNull(row, index) {
    var value = (row[index] || '').trim();
    return (value === '' || value === '--') ? null : value;
  }

  function buildLot(symbol, row, rowIndex) {
    var sharesCell = (row[COL.quantity] || '').trim();
    var termCell = (row[COL.term] || '').trim();
    return {
      brokerage: 'morganstanley-etrade',
      symbol: symbol,
      shares: sharesCell === '' ? null : Math.abs(Csv.parseMoney(sharesCell)),
      dateAcquired: cellOrNull(row, COL.dateAcquired),
      dateSold: cellOrNull(row, COL.dateSold),
      proceeds: Csv.parseMoney(row[COL.proceeds]),
      costBasis: Csv.parseMoney(row[COL.totalCost]),
      term: termCell === 'Short' ? 'ST' : 'LT',
      washSaleDisallowed: Csv.parseMoney(row[COL.deferredLoss]),
      source: 'morganstanley-etrade-gainloss',
      sourceRowIndex: rowIndex
    };
  }

  function parseEtradeGainLoss(csvText) {
    var rows = Csv.parseCsv(csvText);
    var headerRowIndex = findDetailsHeaderRow(rows);

    if (headerRowIndex === -1) {
      return {
        lots: [],
        warnings: ['Morgan Stanley/E*TRADE: could not find the "TAXABLE G&L DETAILS" table ("Lot Selection" column) in this export.']
      };
    }

    var lots = [];
    var i = headerRowIndex + 1;

    while (i < rows.length) {
      var row = rows[i];
      if (isBlankRow(row)) { i++; continue; }

      var col0 = (row[COL.symbol] || '').trim();
      if (col0 === 'Total') break; // grand-total row — end of the table
      if (/^sell$/i.test(col0)) { i++; continue; } // orphan lot row with no preceding symbol — shouldn't happen, skip defensively

      var symbol = col0;
      var aggregateRowIndex = i;
      var aggregateRow = row;
      var j = i + 1;
      var subRows = [];
      while (j < rows.length && !isBlankRow(rows[j]) && /^sell$/i.test((rows[j][COL.symbol] || '').trim())) {
        subRows.push({ row: rows[j], rowIndex: j });
        j++;
      }

      if (subRows.length > 0) {
        subRows.forEach(function (sub) { lots.push(buildLot(symbol, sub.row, sub.rowIndex)); });
      } else {
        lots.push(buildLot(symbol, aggregateRow, aggregateRowIndex));
      }
      i = j;
    }

    return { lots: lots };
  }

  // See adapter-fidelity.js's FORMATS comment for how ui.js uses this.
  var FORMATS = [
    {
      key: 'morganstanley-etrade-gainloss',
      label: 'Morgan Stanley/E*TRADE — Gains & Losses',
      detect: function (cells) { return !!(cells['Lot Selection'] && cells['Deferred Loss $']); },
      parse: parseEtradeGainLoss
    }
  ];

  var AdapterEtradeGainLoss = {
    parseEtradeGainLoss: parseEtradeGainLoss,
    formats: FORMATS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AdapterEtradeGainLoss;
  } else {
    global.AdapterEtradeGainLoss = AdapterEtradeGainLoss;
  }
})(typeof window !== 'undefined' ? window : globalThis);
