// 2026 Tax Forecast Webapp — adapter-download-history.js
//
// Parses the "Download Transaction History" CSV export (preamble lines
// like "All Transactions Activity Types" / "Account Activity for ... from
// Current Year", then an "Activity/Trade Date,...,Activity Type,...,
// Cusip,...,Amount $,..." table, then trailing disclaimer paragraphs).
//
// This isn't one brokerage's own format — it was first discovered
// 2026-12-03 in a Fidelity-labeled import, but a later sample with the
// same exact column layout and sample data turned out, per its own
// footer disclaimers, to be a Morgan Stanley/E*TRADE account. Fidelity
// and Morgan Stanley/E*TRADE apparently share this export layout (likely
// the same underlying clearing/reporting platform), so detection can't
// tell them apart by column signature alone — only the footer disclaimer
// text (when present) names the real brokerage. Per the user (2026-12-03):
// default to the generic "Fidelity/E*TRADE" label, and use the footer
// text to pick a more specific one when it's identifiable.

(function (global) {
  'use strict';

  var Csv = (typeof module !== 'undefined' && module.exports) ? require('../csv.js') : global.Csv;

  var DATE_PATTERN = /^\d{1,2}\/\d{1,2}\/\d{4}$/;

  var ACTIVITY_TYPES = {
    'Qualified Dividend': 'qualified_dividend',
    'Dividend': 'ordinary_dividend',
    'Interest Income': 'interest',
    'Bought': 'ignore',
    'Sold': 'ignore',
    'Security Sold': 'ignore',
    'Stock Split': 'ignore',
    'Cash Journal': 'ignore',
    'Online Transfer': 'ignore',
    'Transfer': 'ignore',
    'Funds Received': 'ignore',
    'Funds Transferred': 'ignore',
    'Service Fee': 'ignore'
  };

  // Checked in order against the raw file text (footer disclaimers are
  // ordinary CSV cells, so this is just a substring/regex search — no
  // need to isolate them). First match wins; falls back to the generic
  // default when the file names no brokerage at all.
  var BROKERAGE_MARKERS = [
    { pattern: /Morgan Stanley/i, key: 'morganstanley-etrade', label: 'Morgan Stanley/E*TRADE' }
  ];
  var DEFAULT_BROKERAGE = { key: 'fidelity-etrade', label: 'Fidelity/E*TRADE' };

  function detectBrokerage(csvText) {
    for (var i = 0; i < BROKERAGE_MARKERS.length; i++) {
      if (BROKERAGE_MARKERS[i].pattern.test(csvText)) return BROKERAGE_MARKERS[i];
    }
    return DEFAULT_BROKERAGE;
  }

  function findActivityTypeHeaderRow(rows) {
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].indexOf('Activity Type') !== -1) return i;
    }
    return -1;
  }

  function parseDownloadTransactionHistory(csvText) {
    var brokerage = detectBrokerage(csvText);
    var detectedLabel = brokerage.label + ' — Download Transaction History';

    var rows = Csv.parseCsv(csvText);
    var headerRowIndex = findActivityTypeHeaderRow(rows);

    if (headerRowIndex === -1) {
      return {
        incomeEvents: [],
        detectedLabel: detectedLabel,
        warnings: [brokerage.label + ' (Download Transaction History): could not find the transaction table header ("Activity Type" column) in this export.']
      };
    }

    var records = Csv.rowsToObjects(rows, headerRowIndex);
    var incomeEvents = [];
    var warnings = [];

    records.forEach(function (record) {
      var date = (record['Activity/Trade Date'] || '').trim();
      if (!DATE_PATTERN.test(date)) return; // footer/disclaimer text, not a data row

      var activityType = (record['Activity Type'] || '').trim();
      var symbol = (record['Symbol'] || '').trim();
      var amount = Csv.parseMoney(record['Amount $']);
      var category = Object.prototype.hasOwnProperty.call(ACTIVITY_TYPES, activityType)
        ? ACTIVITY_TYPES[activityType]
        : 'unrecognized';

      if (category === 'unrecognized') {
        warnings.push(
          brokerage.label + ' (Download Transaction History): unrecognized activity type "' + activityType + '" (' +
          date + ', ' + symbol + ', $' + amount.toFixed(2) + ') — not included in any income total.'
        );
      }
      if (category === 'ignore') return; // Bought/Sold/transfers etc. carry no income to record at all

      incomeEvents.push({ brokerage: brokerage.key, date: date, symbol: symbol, action: activityType, amount: amount, category: category, sourceRowIndex: record.__rowIndex });
    });

    return { incomeEvents: incomeEvents, detectedLabel: detectedLabel, warnings: warnings };
  }

  // See adapter-fidelity.js's FORMATS comment for how ui.js uses this.
  // `detectedLabel` on the parse result (read by ui.js's batch importer)
  // overrides this entry's static `label` once the brokerage is known.
  var FORMATS = [
    {
      key: 'download-history',
      label: DEFAULT_BROKERAGE.label + ' — Download Transaction History',
      detect: function (cells) { return !!(cells['Activity Type'] && cells['Cusip'] && cells['Amount $']); },
      parse: parseDownloadTransactionHistory
    }
  ];

  var AdapterDownloadHistory = {
    parseDownloadTransactionHistory: parseDownloadTransactionHistory,
    detectBrokerage: detectBrokerage,
    formats: FORMATS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AdapterDownloadHistory;
  } else {
    global.AdapterDownloadHistory = AdapterDownloadHistory;
  }
})(typeof window !== 'undefined' ? window : globalThis);
