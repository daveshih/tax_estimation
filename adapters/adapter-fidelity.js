// 2026 Tax Forecast Webapp — adapter-fidelity.js
//
// Parses Fidelity's exports into the normalized shapes transactions.js
// consumes. See the project notes for the exact headers this was built
// against (no sample data rows were available for the closed-lots export
// at build time — only the header — so parseFidelityClosedLots is
// unverified against a real row; parseFidelityActivity was built against
// a real sample row). parseFidelityTaxSummary (added 2026-12-03) is a
// cross-check-only aggregate report — see its own comment for why it
// never feeds the engine's totals directly.
//
// A "Download Transaction History" export with real Qualified
// Dividend/Interest Income distinctions was also added 2026-12-03, but
// moved out to adapter-download-history.js on 2026-12-03 once a real
// sample revealed it wasn't actually a Fidelity-specific layout — the
// export came from a Morgan Stanley/E*TRADE account, and the two
// brokerages apparently share this same column schema. See that module
// for the brokerage-detection logic this file no longer needs.

(function (global) {
  'use strict';

  var Csv = (typeof module !== 'undefined' && module.exports) ? require('../csv.js') : global.Csv;

  // PLACEHOLDERS — the user had no real sample action strings for interest,
  // capital gain distributions, or muni/treasury fund payouts at build
  // time (Fidelity's YTD export lumps all dividends together with no
  // qualified/non-qualified distinction, so there's no separate
  // "qualified dividend" pattern here — every dividend routes through the
  // Symbol Map). Confirm/replace these patterns against real Fidelity
  // activity once available. Anything that matches none of these is
  // flagged as unrecognized rather than guessed at.
  var FIDELITY_KEYWORDS = [
    { pattern: /DIVIDEND RECEIVED/, category: 'ordinary_dividend' },
    { pattern: /INTEREST/, category: 'interest' },
    { pattern: /CAPITAL GAIN DISTRIBUTION|LONG-TERM CAP GAIN|LT CAP GAIN/, category: 'capital_gain_distribution' },
    { pattern: /FOREIGN TAX PAID|TAX WITHHELD|RETURN OF CAPITAL/, category: 'ignore' },
    { pattern: /YOU BOUGHT|YOU SOLD|TRANSFERRED|DEPOSIT|WITHDRAWAL|JOURNAL|REINVESTMENT/, category: 'ignore' }
  ];

  function classifyFidelityAction(actionText) {
    var upper = (actionText || '').toUpperCase();
    for (var i = 0; i < FIDELITY_KEYWORDS.length; i++) {
      if (FIDELITY_KEYWORDS[i].pattern.test(upper)) return FIDELITY_KEYWORDS[i].category;
    }
    return 'unrecognized';
  }

  var DATE_PATTERN = /^\d{1,2}\/\d{1,2}\/\d{4}$/;

  function findRunDateHeaderRow(rows) {
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].indexOf('Run Date') !== -1) return i;
    }
    return -1;
  }

  // Parses the activity/transaction export. The header's row position
  // and exact column set both vary between accounts/downloads of this
  // same export (one real sample had it at row 0 with Account/Account
  // Number columns; another, 2026-12-03, had two blank lines first, no
  // Account columns, and an extra Cash Balance column) — found by
  // searching for "Run Date" instead of assuming row 0, the same
  // technique adapter-vanguard.js/adapter-download-history.js use for
  // their own variable-position headers. The file also has
  // disclaimer/footer text after the data, which this skips by
  // requiring Run Date to look like a date.
  function parseFidelityActivity(csvText) {
    var rows = Csv.parseCsv(csvText);
    var headerRowIndex = findRunDateHeaderRow(rows);

    if (headerRowIndex === -1) {
      return {
        incomeEvents: [],
        warnings: ['Fidelity: could not find the transaction table header ("Run Date" column) in this export.']
      };
    }

    var records = Csv.rowsToObjects(rows, headerRowIndex);

    var incomeEvents = [];
    var warnings = [];

    records.forEach(function (record) {
      var runDate = (record['Run Date'] || '').trim();
      if (!DATE_PATTERN.test(runDate)) return; // footer/disclaimer text, not a data row

      var action = record['Action'] || '';
      var symbol = (record['Symbol'] || '').trim();
      var amount = Csv.parseMoney(record['Amount']);
      var category = classifyFidelityAction(action);

      if (category === 'unrecognized') {
        warnings.push(
          'Fidelity: unrecognized activity "' + action + '" (' + runDate + ', ' + symbol +
          ', $' + amount.toFixed(2) + ') — not included in any income total.'
        );
      }

      incomeEvents.push({ brokerage: 'fidelity', date: runDate, symbol: symbol, action: action, amount: amount, category: category, sourceRowIndex: record.__rowIndex });
    });

    return { incomeEvents: incomeEvents, warnings: warnings };
  }

  // Fidelity's "Symbol(CUSIP)" field combines both into one string, e.g.
  // "AAPL (037833100)". Unverified against a real row at build time —
  // see module comment.
  function parseSymbolCusip(field) {
    var match = /^([^(]+?)\s*(?:\(([^)]+)\))?$/.exec((field || '').trim());
    if (!match) return { symbol: (field || '').trim(), cusip: '' };
    return { symbol: match[1].trim(), cusip: (match[2] || '').trim() };
  }

  // Parses the realized gain/loss export. Header is row 0. Term is
  // inferred from which of "Short-term gain/loss" / "Long-term gain/loss"
  // is populated — Fidelity's export has no separate term-label column
  // (unlike Schwab's). No wash-sale column exists in this export, so
  // washSaleDisallowed is always left undefined.
  function parseFidelityClosedLots(csvText) {
    var rows = Csv.parseCsv(csvText);
    var records = Csv.rowsToObjects(rows, 0);

    var lots = [];
    var warnings = [];

    records.forEach(function (record) {
      var symbolCusipField = record['Symbol(CUSIP)'];
      if (!symbolCusipField || symbolCusipField.trim() === '') return; // blank row
      // Defensive, by analogy with Schwab's gain/loss export (see
      // adapter-schwab.js's parseSchwabGainLoss) actually shipping a
      // "Total" grand-total row with this exact column populated, 2026-
      // 12-09 -- no real Fidelity closed-lots sample has confirmed this
      // export does the same (see this module's own top comment), but
      // skipping it costs nothing if it never occurs.
      if (/^total$/i.test(symbolCusipField.trim())) return;

      var parsed = parseSymbolCusip(symbolCusipField);
      var stCell = (record['Short-term gain/loss'] || '').trim();
      var ltCell = (record['Long-term gain/loss'] || '').trim();

      var term;
      if (stCell !== '' && stCell !== '-') {
        term = 'ST';
      } else if (ltCell !== '' && ltCell !== '-') {
        term = 'LT';
      } else {
        warnings.push('Fidelity: closed lot for ' + parsed.symbol + ' has no short-term or long-term gain/loss value — skipped.');
        return;
      }

      // Blank/'-' means Fidelity didn't report a cost basis for this lot
      // (common for shares transferred in from elsewhere) — left as
      // `null`, not defaulted to 0, so ui.js can tell "really $0" apart
      // from "unreported, assumed $0" and show the latter translucent —
      // see transactions.js's recognizedLotGain for why `null` already
      // computes the same $0-basis gain either way.
      var costBasisCell = (record['Cost basis'] || '').trim();
      var costBasis = (costBasisCell === '' || costBasisCell === '-') ? null : Csv.parseMoney(costBasisCell);

      var sharesCell = (record['Quantity'] || '').trim();

      lots.push({
        brokerage: 'fidelity',
        symbol: parsed.symbol,
        cusip: parsed.cusip,
        shares: sharesCell === '' ? null : Math.abs(Csv.parseMoney(sharesCell)),
        dateAcquired: record['Date acquired'],
        dateSold: record['Date sold'],
        proceeds: Csv.parseMoney(record['Proceeds']),
        costBasis: costBasis,
        term: term,
        washSaleDisallowed: undefined,
        source: 'fidelity-closed-lots',
        sourceRowIndex: record.__rowIndex
      });
    });

    return { lots: lots, warnings: warnings };
  }

  // "Tax Summary" export (e.g. "Tax_Summary_2026_Account_X00000001.csv") —
  // pre-aggregated YTD totals (Description,Amount rows), not per-symbol
  // transactions. By design (confirmed with the user 2026-12-03) this is
  // cross-check-only: it can't tell CA-exempt muni income apart from
  // out-of-state muni income the way the Symbol Map does from
  // transaction-level data, so importing it alongside a transaction file
  // for the same account and using both for real totals would
  // double-count. Its parse result carries a `crossCheck` key instead of
  // `incomeEvents`/`lots`, which ui.js's mergeImportResult routes to a
  // side-by-side comparison display rather than the engine's totals.
  function parseFidelityTaxSummary(csvText) {
    var rows = Csv.parseCsv(csvText);
    var lineItems = [];

    rows.forEach(function (row) {
      var description = (row[0] || '').replace(/^﻿/, '').trim();
      var amountRaw = (row[1] || '').trim();
      if (!description || !amountRaw) return;
      if (/^(N\/A|--|Unknown)$/i.test(amountRaw)) return; // not a numeric line item
      if (!/^[-$(0-9]/.test(amountRaw)) return; // not money-shaped (stray text/disclaimer rows)
      lineItems.push({ description: description, amount: Csv.parseMoney(amountRaw) });
    });

    function find(label) {
      var hit = lineItems.filter(function (item) { return item.description.replace(/^>+\s*/, '') === label; });
      return hit.length ? hit[0].amount : null;
    }

    return {
      crossCheck: {
        source: 'fidelity-tax-summary',
        lineItems: lineItems,
        nonQualifiedDividends: find('Non-qualified dividends'),
        qualifiedDividends: find('Qualified dividends'),
        capitalGainDistributions: find('Capital gain distributions')
      }
    };
  }

  // Registry ui.js's batch importer reads to detect + dispatch each
  // format, so adding/changing a Fidelity export shape never requires
  // touching ui.js — the detection signature lives with the parser it
  // belongs to. `detect` gets every distinct cell value found anywhere in
  // the file (a map for O(1) lookup, not an array) and must return a
  // boolean; `cells` keys are already trimmed. Order here only matters
  // relative to formats in THIS module — see ui.js's format registry
  // comment for the cross-module guarantee that makes order irrelevant
  // overall (each brokerage's signatures are mutually exclusive).
  var FORMATS = [
    {
      key: 'fidelity-lots',
      label: 'Fidelity — Realized Gain/Loss',
      detect: function (cells) { return !!cells['Symbol(CUSIP)']; },
      parse: parseFidelityClosedLots
    },
    {
      key: 'fidelity-tax-summary',
      label: 'Fidelity — Tax Summary (cross-check only)',
      detect: function (cells) { return !!(cells['Non-qualified dividends'] && cells['Qualified dividends']); },
      parse: parseFidelityTaxSummary
    },
    {
      key: 'fidelity-activity',
      label: 'Fidelity — Activity/Transactions',
      detect: function (cells) { return !!(cells['Run Date'] && cells['Action']); },
      parse: parseFidelityActivity
    }
  ];

  var AdapterFidelity = {
    classifyFidelityAction: classifyFidelityAction,
    parseFidelityActivity: parseFidelityActivity,
    parseFidelityClosedLots: parseFidelityClosedLots,
    parseFidelityTaxSummary: parseFidelityTaxSummary,
    formats: FORMATS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = AdapterFidelity;
  } else {
    global.AdapterFidelity = AdapterFidelity;
  }
})(typeof window !== 'undefined' ? window : globalThis);
