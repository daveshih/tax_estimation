// 2026 Tax Forecast Webapp — ui.js
//
// Wires the DOM in index.html to the engine modules (config/federal/ca/
// roth) and the transaction-processing modules (csv/transactions/adapter-*).
// Everything recomputes live on any input change — that's the point: the
// whole app is meant to be a thing you poke at to see how shifting income
// sources, deductions, or a Roth conversion amount moves the tax number.
//
// State that isn't just a form field (the Symbol Map, imported brokerage
// data, the last computed needs-attention list) lives in `state` and is
// persisted to localStorage so closing the tab doesn't lose it. Every
// dropped file (brokerage export or dividend-schedule CSV alike) writes
// straight into the normal input fields immediately, no separate "Apply
// Imports" step -- there used to be one, but it only ever created an
// inconsistency (Transaction Detail and the chart already updated on
// drop either way; only the input fields waited), not real protection,
// since any later import-related edit already re-ran the same aggregation
// and overwrote those fields again regardless of whether "Apply" had
// been clicked. To undo an import now, remove the file (see
// removeImportedFile/removeAllImportedFiles) rather than editing the
// fields back by hand.

(function () {
  'use strict';

  var STORAGE_KEY = 'taxForecast2026';
  var PCT_FIELDS = ['qualifiedPct', 'usGovtObligationPct', 'caExemptMuniPct', 'outOfStateMuniPct', 'pabPct'];

  // The fields applyImports() writes into — shared with "Clear All
  // Imported Data" so clearing the imports also zeroes out exactly what
  // importing wrote, nothing more and nothing less.
  var IMPORT_WRITTEN_FIELDS = [
    'qualifiedDividends', 'nonQualifiedDividends', 'taxableInterest', 'capitalGainDistributions',
    'caTaxableOutOfStateMuniAndPAB', 'shortTermCapitalGainLoss', 'longTermCapitalGainLoss'
  ];

  var state = {
    symbolMap: {},
    imports: {
      saleLots: [],
      incomeEvents: [],
      treasuryBuys: [],
      treasuryRedemptions: [],
      adapterWarnings: [],
      pendingVanguardCostBasis: [],
      resolvedVanguardLots: [],
      dividendSchedule: {}, // SYMBOL -> {status, note, price, payDate, amountPerShare, confidence, sourceFile, sourceFileKey} — see adapter-dividend-schedule.js; applyImports() multiplies 'included' entries by state.holdings on every recompute
      taxSummaryCrossChecks: [], // never fed into totals — see adapter-fidelity.js's parseFidelityTaxSummary comment
      importedFiles: [], // [{key, filename, hash, formatLabel, importedAt}] — dedupe registry, see hashArrayBuffer/handleOneImportedFile
      duplicateOverrides: {}, // overrideKey -> true means "user says NOT a duplicate, include it" — see computeSuspectedDuplicates
      dividendScheduleFiles: [] // [{key, filename, hash, importedAt}] — dedupe registry for the Dividend Yield & Schedule upload, separate from importedFiles since this format no longer goes through the brokerage import box; see handleOneDividendScheduleFile
    },
    lastAggregation: null,
    holdings: [], // [{symbol, shares, value}] — share counts applyImports() multiplies the imported dividend schedule by; see projectDividendIncomeEvents
    rentalDepreciationAssumptions: null // read-through cache of TaxConfig.rental.depreciation — see getRentalDepreciationAssumptions
  };

  // ---------- small DOM/number helpers ----------

  function $(id) { return document.getElementById(id); }

  // A session-only (never saved to localStorage -- reloading the page
  // drops it, by design) safety net next to every "Remove" button in the
  // app. Removing a row never deletes it from the DOM -- it moves the
  // underlying data into one of the removedXxx lists below and re-renders,
  // so the row reappears grayed out (.removed-row) with its Remove button
  // disabled and a "Restore" button next to it, every removed row at once
  // (not just the latest). These lists are persisted (see
  // buildStateSnapshot/applyStateSnapshot) right alongside the live data,
  // so Restore keeps working across a reload too, not just within the
  // same session -- per the user, 2026-12-05: "I'm under the impression
  // that the original values are persisted in local storage anyways, so
  // let's now make it so that the Revert and Undo buttons always work.
  // Even across reloads." Each list holds {id, ...} entries; id (from
  // nextUndoId, itself reseeded past every persisted id on load -- see
  // seedNextUndoId) is how Restore finds the right one even if others
  // were removed first.
  var nextUndoId = 1;
  var removedHoldings = []; // {id, holding}
  var removedSymbolMapEntries = []; // {id, symbol, entry}
  var removedDividendScheduleEntries = {}; // SYMBOL -> entry (a symbol can only be live or removed, never both, so no id needed)
  var removedImportedFiles = []; // {id, fileMeta, label, saleLots, incomeEvents, treasuryBuys, treasuryRedemptions, pendingVanguardCostBasis, resolvedVanguardLots, taxSummaryCrossChecks}
  var removedDividendScheduleFiles = []; // {id, fileMeta, label, entries: {SYMBOL -> entry}} — file-level undo for the Dividend Yield & Schedule upload, alongside removedDividendScheduleEntries' per-symbol one above

  // Per-column sort/filter state for the Transaction Detail section's
  // tables (see buildSortFilterTable), keyed by table name (e.g.
  // 'sales', 'dividends') -- one shared table per transaction TYPE,
  // merging every imported file's rows of that type (the user, 2026-12-06:
  // "no longer group by source file ... have a section for Dividends,
  // Sales, Treasury Redemptions, Unrecognized, etc."), so each type's
  // table remembers its own sort/filter independently of the others.
  // Deliberately not part of `state`/persisted, same as chartFilter
  // below -- a display setting, not data. Reloading or removing one
  // file no longer resets this -- a merged table's sort/filter is a view
  // of every file's data, not any one file's, so one file reloading
  // shouldn't blow away how the user's looking at the rest.
  //
  // ui.filters[colIndex], when present, is one of:
  //   {mode: 'values', included: {<getValue()'s String() form>: true, ...}}
  //     -- an Excel/Sheets-style checkbox value filter (column's distinct
  //     value count was <= 30 when the dropdown was last opened); a
  //     value's absence from `included` means its rows are hidden.
  //   {mode: 'text', text: '...'}
  //     -- the free-text substring fallback (distinct values > 30, or
  //     the user typed into it before the column's cardinality was ever
  //     checked). Same case-insensitive substring match as before this
  //     feature became a per-column dropdown.
  // No entry at all means "not filtered on this column" -- same meaning
  // as before, just no longer spelled as an empty string.
  var transactionTableUiState = {};

  // Only one column header dropdown (see buildSortFilterTable) can be
  // open at a time, across every Transaction Detail table -- tracked
  // here so a click on a second column's header (or anywhere else) can
  // close whichever one is currently open before anything else happens.
  // The panel itself is appended to document.body (not the <th> it came
  // from) so it's never clipped by the table/<details> element's own
  // layout -- position is computed from the triggering header's own
  // bounding rect instead.
  var openColumnMenu = null; // {panel, th, close} or null

  function closeOpenColumnMenu() {
    if (!openColumnMenu) return;
    openColumnMenu.panel.remove();
    openColumnMenu = null;
  }

  // Wired once, in init() -- closes whatever column-header dropdown is
  // open on any click outside it, Escape, or scroll/resize (a floating,
  // position:fixed panel would otherwise drift away from the header it
  // belongs to, or just sit there over unrelated UI the user clicked
  // into).
  function wireColumnMenuGlobalHandlers() {
    document.addEventListener('click', function (e) {
      if (!openColumnMenu) return;
      if (openColumnMenu.panel.contains(e.target) || openColumnMenu.th.contains(e.target)) return;
      closeOpenColumnMenu();
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeOpenColumnMenu();
    });
    // Capture-phase so a scroll anywhere on the page is seen here even
    // though 'scroll' doesn't bubble -- but that also means scrolling
    // the panel's OWN value-list (col-menu-value-list, see
    // buildValueListFilter) fires this too, since capture-phase listeners
    // see an event on the way down to its target regardless of bubbling.
    // Without excluding that, trying to scroll a long enumerated-value
    // checkbox list closed the dropdown on the very first scroll tick.
    window.addEventListener('scroll', function (e) {
      if (openColumnMenu && openColumnMenu.panel.contains(e.target)) return;
      closeOpenColumnMenu();
    }, true);
    window.addEventListener('resize', closeOpenColumnMenu);
  }

  // Per-transaction Remove (as opposed to the whole-file Remove above):
  // the record itself is spliced out of its live state.imports array (so
  // it stops counting toward totals) but kept right here, marked with
  // `_removed`/`_removedId`/`_removedBucket` on the record object itself --
  // buildTransactionDetailGroups folds these back into their original
  // file's group so they keep rendering (grayed out, Remove disabled,
  // Undo active) in their original place, same as a live record.
  var removedTransactionRecords = [];
  var TRANSACTION_RECORD_BUCKETS = {
    saleLots: function () { return state.imports.saleLots; },
    resolvedVanguardLots: function () { return state.imports.resolvedVanguardLots; },
    incomeEvents: function () { return state.imports.incomeEvents; },
    treasuryRedemptions: function () { return state.imports.treasuryRedemptions; },
    pendingVanguardCostBasis: function () { return state.imports.pendingVanguardCostBasis; }
  };

  function removeTransactionRecord(bucket, record) {
    var arr = TRANSACTION_RECORD_BUCKETS[bucket]();
    var idx = arr.indexOf(record);
    if (idx === -1) return;
    arr.splice(idx, 1);
    record._removed = true;
    record._removedId = nextUndoId++;
    record._removedBucket = bucket;
    removedTransactionRecords.push(record);
    applyImports();
  }

  function undoRemovedTransactionRecord(record) {
    removedTransactionRecords = removedTransactionRecords.filter(function (r) { return r !== record; });
    var bucket = record._removedBucket;
    delete record._removed;
    delete record._removedId;
    delete record._removedBucket;
    TRANSACTION_RECORD_BUCKETS[bucket]().push(record);
    applyImports();
  }

  // recordId's numeric suffix (assigned in import/row order by
  // tagRecordsWithSource) reconstructs each file's original row order --
  // used both to sort Sales/Treasury Redemptions (which have no natural
  // sort key of their own) and as sortByDate's tiebreaker below, so two
  // records sharing the same date keep their original relative order
  // instead of a removed-then-reinserted one jumping past its same-date
  // neighbor.
  function recordOrderNum(recordId) {
    var m = /(\d+)$/.exec(recordId || '');
    return m ? parseInt(m[1], 10) : 0;
  }

  // record._original (see tagRecordsWithSource) is a snapshot of every
  // field exactly as imported; `fields` is just the subset this row type
  // actually lets you edit, so Revert never touches recordId/sourceFile/
  // internal bookkeeping even though those live on the same object.
  function isRecordEdited(record, fields) {
    if (!record._original) return false;
    return fields.some(function (f) { return record[f] !== record._original[f]; });
  }
  function revertRecord(record, fields) {
    fields.forEach(function (f) { record[f] = record._original[f]; });
  }

  // Highlights a single editable field (input/select) when its current
  // value no longer matches the original imported value, so a changed
  // field is visible without checking the whole row against its Revert
  // button -- per the user, 2026-12-05: "If a field is edited, give that
  // field a special UI treatment... If I hover over an edited field, a
  // small modal (or tooltip) should pop up displaying the original,
  // imported value." Hovering shows record._original[field] (same
  // source Revert itself uses), never an intermediate edit. No-op when
  // the record has no _original to compare against (e.g. a hand-typed
  // pendingVanguardCostBasis field -- see buildPendingCostBasisRow's own
  // comment) or the field hasn't actually changed -- so re-editing a
  // field back to its original value (re-run on the next render, since
  // every edit's change handler already calls applyImports) drops the
  // highlight, same as it drops the row's Revert button.
  function markEditedField(el, record, field, formatOriginal) {
    if (!record._original) return;
    var original = record._original[field];
    if (record[field] === original) return;
    el.classList.add('edited-field');
    var shown = formatOriginal ? formatOriginal(original) : (original == null || original === '' ? '(blank)' : original);
    el.title = 'Imported value: ' + shown;
  }

  // Shared action cell for every editable transaction row: a removed
  // record (record._removed) gets a disabled Remove + active Undo; a live
  // record gets Remove, plus Revert when any editable field differs from
  // its original imported value.
  function buildTransactionActionCell(record, fields, onRemove) {
    var td = document.createElement('td');
    if (record._removed) {
      var removeBtnDisabled = document.createElement('button');
      removeBtnDisabled.className = 'small';
      removeBtnDisabled.textContent = 'Remove';
      removeBtnDisabled.disabled = true;
      td.appendChild(removeBtnDisabled);
      td.appendChild(document.createTextNode(' '));
      var undoBtn = document.createElement('button');
      undoBtn.className = 'small';
      undoBtn.textContent = 'Restore';
      undoBtn.addEventListener('click', function () { undoRemovedTransactionRecord(record); });
      td.appendChild(undoBtn);
      return td;
    }
    if (isRecordEdited(record, fields)) {
      var revertBtn = document.createElement('button');
      revertBtn.className = 'small';
      revertBtn.textContent = 'Revert';
      revertBtn.title = 'Restore this transaction\'s original imported values.';
      revertBtn.addEventListener('click', function () {
        revertRecord(record, fields);
        applyImports();
      });
      td.appendChild(revertBtn);
      td.appendChild(document.createTextNode(' '));
    }
    var removeBtn = document.createElement('button');
    removeBtn.className = 'small';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', onRemove);
    td.appendChild(removeBtn);
    return td;
  }

  // Csv.parseMoney (not parseFloat) because money-formatted fields (see
  // wireMoneyInputFormatting) display as "$1,234.56" — parseFloat would
  // choke on the "$" and return NaN. Handles plain numbers identically.
  function num(id) {
    var el = $(id);
    return el ? Csv.parseMoney(el.value) : 0;
  }

  function round2(n) { return Math.round(n * 100) / 100; }

  function fmtMoney(n) {
    var sign = n < 0 ? '-' : '';
    return sign + '$' + Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtPct(n) { return (n * 100).toFixed(2) + '%'; }

  // Rough width estimate for a right-aligned SVG y-axis money label (no DOM
  // measureText available at chart-build time) -- sans-serif digits/
  // punctuation average ~0.6em per character at a given font-size. Used to
  // size a chart's left margin so a label's leading "$" (or "-$") isn't
  // clipped by the SVG viewport's left edge once the axis reaches 6+
  // figures (the user, 2026-12-07: "the $ sign gets truncated" on the Gains
  // and Losses chart).
  function estimateMoneyLabelWidth(text, fontSize) {
    return text.length * fontSize * 0.6;
  }

  function setFieldValue(id, value) {
    var el = $(id);
    if (!el) return;
    el.value = el.classList.contains('money-input') ? fmtMoney(round2(value)) : round2(value);
  }

  // ---------- money-formatted text inputs ----------
  //
  // `.money-input` fields are type="text" (not type="number" — that
  // can't hold "$"/"," characters at all) that display formatted
  // ($1,234.56) while blurred and a plain editable number while
  // focused. The canonical value is always read back out through
  // Csv.parseMoney (see num()), which handles either state, so the
  // persistence layer (collectFieldValues/restoreFieldValues) can keep
  // reading/writing el.value directly with no special-casing.
  function formatMoneyInput(el) {
    if (el.value.trim() === '') return; // optional fields (e.g. a holding's value) stay blank, not "$0.00"
    el.value = fmtMoney(Csv.parseMoney(el.value));
  }

  function unformatMoneyInput(el) {
    if (el.value.trim() === '') return;
    el.value = String(round2(Csv.parseMoney(el.value)));
  }

  function formatAllMoneyInputs() {
    document.querySelectorAll('input.money-input').forEach(function (el) {
      if (document.activeElement !== el) formatMoneyInput(el);
    });
  }

  // Delegated on document (not per-field) so it also covers money-input
  // fields created later by the Holdings/Estimated Payments row builders
  // without any extra wiring there.
  function wireMoneyInputFormatting() {
    document.addEventListener('focusin', function (e) {
      if (e.target.classList && e.target.classList.contains('money-input')) unformatMoneyInput(e.target);
    });
    document.addEventListener('focusout', function (e) {
      if (e.target.classList && e.target.classList.contains('money-input')) formatMoneyInput(e.target);
    });
  }

  // An always-visible explanation line, shown directly under the label it
  // explains rather than hidden behind a hover — the user tried the hover
  // (title-attribute) version first and preferred this. Plugs in the real
  // numbers behind a calculated value, not just the formula's shape.
  function explainNote(text) {
    return '<div class="calc-explain">' + escapeHtml(text) + '</div>';
  }

  // Which line of the actual IRS/FTB form each Results row corresponds to —
  // verified against the 2025 Form 1040/540 instructions (2026 forms aren't
  // published yet; the IRS/FTB line layout is normally stable year to year,
  // though note 1040 lines 12/13 grew letter-suffixed sub-lines for 2025's
  // new OBBBA deductions). Several app rows are internal splits that don't
  // have their own line on the real form (e.g. the ordinary/LTCG taxable
  // income split happens inside the Qualified Dividends and Capital Gain
  // Tax Worksheet, not on the 1040 itself) — those say so rather than
  // inventing a line number.
  var FORM_REF = {
    federalOrdinaryIncome: 'Form 1040 lines 1a, 2b, 3b−3a, 4b, 7a (ordinary part), 8',
    federalLtcgIncome: 'Form 1040 line 3a + LTCG part of line 7a',
    federalAgi: 'Form 1040, Line 11',
    federalDeduction: 'Form 1040, Line 12e (Schedule A if itemizing)',
    federalOrdinaryTaxableIncome: 'Not its own line — one split from the Qualified Dividends and Capital Gain Tax Worksheet (1040 instructions)',
    federalLtcgTaxableIncome: 'Not its own line — the other split from that same worksheet',
    federalOrdinaryTax: 'Not its own line — combines into Form 1040, Line 16',
    federalLtcgTax: 'Not its own line — combines into Form 1040, Line 16',
    federalNiit: 'Form 8960, Line 17 → Schedule 2, Line 12 → Form 1040, Line 23',
    federalCarryforward: 'Not on Schedule D itself — its Capital Loss Carryover Worksheet',
    federalTotalTax: '≈ Form 1040, Line 24 (assumes no other credits/taxes this app doesn\'t model)',
    caGrossIncome: 'Form 540, Line 17',
    caDeduction: 'Form 540, Line 18',
    caTaxableIncome: 'Form 540, Line 19',
    caBracketTax: 'Form 540, Line 31',
    caExemptionCredit: 'Form 540, Line 32',
    caMhst: 'Form 540, Line 62 (renamed Behavioral Health Services Tax for 2025+)',
    caCarryforward: 'Not on Form 540 itself — CA Schedule D (540) Capital Loss Carryover Worksheet',
    caTotalTax: '≈ Form 540, Line 64 (assumes no AMT or other credits this app doesn\'t model)',
    combinedTotal: 'Not an IRS/FTB line — this app\'s own federal + CA total',
    effectiveRate: 'Not an IRS/FTB line — this app\'s own calculation'
  };

  function formRef(key) {
    return '<span class="form-ref">' + escapeHtml(FORM_REF[key]) + '</span>';
  }

  // SHA-256 of a file's raw bytes, via the browser's built-in Web Crypto —
  // no library. Used (with the filename) as a dedupe key so re-dropping
  // the same export doesn't double-count it; see handleOneImportedFile.
  function hashArrayBuffer(buffer) {
    return crypto.subtle.digest('SHA-256', buffer).then(function (hashBuffer) {
      var bytes = new Uint8Array(hashBuffer);
      var hex = '';
      for (var i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
      return hex;
    });
  }

  // Every export in this app (state backup, the full report, the
  // generated holdings.csv) is a client-side file download — no server to
  // send anything to. A throwaway <a download> is the standard way to do
  // that from plain JS.
  function triggerDownload(filename, content, mimeType) {
    var blob = new Blob([content], { type: mimeType });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // ---------- reading the form into engine input shapes ----------

  function computeNetRentalIncome() {
    var gross = num('rentalGrossIncome');
    var expenses = num('rentalMortgageInterest') + num('rentalInsurance') + num('rentalHoa') +
      num('rentalPropertyTax') + num('rentalRepairs') + num('rentalPropertyManagement') + num('rentalDepreciation');
    return gross - expenses;
  }

  // Horizontal add/subtract bar list (buildFlowStepsHtml below) rather than
  // the vertical walk charts "How This Adds Up" uses — this is the answer
  // to "where did Net Rental Income come from": every expense line that
  // was subtracted, in one glance, inline with the rental section itself.
  function renderRentalFlow() {
    $('rental-flow').innerHTML = buildFlowStepsHtml([
      { label: 'Gross rental income', amount: num('rentalGrossIncome'), kind: 'add' },
      { label: 'Mortgage interest', amount: -num('rentalMortgageInterest'), kind: 'subtract' },
      { label: 'Insurance', amount: -num('rentalInsurance'), kind: 'subtract' },
      { label: 'HOA dues', amount: -num('rentalHoa'), kind: 'subtract' },
      { label: 'Property tax', amount: -num('rentalPropertyTax'), kind: 'subtract' },
      { label: 'Repairs & maintenance', amount: -num('rentalRepairs'), kind: 'subtract' },
      { label: 'Property management', amount: -num('rentalPropertyManagement'), kind: 'subtract' },
      { label: 'Depreciation', amount: -num('rentalDepreciation'), kind: 'subtract' },
      { label: 'Net rental income', amount: computeNetRentalIncome(), kind: 'result' }
    ]);
  }

  // Building basis/placed-in-service date are one specific property's
  // data, not a shared tax-law constant — see me.local.example.js.
  // me.local.js, if present, is always the source of truth for this
  // page load, and gets read-through cached into state (localStorage) so
  // a later load with that file missing (different machine, or deleted)
  // still falls back to the last-known values instead of losing them
  // outright. Returns null when neither is available — callers treat
  // that as "no default to show", not an error.
  function getRentalDepreciationAssumptions() {
    if (TaxConfig.rental && TaxConfig.rental.depreciation) {
      state.rentalDepreciationAssumptions = TaxConfig.rental.depreciation;
    }
    return state.rentalDepreciationAssumptions || null;
  }

  // The Depreciation field's default, when one is available, is
  // config-derived, not arbitrary — this is the "where did this number
  // come from" explanation the field itself can't show on its own.
  // Always-visible text below the field, same pattern as the Results
  // section's explainNote. Must run after loadState() so the read-through
  // fallback above has whatever was cached from a previous load, and
  // takes loadState()'s return value so it only pre-fills the field on a
  // genuinely fresh profile (nothing saved yet) — once there's any saved
  // state, even a 0 the user typed is left alone, not overwritten back to
  // the config default on every load.
  function wireRentalDepreciationTooltip(hadSavedState) {
    var dep = getRentalDepreciationAssumptions();
    var note = $('rental-depreciation-note');
    if (!dep) { note.textContent = ''; return; }
    if (!hadSavedState) setFieldValue('rentalDepreciation', dep.annualDepreciation);
    note.textContent = 'Default = ' + fmtMoney(dep.buildingBasis) + ' building basis ÷ ' + dep.usefulLifeYears +
      '-year useful life (' + dep.method + '), placed in service ' + dep.placedInServiceDate +
      ' = ' + fmtMoney(dep.annualDepreciation) + '/yr. Overridable — type a different number if yours differs.';
  }

  // Sums whichever CA quarterly estimated-payment amounts (from the
  // Estimated Tax Payments section) were actually cash-paid during calendar
  // year 2026 -- these belong in the federal SALT "state income tax paid"
  // figure too, same as withholding would, and reading them here (rather
  // than asking the user to re-type the total into the Deductions field)
  // avoids the two sections silently drifting out of sync. Q4's own
  // statutory due date is 2027-01-15 -- a full year after Q1-Q3 -- so
  // unless its "Date paid" field says otherwise, it's assumed paid on time
  // in 2027 and excluded from 2026's deduction (the user, 2026-12-10:
  // "should it actually count the Q4 payment if it wasn't made in 2026?").
  // Paying Q4 early (recording a 2026 date) is what makes it count this
  // year instead -- a real, if unusual, year-end tax-planning move.
  function computeCaEstimatedPaymentsTotal() {
    var total = 0;
    for (var i = 1; i <= 4; i++) {
      var amount = num('caQ' + i + 'Amount');
      if (!amount) continue;
      var dateEl = $('caQ' + i + 'Date');
      var paidDate = (dateEl && dateEl.value) || TaxConfig.estimatedPayments.dueDates[i - 1];
      if (paidDate.slice(0, 4) === '2026') total += amount;
    }
    return total;
  }

  function buildFederalInput() {
    return {
      filingStatus: $('filingStatus').value,
      wages: num('wages'),
      rothConversionAmount: num('rothConversionAmount'),
      qualifiedDividends: num('qualifiedDividends'),
      nonQualifiedDividends: num('nonQualifiedDividends'),
      taxableInterest: num('taxableInterest'),
      netRentalIncome: computeNetRentalIncome(),
      otherOrdinaryIncome: num('otherOrdinaryIncome'),
      capitalGainDistributions: num('capitalGainDistributions'),
      shortTermCapitalGainLoss: num('shortTermCapitalGainLoss'),
      longTermCapitalGainLoss: num('longTermCapitalGainLoss'),
      stLossCarryover: num('stLossCarryover'),
      ltLossCarryover: num('ltLossCarryover'),
      itemizedDeductionInputs: {
        mortgageInterest: num('mortgageInterest'),
        mortgageInterestSecondHome: num('mortgageInterestSecondHome'),
        propertyTax: num('propertyTax'),
        propertyTaxSecondHome: num('propertyTaxSecondHome'),
        // Withholding/other direct payments (the field itself) + CA
        // quarterly estimated payments (from the Estimated Tax Payments
        // section) + any 2025 CA balance actually paid in 2026 -- a
        // refund (a negative value in that field) is excluded here since
        // it doesn't reduce what was paid in 2026 (see that field's note).
        stateIncomeTaxPaid: num('stateIncomeTaxPaid') + computeCaEstimatedPaymentsTotal() + Math.max(0, num('ca2025BalanceOrRefund')),
        salesTaxDeduction: num('salesTaxDeduction'),
        charitableContributions: num('charitableContributions')
      }
    };
  }

  function buildCaInput() {
    var fed = buildFederalInput();
    return {
      filingStatus: fed.filingStatus,
      wages: fed.wages,
      rothConversionAmount: fed.rothConversionAmount,
      qualifiedDividends: fed.qualifiedDividends,
      nonQualifiedDividends: fed.nonQualifiedDividends,
      taxableInterest: fed.taxableInterest,
      caTaxableOutOfStateMuniAndPAB: num('caTaxableOutOfStateMuniAndPAB'),
      netRentalIncome: fed.netRentalIncome,
      otherOrdinaryIncome: fed.otherOrdinaryIncome,
      capitalGainDistributions: fed.capitalGainDistributions,
      shortTermCapitalGainLoss: fed.shortTermCapitalGainLoss,
      longTermCapitalGainLoss: fed.longTermCapitalGainLoss,
      stLossCarryover: fed.stLossCarryover,
      ltLossCarryover: fed.ltLossCarryover,
      itemizedDeductionInputs: {
        mortgageInterest: fed.itemizedDeductionInputs.mortgageInterest,
        mortgageInterestSecondHome: fed.itemizedDeductionInputs.mortgageInterestSecondHome,
        propertyTax: fed.itemizedDeductionInputs.propertyTax,
        propertyTaxSecondHome: fed.itemizedDeductionInputs.propertyTaxSecondHome,
        charitableContributions: fed.itemizedDeductionInputs.charitableContributions
      },
      dependents: num('dependents')
    };
  }

  // ---------- results + bracket waterfall rendering ----------

  function row(label, value, isTotal) {
    return '<tr' + (isTotal ? ' class="total-row"' : '') + '><td>' + label + '</td><td class="num">' + value + '</td></tr>';
  }

  function sectionHeader(label) {
    return '<tr><th colspan="2">' + label + '</th></tr>';
  }

  // ---------- explanatory tooltips (provenance for calculated fields) ----------
  //
  // One explain* function per calculated row below, each assembling a
  // plain sentence with the REAL numbers plugged in (not just the
  // formula's shape) from values the engines already computed — no tax
  // math is re-derived here, only arithmetic already done elsewhere
  // (addition/subtraction of numbers already on federalResult/caResult)
  // assembled into a readable sentence. Rendered via explainNote() as a
  // native `title` tooltip next to the row's label.

  function explainFederalOrdinaryIncome(input, result) {
    var cg = result.capitalGains;
    var text = 'Wages ' + fmtMoney(input.wages) + ' + Roth conversion ' + fmtMoney(input.rothConversionAmount) +
      ' + non-qualified dividends ' + fmtMoney(input.nonQualifiedDividends) + ' + taxable interest ' + fmtMoney(input.taxableInterest) +
      ' + net rental income ' + fmtMoney(input.netRentalIncome) + ' + other ordinary income ' + fmtMoney(input.otherOrdinaryIncome) +
      ' + net capital gain taxed at ordinary rates ' + fmtMoney(cg.ordinaryRateGain);
    if (cg.ordinaryIncomeOffset > 0) {
      text += ' − capital-loss offset ' + fmtMoney(cg.ordinaryIncomeOffset) + ' (up to ' + fmtMoney(TaxConfig.federal.capitalLossOrdinaryOffsetCap) + '/yr)';
    }
    return text + ' = ' + fmtMoney(result.ordinaryIncome) + '.';
  }

  function explainFederalLtcgIncome(input, result) {
    return 'Qualified dividends ' + fmtMoney(input.qualifiedDividends) + ' + capital gain distributions ' + fmtMoney(input.capitalGainDistributions) +
      ' + net long-term capital gain taxed at LTCG rates ' + fmtMoney(result.capitalGains.ltcgRateGain) + ' = ' + fmtMoney(result.ltcgIncome) + '.';
  }

  function explainFederalAgi(result) {
    return 'Ordinary income ' + fmtMoney(result.ordinaryIncome) + ' + LTCG/qualified-dividend income ' + fmtMoney(result.ltcgIncome) +
      ' = ' + fmtMoney(result.agi) + '.';
  }

  function explainFederalDeduction(input, result) {
    var d = result.deduction;
    var ii = input.itemizedDeductionInputs;
    var itemizedParts = 'mortgage interest ' + fmtMoney(ii.mortgageInterest) + ' primary + ' + fmtMoney(ii.mortgageInterestSecondHome) +
      ' second home + SALT (property tax ' + fmtMoney(ii.propertyTax) + ' primary + ' + fmtMoney(ii.propertyTaxSecondHome) +
      ' second home, plus the larger of state income/sales tax, capped combined at ' + fmtMoney(TaxConfig.federal.saltCap) +
      ') + charitable contributions ' + fmtMoney(ii.charitableContributions);
    return 'Standard deduction ' + fmtMoney(d.standardDeduction) + ' vs. itemized (' + itemizedParts + ' = ' + fmtMoney(d.itemizedDeduction) +
      ') — using the larger one' + (d.isItemizing ? ', itemized' : ', standard') + ': ' + fmtMoney(d.amountUsed) + '.';
  }

  function explainFederalOrdinaryTaxableIncome(result) {
    return 'Ordinary income ' + fmtMoney(result.ordinaryIncome) + ' − deduction ' + fmtMoney(result.deduction.amountUsed) +
      ' (floored at $0) = ' + fmtMoney(result.ordinaryTaxableIncome) + '.';
  }

  function explainFederalLtcgTaxableIncome(result) {
    var leftover = Math.max(0, result.deduction.amountUsed - result.ordinaryIncome);
    return 'LTCG/qualified-dividend income ' + fmtMoney(result.ltcgIncome) +
      (leftover > 0 ? ', minus ' + fmtMoney(leftover) + ' of deduction left over after zeroing out ordinary income,' : '') +
      ' = ' + fmtMoney(result.ltcgTaxableIncome) + '.';
  }

  function explainFederalOrdinaryTax(result) {
    return 'Marginal-bracket tax on ' + fmtMoney(result.ordinaryTaxableIncome) + ' of ordinary taxable income = ' + fmtMoney(result.ordinaryTax) +
      ' — see Federal Bracket Breakdown below for the per-bracket math.';
  }

  function explainFederalLtcgTax(result) {
    return 'Marginal-bracket tax on ' + fmtMoney(result.ltcgTaxableIncome) + ' of LTCG/qualified-dividend taxable income, stacked on top of ' +
      fmtMoney(result.ordinaryTaxableIncome) + ' of ordinary taxable income, = ' + fmtMoney(result.ltcgTax) + ' — see Federal Bracket Breakdown below.';
  }

  function explainFederalNiit(input, result) {
    var threshold = TaxConfig.federal.niit.threshold[input.filingStatus];
    var excessMagi = Math.max(0, result.agi - threshold);
    return 'Net investment income ' + fmtMoney(result.netInvestmentIncome) + ' vs. AGI ' + fmtMoney(result.agi) + ' − threshold ' + fmtMoney(threshold) +
      ' = ' + fmtMoney(excessMagi) + ' over; ' + fmtPct(TaxConfig.federal.niit.rate) + ' × the lesser of the two = ' + fmtMoney(result.niit) + '.';
  }

  function explainCarryforward(result) {
    return 'This year\'s net realized capital loss exceeding the ' + fmtMoney(TaxConfig.federal.capitalLossOrdinaryOffsetCap) +
      '/yr ordinary-income offset carries forward: ' + fmtMoney(result.capitalGains.carryforwardLoss) + '.';
  }

  function explainFederalTotalTax(result) {
    return 'Tax on ordinary income ' + fmtMoney(result.ordinaryTax) + ' + tax on LTCG/qualified dividends ' + fmtMoney(result.ltcgTax) +
      ' + NIIT ' + fmtMoney(result.niit) + ' = ' + fmtMoney(result.totalTax) + '.';
  }

  function explainCaGrossIncome(input, result) {
    var cg = result.capitalGains;
    var text = 'Wages ' + fmtMoney(input.wages) + ' + Roth conversion ' + fmtMoney(input.rothConversionAmount) +
      ' + qualified dividends ' + fmtMoney(input.qualifiedDividends) + ' + non-qualified dividends ' + fmtMoney(input.nonQualifiedDividends) +
      ' + taxable interest ' + fmtMoney(input.taxableInterest) + ' + CA-taxable out-of-state muni/PAB interest ' + fmtMoney(input.caTaxableOutOfStateMuniAndPAB) +
      ' + net rental income ' + fmtMoney(input.netRentalIncome) + ' + other ordinary income ' + fmtMoney(input.otherOrdinaryIncome) +
      ' + capital gain distributions ' + fmtMoney(input.capitalGainDistributions) + ' + net capital gain (CA doesn\'t split ST/LT) ' + fmtMoney(cg.netGain);
    if (cg.ordinaryIncomeOffset > 0) text += ' − capital-loss offset ' + fmtMoney(cg.ordinaryIncomeOffset);
    return text + ' = ' + fmtMoney(result.caGrossIncome) + '.';
  }

  function explainCaDeduction(input, result) {
    var d = result.deduction;
    var ii = input.itemizedDeductionInputs;
    return 'Standard deduction ' + fmtMoney(d.standardDeduction) + ' vs. itemized (mortgage interest ' + fmtMoney(ii.mortgageInterest) +
      ' primary + ' + fmtMoney(ii.mortgageInterestSecondHome) + ' second home + property tax ' + fmtMoney(ii.propertyTax) +
      ' primary + ' + fmtMoney(ii.propertyTaxSecondHome) + ' second home + charitable contributions ' + fmtMoney(ii.charitableContributions) +
      ' = ' + fmtMoney(d.itemizedDeduction) + '; CA allows no state-income/sales-tax deduction at all, unlike federal) — using the larger one' +
      (d.isItemizing ? ', itemized' : ', standard') + ': ' + fmtMoney(d.amountUsed) + '.';
  }

  function explainCaTaxableIncome(result) {
    return 'CA gross income ' + fmtMoney(result.caGrossIncome) + ' − deduction ' + fmtMoney(result.deduction.amountUsed) +
      ' (floored at $0) = ' + fmtMoney(result.caTaxableIncome) + '.';
  }

  function explainCaBracketTax(result) {
    return 'Marginal-bracket tax on ' + fmtMoney(result.caTaxableIncome) + ' of CA taxable income = ' + fmtMoney(result.bracketTax) +
      ' — see California Bracket Breakdown below.';
  }

  function explainCaExemptionCredit(caInput) {
    var base = TaxConfig.ca.exemptionCredit[caInput.filingStatus];
    var dependents = caInput.dependents || 0;
    var perDependent = TaxConfig.ca.exemptionCredit.dependent;
    return 'Base credit (' + (caInput.filingStatus === 'mfj' ? 'MFJ' : 'Single') + ') ' + fmtMoney(base) +
      (dependents > 0 ? ' + ' + dependents + ' dependent(s) × ' + fmtMoney(perDependent) + ' = ' + fmtMoney(dependents * perDependent) : '') +
      ' = ' + fmtMoney(base + dependents * perDependent) + ' (Form 540 line 32 — reduces tax owed, not taxable income).';
  }

  function explainCaMhst(result) {
    var threshold = TaxConfig.ca.mentalHealthSurcharge.threshold;
    var excess = Math.max(0, result.caTaxableIncome - threshold);
    return fmtPct(TaxConfig.ca.mentalHealthSurcharge.rate) + ' × (CA taxable income ' + fmtMoney(result.caTaxableIncome) + ' − ' + fmtMoney(threshold) +
      ' threshold) = ' + fmtPct(TaxConfig.ca.mentalHealthSurcharge.rate) + ' × ' + fmtMoney(excess) + ' = ' + fmtMoney(result.mentalHealthSurcharge) +
      '. Threshold is not doubled for MFJ.';
  }

  function explainCaTotalTax(result) {
    return 'Bracket tax ' + fmtMoney(result.bracketTax) + ' − exemption credit ' + fmtMoney(result.exemptionCredit) + ' (floored at $0) = ' +
      fmtMoney(result.taxAfterCredit) + ', + Mental Health Services Tax ' + fmtMoney(result.mentalHealthSurcharge) + ' = ' + fmtMoney(result.totalTax) + '.';
  }

  function explainCombinedTotal(federalResult, caResult) {
    return 'Federal ' + fmtMoney(federalResult.totalTax) + ' + CA ' + fmtMoney(caResult.totalTax) + ' = ' + fmtMoney(federalResult.totalTax + caResult.totalTax) + '.';
  }

  function explainEffectiveRate(federalResult, caResult) {
    var combinedTotal = federalResult.totalTax + caResult.totalTax;
    return 'Combined tax ' + fmtMoney(combinedTotal) + ' ÷ federal AGI ' + fmtMoney(federalResult.agi) + ' = ' + fmtPct(federalResult.agi > 0 ? combinedTotal / federalResult.agi : 0) + '.';
  }

  function renderResults(federalInput, federalResult, caInput, caResult) {
    var combinedTotal = federalResult.totalTax + caResult.totalTax;
    var agi = federalResult.agi;
    var effectiveRate = agi > 0 ? combinedTotal / agi : 0;
    var carryforwardYearLabel = 'Capital loss carryforward to ' + (TaxConfig.year + 1);

    var html = '<table><tbody>';
    html += sectionHeader('Federal');
    html += row('Ordinary income' + formRef('federalOrdinaryIncome') + explainNote(explainFederalOrdinaryIncome(federalInput, federalResult)), fmtMoney(federalResult.ordinaryIncome));
    html += row('LTCG / qualified dividend income' + formRef('federalLtcgIncome') + explainNote(explainFederalLtcgIncome(federalInput, federalResult)), fmtMoney(federalResult.ltcgIncome));
    html += row('Adjusted gross income' + formRef('federalAgi') + explainNote(explainFederalAgi(federalResult)), fmtMoney(federalResult.agi));
    html += row('Deduction used (' + (federalResult.deduction.isItemizing ? 'itemized' : 'standard') + ')' + formRef('federalDeduction') + explainNote(explainFederalDeduction(federalInput, federalResult)), fmtMoney(federalResult.deduction.amountUsed));
    html += row('Ordinary taxable income' + formRef('federalOrdinaryTaxableIncome') + explainNote(explainFederalOrdinaryTaxableIncome(federalResult)), fmtMoney(federalResult.ordinaryTaxableIncome));
    html += row('LTCG taxable income' + formRef('federalLtcgTaxableIncome') + explainNote(explainFederalLtcgTaxableIncome(federalResult)), fmtMoney(federalResult.ltcgTaxableIncome));
    html += row('Tax on ordinary income' + formRef('federalOrdinaryTax') + explainNote(explainFederalOrdinaryTax(federalResult)), fmtMoney(federalResult.ordinaryTax));
    html += row('Tax on LTCG / qualified dividends' + formRef('federalLtcgTax') + explainNote(explainFederalLtcgTax(federalResult)), fmtMoney(federalResult.ltcgTax));
    html += row('Net Investment Income Tax (' + fmtPct(TaxConfig.federal.niit.rate) + ')' + formRef('federalNiit') + explainNote(explainFederalNiit(federalInput, federalResult)), fmtMoney(federalResult.niit));
    html += row(carryforwardYearLabel + formRef('federalCarryforward') + explainNote(explainCarryforward(federalResult)), fmtMoney(federalResult.capitalGains.carryforwardLoss));
    html += row('Total federal tax' + formRef('federalTotalTax') + explainNote(explainFederalTotalTax(federalResult)), fmtMoney(federalResult.totalTax), true);

    html += sectionHeader('California');
    html += row('CA gross income' + formRef('caGrossIncome') + explainNote(explainCaGrossIncome(caInput, caResult)), fmtMoney(caResult.caGrossIncome));
    html += row('Deduction used (' + (caResult.deduction.isItemizing ? 'itemized' : 'standard') + ')' + formRef('caDeduction') + explainNote(explainCaDeduction(caInput, caResult)), fmtMoney(caResult.deduction.amountUsed));
    html += row('CA taxable income' + formRef('caTaxableIncome') + explainNote(explainCaTaxableIncome(caResult)), fmtMoney(caResult.caTaxableIncome));
    html += row('Bracket tax' + formRef('caBracketTax') + explainNote(explainCaBracketTax(caResult)), fmtMoney(caResult.bracketTax));
    html += row('Exemption credit' + formRef('caExemptionCredit') + explainNote(explainCaExemptionCredit(caInput)), '-' + fmtMoney(caResult.exemptionCredit));
    html += row('Mental Health Services Tax (' + fmtPct(TaxConfig.ca.mentalHealthSurcharge.rate) + ' over ' + fmtMoney(TaxConfig.ca.mentalHealthSurcharge.threshold) + ')' + formRef('caMhst') + explainNote(explainCaMhst(caResult)), fmtMoney(caResult.mentalHealthSurcharge));
    html += row(carryforwardYearLabel + formRef('caCarryforward') + explainNote(explainCarryforward(caResult)), fmtMoney(caResult.capitalGains.carryforwardLoss));
    html += row('Total CA tax' + formRef('caTotalTax') + explainNote(explainCaTotalTax(caResult)), fmtMoney(caResult.totalTax), true);

    html += sectionHeader('Combined');
    html += row('Combined federal + CA tax' + formRef('combinedTotal') + explainNote(explainCombinedTotal(federalResult, caResult)), fmtMoney(combinedTotal), true);
    html += row('Effective rate on federal AGI' + formRef('effectiveRate') + explainNote(explainEffectiveRate(federalResult, caResult)), fmtPct(effectiveRate));
    html += '</tbody></table>';

    $('results-summary').innerHTML = html;
  }

  // ---------- income-to-tax flow (visual + narrative) ----------
  //
  // A higher-level companion to the bracket waterfall below: that one
  // shows how taxable income spreads across brackets, this one shows how
  // raw income and deductions combine to produce that taxable income and
  // the final tax, in one glance plus a plain-English walkthrough. Reads
  // only fields FederalTax/CaliforniaTax already computed — no re-derived
  // math here, so it can't drift from the numbers in the Results table.

  function buildFlowBarHtml(label, amount, kind, maxMagnitude) {
    var magnitude = Math.abs(amount);
    var widthPct = maxMagnitude > 0 ? Math.min(100, (magnitude / maxMagnitude) * 100) : 0;
    var fillClass = kind === 'subtract' ? 'bar-fill-subtract' : (kind === 'result' ? 'bar-fill-result' : 'bar-fill-add');
    return '<div class="bar-row"><span class="bar-label">' + label + '</span>' +
      '<span class="bar-track"><span class="bar-fill ' + fillClass + '" style="width:' + widthPct + '%"></span></span>' +
      '<span class="bar-amount">' + fmtMoney(amount) + '</span></div>';
  }

  function buildFlowStepsHtml(steps) {
    var maxMagnitude = 1;
    steps.forEach(function (s) { maxMagnitude = Math.max(maxMagnitude, Math.abs(s.amount)); });
    return steps.map(function (s) { return buildFlowBarHtml(s.label, s.amount, s.kind, maxMagnitude); }).join('');
  }

  // Each major subtotal gets its own walk chart: x-axis is the item, bar
  // height is the dollar amount (a bar below the zero line is being
  // subtracted), and each bar carries its own $ label rather than a
  // y-axis tick scale. Once a subtotal is established by its own walk, a
  // later walk that builds on it shows it as a single "carried" bar
  // instead of re-expanding its breakdown (the user, 2026-12-09).
  //
  // kind: 'add' (fresh positive input), 'subtract' (an amount being taken
  // away -- pass it already negative), 'carry' (a subtotal established by
  // an earlier walk, or a sub-subtotal within this one, used as an input
  // here), 'result' (this walk's own subtotal/total, always last).
  function walkItem(label, value, kind) {
    return { label: label, value: value, kind: kind };
  }

  var WALK_COLORS = { add: '#0a7d2c', subtract: '#c62828', carry: '#93b4ec', checkpoint: '#93b4ec', choice: '#93b4ec', result: '#2563eb' };

  // A floating "bridge" chart: 'add'/'subtract'/'carry' bars start at the
  // running total so far and end at the running total plus their own
  // (signed) value -- each one literally starts at the height the
  // previous bar ended at (the user, 2026-12-09). 'checkpoint'/'result'
  // bars are grounded from zero instead: a restated or final total, not a
  // further delta on the running sum -- e.g. the standard-vs-itemized
  // deduction comparison, where neither candidate is additive with the
  // other. Because a (sub)total's own value is exactly the running sum of
  // everything before it, the last floating bar's end and the (sub)total
  // bar's own top land on the same pixel automatically (same user note).
  function buildWalkChartSvg(items) {
    var bandWidth = 92, barWidth = 60;
    var fontSize = 10;
    var plotHeight = 150;

    var running = 0;
    var bars = items.map(function (it) {
      var from, to;
      if (it.kind === 'checkpoint' || it.kind === 'result') {
        // A full restatement of an independently-known total (itemized
        // total, standard deduction) -- not a further delta on the
        // running sum, so it's grounded from zero rather than floating.
        from = 0;
        to = it.value;
      } else if (it.kind === 'choice') {
        // An either/or CANDIDATE delta (e.g. state income tax vs. sales
        // tax) -- if chosen, it would add to the running total right
        // here, so it floats from the current running total same as an
        // 'add' would. But only one candidate is actually used, so
        // (unlike 'add') it doesn't itself advance `running` -- every
        // bar in the same choice group floats from the same base, and
        // the bar that follows (picking the winner) is the one that
        // actually continues the bridge (the user, 2026-12-09).
        from = running;
        to = running + it.value;
      } else {
        from = running;
        to = running + it.value;
        running = to;
      }
      return { item: it, from: from, to: to };
    });

    // Consecutive "checkpoint"/"choice" bars are either/or candidates --
    // e.g. standard vs. itemized, or state income tax vs. sales tax --
    // where only the larger is actually used. Box each such run together
    // so that's visible at a glance (the user, 2026-12-09).
    function isEitherOr(kind) { return kind === 'checkpoint' || kind === 'choice'; }
    var checkpointGroups = [];
    for (var gi = 0; gi < bars.length; gi++) {
      if (!isEitherOr(bars[gi].item.kind)) continue;
      var groupStart = gi;
      while (gi < bars.length && isEitherOr(bars[gi].item.kind)) gi++;
      if (gi - groupStart >= 2) checkpointGroups.push({ start: groupStart, end: gi - 1 });
      gi--;
    }

    // Margins sized to this chart's own longest label -- a rotated label
    // long enough (or close enough to the left/right edge) can run well
    // past a fixed margin, overlapping the next walk chart's own title
    // below it (the user, 2026-12-09). A checkpoint group's box and
    // caption need extra headroom above the bars too.
    var maxLabelLen = 1;
    items.forEach(function (it) { maxLabelLen = Math.max(maxLabelLen, it.label.length); });
    var estLabelWidth = maxLabelLen * fontSize * 0.55;
    var rotRad = 35 * Math.PI / 180;
    var topMargin = 20 + (checkpointGroups.length > 0 ? 36 : 0);
    var bottomMargin = 16 + estLabelWidth * Math.sin(rotRad) + 14;
    var leftMargin = Math.max(40, estLabelWidth * Math.cos(rotRad) - (bandWidth - barWidth) / 2 + 10);
    var rightMargin = leftMargin;

    var width = leftMargin + rightMargin + items.length * bandWidth;
    var height = topMargin + plotHeight + bottomMargin;

    var domainMax = 0, domainMin = 0;
    bars.forEach(function (b) {
      domainMax = Math.max(domainMax, b.from, b.to);
      domainMin = Math.min(domainMin, b.from, b.to);
    });
    var pxPerDollar = plotHeight / ((domainMax - domainMin) || 1);

    function toY(v) { return topMargin + (domainMax - v) * pxPerDollar; }
    var zeroY = toY(0);
    var labelRowY = topMargin + plotHeight + 16;

    var svg = '<svg viewBox="0 0 ' + width + ' ' + height + '" width="' + width + '" height="' + height +
      '" style="max-width:' + width + 'px;width:100%;height:auto;display:block;overflow:visible" xmlns="http://www.w3.org/2000/svg" font-family="sans-serif" font-size="' + fontSize + '">';
    svg += '<line x1="' + leftMargin + '" y1="' + zeroY + '" x2="' + (width - rightMargin) + '" y2="' + zeroY + '" stroke="#999" stroke-width="1"/>';

    bars.forEach(function (b, i) {
      var it = b.item;
      var x = leftMargin + i * bandWidth + (bandWidth - barWidth) / 2;
      var rising = b.to >= b.from;
      var yTop = toY(Math.max(b.from, b.to));
      var yBottom = toY(Math.min(b.from, b.to));
      var barHeight = Math.max(yBottom - yTop, b.from === b.to ? 2 : 0);
      if (b.from === b.to) yTop = toY(b.to) - 1;
      var color = WALK_COLORS[it.kind] || WALK_COLORS.add;
      var labelY = rising ? (yTop - 6) : (yTop + barHeight + 12);
      var bold = it.kind === 'result';

      svg += '<rect x="' + x + '" y="' + yTop + '" width="' + barWidth + '" height="' + barHeight + '" fill="' + color + '" rx="2"></rect>';
      svg += '<text x="' + (x + barWidth / 2) + '" y="' + labelY + '" text-anchor="middle" fill="#1a1a1a"' +
        (bold ? ' font-weight="700"' : '') + '>' + fmtMoney(it.value) + '</text>';
      svg += '<text x="' + (x + barWidth / 2 + 4) + '" y="' + labelRowY + '" text-anchor="end" fill="' + (bold ? '#1a1a1a' : '#666') + '"' +
        (bold ? ' font-weight="700"' : '') + ' transform="rotate(-35 ' + (x + barWidth / 2 + 4) + ' ' + labelRowY + ')">' + escapeHtml(it.label) + '</text>';
    });

    checkpointGroups.forEach(function (g) {
      var boxLeft = leftMargin + g.start * bandWidth + 6;
      var boxRight = leftMargin + (g.end + 1) * bandWidth - 6;
      var minYTop = Infinity, maxYBottom = -Infinity;
      for (var k = g.start; k <= g.end; k++) {
        minYTop = Math.min(minYTop, toY(Math.max(bars[k].from, bars[k].to)));
        maxYBottom = Math.max(maxYBottom, toY(Math.min(bars[k].from, bars[k].to)));
      }
      var boxTop = minYTop - 28;
      var boxBottom = maxYBottom + 6;
      svg += '<rect x="' + boxLeft + '" y="' + boxTop + '" width="' + (boxRight - boxLeft) + '" height="' + (boxBottom - boxTop) +
        '" fill="none" stroke="#2563eb" stroke-width="1.25" stroke-dasharray="4,3" rx="6"></rect>';
      svg += '<text x="' + ((boxLeft + boxRight) / 2) + '" y="' + (boxTop - 5) + '" text-anchor="middle" fill="#2563eb" font-style="italic" font-size="9">larger of these used</text>';
    });

    svg += '</svg>';
    return svg;
  }

  function buildWalkChartHtml(title, items) {
    return '<div class="walk-chart-block"><h5>' + escapeHtml(title) + '</h5>' + buildWalkChartSvg(items) + '</div>';
  }

  function computeFederalItemizedWalk(itemizedInputs) {
    var inputs = itemizedInputs || {};
    var mortgageInterest = (inputs.mortgageInterest || 0) + (inputs.mortgageInterestSecondHome || 0);
    var propertyTax = (inputs.propertyTax || 0) + (inputs.propertyTaxSecondHome || 0);
    var incomeOrSalesTax = Math.max(inputs.stateIncomeTaxPaid || 0, inputs.salesTaxDeduction || 0);
    var saltBeforeCap = propertyTax + incomeOrSalesTax;
    var saltDeductible = Math.min(saltBeforeCap, TaxConfig.federal.saltCap);
    var charitable = inputs.charitableContributions || 0;
    return {
      mortgageInterest: mortgageInterest,
      propertyTax: propertyTax,
      incomeOrSalesTax: incomeOrSalesTax,
      lostToSaltCap: saltBeforeCap - saltDeductible,
      charitable: charitable,
      itemizedTotal: mortgageInterest + saltDeductible + charitable
    };
  }

  // Shared by both federal and CA (computeNetRentalIncome() is computed
  // once and fed identically into both federalInput.netRentalIncome and
  // caInput.netRentalIncome) -- one walk here, then each of those two
  // walks carries it in as a single bar rather than re-expanding it.
  function buildRentalIncomeWalkItems() {
    return [
      walkItem('Gross rental income', num('rentalGrossIncome'), 'add'),
      walkItem('Mortgage interest', -num('rentalMortgageInterest'), 'subtract'),
      walkItem('Insurance', -num('rentalInsurance'), 'subtract'),
      walkItem('HOA dues', -num('rentalHoa'), 'subtract'),
      walkItem('Property tax', -num('rentalPropertyTax'), 'subtract'),
      walkItem('Repairs & maintenance', -num('rentalRepairs'), 'subtract'),
      walkItem('Property management', -num('rentalPropertyManagement'), 'subtract'),
      walkItem('Depreciation', -num('rentalDepreciation'), 'subtract'),
      walkItem('Net rental income', computeNetRentalIncome(), 'result')
    ];
  }

  function buildOrdinaryIncomeWalkItems(federalInput, federalResult) {
    var cg = federalResult.capitalGains;
    return [
      walkItem('W-2 wages', federalInput.wages || 0, 'add'),
      walkItem('Roth conversion', federalInput.rothConversionAmount || 0, 'add'),
      walkItem('Non-qualified dividends', federalInput.nonQualifiedDividends || 0, 'add'),
      walkItem('Taxable interest', federalInput.taxableInterest || 0, 'add'),
      walkItem('Net rental income', federalInput.netRentalIncome || 0, 'carry'),
      walkItem('Other ordinary income', federalInput.otherOrdinaryIncome || 0, 'add'),
      walkItem('Net ST/LT gain at ordinary rates', cg.ordinaryRateGain, 'add'),
      walkItem('Capital loss offset', -cg.ordinaryIncomeOffset, 'subtract'),
      walkItem('Ordinary income', federalResult.ordinaryIncome, 'result')
    ];
  }

  function buildLtcgIncomeWalkItems(federalInput, federalResult) {
    var cg = federalResult.capitalGains;
    return [
      walkItem('Qualified dividends', federalInput.qualifiedDividends || 0, 'add'),
      walkItem('Capital gain distributions', federalInput.capitalGainDistributions || 0, 'add'),
      walkItem('Net LT capital gain at LTCG rates', cg.ltcgRateGain, 'add'),
      walkItem('LTCG / qualified dividend income', federalResult.ltcgIncome, 'result')
    ];
  }

  function buildAgiWalkItems(federalResult) {
    return [
      walkItem('Ordinary income', federalResult.ordinaryIncome, 'carry'),
      walkItem('LTCG / qualified dividend income', federalResult.ltcgIncome, 'carry'),
      walkItem('Adjusted gross income', federalResult.agi, 'result')
    ];
  }

  function buildFederalDeductionWalkItems(federalInput, federalResult) {
    var inputs = federalInput.itemizedDeductionInputs || {};
    var w = computeFederalItemizedWalk(inputs);
    var standard = TaxConfig.federal.standardDeduction[federalInput.filingStatus];
    return [
      walkItem('Mortgage interest', w.mortgageInterest, 'add'),
      walkItem('Property tax', w.propertyTax, 'add'),
      walkItem('State income tax paid', inputs.stateIncomeTaxPaid || 0, 'choice'),
      walkItem('Sales tax deduction (est.)', inputs.salesTaxDeduction || 0, 'choice'),
      walkItem('State/local tax used', w.incomeOrSalesTax, 'add'),
      walkItem('Lost to SALT cap', -w.lostToSaltCap, 'subtract'),
      walkItem('Charitable contributions', w.charitable, 'add'),
      walkItem('Itemized deduction', w.itemizedTotal, 'checkpoint'),
      walkItem('Standard deduction', standard, 'checkpoint'),
      walkItem('Deduction used', federalResult.deduction.amountUsed, 'result')
    ];
  }

  function buildOrdinaryTaxableIncomeWalkItems(federalResult) {
    return [
      walkItem('Ordinary income', federalResult.ordinaryIncome, 'carry'),
      walkItem('Deduction used', -federalResult.deduction.amountUsed, 'subtract'),
      walkItem('Ordinary taxable income', federalResult.ordinaryTaxableIncome, 'result')
    ];
  }

  function buildLtcgTaxableIncomeWalkItems(federalResult) {
    var leftoverDeduction = Math.max(0, federalResult.deduction.amountUsed - federalResult.ordinaryIncome);
    return [
      walkItem('LTCG / qualified dividend income', federalResult.ltcgIncome, 'carry'),
      walkItem('Leftover deduction (unused against ordinary income)', -leftoverDeduction, 'subtract'),
      walkItem('LTCG taxable income', federalResult.ltcgTaxableIncome, 'result')
    ];
  }

  function buildFederalTotalTaxWalkItems(federalResult) {
    return [
      walkItem('Tax on ordinary income', federalResult.ordinaryTax, 'add'),
      walkItem('Tax on LTCG / QDI', federalResult.ltcgTax, 'add'),
      walkItem('Net Investment Income Tax', federalResult.niit, 'add'),
      walkItem('Total federal tax', federalResult.totalTax, 'result')
    ];
  }

  function buildCaGrossIncomeWalkItems(caInput, caResult) {
    var cg = caResult.capitalGains;
    return [
      walkItem('W-2 wages', caInput.wages || 0, 'add'),
      walkItem('Roth conversion', caInput.rothConversionAmount || 0, 'add'),
      walkItem('Qualified dividends', caInput.qualifiedDividends || 0, 'add'),
      walkItem('Non-qualified dividends', caInput.nonQualifiedDividends || 0, 'add'),
      walkItem('Taxable interest', caInput.taxableInterest || 0, 'add'),
      walkItem('Out-of-state muni/PAB interest', caInput.caTaxableOutOfStateMuniAndPAB || 0, 'add'),
      walkItem('Net rental income', caInput.netRentalIncome || 0, 'carry'),
      walkItem('Other ordinary income', caInput.otherOrdinaryIncome || 0, 'add'),
      walkItem('Capital gain distributions', caInput.capitalGainDistributions || 0, 'add'),
      walkItem('Net capital gain', cg.netGain, 'add'),
      walkItem('Capital loss offset', -cg.ordinaryIncomeOffset, 'subtract'),
      walkItem('CA gross income', caResult.caGrossIncome, 'result')
    ];
  }

  function buildCaDeductionWalkItems(caInput, caResult) {
    var inputs = caInput.itemizedDeductionInputs || {};
    var mortgageInterest = (inputs.mortgageInterest || 0) + (inputs.mortgageInterestSecondHome || 0);
    var propertyTax = (inputs.propertyTax || 0) + (inputs.propertyTaxSecondHome || 0);
    var charitable = inputs.charitableContributions || 0;
    var standard = TaxConfig.ca.standardDeduction[caInput.filingStatus];
    return [
      walkItem('Mortgage interest', mortgageInterest, 'add'),
      walkItem('Property tax', propertyTax, 'add'),
      walkItem('Charitable contributions', charitable, 'add'),
      walkItem('Itemized deduction', mortgageInterest + propertyTax + charitable, 'checkpoint'),
      walkItem('Standard deduction', standard, 'checkpoint'),
      walkItem('Deduction used', caResult.deduction.amountUsed, 'result')
    ];
  }

  function buildCaTaxableIncomeWalkItems(caResult) {
    return [
      walkItem('CA gross income', caResult.caGrossIncome, 'carry'),
      walkItem('Deduction used', -caResult.deduction.amountUsed, 'subtract'),
      walkItem('CA taxable income', caResult.caTaxableIncome, 'result')
    ];
  }

  function buildCaTotalTaxWalkItems(caResult) {
    return [
      walkItem('Bracket tax', caResult.bracketTax, 'add'),
      walkItem('Exemption credit', -caResult.exemptionCredit, 'subtract'),
      walkItem('Mental Health Services Tax', caResult.mentalHealthSurcharge, 'add'),
      walkItem('Total CA tax', caResult.totalTax, 'result')
    ];
  }

  function buildTaxFlowNarrative(federalResult, caResult) {
    var combinedTotal = federalResult.totalTax + caResult.totalTax;
    var agi = federalResult.agi;
    var effectiveRate = agi > 0 ? combinedTotal / agi : 0;

    var p1 = 'Your ordinary income (wages, interest, non-qualified dividends, net rental income, Roth conversion, and any net capital gains/losses taxed at ordinary rates) comes to ' +
      fmtMoney(federalResult.ordinaryIncome) + '. Added to ' + fmtMoney(federalResult.ltcgIncome) +
      ' of qualified dividends and long-term capital gains (taxed at preferential rates), your federal adjusted gross income (AGI) is ' + fmtMoney(federalResult.agi) + '.';

    var p2 = 'The app used your ' + (federalResult.deduction.isItemizing ? 'itemized deductions' : 'standard deduction') +
      ' of ' + fmtMoney(federalResult.deduction.amountUsed) + (federalResult.deduction.isItemizing ? ' (larger than the standard deduction)' : ' (larger than your itemized total)') +
      ', leaving ' + fmtMoney(federalResult.ordinaryTaxableIncome) + ' of ordinary taxable income and ' +
      fmtMoney(federalResult.ltcgTaxableIncome) + ' of LTCG/qualified-dividend taxable income stacked on top of it.';

    var p3 = 'That produces ' + fmtMoney(federalResult.ordinaryTax) + ' of tax on ordinary income and ' + fmtMoney(federalResult.ltcgTax) +
      ' of tax on LTCG/qualified dividends' +
      (federalResult.niit > 0
        ? ', plus ' + fmtMoney(federalResult.niit) + ' of Net Investment Income Tax (the ' + fmtPct(TaxConfig.federal.niit.rate) + ' surtax on investment income above the NIIT threshold)'
        : ' — your income is below the NIIT threshold, so no ' + fmtPct(TaxConfig.federal.niit.rate) + ' surtax applies') +
      ', for a total federal tax of ' + fmtMoney(federalResult.totalTax) + '.';

    var p4 = 'For California, gross income of ' + fmtMoney(caResult.caGrossIncome) + ' less the ' +
      (caResult.deduction.isItemizing ? 'itemized' : 'standard') + ' deduction of ' + fmtMoney(caResult.deduction.amountUsed) +
      ' leaves ' + fmtMoney(caResult.caTaxableIncome) + ' of CA taxable income, producing ' + fmtMoney(caResult.bracketTax) + ' of bracket tax' +
      (caResult.mentalHealthSurcharge > 0
        ? ' plus ' + fmtMoney(caResult.mentalHealthSurcharge) + ' of Mental Health Services Tax (' +
          fmtPct(TaxConfig.ca.mentalHealthSurcharge.rate) + ' over ' + fmtMoney(TaxConfig.ca.mentalHealthSurcharge.threshold) + ')'
        : '') +
      '. After the ' + fmtMoney(caResult.exemptionCredit) + ' exemption credit, total CA tax is ' + fmtMoney(caResult.totalTax) + '.';

    var p5 = 'Combined, that\'s ' + fmtMoney(combinedTotal) + ' in federal + CA tax this year' +
      (agi > 0
        ? ', an effective rate of ' + fmtPct(effectiveRate) + ' on your federal AGI.'
        : ' (an effective-rate figure isn\'t meaningful with a zero or negative AGI).');

    return '<p>' + p1 + '</p><p>' + p2 + '</p><p>' + p3 + '</p><p>' + p4 + '</p><p>' + p5 + '</p>';
  }

  function renderTaxFlow(federalInput, federalResult, caInput, caResult) {
    $('tax-flow-narrative').innerHTML = buildTaxFlowNarrative(federalResult, caResult);

    var combinedTotal = federalResult.totalTax + caResult.totalTax;
    var combinedItems = [
      walkItem('Total federal tax', federalResult.totalTax, 'carry'),
      walkItem('Total CA tax', caResult.totalTax, 'carry'),
      walkItem('Combined federal + CA tax', combinedTotal, 'result')
    ];

    var html = '<h4>Rental</h4>' +
      buildWalkChartHtml('Net rental income', buildRentalIncomeWalkItems()) +
      '<h4>Federal</h4>' +
      buildWalkChartHtml('Ordinary income', buildOrdinaryIncomeWalkItems(federalInput, federalResult)) +
      buildWalkChartHtml('LTCG / qualified dividend income', buildLtcgIncomeWalkItems(federalInput, federalResult)) +
      buildWalkChartHtml('Adjusted gross income (AGI)', buildAgiWalkItems(federalResult)) +
      buildWalkChartHtml('Deduction used', buildFederalDeductionWalkItems(federalInput, federalResult)) +
      buildWalkChartHtml('Ordinary taxable income', buildOrdinaryTaxableIncomeWalkItems(federalResult)) +
      buildWalkChartHtml('LTCG taxable income', buildLtcgTaxableIncomeWalkItems(federalResult)) +
      buildWalkChartHtml('Total federal tax', buildFederalTotalTaxWalkItems(federalResult)) +
      '<h4>California</h4>' +
      buildWalkChartHtml('CA gross income', buildCaGrossIncomeWalkItems(caInput, caResult)) +
      buildWalkChartHtml('Deduction used', buildCaDeductionWalkItems(caInput, caResult)) +
      buildWalkChartHtml('CA taxable income', buildCaTaxableIncomeWalkItems(caResult)) +
      buildWalkChartHtml('Total CA tax', buildCaTotalTaxWalkItems(caResult)) +
      '<h4>Combined</h4>' +
      buildWalkChartHtml('Combined federal + CA tax', combinedItems);
    $('tax-flow-chart').innerHTML = html;
  }

  // Walks a bracket table the same way federal.js's computeStackedBracketTax
  // does, but keeps the per-bracket amount/tax instead of only the total —
  // that's display-only detail the engine itself has no need for. Also
  // tracks, per bracket, how much of baseIncome (constant throughout --
  // not the running `floor`, which also accumulates stackedAmount as it's
  // allocated) falls inside that bracket's own [prevCeiling, upTo) range --
  // e.g. for the LTCG table (baseIncome = ordinaryTaxableIncome), this is
  // how much of each LTCG bracket's room was already used up by ordinary
  // income stacked beneath it, before any LTCG dollar is even counted
  // (the user, 2026-12-09). Always 0 wherever baseIncome is 0 (the
  // ordinary/CA tables, which don't stack on anything).
  function bracketBreakdown(baseIncome, stackedAmount, brackets) {
    var segments = [];
    var remaining = Math.max(0, stackedAmount);
    var base = Math.max(0, baseIncome);
    var floor = base;
    var prevCeiling = 0;

    for (var i = 0; i < brackets.length; i++) {
      var bracket = brackets[i];
      if (floor < bracket.upTo) {
        var roomInBracket = bracket.upTo - floor;
        var amountHere = Math.max(0, Math.min(remaining, roomInBracket));
        var baseAmount = Math.max(0, Math.min(base, bracket.upTo) - prevCeiling);
        segments.push({ rate: bracket.rate, upTo: bracket.upTo, amount: amountHere, tax: amountHere * bracket.rate, baseAmount: baseAmount });
        remaining -= amountHere;
        floor += amountHere;
      }
      prevCeiling = bracket.upTo;
    }

    return segments;
  }

  function buildWaterfallHtml(segments) {
    var html = '<table><thead><tr><th>Rate</th><th>Bracket up to</th><th class="num">Amount</th><th class="num">Tax</th></tr></thead><tbody>';
    segments.forEach(function (seg) {
      html += '<tr><td>' + (seg.rate * 100).toFixed(1) + '%</td><td>' +
        (seg.upTo === Infinity ? 'and up' : fmtMoney(seg.upTo)) + '</td><td class="num">' +
        fmtMoney(seg.amount) + (seg.baseAmount > 0 ? explainNote(fmtMoney(seg.baseAmount) + ' of this bracket already used by ordinary income stacked below it') : '') +
        '</td><td class="num">' + fmtMoney(seg.tax) + '</td></tr>';
    });
    html += '</tbody></table>';

    var maxAmount = 1;
    segments.forEach(function (s) { if (s.amount > maxAmount) maxAmount = s.amount; });

    segments.forEach(function (seg) {
      if (seg.amount <= 0) return;
      var widthPct = Math.min(100, (seg.amount / maxAmount) * 100);
      html += '<div class="bar-row"><span class="bar-label">' + (seg.rate * 100).toFixed(1) + '% bracket</span>' +
        '<span class="bar-track"><span class="bar-fill" style="width:' + widthPct + '%"></span></span>' +
        '<span class="bar-amount">' + fmtMoney(seg.amount) + '</span></div>';
    });

    return html;
  }

  function renderFederalWaterfall(result, filingStatus) {
    var ordinarySegments = bracketBreakdown(0, result.ordinaryTaxableIncome, TaxConfig.federal.ordinaryBrackets[filingStatus]);
    var ltcgSegments = bracketBreakdown(result.ordinaryTaxableIncome, result.ltcgTaxableIncome, TaxConfig.federal.ltcgBrackets[filingStatus]);

    var html = '<h4>Ordinary income</h4>' + buildWaterfallHtml(ordinarySegments) +
      '<h4>LTCG / qualified dividends (stacked on top of ordinary taxable income)</h4>' + buildWaterfallHtml(ltcgSegments);
    $('federal-waterfall').innerHTML = html;
  }

  function renderCaWaterfall(result, filingStatus) {
    var segments = bracketBreakdown(0, result.caTaxableIncome, TaxConfig.ca.brackets[filingStatus]);
    $('ca-waterfall').innerHTML = buildWaterfallHtml(segments);
  }

  // ---------- Roth conversion scenario panel ----------

  function explainRothCost(comparison, jurisdiction) {
    var j = comparison[jurisdiction];
    return 'Tax WITH this ' + fmtMoney(comparison.conversionAmount) + ' conversion (' + fmtMoney(j.withConversion.totalTax) +
      ') − tax WITHOUT it (' + fmtMoney(j.withoutConversion.totalTax) + ') = ' + fmtMoney(j.cost) + '.';
  }

  function explainRothCombinedCost(comparison) {
    return 'Federal cost ' + fmtMoney(comparison.federal.cost) + ' + CA cost ' + fmtMoney(comparison.ca.cost) + ' = ' + fmtMoney(comparison.combinedCost) + '.';
  }

  function explainRothEffectiveRate(comparison) {
    return 'Combined cost ' + fmtMoney(comparison.combinedCost) + ' ÷ conversion amount ' + fmtMoney(comparison.conversionAmount) +
      ' = ' + fmtPct(comparison.combinedEffectiveRate) + '.';
  }

  // label describes which scenario baseline came from -- "$0-conversion"
  // for the before-any-conversion headroom table, "post-conversion" for
  // the after-this-conversion one (see renderRothPanel) -- same wording,
  // different starting point.
  function explainDeductionBuffer(baseline, label) {
    return 'Your deduction (' + fmtMoney(baseline.deduction.amountUsed) + ') exceeds your ' + label + ' ordinary income (' +
      fmtMoney(baseline.ordinaryIncome) + ') by ' + fmtMoney(Math.max(0, baseline.deduction.amountUsed - baseline.ordinaryIncome)) +
      ' — conversion dollars fill this gap before any bracket tax applies.';
  }

  function explainRoomToNextOrdinaryBracket(baseline, headroom, filingStatus, label) {
    if (headroom.roomToNextOrdinaryBracket === Infinity) return 'Your ' + label + ' ordinary taxable income (' + fmtMoney(baseline.ordinaryTaxableIncome) + ') is already in the top bracket.';
    var ceiling = baseline.ordinaryTaxableIncome + headroom.roomToNextOrdinaryBracket;
    return 'Your ' + label + ' ordinary taxable income (' + fmtMoney(baseline.ordinaryTaxableIncome) + ') vs. the next bracket\'s ceiling (' +
      fmtMoney(ceiling) + ') = ' + fmtMoney(headroom.roomToNextOrdinaryBracket) + ' of room.';
  }

  function explainRoomToLtcgNextTier(baseline, headroom, filingStatus, label) {
    var zeroCeiling = TaxConfig.federal.ltcgBrackets[filingStatus][0].upTo;
    var stackTop = baseline.ordinaryTaxableIncome + baseline.ltcgTaxableIncome;
    return 'Your ' + label + ' ordinary + LTCG taxable income stack (' + fmtMoney(stackTop) + ') vs. the 0% LTCG ceiling (' +
      fmtMoney(zeroCeiling) + ') = ' + fmtMoney(headroom.roomToLtcgNextTier) + ' of room.';
  }

  function explainRoomToNiitThreshold(baseline, headroom, filingStatus, label) {
    var threshold = TaxConfig.federal.niit.threshold[filingStatus];
    return 'Your ' + label + ' AGI (' + fmtMoney(baseline.agi) + ') vs. the NIIT threshold for ' + (filingStatus === 'mfj' ? 'MFJ' : 'Single') +
      ' (' + fmtMoney(threshold) + ') = ' + fmtMoney(headroom.roomToNiitThreshold) + ' of room.';
  }

  function buildHeadroomTableHtml(heading, baseline, headroom, filingStatus, label, nextLtcgRate) {
    var html = '<h4>' + heading + '</h4><table><tbody>';
    html += row('Unused deduction buffer' + explainNote(explainDeductionBuffer(baseline, label)), fmtMoney(headroom.deductionBuffer));
    html += row('Room to next ordinary bracket' + explainNote(explainRoomToNextOrdinaryBracket(baseline, headroom, filingStatus, label)),
      headroom.roomToNextOrdinaryBracket === Infinity ? 'Already in the top bracket' : fmtMoney(headroom.roomToNextOrdinaryBracket));
    html += row('Room to LTCG ' + fmtPct(nextLtcgRate) + ' tier' + explainNote(explainRoomToLtcgNextTier(baseline, headroom, filingStatus, label)), fmtMoney(headroom.roomToLtcgNextTier));
    html += row('Room to NIIT threshold' + explainNote(explainRoomToNiitThreshold(baseline, headroom, filingStatus, label)), fmtMoney(headroom.roomToNiitThreshold));
    html += '</tbody></table>';
    return html;
  }

  function explainRoomInFederalBracket(room) {
    if (room.roomInFederalBracket === Infinity) return 'Your ordinary taxable income (' + fmtMoney(room.federalOrdinaryTaxableIncome) + '), with this conversion included, is already in the top federal bracket.';
    return 'Your ordinary taxable income (' + fmtMoney(room.federalOrdinaryTaxableIncome) + '), with this conversion included, vs. this bracket\'s ceiling (' +
      fmtMoney(room.federalBracketCeiling) + ') = ' + fmtMoney(room.roomInFederalBracket) + ' of room.';
  }

  function explainRoomInCaBracket(room) {
    if (room.roomInCaBracket === Infinity) return 'Your CA taxable income (' + fmtMoney(room.caTaxableIncome) + '), with this conversion included, is already in the top CA bracket.';
    return 'Your CA taxable income (' + fmtMoney(room.caTaxableIncome) + '), with this conversion included, vs. this bracket\'s ceiling (' +
      fmtMoney(room.caBracketCeiling) + ') = ' + fmtMoney(room.roomInCaBracket) + ' of room.';
  }

  function explainRoomInLtcgBracket(room) {
    if (room.roomInLtcgBracket === Infinity) return 'Your ordinary + LTCG taxable income stack (' + fmtMoney(room.ltcgStackTop) + '), with this conversion included, is already in the top LTCG tier.';
    return 'Your ordinary + LTCG taxable income stack (' + fmtMoney(room.ltcgStackTop) + '), with this conversion included, vs. this tier\'s ceiling (' +
      fmtMoney(room.ltcgBracketCeiling) + ') = ' + fmtMoney(room.roomInLtcgBracket) + ' of room.';
  }

  function buildRoomInCurrentBracketsTableHtml(room) {
    var html = '<h4>Room left in your current brackets (on top of this conversion)</h4><table><tbody>';
    html += row('Federal ' + fmtPct(room.federalBracketRate) + ' bracket' + explainNote(explainRoomInFederalBracket(room)),
      room.roomInFederalBracket === Infinity ? 'Already in the top bracket' : fmtMoney(room.roomInFederalBracket));
    html += row('CA ' + fmtPct(room.caBracketRate) + ' bracket' + explainNote(explainRoomInCaBracket(room)),
      room.roomInCaBracket === Infinity ? 'Already in the top bracket' : fmtMoney(room.roomInCaBracket));
    html += row('LTCG ' + fmtPct(room.ltcgBracketRate) + ' tier' + explainNote(explainRoomInLtcgBracket(room)),
      room.roomInLtcgBracket === Infinity ? 'Already in the top tier' : fmtMoney(room.roomInLtcgBracket));
    html += '</tbody></table>';
    return html;
  }

  function renderRothPanel(federalInput, caInput) {
    var comparison = RothConversion.computeConversionComparison(federalInput, caInput);
    var headroom = RothConversion.computeConversionHeadroom(federalInput);
    var baseline = comparison.federal.withoutConversion; // same $0-conversion scenario computeConversionHeadroom computes internally

    var html = '<table><tbody>';
    html += row('Conversion amount', fmtMoney(comparison.conversionAmount));
    html += row('Federal tax cost' + explainNote(explainRothCost(comparison, 'federal')), fmtMoney(comparison.federal.cost));
    html += row('CA tax cost' + explainNote(explainRothCost(comparison, 'ca')), fmtMoney(comparison.ca.cost));
    html += row('Combined tax cost' + explainNote(explainRothCombinedCost(comparison)), fmtMoney(comparison.combinedCost), true);
    html += row('Combined effective rate on this conversion' + explainNote(explainRothEffectiveRate(comparison)), fmtPct(comparison.combinedEffectiveRate));
    html += '</tbody></table>';

    var nextLtcgRate = TaxConfig.federal.ltcgBrackets[federalInput.filingStatus][1].rate;

    html += buildHeadroomTableHtml('Headroom before any conversion', baseline, headroom, federalInput.filingStatus, '$0-conversion', nextLtcgRate);

    // Room left in each of the three brackets that actually matter
    // (federal ordinary, CA, LTCG/qualified dividends) on top of the
    // conversion amount actually entered, not the $0 baseline above (the
    // user, 2026-12-09).
    var room = RothConversion.computeConversionRoomInCurrentBrackets(federalInput, caInput);
    html += buildRoomInCurrentBracketsTableHtml(room);

    $('roth-analysis').innerHTML = html;
  }

  // ---------- estimated tax payments ----------

  function renderEstimatedPaymentsTableStructure() {
    buildQuarterRows('fed-estimated-table', 'fed', TaxConfig.estimatedPayments.federalSchedule);
    buildQuarterRows('ca-estimated-table', 'ca', TaxConfig.estimatedPayments.caSchedule);
  }

  function buildQuarterRows(tableId, prefix, schedule) {
    var tbody = document.querySelector('#' + tableId + ' tbody');
    tbody.innerHTML = '';

    TaxConfig.estimatedPayments.dueDates.forEach(function (dueDate, i) {
      var tr = document.createElement('tr');

      var quarterTd = document.createElement('td');
      quarterTd.textContent = 'Q' + (i + 1);

      var dueDateTd = document.createElement('td');
      dueDateTd.textContent = dueDate;

      var scheduleTd = document.createElement('td');
      scheduleTd.className = 'num';
      scheduleTd.textContent = (schedule[i] * 100).toFixed(0) + '%';

      var dateTd = document.createElement('td');
      var dateInput = document.createElement('input');
      dateInput.type = 'date';
      dateInput.id = prefix + 'Q' + (i + 1) + 'Date';
      dateTd.appendChild(dateInput);

      var amountTd = document.createElement('td');
      amountTd.className = 'num';
      var amountInput = document.createElement('input');
      amountInput.type = 'text';
      amountInput.inputMode = 'decimal';
      amountInput.className = 'money-input';
      amountInput.value = 0;
      amountInput.id = prefix + 'Q' + (i + 1) + 'Amount';
      amountTd.appendChild(amountInput);

      tr.appendChild(quarterTd);
      tr.appendChild(dueDateTd);
      tr.appendChild(scheduleTd);
      tr.appendChild(dateTd);
      tr.appendChild(amountTd);
      tbody.appendChild(tr);
    });
  }

  function buildJurisdictionSummary(label, prefix, totalTax, schedule) {
    var paidPerQuarter = [];
    var totalPaid = 0;
    for (var i = 0; i < 4; i++) {
      var amt = num(prefix + 'Q' + (i + 1) + 'Amount');
      paidPerQuarter.push(amt);
      totalPaid += amt;
    }
    var remaining = totalTax - totalPaid;

    // Quarters with nothing entered yet are treated as "not yet paid" and
    // split the remaining balance between them, weighted by this
    // jurisdiction's own schedule (renormalized across just those quarters).
    var unpaidIndices = [];
    var unpaidWeightSum = 0;
    for (var j = 0; j < 4; j++) {
      if (paidPerQuarter[j] === 0) {
        unpaidIndices.push(j);
        unpaidWeightSum += schedule[j];
      }
    }

    var suggestions = [0, 0, 0, 0];
    if (remaining > 0 && unpaidWeightSum > 0) {
      unpaidIndices.forEach(function (idx) {
        suggestions[idx] = remaining * (schedule[idx] / unpaidWeightSum);
      });
    }

    var scheduleTip = label + ' estimated payments are assumed split ' + schedule.map(function (p) { return (p * 100) + '%'; }).join('/') +
      ' across the four due dates — a simplifying assumption this app uses to suggest a split, not a computed IRS safe-harbor requirement ' +
      '(that would additionally need your prior-year tax liability, which this app doesn\'t collect).';

    var html = '<h4>' + label + '</h4><p class="muted calc-explain-block">' + escapeHtml(scheduleTip) + '</p><table><tbody>';
    html += row('Total projected tax' + explainNote('From the Total ' + label + ' tax row in Results above: ' + fmtMoney(totalTax) + '.'), fmtMoney(totalTax));
    html += row('Total paid so far' + explainNote('Sum of the four quarters\' "Amount paid" cells above: ' + paidPerQuarter.map(fmtMoney).join(' + ') + ' = ' + fmtMoney(totalPaid) + '.'), fmtMoney(totalPaid));
    html += row((remaining >= 0 ? 'Remaining balance due' : 'Overpaid so far') +
      explainNote('Total projected tax ' + fmtMoney(totalTax) + ' − total paid ' + fmtMoney(totalPaid) + ' = ' + fmtMoney(remaining) + '.'),
      fmtMoney(Math.abs(remaining)), true);
    html += '</tbody></table>';

    if (remaining > 0 && unpaidIndices.length > 0) {
      html += '<p class="muted">Suggested remaining payments (splitting the balance across quarters with nothing entered yet, by schedule weight):</p><table><tbody>';
      unpaidIndices.forEach(function (idx) {
        var tip = 'Remaining balance ' + fmtMoney(remaining) + ' × (this quarter\'s schedule weight ' + (schedule[idx] * 100) + '% ÷ ' +
          (unpaidWeightSum * 100).toFixed(0) + '% total weight across unpaid quarters) = ' + fmtMoney(suggestions[idx]) + '.';
        html += row('Q' + (idx + 1) + ' (due ' + TaxConfig.estimatedPayments.dueDates[idx] + ')' + explainNote(tip), fmtMoney(suggestions[idx]));
      });
      html += '</tbody></table>';
    } else if (remaining <= 0) {
      html += '<p class="status-ok">On pace — payments entered so far cover the projected liability.</p>';
    }

    return html;
  }

  function renderEstimatedPaymentsSummary(totalFederalTax, totalCaTax) {
    var html = buildJurisdictionSummary('Federal', 'fed', totalFederalTax, TaxConfig.estimatedPayments.federalSchedule) +
      buildJurisdictionSummary('California', 'ca', totalCaTax, TaxConfig.estimatedPayments.caSchedule);
    $('estimated-payments-summary').innerHTML = html;
  }

  // ---------- Symbol Map editor ----------

  // removedEntry: when present, this row renders as a grayed-out,
  // disabled-input placeholder for a removed symbol (see removedSymbolMapEntries) with an Undo button instead of Remove.
  function buildSymbolRow(symbol, entry, removedEntry) {
    entry = entry || {};
    var isRemoved = !!removedEntry;
    var tr = document.createElement('tr');
    tr.dataset.symbol = symbol;
    if (isRemoved) tr.className = 'removed-row';

    var symbolTd = document.createElement('td');
    var symbolInput = document.createElement('input');
    symbolInput.type = 'text';
    symbolInput.value = symbol;
    symbolInput.style.width = '80px';
    symbolInput.disabled = isRemoved;
    if (!isRemoved) {
      symbolInput.addEventListener('change', function () {
        var oldSymbol = tr.dataset.symbol;
        var newSymbol = symbolInput.value.trim().toUpperCase();
        if (newSymbol && newSymbol !== oldSymbol) {
          state.symbolMap[newSymbol] = state.symbolMap[oldSymbol] || {};
          delete state.symbolMap[oldSymbol];
          tr.dataset.symbol = newSymbol;
        }
        applyImports(); // re-resolves Needs Mapping/Transaction Detail against the updated map, saves as a side effect
      });
    }
    symbolTd.appendChild(symbolInput);
    tr.appendChild(symbolTd);

    PCT_FIELDS.forEach(function (field) {
      var td = document.createElement('td');
      td.className = 'num';
      var input = document.createElement('input');
      input.type = 'number';
      input.step = '1';
      input.min = '0';
      input.max = '100';
      input.style.width = '70px';
      input.value = Math.round((entry[field] || 0) * 100);
      input.disabled = isRemoved;
      if (!isRemoved) {
        input.addEventListener('change', function () {
          var sym = tr.dataset.symbol;
          if (!sym) return;
          if (!state.symbolMap[sym]) state.symbolMap[sym] = {};
          state.symbolMap[sym][field] = (parseFloat(input.value) || 0) / 100;
          applyImports();
        });
      }
      td.appendChild(input);
      tr.appendChild(td);
    });

    var actionTd = document.createElement('td');
    if (isRemoved) {
      var removeBtnDisabled = document.createElement('button');
      removeBtnDisabled.className = 'small';
      removeBtnDisabled.textContent = 'Remove';
      removeBtnDisabled.disabled = true;
      actionTd.appendChild(removeBtnDisabled);
      actionTd.appendChild(document.createTextNode(' '));
      var undoBtn = document.createElement('button');
      undoBtn.className = 'small';
      undoBtn.textContent = 'Restore';
      undoBtn.addEventListener('click', function () {
        removedSymbolMapEntries = removedSymbolMapEntries.filter(function (r) { return r.id !== removedEntry.id; });
        state.symbolMap[symbol] = removedEntry.entry;
        renderSymbolMapTable();
        applyImports();
      });
      actionTd.appendChild(undoBtn);
    } else {
      var deleteBtn = document.createElement('button');
      deleteBtn.className = 'small';
      deleteBtn.textContent = 'Remove';
      deleteBtn.addEventListener('click', function () {
        var sym = tr.dataset.symbol;
        var removed = Object.assign({}, state.symbolMap[sym]);
        delete state.symbolMap[sym];
        removedSymbolMapEntries.push({ id: nextUndoId++, symbol: sym, entry: removed });
        renderSymbolMapTable();
        applyImports();
      });
      actionTd.appendChild(deleteBtn);
    }
    tr.appendChild(actionTd);

    return tr;
  }

  function renderSymbolMapTable() {
    var tbody = $('symbol-map-body');
    tbody.innerHTML = '';
    // Live and removed symbols are merged into one alphabetically-sorted
    // list rather than rendered as two separate blocks, so removing a row
    // grays it out right where it already was instead of moving it to
    // the bottom of the table.
    var removedBySymbol = {};
    removedSymbolMapEntries.forEach(function (r) {
      (removedBySymbol[r.symbol] = removedBySymbol[r.symbol] || []).push(r);
    });
    var allSymbols = Object.keys(state.symbolMap).concat(Object.keys(removedBySymbol)).sort();
    allSymbols.forEach(function (symbol, i) {
      if (i > 0 && allSymbols[i - 1] === symbol) return; // dedupe (sort() leaves duplicates adjacent)
      if (state.symbolMap.hasOwnProperty(symbol)) {
        tbody.appendChild(buildSymbolRow(symbol, state.symbolMap[symbol]));
      }
      (removedBySymbol[symbol] || []).forEach(function (r) {
        tbody.appendChild(buildSymbolRow(r.symbol, r.entry, r));
      });
    });
  }

  // ---------- dividend-schedule holdings editor ----------
  //
  // This table's symbols feed the generated holdings.csv below, for
  // scripts/fetch_dividend_schedule.py to pull dividend history for —
  // but its share counts ARE read by the tax engine: applyImports()
  // multiplies the imported schedule by whatever's in this table on
  // every recompute (see projectDividendIncomeEvents), so editing a row
  // here updates the projected dividend totals immediately. It lives
  // entirely in `state.holdings`, not the form-field persistence path.

  // removedEntry: when present ({id, holding}, see removedHoldings), this
  // row renders as a grayed-out, disabled-input placeholder for a removed
  // holding with an Undo button instead of Remove.
  function buildHoldingRow(holding, removedEntry) {
    holding = holding || {};
    var isRemoved = !!removedEntry;
    var tr = document.createElement('tr');
    if (isRemoved) tr.className = 'removed-row';
    // This table has no natural sort key (unlike Symbol Map/Dividend
    // Schedule, which are alphabetical) -- rowOrder is assigned once per
    // row, carried on the holding object itself (live) or the removed
    // entry (removed), and is what renderHoldingsTable() sorts by so a
    // removed row renders back in its own spot instead of at the bottom.
    tr._rowOrder = isRemoved ? removedEntry.rowOrder : (holding._rowOrder !== undefined ? holding._rowOrder : nextUndoId++);
    tr.setAttribute('data-row-order', String(tr._rowOrder)); // see preserveScrollAcrossRerender

    var symbolTd = document.createElement('td');
    var symbolInput = document.createElement('input');
    symbolInput.type = 'text';
    symbolInput.value = holding.symbol || '';
    symbolInput.style.width = '90px';
    symbolInput.placeholder = 'VTI';
    symbolInput.disabled = isRemoved;
    symbolTd.appendChild(symbolInput);
    tr.appendChild(symbolTd);

    var sharesTd = document.createElement('td');
    sharesTd.className = 'num';
    var sharesInput = document.createElement('input');
    sharesInput.type = 'number';
    sharesInput.step = 'any';
    sharesInput.style.width = '100px';
    sharesInput.value = (holding.shares === undefined || holding.shares === null) ? '' : holding.shares;
    sharesInput.placeholder = 'exact';
    sharesInput.disabled = isRemoved;
    sharesTd.appendChild(sharesInput);
    tr.appendChild(sharesTd);

    var valueTd = document.createElement('td');
    valueTd.className = 'num';
    var valueInput = document.createElement('input');
    valueInput.type = 'text';
    valueInput.inputMode = 'decimal';
    valueInput.className = 'money-input';
    valueInput.style.width = '100px';
    valueInput.value = (holding.value === undefined || holding.value === null) ? '' : holding.value;
    valueInput.placeholder = 'rough $';
    valueInput.disabled = isRemoved;
    valueTd.appendChild(valueInput);
    tr.appendChild(valueTd);

    if (!isRemoved) {
      function syncRow() {
        tr._holding = {
          symbol: symbolInput.value.trim().toUpperCase(),
          shares: sharesInput.value === '' ? null : parseFloat(sharesInput.value),
          value: valueInput.value === '' ? null : Csv.parseMoney(valueInput.value),
          _rowOrder: tr._rowOrder
        };
        state.holdings = collectHoldingsFromTable();
        saveState();
        applyImports();
      }
      tr._holding = { symbol: holding.symbol || '', shares: holding.shares || null, value: holding.value || null, _rowOrder: tr._rowOrder };
      [symbolInput, sharesInput, valueInput].forEach(function (input) {
        input.addEventListener('change', syncRow);
      });
    }

    var actionTd = document.createElement('td');
    if (isRemoved) {
      var removeBtnDisabled = document.createElement('button');
      removeBtnDisabled.className = 'small';
      removeBtnDisabled.textContent = 'Remove';
      removeBtnDisabled.disabled = true;
      actionTd.appendChild(removeBtnDisabled);
      actionTd.appendChild(document.createTextNode(' '));
      var undoBtn = document.createElement('button');
      undoBtn.className = 'small';
      undoBtn.textContent = 'Restore';
      undoBtn.addEventListener('click', function () {
        removedHoldings = removedHoldings.filter(function (r) { return r.id !== removedEntry.id; });
        removedEntry.holding._rowOrder = removedEntry.rowOrder;
        state.holdings = collectHoldingsFromTable().concat([removedEntry.holding]);
        saveState();
        renderHoldingsTable(); // applyImports() doesn't re-render this table itself
        applyImports();
      });
      actionTd.appendChild(undoBtn);
    } else {
      var deleteBtn = document.createElement('button');
      deleteBtn.className = 'small';
      deleteBtn.textContent = 'Remove';
      deleteBtn.addEventListener('click', function () {
        var removed = Object.assign({}, tr._holding);
        tr._holding = null; // so collectHoldingsFromTable() stops counting this row even before the re-render below
        removedHoldings.push({ id: nextUndoId++, holding: removed, rowOrder: tr._rowOrder });
        state.holdings = collectHoldingsFromTable();
        saveState();
        renderHoldingsTable(); // applyImports() doesn't re-render this table itself
        applyImports();
      });
      actionTd.appendChild(deleteBtn);
    }
    tr.appendChild(actionTd);

    return tr;
  }

  function collectHoldingsFromTable() {
    return Array.prototype.slice.call($('holdings-body').children)
      .map(function (tr) { return tr._holding; })
      .filter(function (h) { return h && h.symbol; });
  }

  function renderHoldingsTable() {
    var tbody = $('holdings-body');
    tbody.innerHTML = '';
    // Any holding missing a rowOrder (newly added, e.g. via "+ Add
    // Holding Row" or auto-import) gets one now, in array order -- always
    // higher than every rowOrder assigned so far, so it sorts to the end
    // rather than the front.
    (state.holdings || []).forEach(function (h) {
      if (h._rowOrder === undefined) h._rowOrder = nextUndoId++;
    });
    // Live and removed holdings are merged into one list sorted by
    // rowOrder rather than rendered as two separate blocks, so removing
    // a holding grays it out right where it was instead of moving it to
    // the bottom.
    var combined = (state.holdings || []).map(function (h) { return { order: h._rowOrder, holding: h, removedEntry: null }; })
      .concat(removedHoldings.map(function (r) { return { order: r.rowOrder || 0, holding: r.holding, removedEntry: r }; }));
    combined.sort(function (a, b) { return a.order - b.order; });
    combined.forEach(function (item) {
      tbody.appendChild(buildHoldingRow(item.holding, item.removedEntry));
    });
  }

  // Adds one holdings row (symbol only, shares/value left for the user
  // to fill in) for every symbol with actual dividend income among the
  // imports — a shortcut for the common case of wanting next year's
  // projection to cover what already paid a dividend this year, without
  // retyping every ticker by hand. Interest-only symbols (bond funds,
  // Treasuries) and existing holdings are left alone.
  function autoImportDividendSymbols() {
    var existing = {};
    collectHoldingsFromTable().forEach(function (h) { existing[h.symbol.toUpperCase()] = true; });

    var seen = {};
    state.imports.incomeEvents.forEach(function (e) {
      if (e.category !== 'ordinary_dividend' && e.category !== 'qualified_dividend') return;
      var symbol = (e.symbol || '').trim().toUpperCase();
      if (symbol) seen[symbol] = true;
    });

    var added = Object.keys(seen).sort().filter(function (symbol) { return !existing[symbol]; });
    if (added.length === 0) {
      $('auto-import-holdings-status').textContent = Object.keys(seen).length === 0 ?
        'No dividend income found in the current imports.' : 'Every symbol with dividend income is already in the table.';
      return;
    }

    state.holdings = collectHoldingsFromTable().concat(added.map(function (symbol) {
      return { symbol: symbol, shares: null, value: null };
    }));
    renderHoldingsTable();
    saveState();
    applyImports();
    $('auto-import-holdings-status').textContent = 'Added ' + added.length + ' symbol(s): ' + added.join(', ') + '. Fill in shares or a rough value for each.';
  }

  function generateHoldingsCsv() {
    var holdings = collectHoldingsFromTable();
    state.holdings = holdings;
    saveState();

    if (holdings.length === 0) {
      $('holdings-status').textContent = 'Add at least one holding first.';
      $('holdings-cli-output').innerHTML = '';
      return;
    }

    var csvLines = ['symbol,shares,value'];
    holdings.forEach(function (h) {
      csvLines.push([h.symbol, h.shares === null ? '' : h.shares, h.value === null ? '' : h.value].join(','));
    });
    triggerDownload('holdings.csv', csvLines.join('\n') + '\n', 'text/csv');

    var command = 'python3 scripts/fetch_dividend_schedule.py holdings.csv --out dividend_schedule.csv --year ' + TaxConfig.year;
    $('holdings-cli-output').innerHTML =
      '<p class="muted">Move the downloaded <code>holdings.csv</code> into your <code>tax_estimator/scripts</code> folder (or adjust the path below), then run:</p>' +
      '<div class="cli-block">' + escapeHtml(command) + '</div>' +
      '<p class="muted">Then drop the <code>dividend_schedule.csv</code> it writes into the upload box below, under Dividend Yield &amp; Schedule — it\'s auto-detected. That file decides each symbol\'s projected per-share amount and whether it lands before year-end, without knowing your share count; the app multiplies by the shares/value above, live. Re-run the command only to refresh the underlying dividend history, not every time you edit shares.</p>';
    $('holdings-status').textContent = 'Downloaded holdings.csv for ' + holdings.length + ' holding(s).';
  }

  // ---------- needs-attention panel ----------

  function renderNeedsAttention(aggregation) {
    var mappingDiv = $('needs-mapping-list');
    var needsMapping = aggregation ? aggregation.needsMapping : [];
    if (!needsMapping || needsMapping.length === 0) {
      mappingDiv.innerHTML = '<p class="empty-note">None — every dividend/interest symbol seen so far is in the Symbol Map (or no imports applied yet).</p>';
    } else {
      mappingDiv.innerHTML = '';
      {
        var importAllBtn = document.createElement('button');
        importAllBtn.className = 'small';
        importAllBtn.textContent = 'Import All';
        importAllBtn.title = 'Add every symbol below to the Symbol Map at once, same as clicking "Add to Symbol Map" on each -- still defaults to 100% non-qualified ordinary until you fill in a split.';
        importAllBtn.style.marginBottom = '0.5rem';
        importAllBtn.addEventListener('click', function () {
          needsMapping.forEach(function (item) {
            if (!state.symbolMap[item.symbol]) state.symbolMap[item.symbol] = {};
          });
          renderSymbolMapTable();
          applyImports();
        });
        mappingDiv.appendChild(importAllBtn);
      }
      needsMapping.forEach(function (item) {
        var div = document.createElement('div');
        div.className = 'attention-item';
        div.innerHTML = '<strong>' + item.symbol + '</strong> — ' + fmtMoney(item.ytdAmount) +
          ' in dividends/interest not yet mapped. Currently defaulting to 100% non-qualified ordinary.';
        var addBtn = document.createElement('button');
        addBtn.className = 'small';
        addBtn.textContent = 'Add to Symbol Map';
        addBtn.style.marginLeft = '0.5rem';
        addBtn.addEventListener('click', function () {
          if (!state.symbolMap[item.symbol]) state.symbolMap[item.symbol] = {};
          renderSymbolMapTable();
          applyImports();
        });
        div.appendChild(addBtn);
        mappingDiv.appendChild(div);
      });
    }

    var crossCheckDiv = $('tax-summary-crosscheck-list');
    var crossChecks = state.imports.taxSummaryCrossChecks;
    if (!crossChecks || crossChecks.length === 0) {
      crossCheckDiv.innerHTML = '<p class="empty-note">None yet.</p>';
    } else {
      crossCheckDiv.innerHTML = '';
      var currentTotals = {
        'Non-qualified dividends': num('nonQualifiedDividends'),
        'Qualified dividends': num('qualifiedDividends'),
        'Capital gain distributions': num('capitalGainDistributions')
      };
      var crossCheckKeys = [
        ['nonQualifiedDividends', 'Non-qualified dividends'],
        ['qualifiedDividends', 'Qualified dividends'],
        ['capitalGainDistributions', 'Capital gain distributions']
      ];
      crossChecks.forEach(function (cc, index) {
        var div = document.createElement('div');
        div.className = 'attention-item';
        var rows = '<strong>Tax Summary import #' + (index + 1) + '</strong> — this account\'s reported YTD totals vs. ' +
          'the app\'s current field values (which may cover other accounts too, so a difference isn\'t necessarily an error):';
        rows += '<table><tr><th></th><th class="num">Tax Summary says</th><th class="num">App field currently shows</th><th class="num">Difference</th></tr>';
        crossCheckKeys.forEach(function (pair) {
          var fieldId = pair[0], label = pair[1];
          var reported = cc[fieldId];
          if (reported === null || reported === undefined) return;
          var current = currentTotals[label];
          var diff = reported - current;
          rows += '<tr><td>' + label + '</td><td class="num">' + fmtMoney(reported) + '</td><td class="num">' + fmtMoney(current) +
            '</td><td class="num">' + (Math.abs(diff) < 0.5 ? 'match' : fmtMoney(diff)) + '</td></tr>';
        });
        rows += '</table>';
        div.innerHTML = rows;
        crossCheckDiv.appendChild(div);
      });
    }

    var warningsDiv = $('warnings-list');
    var warnings = aggregation ? aggregation.warnings : state.imports.adapterWarnings;
    if (!warnings || warnings.length === 0) {
      warningsDiv.innerHTML = '<p class="empty-note">None.</p>';
    } else {
      warningsDiv.innerHTML = '';
      warnings.forEach(function (w) {
        var div = document.createElement('div');
        div.className = 'attention-item';
        div.textContent = w;
        warningsDiv.appendChild(div);
      });
    }
  }

  // ---------- transaction detail (by source file) ----------
  //
  // Per-transaction drill-down into what applyImports() aggregated, so a
  // figure in the totals above can be traced back to the rows that
  // produced it — grouped by the actual file you dropped in (not just
  // brokerage), since that's what you're holding when you're trying to
  // check one. Calls Transactions.splitIncomeEventBySymbolMap directly for
  // the per-row tax-impact breakdown — the same math the aggregate totals
  // use, so this view can't drift out of sync with them (same precedent
  // as the bracket-waterfall display re-walking, not duplicating, the tax
  // engine's bracket math).
  //
  // Anything that still needs a value filled in to compute correctly —
  // an unmapped dividend/interest symbol, a Vanguard sale with no cost
  // basis, a Treasury redemption that couldn't be matched to a buy — gets
  // its resolve control right in its own row here, instead of a separate
  // panel elsewhere on the page. Resolving always goes through the same
  // path real imported data does (writing into state.symbolMap or pushing
  // a normal record) and calls applyImports(), so there's exactly one way
  // any of this data reaches the totals.

  var INCOME_CATEGORY_LABELS = {
    qualified_dividend: 'Qualified dividend',
    ordinary_dividend: 'Dividend',
    interest: 'Interest',
    capital_gain_distribution: 'Capital gain distribution',
    ignore: 'Ignored (no tax impact)',
    unrecognized: 'Unrecognized'
  };

  // One-category quick picks for a symbol with no Symbol Map entry yet —
  // covers the common "this whole fund is one thing" case inline, right
  // on the transaction row. A split across categories still needs the
  // full Symbol Map editor below.
  var QUICK_MAPPING_OPTIONS = [
    ['qualifiedPct', '100% Qualified dividend'],
    ['usGovtObligationPct', '100% US gov\'t obligation (Treasury, CA-exempt)'],
    ['caExemptMuniPct', '100% CA-exempt municipal'],
    ['outOfStateMuniPct', '100% Out-of-state muni/PAB (CA-taxable)'],
    ['', '100% Non-qualified ordinary (default)']
  ];
  var CUSTOM_SPLIT_VALUE = 'CUSTOM_SPLIT';
  var PCT_FIELD_LABELS = {
    qualifiedPct: 'Qualified %',
    usGovtObligationPct: 'US Gov\'t Obl. %',
    caExemptMuniPct: 'CA Muni %',
    outOfStateMuniPct: 'Out-of-State Muni %',
    pabPct: 'PAB %'
  };

  function formatIncomeTaxImpact(event, symbolMap) {
    if (event.category === 'qualified_dividend') return 'Qualified dividend ' + fmtMoney(event.amount);
    if (event.category === 'capital_gain_distribution') return 'Capital gain distribution ' + fmtMoney(event.amount);

    var split = Transactions.splitIncomeEventBySymbolMap(event, symbolMap);
    var parts = [];
    if (split.qualifiedDividends) parts.push('Qualified ' + fmtMoney(split.qualifiedDividends));
    if (split.taxableInterest) parts.push('US gov\'t interest ' + fmtMoney(split.taxableInterest) + ' (CA-exempt)');
    var pureCaExemptMuni = split.caExemptMuniAndTreasuryIncome - split.taxableInterest;
    if (pureCaExemptMuni > 0.005) parts.push('CA-exempt muni ' + fmtMoney(pureCaExemptMuni));
    if (split.caTaxableOutOfStateMuniAndPAB) parts.push('Out-of-state muni/PAB (CA-taxable) ' + fmtMoney(split.caTaxableOutOfStateMuniAndPAB));
    if (split.pabAmtPreferenceIncome) parts.push('AMT preference ' + fmtMoney(split.pabAmtPreferenceIncome));
    if (split.nonQualifiedDividends) parts.push('Non-qual ordinary ' + fmtMoney(split.nonQualifiedDividends));
    return parts.length ? parts.join(' / ') : 'Non-qualified ordinary ' + fmtMoney(event.amount);
  }

  function needsSymbolMapping(event) {
    return (event.category === 'ordinary_dividend' || event.category === 'interest') && !state.symbolMap[event.symbol];
  }

  // For a symbol whose distribution is blended across more than one
  // category (e.g. a multi-state muni fund that's part CA-exempt, part
  // out-of-state) the quick picker's "100% of one thing" options can't
  // represent it — this modal edits the same state.symbolMap[symbol]
  // entry the full Symbol Map table does, just without leaving this view.
  // Pre-fills from whatever's already there so re-opening it to tweak a
  // split shows the current numbers, not a blank form.
  function openCustomSplitModal(symbol, onDone) {
    var existing = state.symbolMap[symbol] || {};
    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';

    var box = document.createElement('div');
    box.className = 'modal-box';
    box.innerHTML = '<h3>Custom tax-treatment split — ' + escapeHtml(symbol) + '</h3>' +
      '<p class="muted">Percent of this symbol’s distributions that is each category. The remainder (if any) is treated as non-qualified ordinary — same math as the Symbol Map table above.</p>';

    var grid = document.createElement('div');
    grid.className = 'field-grid';
    var inputs = {};
    PCT_FIELDS.forEach(function (field) {
      var row = document.createElement('div');
      row.className = 'field';
      var label = document.createElement('label');
      label.textContent = PCT_FIELD_LABELS[field];
      var input = document.createElement('input');
      input.type = 'number';
      input.min = '0';
      input.max = '100';
      input.step = '1';
      input.value = Math.round((existing[field] || 0) * 100);
      label.appendChild(input);
      row.appendChild(label);
      grid.appendChild(row);
      inputs[field] = input;
    });
    box.appendChild(grid);

    var totalLine = document.createElement('div');
    totalLine.className = 'modal-total';
    function updateTotal() {
      var sum = PCT_FIELDS.reduce(function (acc, field) { return acc + (parseFloat(inputs[field].value) || 0); }, 0);
      totalLine.textContent = sum.toFixed(0) + '% of 100% allocated' + (sum < 100 ? ' (remaining ' + (100 - sum).toFixed(0) + '% is non-qualified ordinary)' : '');
      totalLine.classList.toggle('over-100', sum > 100);
      if (sum > 100) totalLine.textContent += ' — adds up to over 100%';
    }
    PCT_FIELDS.forEach(function (field) { inputs[field].addEventListener('input', updateTotal); });
    updateTotal();
    box.appendChild(totalLine);

    var actions = document.createElement('div');
    actions.className = 'modal-actions';
    var cancelBtn = document.createElement('button');
    cancelBtn.className = 'small';
    cancelBtn.textContent = 'Cancel';
    var saveBtn = document.createElement('button');
    saveBtn.className = 'small primary';
    saveBtn.textContent = 'Save';

    function close() {
      document.removeEventListener('keydown', onKeydown);
      overlay.remove();
    }
    function onKeydown(e) { if (e.key === 'Escape') { close(); onDone(false); } }
    cancelBtn.addEventListener('click', function () { close(); onDone(false); });
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); onDone(false); } });
    document.addEventListener('keydown', onKeydown);
    saveBtn.addEventListener('click', function () {
      var entry = {};
      PCT_FIELDS.forEach(function (field) { entry[field] = (parseFloat(inputs[field].value) || 0) / 100; });
      state.symbolMap[symbol] = entry;
      close();
      onDone(true);
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(saveBtn);
    box.appendChild(actions);

    overlay.appendChild(box);
    document.body.appendChild(overlay);
  }

  // Resolving sets the symbol's full Symbol Map entry at once (every other
  // percentage field is implicitly 0) — same net effect as the "Add to
  // Symbol Map" button in Needs Your Attention, just one click instead of
  // "add row, then edit the full table". Both end up as a normal
  // state.symbolMap entry, so either path removes the symbol from
  // needsMapping identically. The "custom split" option instead opens
  // openCustomSplitModal for a symbol whose real split can't be expressed
  // as 100% of one category.
  function buildQuickMappingSelect(symbol) {
    var select = document.createElement('select');
    select.className = 'quick-mapping-select';
    var placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '— set tax treatment —';
    placeholder.disabled = true;
    placeholder.selected = true;
    select.appendChild(placeholder);
    QUICK_MAPPING_OPTIONS.forEach(function (pair) {
      var opt = document.createElement('option');
      opt.value = pair[0];
      opt.textContent = pair[1];
      select.appendChild(opt);
    });
    var customOpt = document.createElement('option');
    customOpt.value = CUSTOM_SPLIT_VALUE;
    customOpt.textContent = 'Custom split (blended fund)…';
    select.appendChild(customOpt);
    select.addEventListener('change', function () {
      if (select.value === CUSTOM_SPLIT_VALUE) {
        openCustomSplitModal(symbol, function (saved) {
          if (saved) { renderSymbolMapTable(); applyImports(); }
          else { select.value = ''; }
        });
        return;
      }
      var entry = {};
      if (select.value) entry[select.value] = 1;
      state.symbolMap[symbol] = entry;
      renderSymbolMapTable();
      applyImports();
    });
    return select;
  }

  // A hover-and-click pointer back to the exact row in the original file
  // a transaction came from — most useful on an unrecognized row, where
  // seeing the raw line is often all it takes to tell what it actually
  // was. `title` gives the native-tooltip hover preview (same
  // zero-dependency approach as the SVG chart's own <title> tooltips);
  // sourceRowIndex is 0-based into the file, so +1 for a human-facing line
  // number. Not every record has this (anything resolved manually rather
  // than parsed from a file has no row to point to).
  function sourcePointerLabel(record) {
    if (record.sourceRowIndex === undefined || record.sourceRowIndex === null) return '';
    return 'Row ' + (record.sourceRowIndex + 1) + (record.sourceFile ? ' of ' + record.sourceFile : '');
  }

  function buildSourcePointer(record) {
    var label = sourcePointerLabel(record);
    if (!label) return document.createTextNode('—');
    var link = document.createElement('a');
    link.className = 'source-link';
    link.href = '#';
    link.textContent = 'Source';
    link.title = record.sourceRawLine || '(original line unavailable)';
    link.addEventListener('click', function (e) {
      e.preventDefault();
      openSourceModal(record);
    });
    return link;
  }

  // The larger view behind a "Source" link -- the full text of the file
  // the record was imported from (looked up by sourceFileKey in
  // state.imports.importedFiles, same fileMeta.rawText tagRecordsWithSource
  // already cached sourceRawLine from), one line per row with its 1-based
  // line number, scrolled to and highlighting the one line the record
  // actually came from. Same overlay/box pattern as openCustomSplitModal.
  function openSourceModal(record) {
    var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === record.sourceFileKey; })[0];

    var overlay = document.createElement('div');
    overlay.className = 'modal-overlay';

    var box = document.createElement('div');
    box.className = 'modal-box source-modal-box';

    var header = document.createElement('div');
    header.className = 'source-modal-header';
    var title = document.createElement('h3');
    title.textContent = (fileMeta && fileMeta.filename) || record.sourceFile || 'Source file';
    var closeBtn = document.createElement('button');
    closeBtn.className = 'small';
    closeBtn.textContent = 'Close';
    header.appendChild(title);
    header.appendChild(closeBtn);
    box.appendChild(header);

    var body = document.createElement('div');
    body.className = 'source-modal-body';
    var highlightedLine = null;

    if (fileMeta && fileMeta.rawText !== undefined) {
      Csv.splitRawLines(fileMeta.rawText).forEach(function (lineText, i) {
        var lineRow = document.createElement('div');
        lineRow.className = 'source-line';
        if (i === record.sourceRowIndex) {
          lineRow.className += ' source-line-highlight';
          highlightedLine = lineRow;
        }
        var num = document.createElement('span');
        num.className = 'source-line-num';
        num.textContent = String(i + 1);
        var text = document.createElement('span');
        text.className = 'source-line-text';
        text.textContent = lineText;
        lineRow.appendChild(num);
        lineRow.appendChild(text);
        body.appendChild(lineRow);
      });
    } else {
      var note = document.createElement('p');
      note.className = 'empty-note';
      note.textContent = 'The original file contents are no longer available.';
      body.appendChild(note);
    }
    box.appendChild(body);

    function close() {
      document.removeEventListener('keydown', onKeydown);
      overlay.remove();
    }
    function onKeydown(e) { if (e.key === 'Escape') close(); }
    closeBtn.addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    document.addEventListener('keydown', onKeydown);

    overlay.appendChild(box);
    document.body.appendChild(overlay);

    if (highlightedLine) highlightedLine.scrollIntoView({ block: 'center' });
  }

  // Transaction Detail's "Brokerage" column (see BROKERAGE_LABELS below) --
  // every row builder prepends one of these now that rows from every
  // brokerage sit together in one type-grouped table instead of each
  // brokerage having its own file-grouped block.
  function buildBrokerageTd(record) {
    var td = document.createElement('td');
    td.textContent = brokerageLabel(record.brokerage);
    return td;
  }

  // Same normalization used for grouping (below) and for removing a file
  // (removeImportedFile) — anything with no sourceFileKey at all (state
  // saved before this feature existed) collapses into one shared
  // 'unknown' bucket, consistently, rather than one group per undefined.
  function recordFileKey(record) {
    return record.sourceFileKey || 'unknown';
  }

  // ---------- scroll-position preservation across applyImports() ----------
  //
  // applyImports() rebuilds every Transaction Detail row (and several
  // sections above it -- Warnings, Needs Attention, the dividend/capital-
  // gains charts) from scratch on every call, triggered by editing or
  // resolving something deep in the page (a Remove/Revert/Undo button, a
  // Resolve button, editing a date/amount/cost-basis field, mapping a
  // symbol, etc.). That rebuild can change the height of content ABOVE
  // whatever the user was just looking at (a Warnings line disappearing,
  // a needs-mapping item going away), and since every row is destroyed
  // and recreated, the browser's own scroll anchoring has nothing stable
  // to track and leaves the raw scrollY pixel offset untouched -- so the
  // whole page visibly shifts under a fixed viewport (the user,
  // 2026-12-08: "after I enter the cost basis for a bond redemption, the
  // viewport shifts quite drastically"). Rather than wrapping every one
  // of applyImports()'s many call sites individually, this tracks
  // whatever row the user last clicked into (capture-phase, so it runs
  // before that click's own handler can mutate anything) and has
  // applyImports() itself re-locate that same row afterward and correct
  // scrollY so it stays exactly where it was on screen -- by a stable
  // identity attribute (data-record-id/data-symbol/data-row-order,
  // tagged on each row -- see buildIncomeEventRow et al.), never by DOM
  // position, since the row's own position is exactly what might move.
  var lastClickedAnchorSelector = null;

  function anchorSelectorFor(el) {
    var node = el && el.closest
      ? el.closest('[data-record-id], [data-symbol], [data-row-order], [data-duplicate-override]')
      : null;
    if (!node) return null;
    // data-duplicate-override is the one of these that can embed a
    // user-controlled filename (see computeSuspectedDuplicates'
    // overrideKey) -- CSS.escape so a quote character in it can't break
    // out of the selector's attribute-value string.
    var attr = node.hasAttribute('data-record-id') ? 'data-record-id'
      : node.hasAttribute('data-symbol') ? 'data-symbol'
      : node.hasAttribute('data-row-order') ? 'data-row-order'
      : 'data-duplicate-override'; // the checkbox itself -- its plain innerHTML-built <tr> carries no row-level identity of its own
    return '[' + attr + '="' + CSS.escape(node.getAttribute(attr)) + '"]';
  }

  function wireScrollAnchorTracking() {
    document.addEventListener('click', function (e) {
      lastClickedAnchorSelector = anchorSelectorFor(e.target);
    }, true); // capture phase -- must run before the click's own handler, which may destroy e.target
  }

  // Wrap body of a render-triggering action in this to capture/restore
  // around it. Used by applyImports() itself; exported as a function
  // (not inlined there) only so recompute()-only paths could opt in too
  // later if the same jump ever shows up for one of those.
  function preserveScrollAcrossRerender(action) {
    // Never lets a selector/measurement problem get in the way of
    // action() itself (the real import/save work) -- this is a cosmetic
    // nicety, not something that should ever block or mask a real error
    // in the render pipeline.
    var selector = null, beforeTop = null;
    try {
      selector = lastClickedAnchorSelector;
      var anchorBefore = selector ? document.querySelector(selector) : null;
      beforeTop = anchorBefore ? anchorBefore.getBoundingClientRect().top : null;
    } catch (e) { /* malformed selector or similar -- just skip the scroll fixup below */ }

    action();

    if (beforeTop == null) return;
    try {
      var after = document.querySelector(selector);
      if (!after) return;
      var afterTop = after.getBoundingClientRect().top;
      if (afterTop !== beforeTop) window.scrollBy(0, afterTop - beforeTop);
    } catch (e) { /* see above */ }
  }

  // The plain filename alone can't tell two imports apart when the same
  // filename was dropped in twice with different content (see
  // sameNameDifferentContent in handleOneImportedFile — both are kept,
  // not deduped, since only name+content hash counts as a true repeat).
  // Disambiguates with an import-order ordinal when another imported
  // file actually shares this one's filename, so the common case (one
  // import per filename) stays exactly as plain as before. The ordinal,
  // not the timestamp, is what actually guarantees distinctness — files
  // dropped in the same batch share the same to-the-second importedAt,
  // so the timestamp alone (tried first) couldn't tell them apart; it's
  // still appended for context, just not relied on.
  function fileDisplayLabel(fileMeta) {
    if (!fileMeta) return 'Unknown file (imported before per-file tracking was added)';
    var sameName = state.imports.importedFiles.filter(function (f) { return f.filename === fileMeta.filename; });
    if (sameName.length <= 1) return fileMeta.filename;
    var ordinal = sameName.indexOf(fileMeta) + 1;
    return fileMeta.filename + ' (#' + ordinal + ', imported ' + fileMeta.importedAt + ')';
  }

  // ---------- possible duplicate trades ----------
  //
  // Transactions.detectDuplicateSaleLotGroups finds lots that look like
  // the same real-world trade reported in 2+ different files (same
  // symbol/dates/proceeds/cost basis) — the common cause being an
  // overlapping re-export, per the user (2026-12-03). This layer decides
  // WHICH lot(s) in each group to actually flag (display/state concern,
  // not transaction-processing): the earliest-imported file's copy is
  // kept, every later file's copy is flagged, and each flagged lot gets
  // a stable override key the user can check to include it anyway (e.g.
  // a second, genuinely separate trade that just happens to look
  // identical). Flagged-and-not-overridden lots are excluded from
  // applyImports' totals — see effectiveSaleLots there.

  function fileImportRank(fileKey) {
    var idx = state.imports.importedFiles.map(function (f) { return f.key; }).indexOf(fileKey);
    return idx === -1 ? Infinity : idx; // unknown/predates-tracking files sort last, never treated as "the original"
  }

  function computeSuspectedDuplicates() {
    var allLots = state.imports.saleLots.concat(state.imports.resolvedVanguardLots);
    var groups = Transactions.detectDuplicateSaleLotGroups(allLots);

    var flagged = [];
    groups.forEach(function (group) {
      var byFile = {};
      var fileOrder = [];
      group.lots.forEach(function (lot) {
        var fk = recordFileKey(lot);
        if (!byFile[fk]) { byFile[fk] = []; fileOrder.push(fk); }
        byFile[fk].push(lot);
      });
      fileOrder.sort(function (a, b) { return fileImportRank(a) - fileImportRank(b); });
      var keptFileKey = fileOrder[0];

      fileOrder.slice(1).forEach(function (fk) {
        byFile[fk].forEach(function (lot, i) {
          flagged.push({
            lot: lot,
            overrideKey: group.key + '::' + fk + '::' + i,
            keptFileKey: keptFileKey
          });
        });
      });
    });
    return flagged;
  }

  function isDuplicateExcluded(flaggedEntry) {
    return !state.imports.duplicateOverrides[flaggedEntry.overrideKey];
  }

  function renderDuplicateTradesPanel(flagged) {
    var container = $('duplicate-trades-panel');
    if (!container) return;

    if (!flagged || flagged.length === 0) {
      container.innerHTML = '';
      return;
    }

    var html = '<div class="attention-item"><strong>' + flagged.length + ' possible duplicate trade(s)</strong> found across ' +
      'different import files — same symbol, acquired/sold dates, proceeds, and cost basis as a trade already counted from ' +
      'an earlier-imported file. Likely an overlapping re-export. Excluded from totals by default; check "Not a duplicate" ' +
      'for any that are actually separate trades.</div>';
    html += '<table class="duplicate-trades-table"><tr><th>File</th><th>Symbol</th><th>Acquired</th><th>Sold</th>' +
      '<th class="num">Proceeds</th><th class="num">Cost Basis</th><th></th><th></th></tr>';
    flagged.forEach(function (f) {
      var lot = f.lot;
      var lotFileMeta = state.imports.importedFiles.filter(function (fm) { return fm.key === lot.sourceFileKey; })[0];
      var keptFileMeta = state.imports.importedFiles.filter(function (fm) { return fm.key === f.keptFileKey; })[0];
      html += '<tr><td>' + escapeHtml(fileDisplayLabel(lotFileMeta)) + '</td>' +
        '<td>' + escapeHtml(lot.symbol || '') + '</td>' +
        '<td>' + escapeHtml(lot.dateAcquired || '') + '</td>' +
        '<td>' + escapeHtml(lot.dateSold || '') + '</td>' +
        '<td class="num">' + fmtMoney(lot.proceeds) + '</td>' +
        '<td class="num">' + fmtMoney(lot.costBasis) + '</td>' +
        '<td class="muted">already counted from ' + escapeHtml(fileDisplayLabel(keptFileMeta)) + '</td>' +
        '<td><label><input type="checkbox" data-duplicate-override="' + escapeHtml(f.overrideKey) + '"' +
        (state.imports.duplicateOverrides[f.overrideKey] ? ' checked' : '') + '> Not a duplicate</label></td></tr>';
    });
    html += '</table>';
    container.innerHTML = html;
  }

  function wireDuplicateTradesPanel() {
    var container = $('duplicate-trades-panel');
    if (!container) return;
    container.addEventListener('change', function (e) {
      if (!e.target.hasAttribute('data-duplicate-override')) return;
      var key = e.target.getAttribute('data-duplicate-override');
      if (e.target.checked) state.imports.duplicateOverrides[key] = true; else delete state.imports.duplicateOverrides[key];
      applyImports();
    });
  }

  // Keys groups by file (name + content hash, not just brokerage — see
  // hashArrayBuffer/handleOneImportedFile) so the same symbol imported
  // twice from two different files still shows up as two distinct
  // sections, and a corrected re-export is easy to tell apart from the
  // file it replaced. Anything with no sourceFileKey predates this
  // grouping (state saved before this feature existed) and falls into one
  // catch-all bucket labeled accordingly, rather than being hidden.
  function buildTransactionDetailGroups() {
    var groups = {};
    function group(record) {
      var key = recordFileKey(record);
      if (!groups[key]) {
        var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === key; })[0];
        groups[key] = {
          filename: fileDisplayLabel(fileMeta),
          formatLabel: fileMeta ? fileMeta.formatLabel : '',
          saleLots: [], pendingCostBasis: [], dividendEvents: [], interestEvents: [], otherEvents: [], treasuryRedemptions: []
        };
      }
      return groups[key];
    }

    state.imports.saleLots.concat(state.imports.resolvedVanguardLots).forEach(function (lot) {
      group(lot).saleLots.push(lot);
    });

    state.imports.pendingVanguardCostBasis.forEach(function (item) {
      var g = group(item);
      g.pendingCostBasis.push({ item: item });
    });

    // Synthetic dividend-schedule projections (brokerage === 'projected')
    // aren't real transactions from an imported brokerage file -- they get
    // their own view in the Dividend Projections section instead (see
    // renderProjectedDividendIncomeTable) rather than showing up here
    // grouped under "dividend_schedule.csv".
    state.imports.incomeEvents.filter(function (e) { return e.brokerage !== 'projected'; }).forEach(function (event) {
      var g = group(event);
      if (event.category === 'ordinary_dividend' || event.category === 'qualified_dividend' || event.category === 'capital_gain_distribution') {
        g.dividendEvents.push(event);
      } else if (event.category === 'interest') {
        g.interestEvents.push(event);
      } else {
        g.otherEvents.push(event); // 'ignore' / 'unrecognized'
      }
    });

    var treasuryMatch = Transactions.matchTreasuryRedemptions(state.imports.treasuryRedemptions, state.imports.treasuryBuys);
    state.imports.treasuryRedemptions.forEach(function (redemption) {
      var resolvedDetail = treasuryMatch.resolved.filter(function (r) {
        return r.cusip === redemption.cusip && r.date === redemption.date && r.faceValue === redemption.faceValue;
      })[0];
      var unresolvedDetail = treasuryMatch.unresolved.filter(function (u) {
        return u.cusip === redemption.cusip && u.date === redemption.date && u.faceValue === redemption.faceValue;
      })[0];
      group(redemption).treasuryRedemptions.push({
        redemption: redemption,
        interest: resolvedDetail ? resolvedDetail.interest : null,
        unmatchedQuantity: unresolvedDetail ? unresolvedDetail.unmatchedQuantity : 0
      });
    });

    // Per-transaction removed records (see removeTransactionRecord) are no
    // longer in the live arrays above, but still belong in their file's
    // group -- same bucketing the live loops above just did, so they keep
    // rendering (grayed out, see buildTransactionActionCell) in their
    // original place rather than vanishing.
    removedTransactionRecords.forEach(function (record) {
      var g = group(record);
      if (record._removedBucket === 'saleLots' || record._removedBucket === 'resolvedVanguardLots') {
        g.saleLots.push(record);
      } else if (record._removedBucket === 'incomeEvents') {
        if (record.category === 'ordinary_dividend' || record.category === 'qualified_dividend' || record.category === 'capital_gain_distribution') {
          g.dividendEvents.push(record);
        } else if (record.category === 'interest') {
          g.interestEvents.push(record);
        } else {
          g.otherEvents.push(record);
        }
      } else if (record._removedBucket === 'treasuryRedemptions') {
        g.treasuryRedemptions.push({ redemption: record, interest: null, unmatchedQuantity: 0 });
      } else if (record._removedBucket === 'pendingVanguardCostBasis') {
        g.pendingCostBasis.push({ item: record });
      }
    });

    // Sales and Treasury Redemptions have no natural sort key of their own
    // (unlike Dividends/Interest/Other, sorted by date below) -- recordId's
    // numeric suffix (assigned in import/row order by tagRecordsWithSource)
    // reconstructs each file's original row order, so a removed lot/
    // redemption sorts back in next to its old neighbors instead of
    // jumping to the end (where the removed-records loop above left it).
    Object.keys(groups).forEach(function (key) {
      groups[key].saleLots.sort(function (a, b) { return recordOrderNum(a.recordId) - recordOrderNum(b.recordId); });
      groups[key].treasuryRedemptions.sort(function (a, b) { return recordOrderNum(a.redemption.recordId) - recordOrderNum(b.redemption.recordId); });
      groups[key].pendingCostBasis.sort(function (a, b) { return recordOrderNum(a.item.recordId) - recordOrderNum(b.item.recordId); });
    });

    return groups;
  }

  // Compares normalized (zero-padded ISO) dates rather than each record's
  // raw date string -- editing one row's date via buildDateInput always
  // writes it back in ISO, so comparing raw strings would otherwise pit an
  // edited row's ISO date ("2026-01-05") against its unedited MM/DD/YYYY
  // siblings ("09/10/2026") and, since "2" sorts after "0"/"1", always push
  // the edited row to the end regardless of the actual calendar date.
  // recordOrderNum breaks ties (two records sharing the same date) by
  // original import order, so removing one doesn't let it pop past a
  // same-date neighbor it used to sit before.
  function sortByDate(records) {
    function key(d) { return toIsoDateForInput(d) || (d || ''); }
    return records.slice().sort(function (a, b) {
      var ka = key(a.date), kb = key(b.date);
      if (ka < kb) return -1;
      if (ka > kb) return 1;
      return recordOrderNum(a.recordId) - recordOrderNum(b.recordId);
    });
  }

  // Dividends and Interest tables share this row shape: Date / Symbol /
  // Activity / Amount / Tax Impact (a quick mapping picker inline when the
  // symbol isn't mapped yet, the computed split otherwise).
  // Every real (non-'projected') category, for the reclassify dropdown on
  // a dividend/interest/other row -- changing it moves the row to the
  // matching Dividends/Interest/Other table on the next render (see
  // buildTransactionDetailGroups), no separate "move" action needed.
  var EDITABLE_INCOME_CATEGORIES = ['ordinary_dividend', 'qualified_dividend', 'capital_gain_distribution', 'interest', 'ignore', 'unrecognized'];

  function buildCategorySelect(event) {
    var select = document.createElement('select');
    // Some category labels ("Capital gain distribution", "Ignored (no tax
    // impact)") are wide enough to overflow this table's fixed-width
    // Category column and visually overlap the next column -- same fix as
    // select.quick-mapping-select above (the user, 2026-12-06: overlap in the
    // Other/Unrecognized section).
    select.style.maxWidth = '100%';
    EDITABLE_INCOME_CATEGORIES.forEach(function (cat) {
      var opt = document.createElement('option');
      opt.value = cat;
      opt.textContent = INCOME_CATEGORY_LABELS[cat];
      select.appendChild(opt);
    });
    select.value = event.category;
    select.addEventListener('change', function () {
      event.category = select.value;
      applyImports();
    });
    markEditedField(select, event, 'category', function (v) { return INCOME_CATEGORY_LABELS[v] || v; });
    return select;
  }

  // <input type="date"> only accepts/displays ISO (YYYY-MM-DD), but this
  // app's own date strings (see transactions.js's parseDateFlexible) can
  // also be MM/DD/YYYY, straight from some brokerage's raw export --
  // converts either into the zero-padded ISO form the input needs. A
  // changed value always comes back already in that form, which every
  // other date-parsing/sorting function in this app already understands,
  // so no conversion is needed going the other way.
  function toIsoDateForInput(str) {
    if (!str) return '';
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    var mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(str);
    if (mdy) return mdy[3] + '-' + pad(parseInt(mdy[1], 10)) + '-' + pad(parseInt(mdy[2], 10));
    var ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(str);
    if (ymd) return ymd[1] + '-' + pad(parseInt(ymd[2], 10)) + '-' + pad(parseInt(ymd[3], 10));
    return '';
  }

  function buildDateInput(record, field) {
    var input = document.createElement('input');
    input.type = 'date';
    input.value = toIsoDateForInput(record[field]);
    input.addEventListener('change', function () {
      record[field] = input.value;
      applyImports();
    });
    markEditedField(input, record, field);
    return input;
  }

  function buildMoneyInput(record, field) {
    var input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.className = 'money-input';
    // width comes from the `td .money-input` CSS rule (fills whatever
    // room the column's own width -- unspecified for money columns, see
    // SALES_COLUMNS et al. -- leaves it), not a fixed pixel value here,
    // so it doesn't clip once a column gets squeezed by its neighbors.
    // null means "not reported" (see adapter-fidelity.js/adapter-schwab.js's
    // blank-cost-basis handling) rather than a real $0 -- shown blank with a
    // placeholder instead of the literal string "null", and typing anything
    // (even leaving it blank and blurring) commits a real number below, so
    // the field only ever reads this way until the user actually fills it in.
    if (record[field] == null) {
      input.value = '';
      input.placeholder = '0 (not reported)';
    } else {
      input.value = record[field];
    }
    input.addEventListener('change', function () {
      record[field] = Csv.parseMoney(input.value);
      applyImports();
    });
    markEditedField(input, record, field, fmtMoney);
    return input;
  }

  // Dividends and Interest tables share this row shape: Date / Symbol
  // (locked) / category (reclassify dropdown) / Amount / Tax Impact (a
  // quick mapping picker inline when the symbol isn't mapped yet, the
  // computed split otherwise) / Source. A removed record (event._removed
  // -- see removeTransactionRecord) renders as a plain grayed-out snapshot
  // of whatever its fields were at the moment it was removed, with Remove/
  // Revert replaced by Remove(disabled)+Undo.
  function buildIncomeEventRow(event) {
    var tr = document.createElement('tr');
    if (event.recordId) tr.setAttribute('data-record-id', event.recordId); // see preserveScrollAcrossRerender
    if (event._removed) {
      tr.className = 'removed-row';
      tr.innerHTML = '<td>' + escapeHtml(event.date || '') + '</td><td>' + escapeHtml(event.symbol || '') + '</td><td>' +
        escapeHtml(INCOME_CATEGORY_LABELS[event.category] || event.category) + '</td><td class="num">' + fmtMoney(event.amount) + '</td>';
      // Tax Impact/Source still carry real content (not blank placeholders)
      // even though the transaction is removed -- a quick-mapping picker
      // wouldn't make sense here (nothing left to map), so Tax Impact is
      // always the plain computed split, same text formatIncomeTaxImpact
      // would show live.
      var removedTipTd = document.createElement('td');
      removedTipTd.textContent = formatIncomeTaxImpact(event, state.symbolMap);
      tr.appendChild(removedTipTd);
      tr.appendChild(buildBrokerageTd(event));
      var removedPointerTd = document.createElement('td');
      removedPointerTd.appendChild(buildSourcePointer(event));
      tr.appendChild(removedPointerTd);
      tr.appendChild(buildTransactionActionCell(event, ['date', 'amount', 'category']));
      return tr;
    }

    var dateTd = document.createElement('td');
    dateTd.appendChild(buildDateInput(event, 'date'));
    tr.appendChild(dateTd);

    var symbolTd = document.createElement('td');
    symbolTd.textContent = event.symbol || '';
    tr.appendChild(symbolTd);

    var categoryTd = document.createElement('td');
    categoryTd.appendChild(buildCategorySelect(event));
    tr.appendChild(categoryTd);

    var amountTd = document.createElement('td');
    amountTd.className = 'num';
    amountTd.appendChild(buildMoneyInput(event, 'amount'));
    tr.appendChild(amountTd);

    var tipTd = document.createElement('td');
    if (event.spilloverExcluded) {
      tr.className = 'spillover-excluded';
      var spilloverSpan = document.createElement('span');
      spilloverSpan.className = 'spillover-note';
      // spilloverNote (see transactions.js's flagPriorYearSpilloverDividends)
      // already carries the "estimated, not confirmed" caveat into the
      // tooltip when applicable -- the badge text itself says so too, so
      // the estimate isn't visible only on hover (the user, 2026-12-08:
      // "ensure that dates/dividends that are estimated/extrapolated are
      // flagged as noted as such in the UI").
      spilloverSpan.textContent = 'Excluded — TY' + event.spilloverExDate.slice(0, 4) + ' spillover' +
        (event.spilloverExDateEstimated ? ' (estimated)' : '');
      spilloverSpan.title = event.spilloverNote;
      tipTd.appendChild(spilloverSpan);
    } else if (needsSymbolMapping(event)) {
      tipTd.appendChild(buildQuickMappingSelect(event.symbol));
    } else {
      tipTd.textContent = formatIncomeTaxImpact(event, state.symbolMap);
    }
    tr.appendChild(tipTd);

    tr.appendChild(buildBrokerageTd(event));

    var pointerTd = document.createElement('td');
    pointerTd.appendChild(buildSourcePointer(event));
    tr.appendChild(pointerTd);

    tr.appendChild(buildTransactionActionCell(event, ['date', 'amount', 'category'], function () {
      removeTransactionRecord('incomeEvents', event);
    }));

    return tr;
  }

  function buildOtherEventRow(event) {
    var tr = document.createElement('tr');
    if (event.recordId) tr.setAttribute('data-record-id', event.recordId); // see preserveScrollAcrossRerender
    if (event._removed) {
      tr.className = 'removed-row';
      tr.innerHTML = '<td>' + escapeHtml(event.date || '') + '</td><td>' + escapeHtml(event.symbol || '') + '</td><td>' +
        escapeHtml(event.action || '') + '</td><td class="num">' + fmtMoney(event.amount) + '</td><td>' +
        escapeHtml(INCOME_CATEGORY_LABELS[event.category] || event.category) + '</td><td>' + escapeHtml(brokerageLabel(event.brokerage)) + '</td>';
      var removedPointerTd = document.createElement('td');
      removedPointerTd.appendChild(buildSourcePointer(event));
      tr.appendChild(removedPointerTd);
      tr.appendChild(buildTransactionActionCell(event, ['date', 'amount', 'action', 'category']));
      return tr;
    }

    var dateTd = document.createElement('td');
    dateTd.appendChild(buildDateInput(event, 'date'));
    tr.appendChild(dateTd);

    var symbolTd = document.createElement('td');
    symbolTd.textContent = event.symbol || '';
    tr.appendChild(symbolTd);

    var actionTd = document.createElement('td');
    var actionInput = document.createElement('input');
    actionInput.type = 'text';
    actionInput.value = event.action || '';
    actionInput.style.width = '160px';
    actionInput.addEventListener('change', function () { event.action = actionInput.value; applyImports(); });
    markEditedField(actionInput, event, 'action');
    actionTd.appendChild(actionInput);
    tr.appendChild(actionTd);

    var amountTd = document.createElement('td');
    amountTd.className = 'num';
    amountTd.appendChild(buildMoneyInput(event, 'amount'));
    tr.appendChild(amountTd);

    var categoryTd = document.createElement('td');
    categoryTd.appendChild(buildCategorySelect(event));
    tr.appendChild(categoryTd);

    tr.appendChild(buildBrokerageTd(event));

    var pointerTd = document.createElement('td');
    pointerTd.appendChild(buildSourcePointer(event));
    tr.appendChild(pointerTd);

    tr.appendChild(buildTransactionActionCell(event, ['date', 'amount', 'action', 'category'], function () {
      removeTransactionRecord('incomeEvents', event);
    }));

    return tr;
  }

  // Null (not an empty string / "Edited" vs "unedited" conflict) when
  // either date was never actually edited from its imported value --
  // deliberately NOT flagged, since the brokerage's own reported term
  // can legitimately disagree with naive date math (e.g. a wash sale's
  // disallowed-loss holding period carrying over to replacement shares)
  // and is trusted over this app's own computeHoldingTerm for an
  // untouched import. Also null once the user has edited Term itself
  // too -- that's an intentional, already-reconciled choice, not a
  // conflict (the user, 2026-12-08, re: pending-cost-basis items having
  // the same conflict surfaced -- extended here to every sale lot since
  // dateAcquired/dateSold are editable here too).
  function saleLotTermConflict(lot) {
    if (!isRecordEdited(lot, ['dateAcquired', 'dateSold'])) return null;
    if (isRecordEdited(lot, ['term'])) return null;
    var computedTerm = Transactions.computeHoldingTerm(lot.dateAcquired, lot.dateSold);
    if (!computedTerm || computedTerm === lot.term) return null;
    return 'Acquired/sold dates were edited to ' + lot.dateAcquired + ' / ' + lot.dateSold + ', which now indicate ' +
      (computedTerm === 'LT' ? 'long-term' : 'short-term') + ', but Term is still set to ' +
      (lot.term === 'LT' ? 'long-term' : 'short-term') + ' -- update one or the other.';
  }

  function buildSaleLotRow(lot) {
    var tr = document.createElement('tr');
    if (lot.recordId) tr.setAttribute('data-record-id', lot.recordId); // see preserveScrollAcrossRerender
    var costBasisMissing = lot.costBasis == null;
    var sharesKnown = lot.shares != null && lot.shares > 0;
    if (lot._removed) {
      var gain = lot.proceeds - lot.costBasis;
      tr.className = 'removed-row';
      tr.innerHTML = '<td>' + escapeHtml(lot.symbol) + '</td><td class="num">' + (sharesKnown ? lot.shares.toLocaleString() : '—') +
        '</td><td class="num">' + (sharesKnown ? fmtMoney(lotSharePrice(lot)) : '—') + '</td><td>' + escapeHtml(lot.dateAcquired || '') + '</td><td>' +
        escapeHtml(lot.dateSold || '') + '</td><td class="num">' + fmtMoney(lot.proceeds) + '</td><td class="num"' +
        (costBasisMissing ? ' title="Cost basis not reported -- assumed $0"' : '') + '>' + fmtMoney(lot.costBasis) +
        '</td><td>' + (lot.term === 'LT' ? 'Long' : 'Short') + '</td><td class="num">' + fmtMoney(gain) + '</td><td>' + escapeHtml(brokerageLabel(lot.brokerage)) + '</td>';
      var removedPointerTd = document.createElement('td');
      removedPointerTd.appendChild(buildSourcePointer(lot));
      tr.appendChild(removedPointerTd);
      tr.appendChild(buildTransactionActionCell(lot, ['dateAcquired', 'dateSold', 'proceeds', 'costBasis', 'term']));
      return tr;
    }
    var symbolTd = document.createElement('td');
    symbolTd.textContent = lot.symbol;
    tr.appendChild(symbolTd);

    var sharesTd = document.createElement('td');
    sharesTd.className = 'num';
    sharesTd.textContent = sharesKnown ? lot.shares.toLocaleString() : '—';
    tr.appendChild(sharesTd);

    var sharePriceTd = document.createElement('td');
    sharePriceTd.className = 'num';
    sharePriceTd.textContent = sharesKnown ? fmtMoney(lotSharePrice(lot)) : '—';
    tr.appendChild(sharePriceTd);

    var acquiredTd = document.createElement('td');
    acquiredTd.appendChild(buildDateInput(lot, 'dateAcquired'));
    tr.appendChild(acquiredTd);

    var soldTd = document.createElement('td');
    soldTd.appendChild(buildDateInput(lot, 'dateSold'));
    tr.appendChild(soldTd);

    var proceedsTd = document.createElement('td');
    proceedsTd.className = 'num';
    proceedsTd.appendChild(buildMoneyInput(lot, 'proceeds'));
    tr.appendChild(proceedsTd);

    var costTd = document.createElement('td');
    costTd.className = 'num';
    var costInput = buildMoneyInput(lot, 'costBasis');
    if (costBasisMissing) {
      costTd.title = 'Cost basis not reported -- assumed $0';
      costInput.classList.add('needs-input-field');
    }
    costTd.appendChild(costInput);
    tr.appendChild(costTd);

    var termTd = document.createElement('td');
    var termSelect = document.createElement('select');
    [['ST', 'Short'], ['LT', 'Long']].forEach(function (pair) {
      var opt = document.createElement('option');
      opt.value = pair[0];
      opt.textContent = pair[1];
      termSelect.appendChild(opt);
    });
    termSelect.value = lot.term === 'LT' ? 'LT' : 'ST';
    termSelect.addEventListener('change', function () { lot.term = termSelect.value; applyImports(); });
    markEditedField(termSelect, lot, 'term', function (v) { return v === 'LT' ? 'Long' : 'Short'; });
    termTd.appendChild(termSelect);
    tr.appendChild(termTd);

    var gainTd = document.createElement('td');
    gainTd.className = 'num';
    gainTd.textContent = fmtMoney(lot.proceeds - lot.costBasis);
    tr.appendChild(gainTd);

    tr.appendChild(buildBrokerageTd(lot));

    var pointerTd = document.createElement('td');
    pointerTd.appendChild(buildSourcePointer(lot));
    tr.appendChild(pointerTd);

    tr.appendChild(buildTransactionActionCell(lot, ['dateAcquired', 'dateSold', 'proceeds', 'costBasis', 'term'], function () {
      // This row renders lots from either state.imports.saleLots or the
      // legacy state.imports.resolvedVanguardLots (see
      // buildTransactionDetailGroups) -- removeTransactionRecord needs the
      // bucket the lot actually lives in, not a hardcoded guess, or it
      // silently no-ops (arr.indexOf(record) === -1) for the other one.
      var bucket = state.imports.resolvedVanguardLots.indexOf(lot) !== -1 ? 'resolvedVanguardLots' : 'saleLots';
      removeTransactionRecord(bucket, lot);
    }));

    var termConflict = saleLotTermConflict(lot);
    if (!termConflict) return tr;

    // Same full-width warning-row treatment as a pending item's lot-
    // quantity mismatch (pendingItemErrors/.pending-lot-error) -- the
    // user, 2026-12-08: "highlight the conflict like we do when
    // quantities sold for a lot doesn't sum up."
    var frag = document.createDocumentFragment();
    frag.appendChild(tr);
    var conflictTr = document.createElement('tr');
    var conflictTd = document.createElement('td');
    conflictTd.colSpan = 12;
    conflictTd.className = 'pending-lot-error';
    conflictTd.textContent = termConflict;
    conflictTr.appendChild(conflictTd);
    frag.appendChild(conflictTr);
    return frag;
  }

  // The Vanguard "no cost basis in the export" case. Already counted in
  // the real totals as a $0-basis, short-term gain by default (see
  // effectiveSaleLots/deriveLotsFromPendingItem) — every field here just
  // narrows that default, live, with no separate "Resolve" step: each
  // input commits to the pending item (and re-renders) the moment it
  // loses focus, the same way the money-input fields elsewhere in this
  // app work, and can always be clicked back into to edit again. An
  // earlier version required clicking a per-row "Resolve" button, which
  // had a bug — resolving one row discarded whatever had been typed but
  // not yet clicked "Resolve" for in every other row, since those values
  // lived only in the DOM, not in state, until clicked. Committing on
  // blur instead of on a separate click fixes that (the user, 2026-12-03).
  //  - "Date acquired" / Cost basis / Term on the item itself apply to
  //    whatever part of the sale isn't covered by a lot below.
  //  - "+ Add Lot" splits the sale into dated pieces (own shares, date
  //    acquired, cost basis each), for a sale that was actually several
  //    purchases; the item-level fields still cover whatever's left over.
  function buildPendingCostBasisRow(pending) {
    var item = pending.item;
    if (!item.childLots) item.childLots = [];
    var frag = document.createDocumentFragment();

    if (item._removed) {
      var removedSharesKnown = item.shares != null && item.shares > 0;
      var removedTr = document.createElement('tr');
      removedTr.className = 'removed-row';
      if (item.recordId) removedTr.setAttribute('data-record-id', item.recordId); // see preserveScrollAcrossRerender
      removedTr.innerHTML = '<td>' + escapeHtml(item.symbol || '') + '</td><td class="num">' + (removedSharesKnown ? item.shares.toLocaleString() : '—') +
        '</td><td class="num">' + (removedSharesKnown ? fmtMoney(lotSharePrice(item)) : '—') + '</td><td>' + escapeHtml(item.dateAcquired || '') + '</td><td>' +
        escapeHtml(item.dateSold || '') + '</td><td class="num">' + fmtMoney(item.proceeds) + '</td><td class="num">' +
        (item.costBasis == null ? '—' : fmtMoney(item.costBasis)) + '</td><td>' + (item.term === 'LT' ? 'Long' : 'Short') + '</td><td></td><td>' + escapeHtml(brokerageLabel(item.brokerage)) + '</td>';
      // No Revert here -- this row type's only tracked fields (dateAcquired/costBasis/term/childLots)
      // can't be meaningfully diffed against _original (childLots especially), so fields is empty and
      // isRecordEdited() always reports "not edited," same as skipping Revert outright.
      var removedPointerTd = document.createElement('td');
      removedPointerTd.appendChild(buildSourcePointer(item));
      removedTr.appendChild(removedPointerTd);
      removedTr.appendChild(buildTransactionActionCell(item, [], function () {
        removeTransactionRecord('pendingVanguardCostBasis', item);
      }));
      frag.appendChild(removedTr);
      return frag;
    }

    var tr = document.createElement('tr');
    if (item.recordId) tr.setAttribute('data-record-id', item.recordId); // see preserveScrollAcrossRerender

    // Shared by the Acquired/Cost Basis/Term cells below and the
    // uncovered-shares note further down, so all four read one
    // consistent picture of how much of this sale the child lots
    // actually cover.
    var activeChildLots = item.childLots.filter(function (c) { return c.shares > 0; });
    var allocatedShares = 0;
    activeChildLots.forEach(function (c) { allocatedShares += c.shares; });
    var remainingShares = roundShares(Math.max(0, (item.shares || 0) - allocatedShares));
    var fullyCoveredByLots = activeChildLots.length > 0 && remainingShares === 0;

    // Once every active lot below has its own cost basis AND they fully
    // cover the sale (no remainder left for item.costBasis to apply to
    // -- see deriveLotsFromPendingItem, which only ever uses item.costBasis
    // for an uncovered remainder), the top-level field is otherwise just
    // sitting there unused. Auto-fill it with the lots' own total the
    // first time that becomes true, and flag it (rather than silently
    // overwrite) if the user had already typed something different there
    // -- the user, 2026-12-09: "the summed up cost populates the top-
    // level cost basis value unless a value already exists... flag that
    // value if it isn't equal to the sum."
    var childLotCostSum = null;
    if (fullyCoveredByLots && activeChildLots.every(function (c) { return c.costBasis != null; })) {
      childLotCostSum = 0;
      activeChildLots.forEach(function (c) { childLotCostSum += c.costBasis; });
      childLotCostSum = round2(childLotCostSum);
    }
    var costBasisMismatch = false;
    if (childLotCostSum != null) {
      if (item.costBasis == null) {
        item.costBasis = childLotCostSum;
      } else if (Math.abs(item.costBasis - childLotCostSum) > 0.005) {
        costBasisMismatch = true;
      }
    }

    // Any shares not covered by a child lot below count at this $0 default
    // until item.costBasis is filled in -- same assumed-$0 treatment as a
    // Fidelity/Schwab sale missing its reported cost basis (see
    // buildSaleLotRow), not a Vanguard-only thing despite this function's
    // name (only Vanguard needs the child-lot-splitting UI; every
    // brokerage's missing-cost-basis sales share the same $0 assumption
    // once they reach effectiveSaleLots/the chart). Flagged by highlighting
    // just the Cost Basis field below, not the whole row -- same reasoning
    // as buildSaleLotRow's own costTd highlight. A mismatch against the
    // lots' own total (above) gets the same highlight treatment, since
    // either way the field needs the user's attention.
    var costBasisMissing = item.costBasis == null && !fullyCoveredByLots;

    var symbolTd = document.createElement('td');
    symbolTd.textContent = item.symbol;
    tr.appendChild(symbolTd);

    var itemSharesKnown = item.shares != null && item.shares > 0;
    var sharesTd = document.createElement('td');
    sharesTd.className = 'num';
    sharesTd.textContent = itemSharesKnown ? item.shares.toLocaleString() : '—';
    tr.appendChild(sharesTd);

    var sharePriceTd = document.createElement('td');
    sharePriceTd.className = 'num';
    sharePriceTd.textContent = itemSharesKnown ? fmtMoney(lotSharePrice(item)) : '—';
    tr.appendChild(sharePriceTd);

    var acquiredTd = document.createElement('td');
    // More than one lot means more than one acquisition date already --
    // this field can't show a single one, so it's replaced with a plain
    // "various" note instead of an editable date (the user, 2026-12-09).
    // The date input (which, same as Cost Basis/Term, really only ever
    // applied to an uncovered remainder) only still makes sense with
    // zero or one lot entered.
    if (activeChildLots.length > 1) {
      var variousNote = document.createElement('span');
      variousNote.className = 'muted';
      variousNote.textContent = 'various';
      variousNote.title = 'This sale is split across lots acquired on different dates -- see the lot detail below.';
      acquiredTd.appendChild(variousNote);
    } else {
      var acquiredInput = document.createElement('input');
      acquiredInput.type = 'date';
      acquiredInput.value = item.dateAcquired || '';
      acquiredInput.title = 'Acquisition date for any shares not covered by a lot below.';
      if (!item.dateAcquired && !fullyCoveredByLots) acquiredInput.classList.add('needs-input-field');
      acquiredInput.addEventListener('change', function () {
        item.dateAcquired = acquiredInput.value;
        applyImports();
      });
      acquiredTd.appendChild(acquiredInput);
    }
    tr.appendChild(acquiredTd);

    // Sale date and proceeds are facts Vanguard did report (unlike
    // dateAcquired/costBasis below, which this row exists to fill in) --
    // genuinely editable here too, same as every other transaction row
    // (the user, 2026-12-07: "I don't understand why the Sale Date and
    // Proceeds values aren't editable for these rows. It should be no
    // different than other transaction rows").
    var soldTd = document.createElement('td');
    var soldInput = document.createElement('input');
    soldInput.type = 'date';
    soldInput.value = item.dateSold || '';
    soldInput.addEventListener('change', function () {
      item.dateSold = soldInput.value;
      applyImports();
    });
    soldTd.appendChild(soldInput);
    tr.appendChild(soldTd);

    var proceedsTd = document.createElement('td');
    proceedsTd.className = 'num';
    var proceedsInput = document.createElement('input');
    proceedsInput.type = 'text';
    proceedsInput.inputMode = 'decimal';
    proceedsInput.className = 'money-input';
    proceedsInput.value = item.proceeds;
    proceedsInput.addEventListener('change', function () {
      item.proceeds = Csv.parseMoney(proceedsInput.value);
      applyImports();
    });
    proceedsTd.appendChild(proceedsInput);
    tr.appendChild(proceedsTd);

    var costTd = document.createElement('td');
    costTd.className = 'num';
    var costInput = document.createElement('input');
    costInput.type = 'text';
    costInput.inputMode = 'decimal';
    costInput.className = 'money-input';
    costInput.placeholder = '0 (not reported)';
    if (costBasisMismatch) {
      costInput.classList.add('needs-input-field');
      costInput.title = 'This doesn\'t match the lots\' own total cost basis below (' + fmtMoney(childLotCostSum) + ') -- double-check which one is right.';
    } else {
      costInput.title = fullyCoveredByLots
        ? 'Filled in from the lots\' own total cost basis below -- unused unless you remove or shrink a lot and leave shares uncovered again.'
        : 'Cost basis for any shares not covered by a lot below. Counted as $0 until filled in.';
      if (costBasisMissing) costInput.classList.add('needs-input-field');
    }
    if (item.costBasis != null) costInput.value = item.costBasis;
    costInput.addEventListener('change', function () {
      item.costBasis = costInput.value.trim() === '' ? null : Csv.parseMoney(costInput.value);
      applyImports();
    });
    costTd.appendChild(costInput);
    tr.appendChild(costTd);

    var termTd = document.createElement('td');
    var termSelect = document.createElement('select');

    // "Mixed" is a derived summary of the lots actually in effect (the
    // override below plus every child lot -- see pendingItemTerms), never
    // something the user picks to force a mix into existence, so it only
    // ever appears as a third, disabled option standing in for Short/
    // Long -- previously a separate note floating next to the dropdown,
    // which still showed a plain "Short"/"Long" underneath it as if that
    // were the real answer (the user, 2026-12-09: "'Mixed' shows up as
    // text under the Long/Short dropdown when it's supposed to be a
    // value in the dropdown"). Only meaningful once there's at least one
    // child lot to actually disagree WITH (pendingItemTerms itself always
    // needs deriveLotsFromPendingItem's full derivation, not worth
    // running when there's nothing to mix).
    var isMixed = activeChildLots.length > 0 && pendingItemTerms(item).length > 1;

    if (isMixed) {
      var mixedOpt = document.createElement('option');
      mixedOpt.value = 'Mixed';
      mixedOpt.textContent = 'Mixed';
      termSelect.appendChild(mixedOpt);
    }
    [['ST', 'Short'], ['LT', 'Long']].forEach(function (pair) {
      var opt = document.createElement('option');
      opt.value = pair[0];
      opt.textContent = pair[1];
      termSelect.appendChild(opt);
    });
    if (isMixed) {
      termSelect.value = 'Mixed';
      termSelect.disabled = true;
      termSelect.title = 'This sale\'s lots span both short-term and long-term holding periods -- see the lot detail below. Resolve the mix there (or by covering the remaining shares, if any) before overriding a single term here.';
    } else if (fullyCoveredByLots) {
      // No remainder left for this override to apply to -- show the one
      // real term every lot below actually agrees on (not item.term ||
      // computeHoldingTerm(item.dateAcquired, item.dateSold), which only
      // ever describes an uncovered remainder and, with none left, falls
      // through to a bare 'ST' default for lack of any date to compute
      // from -- wrongly displayed as "Short" even when every lot below
      // is plainly long-term, the user, 2026-12-09: "all of the
      // acquisition dates were older than 1 yr before sale, yet the
      // 'Mixed' text showed up" -- same root cause, a step short of
      // Mixed: a single, correct term misreported as the wrong one).
      termSelect.value = pendingItemTerms(item)[0];
      termSelect.disabled = true;
      termSelect.title = 'Every lot below is ' + (termSelect.value === 'LT' ? 'long' : 'short') + '-term -- not editable here since there\'s no remainder left for an override to apply to.';
    } else {
      // Previously hardcoded to item.term || 'ST', which still showed 'ST'
      // even once a real dateAcquired/dateSold pair plainly implied 'LT' --
      // the select never looked like it "updated" as a result (the user,
      // 2026-12-08). Falls back to the computed term first, same priority
      // deriveLotsFromPendingItem itself uses for this exact (uncovered-
      // shares) lot, so the select always previews the term actually in
      // effect until the user deliberately overrides it.
      termSelect.value = item.term || Transactions.computeHoldingTerm(item.dateAcquired, item.dateSold) || 'ST';
      termSelect.title = 'Term for any shares not covered by a lot below.';
    }
    termSelect.addEventListener('change', function () {
      item.term = termSelect.value;
      applyImports();
    });
    termTd.appendChild(termSelect);
    tr.appendChild(termTd);

    // No Gain/(Loss) figure to show until this item is resolved -- blank,
    // not "+ Add Lot" (used to live here: a table column it had to compete
    // for width with Proceeds/Cost Basis in, even though splitting into
    // lots is entirely optional -- the user, 2026-12-08. Moved to its own
    // full-width row below instead, same row type the lots themselves use).
    var gainTd = document.createElement('td');
    gainTd.className = 'num';
    tr.appendChild(gainTd);

    tr.appendChild(buildBrokerageTd(item));

    var pointerTd = document.createElement('td');
    pointerTd.appendChild(buildSourcePointer(item));
    tr.appendChild(pointerTd);

    tr.appendChild(buildTransactionActionCell(item, [], function () {
      removeTransactionRecord('pendingVanguardCostBasis', item);
    }));

    frag.appendChild(tr);

    item.childLots.forEach(function (childLot, childIndex) {
      var childTr = document.createElement('tr');
      childTr.className = 'pending-lot-detail';
      var childTd = document.createElement('td');
      childTd.colSpan = 12;
      var wrap = document.createElement('div');
      wrap.className = 'inline-fields';

      var label = document.createElement('span');
      label.className = 'muted';
      label.textContent = '↳ Lot ' + (childIndex + 1) + ':';
      wrap.appendChild(label);

      var sharesInput = document.createElement('input');
      sharesInput.type = 'number';
      sharesInput.placeholder = 'Shares';
      sharesInput.style.width = '5rem';
      if (childLot.shares != null) sharesInput.value = childLot.shares;
      sharesInput.addEventListener('change', function () {
        var v = parseFloat(sharesInput.value);
        childLot.shares = isNaN(v) ? null : v;
        applyImports();
      });
      wrap.appendChild(sharesInput);

      var sharesLabel = document.createElement('span');
      sharesLabel.className = 'muted';
      sharesLabel.textContent = 'shares, acquired';
      wrap.appendChild(sharesLabel);

      var dateInput = document.createElement('input');
      dateInput.type = 'date';
      dateInput.value = childLot.dateAcquired || '';
      dateInput.addEventListener('change', function () {
        childLot.dateAcquired = dateInput.value;
        applyImports();
      });
      wrap.appendChild(dateInput);

      var costLabel = document.createElement('span');
      costLabel.className = 'muted';
      costLabel.textContent = 'cost basis';
      wrap.appendChild(costLabel);

      var lotCostInput = document.createElement('input');
      lotCostInput.type = 'text';
      lotCostInput.inputMode = 'decimal';
      lotCostInput.className = 'money-input';
      lotCostInput.placeholder = '0';
      // Wide enough for a formatted "$1,234,567.89" without clipping --
      // narrower than that (type="number" previously, whose up/down
      // spinner crowds a narrow field even more) was cutting into the
      // value itself (the user, 2026-12-09: "be mindful of controls
      // covering up the amount value").
      lotCostInput.style.width = '9rem';
      if (childLot.costBasis != null) lotCostInput.value = childLot.costBasis;
      lotCostInput.addEventListener('change', function () {
        childLot.costBasis = lotCostInput.value.trim() === '' ? null : Csv.parseMoney(lotCostInput.value);
        applyImports();
      });
      wrap.appendChild(lotCostInput);

      var removeBtn = document.createElement('button');
      removeBtn.className = 'small';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', function () {
        item.childLots.splice(childIndex, 1);
        applyImports();
      });
      wrap.appendChild(removeBtn);

      childTd.appendChild(wrap);
      childTr.appendChild(childTd);
      frag.appendChild(childTr);
    });

    if (item.childLots.length > 0 && remainingShares > 0) {
      var remTr = document.createElement('tr');
      var remTd = document.createElement('td');
      remTd.colSpan = 12;
      remTd.className = 'muted';
      remTd.textContent = remainingShares + ' of ' + item.shares + ' shares not yet covered by a lot above — use the cost basis/term/date acquired fields above for them.';
      remTr.appendChild(remTd);
      frag.appendChild(remTr);
    }

    // Entirely optional -- most pending items are resolved with just the
    // cost basis/date acquired fields on the main row above, never
    // touching this. A full-width row of its own (not a table column
    // shared with Proceeds/Cost Basis/Gain) so reaching for it never
    // squeezes those out of view (the user, 2026-12-08).
    var addLotTr = document.createElement('tr');
    addLotTr.className = 'pending-lot-detail';
    var addLotTd = document.createElement('td');
    addLotTd.colSpan = 12;
    var addLotWrap = document.createElement('div');
    addLotWrap.className = 'inline-fields';
    var addLotLabel = document.createElement('span');
    addLotLabel.className = 'muted';
    addLotLabel.textContent = 'Optional: split this sale into individually dated/priced lots instead —';
    addLotWrap.appendChild(addLotLabel);
    var addLotBtn = document.createElement('button');
    addLotBtn.className = 'small';
    addLotBtn.textContent = '+ Add Lot';
    addLotBtn.addEventListener('click', function () {
      item.childLots.push({ shares: null, dateAcquired: '', costBasis: null });
      applyImports();
    });
    addLotWrap.appendChild(addLotBtn);
    addLotTd.appendChild(addLotWrap);
    addLotTr.appendChild(addLotTd);
    frag.appendChild(addLotTr);

    var errors = pendingItemErrors(item);
    if (errors.length > 0) {
      var errTr = document.createElement('tr');
      var errTd = document.createElement('td');
      errTd.colSpan = 12;
      errTd.className = 'pending-lot-error';
      errTd.textContent = errors.join(' ');
      errTr.appendChild(errTd);
      frag.appendChild(errTr);
    }

    return frag;
  }

  // An unresolved Treasury redemption means this file's buy/transfer-in
  // history doesn't cover the full quantity redeemed — per the
  // "match-and-flag" rule (transactions.js), interest for the unmatched
  // portion is never guessed at. Resolving here means typing in the cost
  // basis for just the unmatched quantity; that's pushed as an ordinary
  // treasuryBuy record (tagged 'manual-treasury-cost-basis'), which
  // matchTreasuryRedemptions then matches on the next recompute exactly
  // like a real buy record — no separate "manual override" code path to
  // keep in sync with the real matching logic.
  function buildTreasuryRedemptionRow(entry) {
    var r = entry.redemption;
    var tr = document.createElement('tr');
    // Stays the same across the unresolved -> resolved transition (the
    // redemption record itself is never replaced, just re-rendered) --
    // see preserveScrollAcrossRerender, which uses this to re-locate the
    // row after the Resolve button's applyImports() rebuilds everything.
    if (r.recordId) tr.setAttribute('data-record-id', r.recordId);

    if (r._removed) {
      tr.className = 'removed-row';
      tr.innerHTML = '<td>' + escapeHtml(r.cusip) + '</td><td>' + escapeHtml(r.date) + '</td><td class="num">' + fmtMoney(r.faceValue) +
        '</td><td class="num" colspan="2">' + (entry.interest !== null ? fmtMoney(entry.interest) : '—') + '</td><td>' + escapeHtml(brokerageLabel(r.brokerage)) + '</td>';
      var removedPointerTd = document.createElement('td');
      removedPointerTd.appendChild(buildSourcePointer(r));
      tr.appendChild(removedPointerTd);
      tr.appendChild(buildTransactionActionCell(r, ['date', 'faceValue']));
      return tr;
    }

    var cusipTd = document.createElement('td');
    cusipTd.textContent = r.cusip;
    tr.appendChild(cusipTd);

    var dateTd = document.createElement('td');
    dateTd.appendChild(buildDateInput(r, 'date'));
    tr.appendChild(dateTd);

    var faceValueTd = document.createElement('td');
    faceValueTd.className = 'num';
    faceValueTd.appendChild(buildMoneyInput(r, 'faceValue'));
    tr.appendChild(faceValueTd);

    var interestTd = document.createElement('td');
    interestTd.className = 'num';
    if (entry.interest !== null) {
      interestTd.setAttribute('colspan', '2');
      interestTd.textContent = fmtMoney(entry.interest);
      tr.appendChild(interestTd);
      tr.appendChild(buildBrokerageTd(r));
      var resolvedPointerTd = document.createElement('td');
      resolvedPointerTd.appendChild(buildSourcePointer(r));
      tr.appendChild(resolvedPointerTd);
      tr.appendChild(buildTransactionActionCell(r, ['date', 'faceValue'], function () {
        removeTransactionRecord('treasuryRedemptions', r);
      }));
      return tr;
    }

    interestTd.textContent = 'Unmatched: ' + entry.unmatchedQuantity.toLocaleString() + ' face value';
    tr.appendChild(interestTd);

    var resolveTd = document.createElement('td');
    var costInput = document.createElement('input');
    costInput.type = 'number';
    costInput.placeholder = 'Cost basis $';
    costInput.style.width = '100px';
    resolveTd.appendChild(costInput);

    var resolveBtn = document.createElement('button');
    resolveBtn.className = 'small';
    resolveBtn.textContent = 'Resolve';
    resolveBtn.style.marginLeft = '0.4rem';
    resolveBtn.addEventListener('click', function () {
      var costBasis = parseFloat(costInput.value);
      if (isNaN(costBasis)) { alert('Enter the cost basis for the unmatched quantity first.'); return; }
      state.imports.treasuryBuys.push({
        brokerage: r.brokerage,
        cusip: r.cusip,
        date: r.date,
        quantity: entry.unmatchedQuantity,
        costBasis: costBasis,
        source: 'manual-treasury-cost-basis',
        sourceFile: r.sourceFile,
        sourceFileKey: r.sourceFileKey
      });
      applyImports();
    });
    resolveTd.appendChild(resolveBtn);
    tr.appendChild(resolveTd);

    tr.appendChild(buildBrokerageTd(r));

    var unresolvedPointerTd = document.createElement('td');
    unresolvedPointerTd.appendChild(buildSourcePointer(r));
    tr.appendChild(unresolvedPointerTd);

    tr.appendChild(buildTransactionActionCell(r, ['date', 'faceValue'], function () {
      removeTransactionRecord('treasuryRedemptions', r);
    }));

    return tr;
  }

  // A column's dropdown shows a checkbox per distinct value only when
  // there aren't too many to usefully scan/click through -- beyond this,
  // it falls back to the free-text substring box instead (the user,
  // 2026-12-07: "the list should only appear if the cardinality of the
  // column does not exceed a reasonable number, let's go with 30"; raised
  // to 50 later the same day).
  var COLUMN_MENU_VALUE_LIST_MAX = 50;

  // Generic sortable + filterable table for the Transaction Detail
  // section, Excel/Sheets-style: clicking a column header opens a
  // dropdown (see openColumnMenu) with sort-ascending/descending options
  // and, below those, either a checkbox list of every distinct value in
  // that column (toggling one hides/shows its rows) or -- once there are
  // too many distinct values for a checkbox list to be usable, or for a
  // numeric (dollar-amount) column where matching against a formatted
  // amount isn't very useful (the user, 2026-12-05) -- the same free-text
  // substring box this table had before, just moved inside the dropdown
  // instead of living in a permanent row under the header. A column
  // whose own definition sets `sortable: false` (just Tax Impact today)
  // gets a plain, non-interactive header instead -- no dropdown, no sort,
  // no filter. `entries` arrives already in this table's default order
  // (chronological/import order); that's what shows until a column's
  // actually sorted/filtered. `rowBuilder` is the same per-entry row
  // builder every table here already had -- this only ever decides what
  // order to call it in, never how it builds a row (still a <tr>, or a
  // multi-row fragment -- see buildPendingCostBasisRow). One blank,
  // unsortable/unfilterable trailing column is always added for the
  // row's own Remove/Revert/Undo actions, same as every table had before.
  function buildSortFilterTable(tableId, columns, entries, rowBuilder) {
    var ui = transactionTableUiState[tableId] || (transactionTableUiState[tableId] = { sortCol: -1, sortDir: 1, filters: {} });
    closeOpenColumnMenu(); // a full rebuild of this (or any) table would otherwise leave a stale, orphaned dropdown panel in document.body

    var table = document.createElement('table');
    var thead = document.createElement('thead');
    var headerRow = document.createElement('tr');
    var arrows = [];

    columns.forEach(function (col, i) {
      var th = document.createElement('th');
      if (col.width) th.style.width = col.width;
      if (col.numeric) th.className = 'num';
      if (col.colspan) th.colSpan = col.colspan;
      th.appendChild(document.createTextNode(col.label));

      if (col.sortable === false) {
        headerRow.appendChild(th);
        return;
      }

      th.className = (th.className ? th.className + ' ' : '') + 'sortable-col';
      th.title = 'Click to sort or filter by ' + col.label;
      var arrow = document.createElement('span');
      arrow.className = 'sort-arrow';
      th.appendChild(arrow);
      arrows.push(arrow);
      th.addEventListener('click', function (e) {
        e.stopPropagation();
        if (openColumnMenu && openColumnMenu.th === th) { closeOpenColumnMenu(); return; }
        openColumnMenuFor(i, col, th);
      });
      headerRow.appendChild(th);
    });
    var actionsTh = document.createElement('th'); // blank -- row actions column, never sortable/filterable
    actionsTh.style.width = '90px'; // fits Remove, or Revert/Remove (or Remove/Restore) stacked on two lines
    headerRow.appendChild(actionsTh);

    thead.appendChild(headerRow);
    table.appendChild(thead);
    var tbody = document.createElement('tbody');
    table.appendChild(tbody);

    function updateArrows() {
      arrows.forEach(function (arrow, i) {
        arrow.textContent = ui.sortCol === i ? (ui.sortDir === 1 ? ' ▲' : ' ▼') : ' ▾';
      });
    }

    function renderBody() {
      var filterIdxs = Object.keys(ui.filters);
      var filtered = entries.filter(function (entry) {
        return filterIdxs.every(function (key) {
          var f = ui.filters[key];
          var v = columns[key].getValue(entry);
          var text = (v === null || v === undefined) ? '' : String(v);
          return f.mode === 'values' ? !!f.included[text] : text.toLowerCase().indexOf(f.text.toLowerCase()) !== -1;
        });
      });
      if (ui.sortCol !== -1) {
        var col = columns[ui.sortCol];
        filtered = filtered.slice().sort(function (a, b) {
          var va = col.getValue(a);
          var vb = col.getValue(b);
          if (va == null && vb == null) return 0;
          if (va == null) return 1;
          if (vb == null) return -1;
          if (va < vb) return -1 * ui.sortDir;
          if (va > vb) return 1 * ui.sortDir;
          return 0;
        });
      }
      tbody.innerHTML = '';
      filtered.forEach(function (entry) { tbody.appendChild(rowBuilder(entry)); });
      updateArrows();
    }

    // Builds and opens the dropdown for column `i`, anchored under
    // header cell `th`. Closed and rebuilt from scratch every time it's
    // (re)opened -- cheap (it's a handful of DOM nodes), and means the
    // checkbox list's "selected rows float to the top" ordering (below)
    // is always computed from the filter state as of THIS open, not
    // whatever it was the last time this exact column was opened.
    function openColumnMenuFor(i, col, th) {
      closeOpenColumnMenu();

      var panel = document.createElement('div');
      panel.className = 'col-menu-dropdown';

      function addSortOption(label, dir) {
        var row = document.createElement('div');
        row.className = 'col-menu-sort-option';
        row.textContent = (dir === 1 ? '▲ ' : '▼ ') + label;
        row.addEventListener('click', function () {
          ui.sortCol = i;
          ui.sortDir = dir;
          renderBody();
          closeOpenColumnMenu();
        });
        panel.appendChild(row);
      }
      addSortOption('Sort ascending', 1);
      addSortOption('Sort descending', -1);

      if (!col.numeric) {
        var divider = document.createElement('div');
        divider.className = 'col-menu-divider';
        panel.appendChild(divider);

        // Always computed from the table's full entry list, not the
        // currently-filtered view -- same principle as the dividend/
        // capital-gains chart filters' own candidate lists elsewhere in
        // this file: checking a box here should never make OTHER boxes
        // disappear out from under the user.
        var distinctValues = {};
        entries.forEach(function (entry) {
          var v = col.getValue(entry);
          distinctValues[(v === null || v === undefined) ? '' : String(v)] = true;
        });
        distinctValues = Object.keys(distinctValues).sort();

        var existingFilter = ui.filters[i];
        if (existingFilter && existingFilter.mode === 'values' && distinctValues.length <= COLUMN_MENU_VALUE_LIST_MAX) {
          buildValueListFilter(panel, i, distinctValues, existingFilter.included);
        } else if (distinctValues.length <= COLUMN_MENU_VALUE_LIST_MAX) {
          buildValueListFilter(panel, i, distinctValues, null);
        } else {
          buildTextFilter(panel, i, existingFilter && existingFilter.mode === 'text' ? existingFilter.text : '');
        }
      }

      document.body.appendChild(panel);
      var rect = th.getBoundingClientRect();
      var panelWidth = panel.offsetWidth || 220;
      panel.style.top = (rect.bottom + 4) + 'px';
      panel.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - panelWidth - 4)) + 'px';

      openColumnMenu = { panel: panel, th: th };
    }

    // Free-text substring filter (distinct values > COLUMN_MENU_VALUE_LIST_MAX,
    // or a numeric column never gets this far at all). Same live, as-you-
    // type matching this table always had, just inside the dropdown now.
    function buildTextFilter(panel, i, currentText) {
      var wrap = document.createElement('div');
      wrap.className = 'col-menu-filter-text';
      var input = document.createElement('input');
      input.type = 'text';
      input.placeholder = 'Filter…';
      input.value = currentText;
      input.addEventListener('input', function () {
        if (input.value) ui.filters[i] = { mode: 'text', text: input.value }; else delete ui.filters[i];
        renderBody();
      });
      wrap.appendChild(input);
      panel.appendChild(wrap);
      setTimeout(function () { input.focus(); }, 0);
    }

    // Checkbox list of every distinct value, an Excel/Sheets-style
    // "(Select All)" row included. `includedAtOpen` is the column's
    // currently-included set when the dropdown opened (null means "no
    // filter active -- everything's included"); when a filter IS active,
    // the still-included values are listed first so narrowing further
    // doesn't mean hunting for them under a pile of already-excluded
    // ones (the user, 2026-12-07: "the selected values rise to the top of
    // the list ... so that it's easy to deselect"). This order is fixed
    // once the dropdown opens -- ticking a box doesn't reshuffle the list
    // out from under the user's cursor.
    function buildValueListFilter(panel, i, distinctValues, includedAtOpen) {
      var ordered = includedAtOpen
        ? distinctValues.slice().sort(function (a, b) {
            var ai = includedAtOpen[a] ? 0 : 1, bi = includedAtOpen[b] ? 0 : 1;
            return ai - bi;
          })
        : distinctValues;

      var list = document.createElement('div');
      list.className = 'col-menu-value-list';

      var itemCheckboxes = []; // [{value, input}]

      function applyFromCheckboxes() {
        var checkedValues = itemCheckboxes.filter(function (c) { return c.input.checked; }).map(function (c) { return c.value; });
        if (checkedValues.length === distinctValues.length) {
          delete ui.filters[i];
        } else {
          var included = {};
          checkedValues.forEach(function (v) { included[v] = true; });
          ui.filters[i] = { mode: 'values', included: included };
        }
        renderBody();
        syncSelectAll();
      }

      function syncSelectAll() {
        var checkedCount = itemCheckboxes.filter(function (c) { return c.input.checked; }).length;
        selectAllInput.checked = checkedCount === itemCheckboxes.length;
        selectAllInput.indeterminate = checkedCount > 0 && checkedCount < itemCheckboxes.length;
      }

      var selectAllRow = document.createElement('div');
      selectAllRow.className = 'col-menu-value-item col-menu-select-all';
      var selectAllInput = document.createElement('input');
      selectAllInput.type = 'checkbox';
      var selectAllId = 'col-menu-select-all-' + tableId + '-' + i;
      selectAllInput.id = selectAllId;
      var selectAllLabel = document.createElement('label');
      selectAllLabel.htmlFor = selectAllId;
      selectAllLabel.textContent = '(Select All)';
      selectAllInput.addEventListener('change', function () {
        itemCheckboxes.forEach(function (c) { c.input.checked = selectAllInput.checked; });
        applyFromCheckboxes();
      });
      selectAllRow.appendChild(selectAllInput);
      selectAllRow.appendChild(selectAllLabel);
      list.appendChild(selectAllRow);

      ordered.forEach(function (value, idx) {
        var row = document.createElement('div');
        row.className = 'col-menu-value-item';
        var input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = includedAtOpen ? !!includedAtOpen[value] : true;
        var id = 'col-menu-value-' + tableId + '-' + i + '-' + idx;
        input.id = id;
        var label = document.createElement('label');
        label.htmlFor = id;
        label.textContent = value === '' ? '(blank)' : value;
        input.addEventListener('change', applyFromCheckboxes);
        row.appendChild(input);
        row.appendChild(label);
        list.appendChild(row);
        itemCheckboxes.push({ value: value, input: input });
      });

      syncSelectAll();
      panel.appendChild(list);
    }

    renderBody();
    return table;
  }

  function appendSortFilterTableIfNonEmpty(details, tableId, columns, entries, rowBuilder) {
    if (entries.length === 0) return;
    details.appendChild(buildSortFilterTable(tableId, columns, entries, rowBuilder));
  }

  // Drops every record tagged with this file (across every imports list,
  // including anything manually resolved from one of its pending items —
  // those carry the same sourceFileKey, see buildPendingCostBasisRow /
  // buildTreasuryRedemptionRow) and forgets it was ever imported, so
  // dropping the same file back in afterward is a normal new import, not
  // a duplicate-skip. No confirm and no re-render here -- removeImportedFile
  // and removeAllImportedFiles each wrap this with their own single confirm,
  // then render once after every file they're removing is done.
  function removeImportedFileRecords(fileKey) {
    var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === fileKey; })[0];

    // partition (not just keep) so there's something to hand back to
    // Undo -- what was removed, not just what's left.
    function partition(records) {
      records = records || [];
      return {
        removed: records.filter(function (r) { return recordFileKey(r) === fileKey; }),
        kept: records.filter(function (r) { return recordFileKey(r) !== fileKey; })
      };
    }
    var saleLots = partition(state.imports.saleLots);
    var incomeEvents = partition(state.imports.incomeEvents);
    var treasuryBuys = partition(state.imports.treasuryBuys);
    var treasuryRedemptions = partition(state.imports.treasuryRedemptions);
    var pendingVanguardCostBasis = partition(state.imports.pendingVanguardCostBasis);
    var resolvedVanguardLots = partition(state.imports.resolvedVanguardLots);
    var taxSummaryCrossChecks = partition(state.imports.taxSummaryCrossChecks);

    state.imports.saleLots = saleLots.kept;
    state.imports.incomeEvents = incomeEvents.kept;
    state.imports.treasuryBuys = treasuryBuys.kept;
    state.imports.treasuryRedemptions = treasuryRedemptions.kept;
    state.imports.pendingVanguardCostBasis = pendingVanguardCostBasis.kept;
    state.imports.resolvedVanguardLots = resolvedVanguardLots.kept;
    state.imports.taxSummaryCrossChecks = taxSummaryCrossChecks.kept;
    state.imports.importedFiles = state.imports.importedFiles.filter(function (f) { return f.key !== fileKey; });

    removedImportedFiles.push({
      id: nextUndoId++,
      fileMeta: fileMeta,
      label: fileMeta ? fileMeta.filename : 'this file',
      saleLots: saleLots.removed,
      incomeEvents: incomeEvents.removed,
      treasuryBuys: treasuryBuys.removed,
      treasuryRedemptions: treasuryRedemptions.removed,
      pendingVanguardCostBasis: pendingVanguardCostBasis.removed,
      resolvedVanguardLots: resolvedVanguardLots.removed,
      taxSummaryCrossChecks: taxSummaryCrossChecks.removed
    });
  }

  // Clears the "X: detected as Y" lines from the last drop batch (see
  // processImportBatch) -- those describe files that were just dropped
  // in, so once any of them (or everything) is removed, leaving the old
  // lines up would claim a file is still imported when its data, and the
  // file's own row below, are both already gone.
  function clearImportLog() {
    $('import-log').innerHTML = '';
  }

  function removeImportedFile(fileKey) {
    var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === fileKey; })[0];
    var label = fileMeta ? fileMeta.filename : 'this file';
    if (!confirm('Remove "' + label + '" and every transaction it produced from the app? Manually typed field values are not affected. You can re-import the file afterward if needed.')) return;
    removeImportedFileRecords(fileKey);
    clearImportLog();
    applyImports();
  }

  function removeAllImportedFiles() {
    var keys = state.imports.importedFiles.map(function (f) { return f.key; });
    if (keys.length === 0) return;
    if (!confirm('Remove all ' + keys.length + ' imported file(s) and every transaction they produced from the app? Manually typed field values are not affected. You can re-import any of them afterward if needed.')) return;
    keys.forEach(removeImportedFileRecords);
    clearImportLog();
    applyImports();
  }

  // Resets one record to exactly its as-imported state -- every field
  // _original has, not just the handful of fields this row type's own
  // per-row Revert touches, so a manually-added Vanguard cost-basis child
  // lot (pendingVanguardCostBasis's childLots -- see buildPendingCostBasisRow)
  // gets cleared out too, same as every other edit. recordId is among
  // those fields but is always already equal to itself, so restoring it
  // is a no-op -- sort order (recordOrderNum/sortByDate) and cross-file
  // duplicate detection (computeSuspectedDuplicates, which always
  // recomputes fresh from the live arrays applyImports() rebuilds) both
  // fall right back into place with no extra code here.
  function reloadRecordForFile(record, fileKey) {
    if (!record._original || recordFileKey(record) !== fileKey) return;
    Object.keys(record._original).forEach(function (f) {
      record[f] = f === 'childLots' ? (record._original.childLots || []).map(function (c) { return Object.assign({}, c); }) : record._original[f];
    });
  }

  // The pre-rawText reload behavior, kept as a fallback for a file
  // imported before fileMeta.rawText was retained (see
  // reloadImportedFileRecords below) -- there's no original CSV text
  // left for those to re-parse, so the best available is resetting every
  // live record's fields to as-imported (reloadRecordForFile above), AND
  // bringing back every record this file had individually removed
  // (removeTransactionRecord), reset the same way.
  function reloadImportedFileRecordsFromOriginals(fileKey) {
    Object.keys(TRANSACTION_RECORD_BUCKETS).forEach(function (bucketKey) {
      TRANSACTION_RECORD_BUCKETS[bucketKey]().forEach(function (record) { reloadRecordForFile(record, fileKey); });
    });
    var stillRemoved = [];
    removedTransactionRecords.forEach(function (record) {
      if (recordFileKey(record) !== fileKey) { stillRemoved.push(record); return; }
      reloadRecordForFile(record, fileKey);
      var bucket = record._removedBucket;
      delete record._removed;
      delete record._removedId;
      delete record._removedBucket;
      TRANSACTION_RECORD_BUCKETS[bucket]().push(record);
    });
    removedTransactionRecords = stillRemoved;
  }

  // A full reload of this file: drops every record (live, individually-
  // removed via removeTransactionRecord, and any cross-check) this file
  // produced, then re-parses its own stored raw text (reparseFileIntoState)
  // through whatever adapter code is live right now -- a real "same as
  // removing the file and re-importing it," not just each record resetting
  // to its own frozen _original snapshot, so a since-fixed adapter bug (or
  // changed default, e.g. b29ac3f) backfills already-imported data too.
  // Per the user, 2026-12-07: "when possible and reasonable, we are also
  // looking for and ensuring that the previously imported data are
  // augmented/updated in a way that is compatible with the new code."
  // Falls back to the old _original-reset behavior when this file
  // predates rawText being retained.
  function reloadImportedFileRecords(fileKey) {
    var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === fileKey; })[0];
    if (!fileMeta || !fileMeta.rawText) {
      reloadImportedFileRecordsFromOriginals(fileKey);
      return;
    }
    function dropThisFile(records) {
      return (records || []).filter(function (r) { return recordFileKey(r) !== fileKey; });
    }
    state.imports.saleLots = dropThisFile(state.imports.saleLots);
    state.imports.resolvedVanguardLots = dropThisFile(state.imports.resolvedVanguardLots);
    state.imports.incomeEvents = dropThisFile(state.imports.incomeEvents);
    state.imports.treasuryBuys = dropThisFile(state.imports.treasuryBuys);
    state.imports.treasuryRedemptions = dropThisFile(state.imports.treasuryRedemptions);
    state.imports.pendingVanguardCostBasis = dropThisFile(state.imports.pendingVanguardCostBasis);
    state.imports.taxSummaryCrossChecks = dropThisFile(state.imports.taxSummaryCrossChecks);
    removedTransactionRecords = removedTransactionRecords.filter(function (r) { return recordFileKey(r) !== fileKey; });
    reparseFileIntoState(fileMeta);
  }

  function reloadImportedFile(fileKey) {
    var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === fileKey; })[0];
    var label = fileMeta ? fileMeta.filename : 'this file';
    if (!confirm('Reload "' + label + '" from scratch -- every edited value resets and every row you removed comes back, same as removing the file and re-importing it. Continue?')) return;
    reloadImportedFileRecords(fileKey);
    applyImports();
  }

  function reloadAllImportedFiles() {
    var keys = state.imports.importedFiles.map(function (f) { return f.key; });
    if (keys.length === 0) return;
    if (!confirm('Reload all ' + keys.length + ' imported file(s) from scratch -- every edited value resets and every removed row comes back, same as removing and re-importing each one. Continue?')) return;
    keys.forEach(reloadImportedFileRecords);
    applyImports();
  }

  function undoRemovedImportedFile(id) {
    var r = removedImportedFiles.filter(function (x) { return x.id === id; })[0];
    if (!r) return;
    removedImportedFiles = removedImportedFiles.filter(function (x) { return x.id !== id; });
    if (r.fileMeta) state.imports.importedFiles.push(r.fileMeta);
    state.imports.saleLots = state.imports.saleLots.concat(r.saleLots);
    state.imports.incomeEvents = state.imports.incomeEvents.concat(r.incomeEvents);
    state.imports.treasuryBuys = state.imports.treasuryBuys.concat(r.treasuryBuys);
    state.imports.treasuryRedemptions = state.imports.treasuryRedemptions.concat(r.treasuryRedemptions);
    state.imports.pendingVanguardCostBasis = state.imports.pendingVanguardCostBasis.concat(r.pendingVanguardCostBasis);
    state.imports.resolvedVanguardLots = state.imports.resolvedVanguardLots.concat(r.resolvedVanguardLots);
    state.imports.taxSummaryCrossChecks = state.imports.taxSummaryCrossChecks.concat(r.taxSummaryCrossChecks);
    applyImports();
  }

  // Unlike removeImportedFile (which keeps everything removable has to
  // bring back via Restore -- see undoRemovedImportedFile), this drops a
  // removed file's stashed entry outright: no Restore afterward, and
  // nothing of the file -- its raw CSV text, its removed records, its
  // mention in the import log -- is left anywhere in state or
  // localStorage. The file's actual transactions are already out of the
  // live totals the moment it was first removed; this only forgets the
  // leftover copy that Restore was keeping around.
  function removeImportedFilePermanently(id) {
    var r = removedImportedFiles.filter(function (x) { return x.id === id; })[0];
    if (!r) return;
    if (!confirm('Permanently remove "' + r.label + '"? Unlike Remove, this can\'t be undone -- the file\'s raw data is deleted, not just set aside.')) return;
    removedImportedFiles = removedImportedFiles.filter(function (x) { return x.id !== id; });
    clearImportLog();
    renderTransactionDetail();
    saveState();
  }

  // ---------- dividend-schedule file-level remove/restore ----------
  //
  // Parallel to removeImportedFileRecords/removeImportedFile/
  // removeAllImportedFiles/reloadImportedFile*/undoRemovedImportedFile/
  // removeImportedFilePermanently above, but scoped to
  // state.imports.dividendScheduleFiles and keyed by symbol (the
  // schedule's own record shape) rather than by the several
  // saleLots/incomeEvents/... buckets a brokerage file can touch. This is
  // file-level removal -- "forget this whole CSV" -- alongside, not
  // instead of, the per-symbol Remove/Restore already on each row of the
  // Dividend Yield & Schedule table (removedDividendScheduleEntries).

  function clearDividendScheduleImportLog() {
    $('dividend-schedule-import-log').innerHTML = '';
  }

  function dividendScheduleEntriesForFile(fileKey) {
    var entries = {};
    Object.keys(state.imports.dividendSchedule).forEach(function (symbol) {
      if (state.imports.dividendSchedule[symbol].sourceFileKey === fileKey) entries[symbol] = state.imports.dividendSchedule[symbol];
    });
    return entries;
  }

  function removeDividendScheduleFileRecords(fileKey) {
    var fileMeta = state.imports.dividendScheduleFiles.filter(function (f) { return f.key === fileKey; })[0];
    var entries = dividendScheduleEntriesForFile(fileKey);
    Object.keys(entries).forEach(function (symbol) { delete state.imports.dividendSchedule[symbol]; });
    state.imports.dividendScheduleFiles = state.imports.dividendScheduleFiles.filter(function (f) { return f.key !== fileKey; });
    removedDividendScheduleFiles.push({
      id: nextUndoId++,
      fileMeta: fileMeta,
      label: fileMeta ? fileMeta.filename : 'this file',
      entries: entries
    });
  }

  function removeDividendScheduleFile(fileKey) {
    var fileMeta = state.imports.dividendScheduleFiles.filter(function (f) { return f.key === fileKey; })[0];
    var label = fileMeta ? fileMeta.filename : 'this file';
    if (!confirm('Remove "' + label + '" and every dividend-schedule entry it produced? You can re-import the file afterward if needed.')) return;
    removeDividendScheduleFileRecords(fileKey);
    clearDividendScheduleImportLog();
    applyImports();
  }

  function removeAllDividendScheduleFiles() {
    var keys = state.imports.dividendScheduleFiles.map(function (f) { return f.key; });
    if (keys.length === 0) return;
    if (!confirm('Remove all ' + keys.length + ' dividend-schedule file(s) and every entry they produced? You can re-import any of them afterward if needed.')) return;
    keys.forEach(removeDividendScheduleFileRecords);
    clearDividendScheduleImportLog();
    applyImports();
  }

  function reloadDividendScheduleFile(fileKey) {
    var fileMeta = state.imports.dividendScheduleFiles.filter(function (f) { return f.key === fileKey; })[0];
    if (!fileMeta || !fileMeta.rawText) return;
    var label = fileMeta.filename;
    if (!confirm('Reload "' + label + '" from scratch -- any symbol you removed from it comes back, same as removing the file and re-importing it. Continue?')) return;
    Object.keys(dividendScheduleEntriesForFile(fileKey)).forEach(function (symbol) { delete state.imports.dividendSchedule[symbol]; });
    mergeImportResult(AdapterDividendSchedule.parseDividendSchedule(fileMeta.rawText), fileMeta, Csv.splitRawLines(fileMeta.rawText));
    applyImports();
  }

  function reloadAllDividendScheduleFiles() {
    var keys = state.imports.dividendScheduleFiles.map(function (f) { return f.key; });
    if (keys.length === 0) return;
    if (!confirm('Reload all ' + keys.length + ' dividend-schedule file(s) from scratch -- any removed symbol comes back, same as removing and re-importing each one. Continue?')) return;
    keys.forEach(function (fileKey) {
      var fileMeta = state.imports.dividendScheduleFiles.filter(function (f) { return f.key === fileKey; })[0];
      if (!fileMeta.rawText) return;
      Object.keys(dividendScheduleEntriesForFile(fileKey)).forEach(function (symbol) { delete state.imports.dividendSchedule[symbol]; });
      mergeImportResult(AdapterDividendSchedule.parseDividendSchedule(fileMeta.rawText), fileMeta, Csv.splitRawLines(fileMeta.rawText));
    });
    applyImports();
  }

  function undoRemovedDividendScheduleFile(id) {
    var r = removedDividendScheduleFiles.filter(function (x) { return x.id === id; })[0];
    if (!r) return;
    removedDividendScheduleFiles = removedDividendScheduleFiles.filter(function (x) { return x.id !== id; });
    if (r.fileMeta) state.imports.dividendScheduleFiles.push(r.fileMeta);
    Object.keys(r.entries).forEach(function (symbol) { state.imports.dividendSchedule[symbol] = r.entries[symbol]; });
    applyImports();
  }

  function removeDividendScheduleFilePermanently(id) {
    var r = removedDividendScheduleFiles.filter(function (x) { return x.id === id; })[0];
    if (!r) return;
    if (!confirm('Permanently remove "' + r.label + '"? Unlike Remove, this can\'t be undone -- the file\'s raw data is deleted, not just set aside.')) return;
    removedDividendScheduleFiles = removedDividendScheduleFiles.filter(function (x) { return x.id !== id; });
    clearDividendScheduleImportLog();
    renderDividendScheduleFilesList();
    saveState();
  }

  // A "lot-like" entry in the Sales table is either a bare saleLots
  // record or a {item: pendingVanguardCostBasis record} wrapper (see
  // buildTransactionDetailGroups) -- this reaches through either shape to
  // the actual record's fields, so one set of column getValue functions
  // below covers both without caring which kind a given row is.
  function lotLikeRecord(entry) { return entry.item || entry; }

  // Share price is always proceeds/shares, derived the same way for
  // every brokerage (Schwab's own "Proceeds Per Share" column is never
  // read directly -- see adapter-schwab.js's comment on why), rather
  // than shown separately per source. Null -- not $0 or an exception --
  // when shares isn't a usable positive number: no quantity column in
  // the source export at all (resolved lots imported before 2026-12-08),
  // or a pending Vanguard item with no shares entered yet.
  function lotSharePrice(record) {
    var shares = record.shares;
    return (shares && shares > 0) ? record.proceeds / shares : null;
  }

  // Every adapter-produced record already carries its own brokerage key
  // (see transactions.js's record shapes) -- this just maps the handful
  // of known keys to a display label, falling back to the raw key for
  // one this list doesn't know about yet (e.g. a new adapter). Added for
  // the Transaction Detail "Brokerage" column (the user, 2026-12-06), once
  // Transaction Detail stopped grouping by source file and a row's
  // brokerage was no longer visible at a glance from its file-group header.
  var BROKERAGE_LABELS = {
    fidelity: 'Fidelity',
    schwab: 'Schwab',
    vanguard: 'Vanguard',
    projected: 'Projected',
    'fidelity-etrade': 'Fidelity/E*TRADE',
    'morganstanley-etrade': 'Morgan Stanley/E*TRADE'
  };
  function brokerageLabel(key) {
    return BROKERAGE_LABELS[key] || key || '';
  }

  // Explicit widths below are for columns whose content is bounded to a
  // predictable, short length (a ticker, a date, a two-word term, a
  // dollar amount that's rarely more than 6 figures, a "Source" link) --
  // table-layout: fixed would otherwise split the table's width evenly
  // across every column with no width set. Proceeds/Cost Basis are the
  // two columns left unspecified on purpose: they're real <input>s a
  // too-narrow column would silently clip (not just wrap) the value of,
  // so they're the ones that absorb whatever width the sized columns
  // don't need -- the user, 2026-12-08.
  var SALES_COLUMNS = [
    { label: 'Symbol', width: '65px', getValue: function (e) { return lotLikeRecord(e).symbol || ''; } },
    { label: 'Quantity', width: '85px', numeric: true, getValue: function (e) { var r = lotLikeRecord(e); return (r.shares != null && r.shares > 0) ? r.shares : null; } },
    { label: 'Share Price', width: '75px', numeric: true, getValue: function (e) { return lotSharePrice(lotLikeRecord(e)); } },
    { label: 'Acquired', width: '120px', getValue: function (e) { var d = lotLikeRecord(e).dateAcquired; return toIsoDateForInput(d) || d || ''; } },
    { label: 'Sold', width: '120px', getValue: function (e) { var d = lotLikeRecord(e).dateSold; return toIsoDateForInput(d) || d || ''; } },
    { label: 'Proceeds', numeric: true, getValue: function (e) { return lotLikeRecord(e).proceeds || 0; } },
    { label: 'Cost Basis', numeric: true, getValue: function (e) { var r = lotLikeRecord(e); return r.costBasis == null ? 0 : r.costBasis; } },
    // "Mixed" mirrors buildPendingCostBasisRow's own note -- a pending
    // item whose child lots span both short- and long-term holding
    // periods (see pendingItemTerms). A resolved saleLot (or a pending
    // item with no qualifying child lots) falls back to the same
    // computed-term priority the row itself previews.
    { label: 'Term', width: '80px', getValue: function (e) {
        if (e.item && (e.item.childLots || []).some(function (c) { return c.shares > 0; }) && pendingItemTerms(e.item).length > 1) return 'Mixed';
        var r = lotLikeRecord(e);
        var term = r.term || Transactions.computeHoldingTerm(r.dateAcquired, r.dateSold) || 'ST';
        return term === 'LT' ? 'Long' : 'Short';
      } },
    { label: 'Gain/(Loss)', width: '95px', numeric: true, getValue: function (e) { var r = lotLikeRecord(e); var cb = r.costBasis == null ? 0 : r.costBasis; return (r.proceeds || 0) - cb; } },
    { label: 'Brokerage', width: '100px', getValue: function (e) { return brokerageLabel(lotLikeRecord(e).brokerage); } },
    { label: 'Source', width: '65px', getValue: function (e) { return sourcePointerLabel(lotLikeRecord(e)); } }
  ];

  // Shared by Dividends and Interest -- same row shape (see
  // buildIncomeEventRow), just a different category filter upstream in
  // buildTransactionDetailGroups.
  var INCOME_COLUMNS = [
    { label: 'Date', width: '120px', getValue: function (e) { return toIsoDateForInput(e.date) || e.date || ''; } },
    { label: 'Symbol', width: '65px', getValue: function (e) { return e.symbol || ''; } },
    { label: 'Category', getValue: function (e) { return INCOME_CATEGORY_LABELS[e.category] || e.category || ''; } },
    { label: 'Amount', numeric: true, getValue: function (e) { return e.amount || 0; } },
    { label: 'Tax Impact', sortable: false, getValue: function (e) { return needsSymbolMapping(e) ? 'Needs mapping' : formatIncomeTaxImpact(e, state.symbolMap); } },
    { label: 'Brokerage', width: '100px', getValue: function (e) { return brokerageLabel(e.brokerage); } },
    { label: 'Source', width: '65px', getValue: function (e) { return sourcePointerLabel(e); } }
  ];

  var OTHER_COLUMNS = [
    { label: 'Date', width: '120px', getValue: function (e) { return toIsoDateForInput(e.date) || e.date || ''; } },
    { label: 'Symbol', width: '65px', getValue: function (e) { return e.symbol || ''; } },
    { label: 'Activity', getValue: function (e) { return e.action || ''; } },
    { label: 'Amount', numeric: true, getValue: function (e) { return e.amount || 0; } },
    { label: 'Category', getValue: function (e) { return INCOME_CATEGORY_LABELS[e.category] || e.category || ''; } },
    { label: 'Brokerage', width: '100px', getValue: function (e) { return brokerageLabel(e.brokerage); } },
    { label: 'Source', width: '65px', getValue: function (e) { return sourcePointerLabel(e); } }
  ];

  var TREASURY_COLUMNS = [
    { label: 'CUSIP', width: '100px', getValue: function (e) { return e.redemption.cusip || ''; } },
    { label: 'Date', width: '120px', getValue: function (e) { var d = e.redemption.date; return toIsoDateForInput(d) || d || ''; } },
    { label: 'Face Value', numeric: true, getValue: function (e) { return e.redemption.faceValue || 0; } },
    { label: 'Interest Income', numeric: true, colspan: 2, getValue: function (e) { return e.interest; } },
    { label: 'Brokerage', width: '100px', getValue: function (e) { return brokerageLabel(e.redemption.brokerage); } },
    { label: 'Source', width: '65px', getValue: function (e) { return sourcePointerLabel(e.redemption); } }
  ];

  // The Import Brokerage Exports section's own cumulative list of every
  // imported file + its summary (Reload File/Remove/Restore included) --
  // same groups Transaction Detail just computed, so this never drifts
  // out of sync with it; a condensed one-line-per-file view, not the
  // full per-row tables, so it stays short even with many files. Added
  // per the user, 2026-12-05, because the import-log's own feedback
  // (#import-log, see processImportBatch) only ever shows the LAST
  // batch dropped in -- a file from an earlier batch this session
  // disappeared from view entirely once a later one came in, even
  // though it was still fully counted.
  function renderImportedFilesList(groups, fileKeys) {
    var container = $('imported-files-list');
    if (fileKeys.length === 0 && removedImportedFiles.length === 0) {
      container.innerHTML = '<p class="empty-note">No files imported yet.</p>';
      return;
    }

    var ul = document.createElement('ul');
    ul.className = 'imported-files-summary';

    fileKeys.forEach(function (fileKey) {
      var g = groups[fileKey];
      var saleCount = g.saleLots.length + g.pendingCostBasis.length;
      var li = document.createElement('li');

      var summarySpan = document.createElement('span');
      summarySpan.className = 'file-summary';
      summarySpan.innerHTML = '<strong>' + escapeHtml(g.filename) + '</strong>' +
        (g.formatLabel ? ' <span class="muted">(' + escapeHtml(g.formatLabel) + ')</span>' : '') +
        ' — ' + saleCount + ' sale(s), ' + g.dividendEvents.length + ' dividend(s), ' + g.interestEvents.length + ' interest payment(s)' +
        (g.otherEvents.length ? ', ' + g.otherEvents.length + ' other/unrecognized' : '') +
        (g.treasuryRedemptions.length ? ', ' + g.treasuryRedemptions.length + ' Treasury redemption(s)' : '');
      li.appendChild(summarySpan);

      var reloadBtn = document.createElement('button');
      reloadBtn.className = 'small';
      reloadBtn.textContent = 'Reload File';
      reloadBtn.title = 'Drop this file back in fresh -- resets every edited value and brings back every removed row, same as removing the file and re-importing it.';
      reloadBtn.addEventListener('click', function () { reloadImportedFile(fileKey); });
      li.appendChild(reloadBtn);

      var removeBtn = document.createElement('button');
      removeBtn.className = 'small';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', function () { removeImportedFile(fileKey); });
      li.appendChild(removeBtn);

      ul.appendChild(li);
    });

    removedImportedFiles.forEach(function (r) {
      var li = document.createElement('li');
      li.className = 'removed-row';

      var summarySpan = document.createElement('span');
      summarySpan.className = 'file-summary';
      summarySpan.innerHTML = '<strong>' + escapeHtml(r.label) + '</strong> <span class="muted">(removed)</span>';
      li.appendChild(summarySpan);

      var removeBtnDisabled = document.createElement('button');
      removeBtnDisabled.className = 'small';
      removeBtnDisabled.textContent = 'Remove';
      removeBtnDisabled.disabled = true;
      li.appendChild(removeBtnDisabled);

      var restoreBtn = document.createElement('button');
      restoreBtn.className = 'small';
      restoreBtn.textContent = 'Restore';
      restoreBtn.addEventListener('click', function () { undoRemovedImportedFile(r.id); });
      li.appendChild(restoreBtn);

      var removePermanentlyBtn = document.createElement('button');
      removePermanentlyBtn.className = 'small';
      removePermanentlyBtn.textContent = 'Remove Permanently';
      removePermanentlyBtn.addEventListener('click', function () { removeImportedFilePermanently(r.id); });
      li.appendChild(removePermanentlyBtn);

      ul.appendChild(li);
    });

    container.innerHTML = '';
    container.appendChild(ul);
  }

  // Parallel to renderImportedFilesList above, for the Dividend Yield &
  // Schedule upload box's own file list.
  function renderDividendScheduleFilesList() {
    var container = $('dividend-schedule-files-list');
    var fileMetas = state.imports.dividendScheduleFiles;
    if (fileMetas.length === 0 && removedDividendScheduleFiles.length === 0) {
      container.innerHTML = '<p class="empty-note">No files imported yet.</p>';
      return;
    }

    var ul = document.createElement('ul');
    ul.className = 'imported-files-summary';

    fileMetas.forEach(function (fileMeta) {
      var symbolCount = Object.keys(dividendScheduleEntriesForFile(fileMeta.key)).length;
      var li = document.createElement('li');

      var summarySpan = document.createElement('span');
      summarySpan.className = 'file-summary';
      summarySpan.innerHTML = '<strong>' + escapeHtml(fileMeta.filename) + '</strong>' +
        ' — ' + symbolCount + ' symbol(s)';
      li.appendChild(summarySpan);

      var reloadBtn = document.createElement('button');
      reloadBtn.className = 'small';
      reloadBtn.textContent = 'Reload File';
      reloadBtn.title = 'Drop this file back in fresh -- brings back every symbol you removed from it, same as removing the file and re-importing it.';
      reloadBtn.addEventListener('click', function () { reloadDividendScheduleFile(fileMeta.key); });
      li.appendChild(reloadBtn);

      var removeBtn = document.createElement('button');
      removeBtn.className = 'small';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', function () { removeDividendScheduleFile(fileMeta.key); });
      li.appendChild(removeBtn);

      ul.appendChild(li);
    });

    removedDividendScheduleFiles.forEach(function (r) {
      var li = document.createElement('li');
      li.className = 'removed-row';

      var summarySpan = document.createElement('span');
      summarySpan.className = 'file-summary';
      summarySpan.innerHTML = '<strong>' + escapeHtml(r.label) + '</strong> <span class="muted">(removed)</span>';
      li.appendChild(summarySpan);

      var removeBtnDisabled = document.createElement('button');
      removeBtnDisabled.className = 'small';
      removeBtnDisabled.textContent = 'Remove';
      removeBtnDisabled.disabled = true;
      li.appendChild(removeBtnDisabled);

      var restoreBtn = document.createElement('button');
      restoreBtn.className = 'small';
      restoreBtn.textContent = 'Restore';
      restoreBtn.addEventListener('click', function () { undoRemovedDividendScheduleFile(r.id); });
      li.appendChild(restoreBtn);

      var removePermanentlyBtn = document.createElement('button');
      removePermanentlyBtn.className = 'small';
      removePermanentlyBtn.textContent = 'Remove Permanently';
      removePermanentlyBtn.addEventListener('click', function () { removeDividendScheduleFilePermanently(r.id); });
      li.appendChild(removePermanentlyBtn);

      ul.appendChild(li);
    });

    container.innerHTML = '';
    container.appendChild(ul);
  }

  // Builds one summary+table <details> block for a transaction TYPE
  // (Sales/Dividends/Interest/Treasury Redemptions/Other), merging that
  // type's rows across every imported file -- see renderTransactionDetail,
  // which replaced the old per-file blocks with one of these per type
  // (the user, 2026-12-06: "no longer group by source file ... have a
  // section for Dividends, Sales, Treasury Redemptions, Unrecognized,
  // etc."). tableId is a plain type name now (just 'sales', 'dividends',
  // ...) since there's exactly one table of each kind, not one per file.
  function appendTransactionTypeSection(container, label, countLabel, tableId, columns, entries, rowBuilder) {
    if (entries.length === 0) return;
    var details = document.createElement('details');
    details.open = true;
    var summary = document.createElement('summary');
    summary.innerHTML = '<strong>' + escapeHtml(label) + '</strong> — ' + countLabel;
    details.appendChild(summary);
    appendSortFilterTableIfNonEmpty(details, tableId, columns, entries, rowBuilder);
    container.appendChild(details);
  }

  function renderTransactionDetail() {
    var container = $('transaction-detail');
    var groups = buildTransactionDetailGroups();
    var fileKeys = Object.keys(groups).sort(function (a, b) {
      return groups[a].filename.localeCompare(groups[b].filename);
    });

    renderImportedFilesList(groups, fileKeys);

    if (fileKeys.length === 0) {
      container.innerHTML = '<p class="empty-note">No imports applied yet.</p>';
      return;
    }

    // Flattens every file's groups into one merged bucket per transaction
    // TYPE instead of one bucket per file -- file-level Reload/Remove/
    // Restore stay fully covered by renderImportedFilesList above (the
    // Import Brokerage Exports file list), so nothing here needs its own
    // per-file controls anymore; each row's own Brokerage column (see
    // BROKERAGE_LABELS) is what identifies its source now that rows from
    // every file sit together.
    var merged = { saleLots: [], pendingCostBasis: [], dividendEvents: [], interestEvents: [], otherEvents: [], treasuryRedemptions: [] };
    fileKeys.forEach(function (fileKey) {
      var g = groups[fileKey];
      merged.saleLots = merged.saleLots.concat(g.saleLots);
      merged.pendingCostBasis = merged.pendingCostBasis.concat(g.pendingCostBasis);
      merged.dividendEvents = merged.dividendEvents.concat(g.dividendEvents);
      merged.interestEvents = merged.interestEvents.concat(g.interestEvents);
      merged.otherEvents = merged.otherEvents.concat(g.otherEvents);
      merged.treasuryRedemptions = merged.treasuryRedemptions.concat(g.treasuryRedemptions);
    });

    container.innerHTML = '';

    var saleCount = merged.saleLots.length + merged.pendingCostBasis.length;
    appendTransactionTypeSection(container, 'Sales', saleCount + ' sale(s)', 'sales', SALES_COLUMNS,
      merged.saleLots.concat(merged.pendingCostBasis), function (entry) {
        return entry.item ? buildPendingCostBasisRow(entry) : buildSaleLotRow(entry);
      });

    appendTransactionTypeSection(container, 'Dividends', merged.dividendEvents.length + ' dividend(s)', 'dividends',
      INCOME_COLUMNS, sortByDate(merged.dividendEvents), buildIncomeEventRow);

    appendTransactionTypeSection(container, 'Interest', merged.interestEvents.length + ' interest payment(s)', 'interest',
      INCOME_COLUMNS, sortByDate(merged.interestEvents), buildIncomeEventRow);

    appendTransactionTypeSection(container, 'Treasury Redemptions', merged.treasuryRedemptions.length + ' redemption(s)', 'treasury',
      TREASURY_COLUMNS, merged.treasuryRedemptions, buildTreasuryRedemptionRow);

    appendTransactionTypeSection(container, 'Other / Unrecognized', merged.otherEvents.length + ' other/unrecognized', 'other',
      OTHER_COLUMNS, sortByDate(merged.otherEvents), buildOtherEventRow);
  }

  // ---------- monthly dividend/interest chart ----------
  //
  // Hand-rolled inline SVG (no charting library, same zero-dependency
  // approach as the bracket-waterfall bars above) showing dividends and
  // interest by month and source symbol, actual amounts stacked solid
  // with any projected amounts (brokerage 'projected' — see
  // projectDividendIncomeEvents) stacked on top in a translucent version
  // of the same color. The text summary below it reuses Transactions.applySymbolMap
  // on the actual and projected event lists separately, so the category
  // totals can never drift from the same math the main form fields use.

  var CHART_MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var CHART_PALETTE = ['#4e79a7', '#f28e2b', '#e15759', '#76b7b2', '#59a14f', '#edc948', '#b07aa1', '#ff9da7', '#9c755f', '#bab0ac'];

  // Which source files/symbols the chart (and only the chart — the tax
  // summary table below it always shows real, unfiltered totals) is
  // narrowed to. Key present and truthy = explicitly selected; an empty
  // map for a given dimension means no filter on that dimension (show
  // everything), so the chart behaves exactly as before until someone
  // actually checks a box. Deliberately not part of `state`/persisted —
  // a display filter, not data.
  // dateBasis: 'ex' (default) buckets an actual distribution by its real
  // ex/record date when known (the date that actually pegs it to a tax
  // year -- see transactions.js's flagPriorYearSpilloverDividends) rather
  // than its pay date, which can land in a different month -- or even a
  // different tax year entirely, for a spillover case (see below). 'pay'
  // switches every actual distribution back to plain pay-date bucketing,
  // the raw real-world cash-timing view. Resolving a specific ex-date for
  // an ordinary (non-spillover) actual distribution relies on matching it
  // against the imported Dividend Schedule's own occurred-entry history
  // (see scheduleExDateForActualEvent below) -- when no Dividend Schedule
  // is imported for that symbol, or it has no matching entry, this falls
  // back to the same date used for 'pay' (the original, pre-2026-12-08
  // behavior, which only ever special-cased the one flagged spillover
  // event). A projected entry needs BOTH modes' own lookup -- its .date
  // is only ever ONE of the two dates (the real ex-date for an occurred=
  // true entry, straight from trailing history; the pay-date TARGET for
  // a still-upcoming occurred=false one -- see dividends.js's
  // projectHoldings), with the other one only ever carried as a separate
  // display-only field (dropped by projectHoldings when it builds the
  // income event) -- see scheduleDateFieldForProjectedEvent below, which
  // re-attaches whichever one the current mode needs. Without this, Ex
  // mode couldn't reveal a projected Q4 distribution landing in the
  // spillover window (ex-date this Q4, pay-date next January, so .date
  // alone would place it outside this tax year entirely -- the user,
  // 2026-12-08: "I see Mar, Jun, Sep (why not Dec?) for the projected
  // records"), and Pay mode couldn't show an ordinary occurred=true
  // entry's real pay date at all, since .date there is always its
  // ex-date (the user, 2026-12-08, after the Ex-mode-only fix landed:
  // "when I look at the pay view, my projected SPY dividends sit in the
  // projected ex months, not the projected pay months").
  var chartFilter = { files: {}, symbols: {}, dateBasis: 'ex' };

  // A schedule entry's payDate is often an ESTIMATE (ex-date + this
  // fund's own observed median ex-to-pay lag, not a fact about this
  // specific distribution -- see fetch_dividend_schedule.py's
  // estimate_historical_pay_date), so it can land a few days off from
  // the real transaction's actual recorded settlement date even for the
  // correct, matching distribution. Requiring exact equality (as this
  // used to) meant a lucky coincidence matched (e.g. SPY's Oct->Nov
  // quarter) while an equally real distribution just a day or two off
  // didn't (its Apr/Jul quarters) -- same root cause, inconsistent
  // result (the user, 2026-12-08: "I expected the bars to shift back and
  // forth by a month with each swap. But that's not the case."). Nearby-
  // within-tolerance instead, keeping the CLOSEST match -- quarters are
  // ~90 days apart, so a 10-day tolerance can't cross into a neighboring
  // one.
  var SCHEDULE_PAY_DATE_MATCH_TOLERANCE_DAYS = 10;

  // ISO-date-string -> whole-day count, for comparing two dates by
  // calendar days apart without local-timezone day-boundary drift (new
  // Date(iso) would parse at UTC midnight but a plain subtraction of two
  // such Dates is still exact in ms, so this really only exists to turn
  // that into a plain day count for the tolerance comparison above).
  function isoDayNumber(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
    if (!m) return null;
    return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000);
  }

  // Finds the real ex-date the imported Dividend Schedule recorded for
  // the actual distribution that paid out on (or near) payDateStr, if
  // any -- lets the Ex/Pay chart toggle move every ordinary distribution
  // (SPY's Apr/Jul/Oct, not just the Jan spillover case), since the
  // schedule's own per-distribution history (added 2026-12-08 -- see
  // adapter-dividend-schedule.js and fetch_dividend_schedule.py's
  // project_symbol) already carries one for every occurred entry, issuer
  // calendar/Nasdaq-confirmed or not. Matches within
  // SCHEDULE_PAY_DATE_MATCH_TOLERANCE_DAYS of the schedule entry's own
  // payDate, not its (always-real, never estimated) ex-date -- so this
  // still finds the right entry even when that payDate itself is only a
  // calendar-derived or generic-lag ESTIMATE (payDateEstimated), same as
  // the transaction-detail table already shows that date either way (the
  // user, 2026-12-08: "if I want to see the dividends by pay date... I
  // want to see all dividends displayed according to their (best guessed
  // at) pay date and ditto for ex date" -- don't require a confirmed-only
  // match). Both dates are normalized to ISO first since the actual
  // transaction's date and the schedule's payDate can come from different
  // adapters using different raw formats (see toIsoDateForInput).
  function scheduleExDateForActualEvent(symbol, payDateStr) {
    var schedule = state.imports.dividendSchedule[symbol];
    if (!schedule || !schedule.upcoming) return null;
    var targetDay = isoDayNumber(toIsoDateForInput(payDateStr));
    if (targetDay == null) return null;
    var best = null, bestDiff = Infinity;
    for (var i = 0; i < schedule.upcoming.length; i++) {
      var entry = schedule.upcoming[i];
      if (!entry.occurred || !entry.payDate) continue;
      var entryDay = isoDayNumber(toIsoDateForInput(entry.payDate));
      if (entryDay == null) continue;
      var diff = Math.abs(entryDay - targetDay);
      if (diff <= SCHEDULE_PAY_DATE_MATCH_TOLERANCE_DAYS && diff < bestDiff) {
        best = entry.date;
        bestDiff = diff;
      }
    }
    return best;
  }

  // Companion to scheduleExDateForActualEvent, for a 'projected' income
  // event instead of an actual one -- matches EXACTLY (no tolerance
  // needed) since a projected event's .date is always copied verbatim
  // from one of this schedule's own upcoming[] entries (see
  // dividends.js's projectHoldings), not independently re-derived the
  // way an actual transaction's recorded date is. `field` is 'exDate' for
  // Ex mode or 'payDate' for Pay mode -- both are display-only fields on
  // the schedule entry that projectHoldings drops when it builds the
  // income event, keeping only .date (the ex-date for an occurred=true
  // entry, the pay-date target for an occurred=false one -- see
  // fetch_dividend_schedule.py's project_symbol), so BOTH toggle modes
  // need their own lookup here to recover whichever one .date ISN'T (the
  // user, 2026-12-08, after the Ex-mode-only version of this landed:
  // "when I look at the pay view, my projected SPY dividends sit in the
  // projected ex months, not the projected pay months" -- an occurred=
  // true entry's .date is always its ex-date, so Pay mode showed that
  // same ex-date right along with Ex mode, having had nowhere else to
  // look for the real pay date). Returns null when the entry has no such
  // field (an ordinary occurred=false entry has no exDate at all past
  // its first occurrence; an occurred=true entry always has a payDate,
  // confirmed or estimated, so this should only miss for a symbol with
  // no Dividend Schedule imported at all), in which case the caller
  // keeps using .date, same as before either lookup existed.
  function scheduleDateFieldForProjectedEvent(symbol, eventDateStr, field) {
    var schedule = state.imports.dividendSchedule[symbol];
    if (!schedule || !schedule.upcoming) return null;
    var iso = toIsoDateForInput(eventDateStr);
    if (!iso) return null;
    for (var i = 0; i < schedule.upcoming.length; i++) {
      var entry = schedule.upcoming[i];
      if (toIsoDateForInput(entry.date) === iso) return entry[field] || null;
    }
    return null;
  }

  function isFileSelected(fileKey) {
    var selected = Object.keys(chartFilter.files);
    return selected.length === 0 || !!chartFilter.files[fileKey];
  }

  function isSymbolSelected(symbol) {
    var selected = Object.keys(chartFilter.symbols);
    return selected.length === 0 || !!chartFilter.symbols[symbol];
  }

  // The filter checkboxes' own candidate lists — always built from ALL
  // imported data regardless of the current filter, so checking a box
  // never makes other boxes disappear out from under you.
  function chartAvailableFiles() {
    var seen = {};
    var keys = [];
    function note(record) {
      var key = recordFileKey(record);
      if (seen[key]) return;
      seen[key] = true;
      keys.push(key);
    }
    state.imports.incomeEvents.forEach(function (e) {
      if (e.category === 'ignore' || e.category === 'unrecognized') return;
      note(e);
    });
    state.imports.treasuryRedemptions.forEach(note);

    return keys.map(function (key) {
      var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === key; })[0];
      return { key: key, label: fileDisplayLabel(fileMeta) };
    }).sort(function (a, b) { return a.label.localeCompare(b.label); });
  }

  function chartAvailableSymbols() {
    var symbols = {};
    state.imports.incomeEvents.forEach(function (e) {
      if (e.category === 'ignore' || e.category === 'unrecognized') return;
      symbols[e.symbol || '(unknown)'] = true;
    });
    state.imports.treasuryRedemptions.forEach(function (r) { symbols[r.cusip + ' (Treasury)'] = true; });
    return Object.keys(symbols).sort();
  }

  // Brokerage date formats seen so far: Fidelity/Schwab/the projection
  // script use MM/DD/YYYY, Vanguard uses YYYY-MM-DD. A date matching
  // neither is skipped from the chart (it's already validated and
  // counted in the real totals elsewhere — this is a supplementary view,
  // not a source of truth).
  function parseEventYearMonth(dateStr) {
    var mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(dateStr || '');
    if (mdy) return { year: parseInt(mdy[3], 10), month: parseInt(mdy[1], 10) - 1 };
    var ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(dateStr || '');
    if (ymd) return { year: parseInt(ymd[1], 10), month: parseInt(ymd[2], 10) - 1 };
    return null;
  }

  function buildMonthlyChartData() {
    var year = TaxConfig.year;
    var months = [];
    for (var i = 0; i < 12; i++) months.push({ actual: {}, projected: {} });

    function addAmount(bucket, symbol, amount) {
      bucket[symbol] = (bucket[symbol] || 0) + amount;
    }

    // Symbol selection is NOT applied here — this builds the full,
    // file-filtered data regardless of which symbols are checked, so
    // every symbol stays available in the legend (see
    // buildMonthlyChartLegendHtml) for the user to add back. The symbol
    // filter is applied only at draw time (buildMonthlyChartSvg), which
    // just skips drawing a deselected symbol's bar segments — multi-
    // select-by-clicking-the-legend only works if a deselected symbol's
    // button is still there to click.
    state.imports.incomeEvents.forEach(function (event) {
      if (event.category === 'ignore' || event.category === 'unrecognized') return;
      if (!isFileSelected(recordFileKey(event))) return;
      var symbol = event.symbol || '(unknown)';
      // A PROJECTED event's own .date is the ex-date for an occurred=
      // true entry or the pay-date target for an occurred=false one (see
      // scheduleDateFieldForProjectedEvent's own comment) -- never both,
      // so EITHER toggle mode needs its own lookup for whichever one
      // .date isn't, not just Ex mode. An ACTUAL event is the mirror
      // image: 'pay' mode always uses its real recorded date as-is, and
      // 'ex' mode either moves a flagged spillover event (see
      // transactions.js's flagPriorYearSpilloverDividends) to its real
      // (prior-tax-year) ex-date, or looks up any other distribution's
      // real ex-date via scheduleExDateForActualEvent -- falling back to
      // the plain recorded date, same as 'pay' mode, when no Dividend
      // Schedule match is found.
      var effectiveDate = event.date;
      if (event.brokerage === 'projected') {
        var field = chartFilter.dateBasis === 'pay' ? 'payDate' : 'exDate';
        effectiveDate = scheduleDateFieldForProjectedEvent(symbol, event.date, field) || event.date;
      } else if (chartFilter.dateBasis !== 'pay') {
        if (event.spilloverExcluded) effectiveDate = event.spilloverExDate;
        else effectiveDate = scheduleExDateForActualEvent(symbol, event.date) || event.date;
      }
      var ym = parseEventYearMonth(effectiveDate);
      if (!ym || ym.year !== year) return;
      var bucket = event.brokerage === 'projected' ? months[ym.month].projected : months[ym.month].actual;
      addAmount(bucket, symbol, event.amount);
    });

    // Treasury redemption interest is a lump sum at maturity, always
    // actual (the projection script only covers dividend-paying funds) —
    // charted under the CUSIP since T-bills have no ticker symbol. File
    // filtering is checked against the raw redemption record (it
    // carries sourceFileKey; matchTreasuryRedemptions' resolved detail
    // doesn't), same technique buildTransactionDetailGroups uses to tie
    // a resolved interest figure back to its redemption.
    var treasuryMatch = Transactions.matchTreasuryRedemptions(state.imports.treasuryRedemptions, state.imports.treasuryBuys);
    state.imports.treasuryRedemptions.forEach(function (redemption) {
      if (!isFileSelected(recordFileKey(redemption))) return;
      var symbol = redemption.cusip + ' (Treasury)';
      var resolved = treasuryMatch.resolved.filter(function (r) {
        return r.cusip === redemption.cusip && r.date === redemption.date && r.faceValue === redemption.faceValue;
      })[0];
      if (!resolved) return; // unresolved — no interest figure to chart yet
      var ym = parseEventYearMonth(resolved.date);
      if (!ym || ym.year !== year) return;
      addAmount(months[ym.month].actual, symbol, resolved.interest);
    });

    return months;
  }

  function symbolOrderFromMonths(months) {
    var totals = {};
    months.forEach(function (m) {
      Object.keys(m.actual).forEach(function (s) { totals[s] = (totals[s] || 0) + m.actual[s]; });
      Object.keys(m.projected).forEach(function (s) { totals[s] = (totals[s] || 0) + m.projected[s]; });
    });
    return Object.keys(totals).sort(function (a, b) { return totals[b] - totals[a]; });
  }

  function buildMonthlyChartSvg(months, symbolOrder) {
    var width = 760, height = 320;
    var fontSize = 10;
    var rightMargin = 10, topMargin = 14, bottomMargin = 28;

    // Scaled (and drawn, below) to only the currently-selected symbols —
    // a deselected symbol's amounts still exist in `months` (see
    // buildMonthlyChartData) but shouldn't affect the axis or appear as
    // a bar.
    var maxTotal = 1;
    months.forEach(function (m) {
      var actualSum = 0, projectedSum = 0;
      Object.keys(m.actual).forEach(function (s) { if (isSymbolSelected(s)) actualSum += m.actual[s]; });
      Object.keys(m.projected).forEach(function (s) { if (isSymbolSelected(s)) projectedSum += m.projected[s]; });
      maxTotal = Math.max(maxTotal, actualSum + projectedSum);
    });
    // Round the axis max up to a clean-ish number so gridline labels aren't jagged.
    var magnitude = Math.pow(10, Math.floor(Math.log(maxTotal) / Math.LN10));
    var axisMax = Math.ceil(maxTotal / magnitude) * magnitude;

    // leftMargin sized to this chart's own widest label (axisMax never
    // goes negative here) rather than a fixed 60 -- a fixed margin clips
    // the "$" off a 6+-figure label since the label's own text, right-
    // anchored at leftMargin-8, runs past the SVG viewport's left edge.
    var leftMargin = Math.max(60, estimateMoneyLabelWidth(fmtMoney(axisMax), fontSize) + 16);
    var barAreaWidth = width - leftMargin - rightMargin;
    var barAreaHeight = height - topMargin - bottomMargin;
    var slotWidth = barAreaWidth / 12;
    var barWidth = slotWidth * 0.6;

    var svg = '<svg viewBox="0 0 ' + width + ' ' + height + '" xmlns="http://www.w3.org/2000/svg" font-family="sans-serif" font-size="' + fontSize + '">';

    // Gridlines + y-axis labels (0%, 25%, 50%, 75%, 100% of axisMax).
    for (var tick = 0; tick <= 4; tick++) {
      var frac = tick / 4;
      var y = topMargin + barAreaHeight * (1 - frac);
      svg += '<line x1="' + leftMargin + '" y1="' + y + '" x2="' + (width - rightMargin) + '" y2="' + y + '" stroke="#e0e0e0" stroke-width="1"/>';
      svg += '<text x="' + (leftMargin - 8) + '" y="' + (y + 3) + '" text-anchor="end" fill="#666">' + fmtMoney(axisMax * frac) + '</text>';
    }

    months.forEach(function (m, i) {
      var x = leftMargin + i * slotWidth + (slotWidth - barWidth) / 2;
      var yCursor = topMargin + barAreaHeight;

      symbolOrder.forEach(function (symbol) {
        if (!isSymbolSelected(symbol)) return;
        var amount = m.actual[symbol];
        if (!amount) return;
        var segHeight = (amount / axisMax) * barAreaHeight;
        var color = CHART_PALETTE[symbolOrder.indexOf(symbol) % CHART_PALETTE.length];
        svg += '<rect class="chart-bar-segment" data-bar-symbol="' + escapeHtml(symbol) + '" x="' + x + '" y="' + (yCursor - segHeight) + '" width="' + barWidth + '" height="' + segHeight +
          '" fill="' + color + '"><title>' + escapeHtml(symbol) + ' — ' + CHART_MONTH_LABELS[i] + ' (actual): ' + fmtMoney(amount) + '</title></rect>';
        yCursor -= segHeight;
      });
      symbolOrder.forEach(function (symbol) {
        if (!isSymbolSelected(symbol)) return;
        var amount = m.projected[symbol];
        if (!amount) return;
        var segHeight = (amount / axisMax) * barAreaHeight;
        var color = CHART_PALETTE[symbolOrder.indexOf(symbol) % CHART_PALETTE.length];
        svg += '<rect class="chart-bar-segment" data-bar-symbol="' + escapeHtml(symbol) + '" x="' + x + '" y="' + (yCursor - segHeight) + '" width="' + barWidth + '" height="' + segHeight +
          '" fill="' + color + '" fill-opacity="0.35"><title>' + escapeHtml(symbol) + ' — ' + CHART_MONTH_LABELS[i] + ' (projected): ' + fmtMoney(amount) + '</title></rect>';
        yCursor -= segHeight;
      });

      svg += '<text x="' + (x + barWidth / 2) + '" y="' + (height - bottomMargin + 14) + '" text-anchor="middle" fill="#666">' + CHART_MONTH_LABELS[i] + '</text>';
    });

    svg += '<line x1="' + leftMargin + '" y1="' + (topMargin + barAreaHeight) + '" x2="' + (width - rightMargin) + '" y2="' + (topMargin + barAreaHeight) + '" stroke="#999" stroke-width="1"/>';
    svg += '</svg>';
    return svg;
  }

  // Each legend item doubles as the symbol filter control (item 7: click
  // to toggle, replacing a separate "Symbols" checkbox group) — toggling
  // follows the exact same chartFilter.symbols semantics the old
  // checkboxes used, just wired from a click on the legend itself (see
  // wireChartLegend). A dimmed/non-dimmed item reflects isSymbolSelected.
  function buildMonthlyChartLegendHtml(symbolOrder) {
    if (symbolOrder.length === 0) return '';
    var html = '<div class="chart-legend">';
    symbolOrder.forEach(function (symbol, i) {
      var color = CHART_PALETTE[i % CHART_PALETTE.length];
      html += '<button type="button" class="chart-legend-item' + (isSymbolSelected(symbol) ? '' : ' deselected') +
        '" data-legend-symbol="' + escapeHtml(symbol) + '"><span class="chart-swatch" style="background:' + color + '"></span>' +
        escapeHtml(symbol) + '</button>';
    });
    html += '</div><p class="muted" style="margin-top:0.25rem;">Solid = actual, translucent = projected (remainder of year).</p>';
    return html;
  }

  // A transaction correctly excluded as a prior-year spillover (see
  // transactions.js's flagPriorYearSpilloverDividends) doesn't appear
  // anywhere in THIS year's chart in 'ex' mode -- it buckets into the
  // prior year and drops off entirely (buildMonthlyChartData's
  // effectiveDate), same as it's excluded from the tax totals. That's
  // correct, but silent -- so when any of what's excluded rests on an
  // ESTIMATED (not confirmed) spillover date, this surfaces it as a
  // count + dollar total rather than leaving its absence unexplained
  // (the user, 2026-12-08: "include both the transaction count and the
  // dividend amount"). 'pay' mode always uses the real pay date
  // regardless of spilloverExcluded, so nothing is hidden there -- no
  // note needed. Matches the chart's own file filter (not the legend's
  // symbol filter, which only hides bars at draw time -- the underlying
  // exclusion from the tax year happens regardless of which symbols are
  // currently shown).
  function buildMonthlyChartEstimatedSpilloverNoteHtml() {
    if (chartFilter.dateBasis === 'pay') return '';
    var count = 0, total = 0;
    state.imports.incomeEvents.forEach(function (event) {
      if (!event.spilloverExcluded || !event.spilloverExDateEstimated) return;
      if (!isFileSelected(recordFileKey(event))) return;
      count++;
      total += event.amount;
    });
    if (count === 0) return '';
    return '<p class="muted dividend-chart-estimated-spillover-note">' + count +
      ' distribution' + (count === 1 ? '' : 's') + ' totaling ' + fmtMoney(total) +
      ' excluded from this view as an estimated (not confirmed) prior-year spillover — see Transaction Detail.</p>';
  }

  function buildMonthlyIncomeTaxSummaryHtml() {
    var actualEvents = state.imports.incomeEvents.filter(function (e) { return e.brokerage !== 'projected'; });
    var projectedEvents = state.imports.incomeEvents.filter(function (e) { return e.brokerage === 'projected'; });
    var actualTotals = Transactions.applySymbolMap(actualEvents, state.symbolMap).totals;
    var projectedTotals = Transactions.applySymbolMap(projectedEvents, state.symbolMap).totals;

    var treasuryMatch = Transactions.matchTreasuryRedemptions(state.imports.treasuryRedemptions, state.imports.treasuryBuys);
    actualTotals.taxableInterest += treasuryMatch.resolvedInterest; // always actual — Treasury redemptions aren't projected

    var rows = [
      ['qualifiedDividends', 'Qualified dividends'],
      ['nonQualifiedDividends', 'Non-qualified dividends'],
      ['taxableInterest', 'Taxable interest (incl. Treasury redemptions)'],
      ['capitalGainDistributions', 'Capital gain distributions'],
      ['caExemptMuniAndTreasuryIncome', 'CA-exempt muni + Treasury (informational)'],
      ['caTaxableOutOfStateMuniAndPAB', 'Out-of-state muni + PAB (CA-taxable)'],
      ['pabAmtPreferenceIncome', 'PAB AMT preference (informational)']
    ];

    var html = '<table><tr><th></th><th class="num">Actual so far</th><th class="num">Projected (rest of year)</th><th class="num">Total</th></tr>';
    rows.forEach(function (pair) {
      var key = pair[0], label = pair[1];
      var actual = actualTotals[key], projected = projectedTotals[key];
      html += '<tr><td>' + label + '</td><td class="num">' + fmtMoney(actual) + '</td><td class="num">' + fmtMoney(projected) +
        '</td><td class="num">' + fmtMoney(actual + projected) + '</td></tr>';
    });
    html += '</table>';
    return html;
  }

  // Renders the Files checkbox filter below the chart (item 6; symbol
  // filtering moved to clicking the legend itself — see
  // buildMonthlyChartLegendHtml/wireChartLegend, item 7). Always built
  // from the full, unfiltered import data (see chartAvailableFiles) so
  // checking one box never removes others from the list. Also drops any
  // selection whose file no longer exists (e.g. the file was removed) so
  // a stale selection can't silently leave the chart looking empty for
  // no visible reason. Symbol selections are dropped the same way in
  // renderMonthlyChart (via buildMonthlyChartLegendHtml reading
  // isSymbolSelected only against symbols that still exist).
  function renderChartFilters() {
    var container = $('dividend-chart-filters');
    if (!container) return;

    var files = chartAvailableFiles();
    var symbols = chartAvailableSymbols();

    Object.keys(chartFilter.files).forEach(function (key) {
      if (!files.some(function (f) { return f.key === key; })) delete chartFilter.files[key];
    });
    Object.keys(chartFilter.symbols).forEach(function (symbol) {
      if (symbols.indexOf(symbol) === -1) delete chartFilter.symbols[symbol];
    });

    if (files.length === 0) {
      container.innerHTML = '';
      return;
    }

    // "View by" -- ex/record date (default) pegs a distribution to the
    // tax year it's actually taxable in (see buildMonthlyChartData's own
    // comment on chartFilter.dateBasis); pay date shows the raw real-
    // world cash timing instead, including a spillover distribution that
    // the ex/record view would move to its real (prior) tax year.
    var html = '<div class="chart-filter-group"><span class="chart-filter-label">View by:</span>' +
      '<label class="chart-filter-item"><input type="radio" name="chart-date-basis" data-filter-type="date-basis" value="ex"' +
      (chartFilter.dateBasis !== 'pay' ? ' checked' : '') + '> Ex/record date</label>' +
      '<label class="chart-filter-item"><input type="radio" name="chart-date-basis" data-filter-type="date-basis" value="pay"' +
      (chartFilter.dateBasis === 'pay' ? ' checked' : '') + '> Pay date</label></div>';

    html += '<div class="chart-filter-group"><span class="chart-filter-label">Files:</span>';
    files.forEach(function (f) {
      html += '<label class="chart-filter-item"><input type="checkbox" data-filter-type="file" value="' + escapeHtml(f.key) + '"' +
        (chartFilter.files[f.key] ? ' checked' : '') + '> ' + escapeHtml(f.label) + '</label>';
    });
    html += '</div>';

    var anySelected = Object.keys(chartFilter.files).length > 0 || Object.keys(chartFilter.symbols).length > 0;
    if (anySelected) {
      html += '<button type="button" id="chart-filter-clear" class="small">Clear filters</button>';
    }

    container.innerHTML = html;
  }

  // Delegated on the (re-rendered-from-scratch-every-time) filter
  // container rather than per-checkbox, so wiring only has to happen
  // once, at init, regardless of how many times renderChartFilters
  // rebuilds the checkboxes themselves.
  function wireChartFilters() {
    var container = $('dividend-chart-filters');
    if (!container) return;

    container.addEventListener('change', function (e) {
      if (e.target.getAttribute('data-filter-type') === 'date-basis') {
        chartFilter.dateBasis = e.target.value;
        renderMonthlyChart();
        return;
      }
      if (e.target.type !== 'checkbox') return;
      if (e.target.checked) chartFilter.files[e.target.value] = true; else delete chartFilter.files[e.target.value];
      renderMonthlyChart();
    });
    container.addEventListener('click', function (e) {
      if (e.target.id !== 'chart-filter-clear') return;
      chartFilter.files = {};
      chartFilter.symbols = {};
      renderMonthlyChart();
    });
  }

  // Delegated on the chart container (rebuilt from scratch every render)
  // so wiring happens once, at init, regardless of how many times the
  // legend/chart itself gets rebuilt. A click on either a legend item or
  // a bar segment toggles that symbol the same way — clicking a bar is
  // just a shortcut for clicking its symbol in the legend.
  function wireChartLegend() {
    var container = $('dividend-chart-container');
    if (!container) return;
    container.addEventListener('click', function (e) {
      var target = e.target.closest ? e.target.closest('[data-legend-symbol], [data-bar-symbol]') : null;
      if (!target) return;
      var symbol = target.getAttribute('data-legend-symbol') || target.getAttribute('data-bar-symbol');
      if (chartFilter.symbols[symbol]) delete chartFilter.symbols[symbol]; else chartFilter.symbols[symbol] = true;
      renderMonthlyChart();
    });
  }

  function renderMonthlyChart() {
    var container = $('dividend-chart-container');
    var summaryContainer = $('dividend-chart-summary');
    if (!container || !summaryContainer) return;

    renderChartFilters();

    var months = buildMonthlyChartData();
    var hasAnyData = months.some(function (m) { return Object.keys(m.actual).length || Object.keys(m.projected).length; });

    if (!hasAnyData) {
      var filtersActive = Object.keys(chartFilter.files).length > 0;
      // Still shown even with nothing else to chart -- this is exactly
      // the case where an estimated spillover exclusion's absence is
      // most confusing (every import this year turns out to be an
      // estimated spillover, so the chart would otherwise look like
      // nothing was ever imported at all).
      container.innerHTML = '<p class="empty-note">' +
        (filtersActive ? 'No dividend/interest data matches the current file filter.' : 'No dividend/interest imports applied yet.') +
        '</p>' + buildMonthlyChartEstimatedSpilloverNoteHtml();
      summaryContainer.innerHTML = '';
      return;
    }

    var symbolOrder = symbolOrderFromMonths(months);
    container.innerHTML = buildMonthlyChartSvg(months, symbolOrder) + buildMonthlyChartLegendHtml(symbolOrder) +
      buildMonthlyChartEstimatedSpilloverNoteHtml();
    summaryContainer.innerHTML = buildMonthlyIncomeTaxSummaryHtml();
  }

  // ---------- monthly capital gains/losses chart ----------
  //
  // Same zero-dependency inline-SVG approach as the dividend chart above,
  // but for realized sale lots instead of income events: a diverging bar
  // per month (gains stacked up from a zero line, losses stacked down),
  // built from the exact lot-level math (Transactions.recognizedLotGain)
  // and duplicate-exclusion (effectiveSaleLots) the real ST/LT totals
  // use, so this view can never show a number the engine wouldn't also
  // count. Its own independent file/symbol filter — same click-the-
  // legend UI as the dividend chart (item 7) — but a separate filter
  // state, since filtering sales and filtering dividends are unrelated
  // questions.

  var cgChartFilter = { files: {}, symbols: {} };

  function isCgFileSelected(fileKey) {
    var selected = Object.keys(cgChartFilter.files);
    return selected.length === 0 || !!cgChartFilter.files[fileKey];
  }

  function isCgSymbolSelected(symbol) {
    var selected = Object.keys(cgChartFilter.symbols);
    return selected.length === 0 || !!cgChartFilter.symbols[symbol];
  }

  function cgAvailableFiles() {
    var seen = {};
    var keys = [];
    effectiveSaleLots().forEach(function (lot) {
      var key = recordFileKey(lot);
      if (seen[key]) return;
      seen[key] = true;
      keys.push(key);
    });
    return keys.map(function (key) {
      var fileMeta = state.imports.importedFiles.filter(function (f) { return f.key === key; })[0];
      return { key: key, label: fileDisplayLabel(fileMeta) };
    }).sort(function (a, b) { return a.label.localeCompare(b.label); });
  }

  function cgAvailableSymbols() {
    var symbols = {};
    effectiveSaleLots().forEach(function (lot) { symbols[lot.symbol || '(unknown)'] = true; });
    return Object.keys(symbols).sort();
  }

  // Symbol selection is NOT applied here, same reasoning as
  // buildMonthlyChartData — every symbol stays available in the legend
  // for the user to add back. Applied only at draw time, in
  // buildCapitalGainsChartSvg.
  //
  // Split into bySymbol (a reported cost basis) and byAssumedSymbol (no
  // reported cost basis -- counted at $0 per recognizedLotGain, same as
  // the real totals, but drawn translucent below) so the chart shows
  // which portion of a month's gain/loss is a confirmed figure versus an
  // assumption -- any brokerage's lot can land in either bucket, not just
  // Vanguard's (see buildPendingCostBasisRow's module comment).
  function buildCapitalGainsChartData() {
    var year = TaxConfig.year;
    var months = [];
    for (var i = 0; i < 12; i++) months.push({ bySymbol: {}, byAssumedSymbol: {} });

    effectiveSaleLots().forEach(function (lot) {
      if (!isCgFileSelected(recordFileKey(lot))) return;
      var symbol = lot.symbol || '(unknown)';
      var ym = parseEventYearMonth(lot.dateSold);
      if (!ym || ym.year !== year) return;
      var bucket = (lot.costBasis == null ? months[ym.month].byAssumedSymbol : months[ym.month].bySymbol);
      bucket[symbol] = (bucket[symbol] || 0) + Transactions.recognizedLotGain(lot);
    });

    return months;
  }

  function symbolOrderFromCgMonths(months) {
    var totals = {};
    months.forEach(function (m) {
      Object.keys(m.bySymbol).forEach(function (s) { totals[s] = (totals[s] || 0) + Math.abs(m.bySymbol[s]); });
      Object.keys(m.byAssumedSymbol).forEach(function (s) { totals[s] = (totals[s] || 0) + Math.abs(m.byAssumedSymbol[s]); });
    });
    return Object.keys(totals).sort(function (a, b) { return totals[b] - totals[a]; });
  }

  function buildCapitalGainsChartSvg(months, symbolOrder) {
    var width = 760, height = 340;
    var fontSize = 10;
    var rightMargin = 10, topMargin = 14, bottomMargin = 28;

    // Scaled (and drawn, below) to only the currently-selected symbols —
    // same reasoning as buildMonthlyChartSvg. Counts both the reported and
    // assumed-$0 portions, since both are drawn (stacked) in the bar.
    var maxMagnitude = 1;
    months.forEach(function (m) {
      var posSum = 0, negSum = 0;
      [m.bySymbol, m.byAssumedSymbol].forEach(function (bySymbol) {
        Object.keys(bySymbol).forEach(function (s) {
          if (!isCgSymbolSelected(s)) return;
          var v = bySymbol[s];
          if (v >= 0) posSum += v; else negSum += -v;
        });
      });
      maxMagnitude = Math.max(maxMagnitude, posSum, negSum);
    });
    var magnitude = Math.pow(10, Math.floor(Math.log(maxMagnitude) / Math.LN10));
    var axisMax = Math.ceil(maxMagnitude / magnitude) * magnitude;

    // leftMargin sized to this chart's own widest label -- the bottom
    // (frac -1) label is the widest since fmtMoney prefixes a negative
    // amount with "-" on top of the "$" (see buildMonthlyChartSvg's
    // identical reasoning for why a fixed margin clips the leading "$"
    // once axisMax reaches 6+ figures).
    var leftMargin = Math.max(60, estimateMoneyLabelWidth(fmtMoney(-axisMax), fontSize) + 16);
    var barAreaHeight = height - topMargin - bottomMargin;
    var zeroY = topMargin + barAreaHeight / 2;
    var barAreaWidth = width - leftMargin - rightMargin;
    var slotWidth = barAreaWidth / 12;
    var barWidth = slotWidth * 0.6;
    var halfHeight = barAreaHeight / 2;

    var svg = '<svg viewBox="0 0 ' + width + ' ' + height + '" xmlns="http://www.w3.org/2000/svg" font-family="sans-serif" font-size="' + fontSize + '">';

    // Gridlines + labels: 0 at the vertical center, +/-axisMax at the
    // top/bottom of each half, +/-half axisMax in between.
    [-1, -0.5, 0, 0.5, 1].forEach(function (frac) {
      var y = zeroY - frac * halfHeight;
      svg += '<line x1="' + leftMargin + '" y1="' + y + '" x2="' + (width - rightMargin) + '" y2="' + y + '" stroke="' +
        (frac === 0 ? '#999' : '#e0e0e0') + '" stroke-width="1"/>';
      svg += '<text x="' + (leftMargin - 8) + '" y="' + (y + 3) + '" text-anchor="end" fill="#666">' + fmtMoney(axisMax * frac) + '</text>';
    });

    months.forEach(function (m, i) {
      var x = leftMargin + i * slotWidth + (slotWidth - barWidth) / 2;
      var posCursor = zeroY;
      var negCursor = zeroY;

      // Reported-cost-basis portion first (solid), then the assumed-$0
      // portion stacked on top of it (translucent) -- same two-pass,
      // shared-cursor approach as buildMonthlyChartSvg's actual/projected
      // split, just applied to the diverging gain/loss cursors here.
      function drawCgPass(bySymbol, opacity, titleSuffix) {
        symbolOrder.forEach(function (symbol) {
          if (!isCgSymbolSelected(symbol)) return;
          var amount = bySymbol[symbol];
          if (!amount) return;
          var color = CHART_PALETTE[symbolOrder.indexOf(symbol) % CHART_PALETTE.length];
          var segHeight = (Math.abs(amount) / axisMax) * halfHeight;
          var opacityAttr = opacity == null ? '' : ' fill-opacity="' + opacity + '"';
          if (amount > 0) {
            svg += '<rect class="chart-bar-segment" data-bar-symbol="' + escapeHtml(symbol) + '" x="' + x + '" y="' + (posCursor - segHeight) + '" width="' + barWidth + '" height="' + segHeight +
              '" fill="' + color + '"' + opacityAttr + '><title>' + escapeHtml(symbol) + ' — ' + CHART_MONTH_LABELS[i] + titleSuffix + ': ' + fmtMoney(amount) + '</title></rect>';
            posCursor -= segHeight;
          } else {
            svg += '<rect class="chart-bar-segment" data-bar-symbol="' + escapeHtml(symbol) + '" x="' + x + '" y="' + negCursor + '" width="' + barWidth + '" height="' + segHeight +
              '" fill="' + color + '"' + opacityAttr + '><title>' + escapeHtml(symbol) + ' — ' + CHART_MONTH_LABELS[i] + titleSuffix + ': ' + fmtMoney(amount) + '</title></rect>';
            negCursor += segHeight;
          }
        });
      }

      drawCgPass(m.bySymbol, null, '');
      drawCgPass(m.byAssumedSymbol, 0.35, ' (cost basis not reported, assumed $0)');

      svg += '<text x="' + (x + barWidth / 2) + '" y="' + (height - bottomMargin + 14) + '" text-anchor="middle" fill="#666">' + CHART_MONTH_LABELS[i] + '</text>';
    });

    svg += '</svg>';
    return svg;
  }

  function buildCapitalGainsChartLegendHtml(symbolOrder) {
    if (symbolOrder.length === 0) return '';
    var html = '<div class="chart-legend">';
    symbolOrder.forEach(function (symbol, i) {
      var color = CHART_PALETTE[i % CHART_PALETTE.length];
      html += '<button type="button" class="chart-legend-item' + (isCgSymbolSelected(symbol) ? '' : ' deselected') +
        '" data-legend-symbol="' + escapeHtml(symbol) + '"><span class="chart-swatch" style="background:' + color + '"></span>' +
        escapeHtml(symbol) + '</button>';
    });
    html += '</div><p class="muted" style="margin-top:0.25rem;">Gains stack above the zero line, losses below; the translucent portion of a bar is a sale with no reported cost basis (any brokerage) -- still counted here, and in the totals below, at an assumed $0 (a Vanguard sale with no lot detail yet also defaults to short-term) until you fill in a cost basis, an acquisition date, or lot detail in Transaction Detail below.</p>';
    return html;
  }

  function buildCapitalGainsTaxSummaryHtml() {
    var totals = Transactions.aggregateSaleLots(effectiveSaleLots());
    var html = '<table><tr><th></th><th class="num">Total</th></tr>';
    html += '<tr><td>Short-term gain/(loss)</td><td class="num">' + fmtMoney(totals.shortTermCapitalGainLoss) + '</td></tr>';
    html += '<tr><td>Long-term gain/(loss)</td><td class="num">' + fmtMoney(totals.longTermCapitalGainLoss) + '</td></tr>';
    html += '</table>';
    return html;
  }

  // Files-only filter panel, same pattern as the dividend chart's (see
  // renderChartFilters) — symbol filtering lives on the legend itself.
  function renderCapitalGainsChartFilters() {
    var container = $('capital-gains-chart-filters');
    if (!container) return;

    var files = cgAvailableFiles();
    var symbols = cgAvailableSymbols();

    Object.keys(cgChartFilter.files).forEach(function (key) {
      if (!files.some(function (f) { return f.key === key; })) delete cgChartFilter.files[key];
    });
    Object.keys(cgChartFilter.symbols).forEach(function (symbol) {
      if (symbols.indexOf(symbol) === -1) delete cgChartFilter.symbols[symbol];
    });

    if (files.length === 0) {
      container.innerHTML = '';
      return;
    }

    var html = '<div class="chart-filter-group"><span class="chart-filter-label">Files:</span>';
    files.forEach(function (f) {
      html += '<label class="chart-filter-item"><input type="checkbox" data-filter-type="file" value="' + escapeHtml(f.key) + '"' +
        (cgChartFilter.files[f.key] ? ' checked' : '') + '> ' + escapeHtml(f.label) + '</label>';
    });
    html += '</div>';

    var anySelected = Object.keys(cgChartFilter.files).length > 0 || Object.keys(cgChartFilter.symbols).length > 0;
    if (anySelected) {
      html += '<button type="button" id="cg-chart-filter-clear" class="small">Clear filters</button>';
    }

    container.innerHTML = html;
  }

  function wireCapitalGainsChartFilters() {
    var container = $('capital-gains-chart-filters');
    if (!container) return;

    container.addEventListener('change', function (e) {
      if (e.target.type !== 'checkbox') return;
      if (e.target.checked) cgChartFilter.files[e.target.value] = true; else delete cgChartFilter.files[e.target.value];
      renderCapitalGainsChart();
    });
    container.addEventListener('click', function (e) {
      if (e.target.id !== 'cg-chart-filter-clear') return;
      cgChartFilter.files = {};
      cgChartFilter.symbols = {};
      renderCapitalGainsChart();
    });
  }

  // Same "bar click is a shortcut for the legend click" wiring as
  // wireChartLegend above.
  function wireCapitalGainsChartLegend() {
    var container = $('capital-gains-chart-container');
    if (!container) return;
    container.addEventListener('click', function (e) {
      var target = e.target.closest ? e.target.closest('[data-legend-symbol], [data-bar-symbol]') : null;
      if (!target) return;
      var symbol = target.getAttribute('data-legend-symbol') || target.getAttribute('data-bar-symbol');
      if (cgChartFilter.symbols[symbol]) delete cgChartFilter.symbols[symbol]; else cgChartFilter.symbols[symbol] = true;
      renderCapitalGainsChart();
    });
  }

  function renderCapitalGainsChart() {
    var container = $('capital-gains-chart-container');
    var summaryContainer = $('capital-gains-chart-summary');
    if (!container || !summaryContainer) return;

    renderCapitalGainsChartFilters();

    var months = buildCapitalGainsChartData();
    var hasAnyData = months.some(function (m) { return Object.keys(m.bySymbol).length > 0 || Object.keys(m.byAssumedSymbol).length > 0; });

    if (!hasAnyData) {
      var filtersActive = Object.keys(cgChartFilter.files).length > 0;
      container.innerHTML = '<p class="empty-note">' +
        (filtersActive ? 'No capital gains/losses data matches the current file filter.' : 'No sale/closed-lot imports applied yet.') +
        '</p>';
      summaryContainer.innerHTML = '';
      return;
    }

    var symbolOrder = symbolOrderFromCgMonths(months);
    container.innerHTML = buildCapitalGainsChartSvg(months, symbolOrder) + buildCapitalGainsChartLegendHtml(symbolOrder);
    summaryContainer.innerHTML = buildCapitalGainsTaxSummaryHtml();
  }

  // ---------- file imports ----------
  //
  // One batch input accepts any mix of brokerage CSVs; each file's header
  // row (or, for Vanguard, any row — its transaction table isn't at a
  // fixed offset) is matched against the known export formats below
  // rather than relying on which upload button was used. A file that
  // matches none of them is flagged, never guessed at — same "flag
  // rather than guess" rule the adapters themselves follow.

  // Each brokerage adapter owns its own format registry (key, label,
  // detect, parse) — see adapter-fidelity.js's FORMATS comment. ui.js just
  // lists which adapter modules exist and iterates whatever they declare,
  // so adding a new brokerage/format never means editing this file beyond
  // this one list (plus a <script> tag in index.html/tests.html). Safe
  // regardless of list order: each brokerage's detection signatures are
  // distinct column names chosen specifically not to collide with another
  // brokerage's, so at most one format in the whole registry ever matches
  // a given file.
  //
  // AdapterDividendSchedule is deliberately NOT here -- that format has
  // its own dedicated upload box (Dividend Projections' Dividend Yield &
  // Schedule subsection, see wireDividendScheduleFileImports) now that
  // dividend-schedule imports are kept separate from brokerage ones, so
  // this box's own detection/parsing goes straight to that adapter module
  // instead of through this shared registry.
  var ADAPTER_MODULES = [AdapterFidelity, AdapterSchwab, AdapterVanguard, AdapterDownloadHistory, AdapterEtradeGainLoss];

  function buildFormatRegistry() {
    var registry = [];
    ADAPTER_MODULES.forEach(function (adapterModule) {
      (adapterModule.formats || []).forEach(function (format) { registry.push(format); });
    });
    return registry;
  }
  var FORMAT_REGISTRY = buildFormatRegistry();

  function findFormat(key) {
    for (var i = 0; i < FORMAT_REGISTRY.length; i++) {
      if (FORMAT_REGISTRY[i].key === key) return FORMAT_REGISTRY[i];
    }
    return null;
  }

  // Every cell of every parsed row (not just row 0), shared by every
  // format-detection call below -- because Schwab's gain/loss export has
  // a title row before its header, and Vanguard's transaction table sits
  // below a holdings table of unknown length in the same file.
  function csvCells(csvText) {
    var rows = Csv.parseCsv(csvText);
    var cells = {};
    rows.forEach(function (r) {
      r.forEach(function (c) { cells[(c || '').trim()] = true; });
    });
    return cells;
  }

  function detectFileFormat(csvText) {
    var cells = csvCells(csvText);
    for (var i = 0; i < FORMAT_REGISTRY.length; i++) {
      if (FORMAT_REGISTRY[i].detect(cells)) return FORMAT_REGISTRY[i].key;
    }
    return null;
  }

  // Tags every record a parse produced with where it came from — the
  // source file (for grouping Transaction Detail by file, item request
  // #1) and its raw line (for the "jump back to the original row" pointer
  // on unrecognized rows) — so adapters themselves never need to know
  // about files, hashes, or display concerns at all.
  function tagRecordsWithSource(records, fileMeta, rawLines) {
    return (records || []).map(function (r) {
      r.sourceFile = fileMeta.filename;
      r.sourceFileKey = fileMeta.key;
      if (r.sourceRowIndex !== undefined && r.sourceRowIndex !== null) {
        r.sourceRawLine = rawLines[r.sourceRowIndex];
      }
      // A stable identity for per-transaction Remove/Undo (see
      // removeTransactionRecord), and a snapshot of every field exactly as
      // imported, for per-transaction Revert (see revertRecord) -- taken
      // once, here, the only place a record is first created from a file.
      r.recordId = 'rec' + (nextUndoId++);
      r._original = Object.assign({}, r);
      return r;
    });
  }

  function mergeImportResult(result, fileMeta, rawLines) {
    if (result.lots) state.imports.saleLots = state.imports.saleLots.concat(tagRecordsWithSource(result.lots, fileMeta, rawLines));
    if (result.incomeEvents) state.imports.incomeEvents = state.imports.incomeEvents.concat(tagRecordsWithSource(result.incomeEvents, fileMeta, rawLines));
    if (result.treasuryBuys) state.imports.treasuryBuys = state.imports.treasuryBuys.concat(tagRecordsWithSource(result.treasuryBuys, fileMeta, rawLines));
    if (result.treasuryRedemptions) state.imports.treasuryRedemptions = state.imports.treasuryRedemptions.concat(tagRecordsWithSource(result.treasuryRedemptions, fileMeta, rawLines));
    if (result.warnings) state.imports.adapterWarnings = state.imports.adapterWarnings.concat(result.warnings);
    if (result.needsCostBasis) state.imports.pendingVanguardCostBasis = state.imports.pendingVanguardCostBasis.concat(tagRecordsWithSource(result.needsCostBasis, fileMeta, rawLines));
    if (result.dividendSchedule) {
      // Not an array of records, so tagRecordsWithSource doesn't apply —
      // tag each symbol's entry with the file it came from directly.
      // Re-importing a symbol (e.g. a refreshed schedule pull) replaces
      // its entry rather than accumulating duplicate history.
      Object.keys(result.dividendSchedule).forEach(function (symbol) {
        var entry = result.dividendSchedule[symbol];
        entry.sourceFile = fileMeta.filename;
        entry.sourceFileKey = fileMeta.key;
        state.imports.dividendSchedule[symbol] = entry;
      });
    }
    if (result.crossCheck) {
      state.imports.taxSummaryCrossChecks = state.imports.taxSummaryCrossChecks.concat([
        Object.assign({}, result.crossCheck, { sourceFile: fileMeta.filename, sourceFileKey: fileMeta.key })
      ]);
    }
  }

  // Re-runs format-detect + parse + merge against a file's own stored raw
  // text (fileMeta.rawText), through whatever adapter code is live right
  // now -- the one place both a fresh import (handleOneImportedFile) and
  // a from-scratch reload (reloadImportedFileRecords) funnel through, so
  // the two can never drift apart. Returns false if the stored text no
  // longer matches any known format -- shouldn't happen, since it
  // matched once already at original import time, but a reload calling
  // this shouldn't throw over it either.
  function reparseFileIntoState(fileMeta) {
    var text = fileMeta.rawText;
    var formatKey = detectFileFormat(text);
    if (!formatKey) return false;
    var format = findFormat(formatKey);
    var result = format.parse(text);
    fileMeta.formatLabel = result.detectedLabel || format.label;
    mergeImportResult(result, fileMeta, Csv.splitRawLines(text));
    return true;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Each file's uniqueness key is its name + a SHA-256 of its exact bytes
  // (see hashArrayBuffer) — re-dropping an identical file is caught and
  // skipped before it ever reaches an adapter, so re-importing by mistake
  // can't double-count anything. The same filename with *different*
  // content (e.g. a corrected re-export) is NOT treated as a duplicate —
  // it gets a new key and is imported normally, just called out in the
  // log so it doesn't look like a double-count if you weren't expecting it.
  function handleOneImportedFile(filename, buffer, logLines, done) {
    hashArrayBuffer(buffer).then(function (hashHex) {
      var key = filename + '::' + hashHex;
      var text = new TextDecoder('utf-8').decode(buffer);
      var formatKey = detectFileFormat(text);
      if (!formatKey) {
        // A dividend-schedule CSV doesn't match any brokerage format here
        // by design (see ADAPTER_MODULES' own comment) -- caught
        // separately so dropping one in the wrong box points at the
        // right one instead of just saying "unrecognized."
        if (AdapterDividendSchedule.formats[0].detect(csvCells(text))) {
          logLines.push('<div class="log-bad">' + escapeHtml(filename) + ': this is a dividend-schedule CSV — drop it in the Dividend Yield &amp; Schedule upload box (under Dividend Projections) instead, not here.</div>');
        } else {
          logLines.push('<div class="log-bad">' + escapeHtml(filename) + ': unrecognized format — not imported. ' +
            '(Doesn\'t match a known Fidelity, Schwab, Vanguard, or Morgan Stanley/E*TRADE export layout.)</div>');
          state.imports.adapterWarnings.push('Import: "' + filename + '" did not match any known brokerage export format and was skipped.');
        }
        done();
        return;
      }

      var alreadyImported = state.imports.importedFiles.filter(function (f) { return f.key === key; })[0];
      if (alreadyImported) {
        logLines.push('<div class="log-bad">' + escapeHtml(filename) + ': identical to a file already imported (' +
          escapeHtml(alreadyImported.formatLabel) + ', imported ' + escapeHtml(alreadyImported.importedAt) +
          ') — skipped so it isn\'t double-counted.</div>');
        done();
        return;
      }
      var sameNameDifferentContent = state.imports.importedFiles.some(function (f) { return f.filename === filename && f.hash !== hashHex; });

      var fileMeta = { key: key, filename: filename, hash: hashHex, formatLabel: findFormat(formatKey).label, importedAt: new Date().toLocaleString() };
      fileMeta.rawText = text;
      state.imports.importedFiles.push(fileMeta);
      reparseFileIntoState(fileMeta);
      logLines.push('<div class="log-ok">' + escapeHtml(filename) + ': detected as ' + escapeHtml(fileMeta.formatLabel) + '.' +
        (sameNameDifferentContent ? ' (Same filename as an earlier import but different content — treated as a separate file, not a duplicate; both are included.)' : '') +
        '</div>');
      done();
    });
  }

  function processImportBatch(files) {
    if (files.length === 0) return;
    var logLines = [];
    var remaining = files.length;

    function fileDone() {
      remaining--;
      if (remaining === 0) {
        $('import-log').innerHTML = logLines.join('');
        // Every dropped file is applied immediately -- see applyImports'
        // own comment for why there's no separate "Apply Imports" step to
        // wait for anymore. applyImports() already covers every render
        // fileDone() used to call by hand here (renderTransactionDetail,
        // renderMonthlyChart, ...) plus writing the real input fields and
        // recompute()/saveState(), so there's nothing left to do after it
        // but update the log above.
        applyImports();
      }
    }

    files.forEach(function (file) {
      var reader = new FileReader();
      reader.onload = function (e) {
        handleOneImportedFile(file.name, e.target.result, logLines, fileDone);
      };
      reader.onerror = function () {
        logLines.push('<div class="log-bad">' + escapeHtml(file.name) + ': could not be read.</div>');
        fileDone();
      };
      reader.readAsArrayBuffer(file);
    });
  }

  // Parallel to handleOneImportedFile/processImportBatch above, but for
  // the Dividend Yield & Schedule upload box: only ever this one format,
  // so it talks to AdapterDividendSchedule directly instead of going
  // through the shared brokerage FORMAT_REGISTRY, and its dedupe registry
  // (state.imports.dividendScheduleFiles) is its own, separate from
  // importedFiles. Unlike a brokerage export, re-dropping an identical
  // file is NOT skipped as a duplicate: a dividend schedule is merged by
  // per-symbol replace (see mergeImportResult), so reprocessing identical
  // bytes is always harmless, and skipping it would permanently mask a
  // symbol removed from the table below -- dropping the exact same CSV
  // again (e.g. a re-run of the fetch script on a day nothing changed)
  // should put that symbol back, same as re-importing a brokerage file
  // un-masks whatever was removed from it.
  function handleOneDividendScheduleFile(filename, buffer, logLines, done) {
    hashArrayBuffer(buffer).then(function (hashHex) {
      var key = filename + '::' + hashHex;
      var text = new TextDecoder('utf-8').decode(buffer);
      var format = AdapterDividendSchedule.formats[0];
      if (!format.detect(csvCells(text))) {
        logLines.push('<div class="log-bad">' + escapeHtml(filename) + ': not recognized as a dividend-schedule CSV (scripts/fetch_dividend_schedule.py output expected) — not imported.</div>');
        done();
        return;
      }

      var alreadyImported = state.imports.dividendScheduleFiles.filter(function (f) { return f.key === key; })[0];
      var fileMeta = alreadyImported || { key: key, filename: filename, hash: hashHex, importedAt: new Date().toLocaleString() };
      fileMeta.rawText = text;
      if (!alreadyImported) state.imports.dividendScheduleFiles.push(fileMeta);
      mergeImportResult(format.parse(text), fileMeta, Csv.splitRawLines(text));
      logLines.push('<div class="log-ok">' + escapeHtml(filename) + ': detected as Dividend Schedule.' +
        (alreadyImported ? ' (Identical to a previous import — re-merged, so any symbols removed from the table below are back; remove them again if still unwanted.)' : '') +
        '</div>');
      done();
    });
  }

  function processDividendScheduleImportBatch(files) {
    if (files.length === 0) return;
    var logLines = [];
    var remaining = files.length;

    function fileDone() {
      remaining--;
      if (remaining === 0) {
        $('dividend-schedule-import-log').innerHTML = logLines.join('');
        applyImports();
      }
    }

    files.forEach(function (file) {
      var reader = new FileReader();
      reader.onload = function (e) {
        handleOneDividendScheduleFile(file.name, e.target.result, logLines, fileDone);
      };
      reader.onerror = function () {
        logLines.push('<div class="log-bad">' + escapeHtml(file.name) + ': could not be read.</div>');
        fileDone();
      };
      reader.readAsArrayBuffer(file);
    });
  }

  function wireFileImports() {
    var input = $('file-batch');
    var dropzone = $('import-dropzone');

    input.addEventListener('change', function () {
      processImportBatch(Array.prototype.slice.call(input.files));
      input.value = ''; // allow re-selecting the same file(s) later without needing a different name
    });

    dropzone.addEventListener('click', function () { input.click(); });

    ['dragenter', 'dragover'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', function (e) {
      var files = e.dataTransfer ? Array.prototype.slice.call(e.dataTransfer.files) : [];
      processImportBatch(files);
    });
  }

  // Same wiring as wireFileImports above, pointed at the Dividend Yield &
  // Schedule upload box instead.
  function wireDividendScheduleFileImports() {
    var input = $('dividend-schedule-file-batch');
    var dropzone = $('dividend-schedule-dropzone');

    input.addEventListener('change', function () {
      processDividendScheduleImportBatch(Array.prototype.slice.call(input.files));
      input.value = '';
    });

    dropzone.addEventListener('click', function () { input.click(); });

    ['dragenter', 'dragover'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach(function (evt) {
      dropzone.addEventListener(evt, function (e) {
        e.preventDefault();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone.addEventListener('drop', function (e) {
      var files = e.dataTransfer ? Array.prototype.slice.call(e.dataTransfer.files) : [];
      processDividendScheduleImportBatch(files);
    });
  }

  // Summing many small decimal share counts (every childLot's shares,
  // below) can leave a float-noise residual either way -- a dust-sized
  // one even once they've fully covered the sale (e.g.
  // 3.637978807091713e-12, read as exactly covered instead of "...of
  // 21348.183 shares not yet covered" -- the user, 2026-12-09: "a little
  // ridiculous... treat this as zero"), or a long repeating-decimal tail
  // on a genuinely uncovered remainder (0.0030000000006118 instead of
  // 0.003). Rounding to 6 decimal places clears both -- comfortably below
  // any real brokerage export's share precision (a few decimal places at
  // most), so no genuine fractional share is lost. Shared by the Sales
  // table's own uncovered-shares note, above.
  function roundShares(n) {
    return Math.round(n * 1e6) / 1e6;
  }

  // A pending Vanguard sale (no cost basis in the export — see
  // adapter-vanguard.js) is treated as a valid transaction at $0 cost
  // basis, not excluded from the real totals, per the user (2026-12-03):
  // the point is to flag the sales worth going back to fix, not to
  // understate the tax exposure by leaving them out. It has no
  // acquisition date either, so term defaults to 'ST' (the higher-tax
  // assumption) unless the user fills in item-level `costBasis`/`term`/
  // `dateAcquired`, or splits it into dated `childLots` (see
  // pendingItemErrors below for their validation) — see
  // buildPendingCostBasisRow for where those fields get edited.
  //
  // A childLots entry only counts once it has `shares > 0`; its own
  // `dateAcquired`/`costBasis` are each optional and fall back to the
  // same $0/'ST' defaults as the item itself. Any shares not covered by
  // (valid) child lots become one more $0/item-level-term lot for the
  // remainder — so partial lot detail is reflected immediately, not
  // just a fully-filled-in breakdown.
  function deriveLotsFromPendingItem(item) {
    var soldDate = Transactions.parseDateFlexible(item.dateSold);
    // Math.abs() defensively, not just trusting the adapter: a sale's
    // share count is never negative (see adapter-vanguard.js's own
    // Math.abs() on Vanguard's negative-for-a-Sell Shares column), but a
    // pendingVanguardCostBasis item persisted before that adapter fix
    // existed still carries the old negative value in some users'
    // localStorage, with no migration step that would otherwise correct
    // it -- a negative shares count makes remainingShares below clamp to
    // 0, so the sale silently derives zero lots and contributes nothing
    // to the real totals despite still showing its proceeds in the Sales
    // table/chart (both read the item directly). Same root cause as the
    // adapter fix (46bd879), just for data that predates it rather than
    // a fresh import.
    var shares = item.shares != null ? Math.abs(item.shares) : item.shares;
    var proceedsPerShare = shares ? item.proceeds / shares : 0;
    var childLots = item.childLots || [];

    var rawShareSum = 0;
    childLots.forEach(function (c) { if (c.shares > 0) rawShareSum += c.shares; });
    var overflow = shares != null && rawShareSum > shares + 1e-9;

    var lots = [];
    var allocatedShares = 0;
    if (!overflow) {
      childLots.forEach(function (c) {
        if (!(c.shares > 0)) return;
        var acquiredDate = c.dateAcquired ? Transactions.parseDateFlexible(c.dateAcquired) : null;
        if (acquiredDate && soldDate && acquiredDate > soldDate) return; // invalid — its shares fall into the remainder below
        allocatedShares += c.shares;
        lots.push({
          symbol: item.symbol, dateAcquired: c.dateAcquired || '', dateSold: item.dateSold,
          proceeds: c.shares * proceedsPerShare, costBasis: c.costBasis == null ? null : c.costBasis,
          term: Transactions.computeHoldingTerm(c.dateAcquired, item.dateSold) || 'ST',
          sourceFileKey: item.sourceFileKey
        });
      });
    }

    var remainingShares = roundShares(Math.max(0, (shares || 0) - allocatedShares));
    if (remainingShares > 0) {
      lots.push({
        symbol: item.symbol, dateAcquired: item.dateAcquired || '', dateSold: item.dateSold,
        proceeds: remainingShares * proceedsPerShare,
        costBasis: item.costBasis != null ? item.costBasis : null,
        term: item.term || Transactions.computeHoldingTerm(item.dateAcquired, item.dateSold) || 'ST',
        sourceFileKey: item.sourceFileKey
      });
    }

    return lots;
  }

  // Every distinct term actually in effect across one pending item's
  // lots, exactly as deriveLotsFromPendingItem computes them -- one
  // shared helper so the Sales table's Term column and
  // buildPendingCostBasisRow's own "Mixed" note can never drift from
  // what the real totals use. More than one distinct value means the
  // sale spans both short- and long-term holding periods (the user,
  // 2026-12-08: "a 'Mixed' option for term").
  function pendingItemTerms(item) {
    var terms = [];
    deriveLotsFromPendingItem(item).forEach(function (l) {
      if (terms.indexOf(l.term) === -1) terms.push(l.term);
    });
    return terms;
  }

  // Validation errors for one pending item's lot detail — "quantity adds
  // up" and "acquisition dates can't be after the sale date", per the user
  // (2026-12-03). Surfaced in the UI (renderTransactionDetail); an item
  // with errors still contributes lots via deriveLotsFromPendingItem
  // above (the invalid pieces just fall back to their defaults), so a
  // typo never silently removes a sale from the real totals.
  function pendingItemErrors(item) {
    var errors = [];
    var soldDate = Transactions.parseDateFlexible(item.dateSold);

    if (item.dateAcquired) {
      var topAcquired = Transactions.parseDateFlexible(item.dateAcquired);
      if (topAcquired && soldDate && topAcquired > soldDate) errors.push('Date acquired is after the sale date.');
    }

    // Unlike a real brokerage-reported saleLot (see saleLotTermConflict),
    // there's no authoritative term here to defer to -- Vanguard never
    // reported one, which is the entire reason this pending-item flow
    // exists -- so any disagreement between an explicitly-chosen item.term
    // and what the dates actually indicate is always worth flagging, not
    // just once dates have been edited (the user, 2026-12-08: "the long-
    // term/short-term selector didn't update according to my acquired
    // date... highlight the conflict").
    if (item.term) {
      var computedTopTerm = Transactions.computeHoldingTerm(item.dateAcquired, item.dateSold);
      if (computedTopTerm && computedTopTerm !== item.term) {
        errors.push('Term is set to ' + (item.term === 'LT' ? 'Long-term' : 'Short-term') + ', but the acquired (' +
          item.dateAcquired + ') and sold (' + item.dateSold + ') dates indicate ' +
          (computedTopTerm === 'LT' ? 'long-term' : 'short-term') + ' -- update one or the other.');
      }
    }

    var childLots = item.childLots || [];
    var shareSum = 0;
    childLots.forEach(function (c, i) {
      if (!(c.shares > 0)) return;
      shareSum += c.shares;
      if (c.dateAcquired) {
        var acquiredDate = Transactions.parseDateFlexible(c.dateAcquired);
        if (acquiredDate && soldDate && acquiredDate > soldDate) errors.push('Lot ' + (i + 1) + ': acquired after the sale date.');
      }
    });
    // Math.abs() for the same reason as deriveLotsFromPendingItem's own
    // -- a persisted item predating the Vanguard negative-Shares adapter
    // fix (46bd879) still carries a negative item.shares.
    var shares = item.shares != null ? Math.abs(item.shares) : item.shares;
    if (shares != null && shareSum > shares + 1e-9) {
      errors.push('Lots add up to ' + shareSum + ' shares, more than the ' + shares + ' sold — reduce one before it counts.');
    }

    return errors;
  }

  // Shared by applyImports (the real totals) and the capital-gains chart
  // (ui-only view) so a lot flagged as a cross-file duplicate and not
  // overridden, or a pending Vanguard sale's derived lots, are included
  // in both consistently — see computeSuspectedDuplicates' module
  // comment and deriveLotsFromPendingItem above.
  function effectiveSaleLots() {
    var flaggedDuplicates = computeSuspectedDuplicates();
    var excludedLots = flaggedDuplicates.filter(isDuplicateExcluded).map(function (f) { return f.lot; });
    var pendingDerivedLots = [];
    state.imports.pendingVanguardCostBasis.forEach(function (item) {
      pendingDerivedLots = pendingDerivedLots.concat(deriveLotsFromPendingItem(item));
    });
    return state.imports.saleLots.concat(state.imports.resolvedVanguardLots)
      .filter(function (lot) { return excludedLots.indexOf(lot) === -1; })
      .concat(pendingDerivedLots);
  }

  // Projected dividend income is never stored permanently in
  // state.imports.incomeEvents — it's recomputed here from the raw
  // imported schedule (state.imports.dividendSchedule) against whatever
  // shares/value are currently in the Holdings table, every time
  // applyImports() runs. That's what makes editing a holding's shares
  // take effect immediately, with no need to re-run
  // scripts/fetch_dividend_schedule.py.
  // The Dividend Projection Start Date field (see index.html's
  // #section-dividend-projections) -- a plain 'YYYY-MM-DD' string straight
  // from the <input type="date">, or '' if somehow unset (treated as "no
  // filtering" by both projectHoldings and renderDividendScheduleTable
  // below, same as before this field existed).
  function dividendProjectionStartDate() {
    var el = $('dividend-projection-start-date');
    return el ? el.value : '';
  }

  function projectDividendIncomeEvents() {
    return Dividends.projectHoldings(state.imports.dividendSchedule, state.holdings, dividendProjectionStartDate());
  }

  // Read-only view of the raw imported schedule itself (every symbol
  // fetch_dividend_schedule.py was given, not just current holdings) —
  // each symbol's inferred distribution frequency, trailing annualized
  // yield, and next (or last known) ex/pay date. Purely informational:
  // nothing here feeds the tax totals, which is why it's rendered
  // straight off state.imports.dividendSchedule rather than going
  // through projectDividendIncomeEvents/Dividends.projectHoldings.
  function renderDividendScheduleTable() {
    var container = $('dividend-schedule-view');
    var schedule = state.imports.dividendSchedule;
    var startDate = dividendProjectionStartDate();

    // Self-heal: if a symbol was re-imported, it's live again -- drop its
    // stale removed-placeholder rather than show both a live and a
    // grayed-out row for the same symbol.
    Object.keys(removedDividendScheduleEntries).forEach(function (symbol) {
      if (schedule[symbol]) delete removedDividendScheduleEntries[symbol];
    });

    var liveSymbols = Object.keys(schedule).sort();
    var removedSymbols = Object.keys(removedDividendScheduleEntries).sort();

    if (liveSymbols.length === 0 && removedSymbols.length === 0) {
      container.innerHTML = '<p class="empty-note">No dividend-schedule CSV imported yet — see the command above.</p>';
      return;
    }

    // Last actual dividend transaction date on record for this symbol
    // (from imported brokerage files, not the schedule CSV) -- shown
    // alongside "no projected distributions remaining" so that message
    // doesn't read as if the symbol never pays at all, and (see rowHtml
    // below) to tell an occurred=true schedule entry that's actually
    // been imported already from one that hasn't. brokerage === 'projected'
    // entries are excluded -- those are this very same schedule's own
    // synthetic projections (see projectDividendIncomeEvents), regenerated
    // on every applyImports() call, not a real import; counting them here
    // would make a symbol's schedule always look "covered" by itself.
    function lastDividendDateForSymbol(symbol) {
      var latest = null;
      state.imports.incomeEvents.forEach(function (e) {
        if (e._removed) return;
        if (e.brokerage === 'projected') return;
        if (e.category !== 'ordinary_dividend' && e.category !== 'qualified_dividend') return;
        if ((e.symbol || '').trim().toUpperCase() !== symbol) return;
        var iso = toIsoDateForInput(e.date);
        if (iso && (!latest || iso > latest)) latest = iso;
      });
      return latest;
    }

    function rowHtml(symbol, s, removed) {
      // Filtered the same way Dividends.projectHoldings filters the tax
      // totals (see its own comment) -- so this read-only table always
      // shows exactly what's being counted, not a stale "as of whenever
      // the script ran" list. The full, unfiltered list spans the whole
      // tax year (occurred=true entries are real history that already
      // happened, occurred=false ones are this cadence's projection of
      // what's still to come) -- moving the Dividend Projection Start
      // Date earlier in the year reveals the occurred=true ones.
      var upcoming = (s.upcoming || []).filter(function (d) { return !startDate || d.date >= startDate; });
      var lastDate = lastDividendDateForSymbol(symbol);
      // A 'next-year' status symbol's NEXT future occurrence lands after
      // this tax year -- worth noting regardless of whether any
      // already-occurred entries are also showing above it, so it's
      // clear that date is excluded by design, not an oversight.
      var nextYearNote = (s.status === 'next-year' && s.payDate)
        ? '<div class="muted">Next known distribution: ' + escapeHtml(s.payDate) + (s.amountPerShare != null ? ' (' + fmtMoney(s.amountPerShare) + '/share)' : '') + ' — lands next year, not counted toward this tax year.</div>'
        : '';
      // lastDate comes from actual imported transactions, not this
      // schedule data, so when it's on/after startDate it does NOT mean
      // "no distributions on or after startDate" is wrong -- it means
      // the schedule data (fetch_dividend_schedule.py's history pull)
      // simply hasn't caught up with a distribution the brokerage
      // import already has. Worded separately so the two don't read as
      // contradicting each other (the user, 2026-12-06: "this message
      // doesn't make sense").
      var listHtml = (upcoming.length === 0
        ? '<span class="muted">No distributions in the schedule data' + (startDate ? ' on or after ' + escapeHtml(startDate) : '') + ' this year.' +
            (lastDate
              ? (startDate && lastDate >= startDate
                  ? ' (A dividend transaction for this symbol was imported for ' + escapeHtml(lastDate) + ' -- that\'s from your actual imports, not reflected in this schedule data yet; re-running the fetch script may pick it up.)'
                  : ' Last distribution was on ' + escapeHtml(lastDate) + '.')
              : '') + '</span>'
        : '<ul class="dividend-upcoming-list">' + upcoming.map(function (d) {
            var pct = (s.price && d.amount != null) ? fmtPct(d.amount / s.price) : null;
            // An imported dividend dated on/after this one covers it --
            // same "catch up" comparison as the lastDate >= startDate
            // check above, just per-distribution instead of for the
            // whole symbol. Without this, every occurred=true entry
            // warned "not yet imported?" even once the real transaction
            // for it had actually been imported, since this used to
            // ignore lastDate entirely and tag every occurred entry the
            // same way regardless of what had or hadn't been imported.
            var occurredTag = (d.occurred && !(lastDate && lastDate >= d.date)) ? ' <span class="muted">(already happened — not yet imported?)</span>' : '';
            // `date` is still the one date used for the real tax totals
            // (see dividends.js's projectHoldings) -- the OTHER date
            // (exDate for a projected entry, payDate for an occurred one)
            // is shown alongside it only when it's actually known and
            // differs, so a distribution near a tax-year boundary shows
            // which date governs it without implying false precision for
            // every ordinary entry where the two coincide (the user,
            // 2026-12-08: "we only list Pay Date, which can be confusing
            // ... trying to figure out why a dividend is being included").
            // Either way, `date` itself is always labeled Ex or Pay (never
            // shown bare) -- which one it is depends on `occurred`, same
            // as fetch_dividend_schedule.py's own date field (see
            // project_symbol's docstring there), and a bare date left the
            // reader no way to tell which it was (the user, 2026-12-08:
            // "for the records without an ex/pay label, it's not clear
            // what the date is").
            var otherDate = d.occurred ? d.payDate : d.exDate;
            // A historical entry's pay date is only ever a real fact
            // when an issuer/Nasdaq source confirmed THIS exact
            // distribution -- otherwise it's a calendar-derived lag or
            // the generic short-lag guess (see fetch_dividend_schedule.py's
            // estimate_historical_pay_date), and showing it unqualified
            // would present a guess as settled fact (the user,
            // 2026-12-08: "ensure that dates/dividends that are
            // estimated/extrapolated are flagged as noted as such in
            // the UI"). Only occurred entries ever carry payDateEstimated
            // -- a still-projected entry's date is the cadence's own
            // projection already, not a claim about a real pay date.
            var payIsEstimated = d.occurred && d.payDateEstimated;
            var payEstimateNote = payIsEstimated
              ? ' <span class="muted" title="No confirmed issuer/Nasdaq pay date was available for this distribution -- this date is a calendar-derived or generic-lag estimate, not a confirmed fact.">(estimated)</span>'
              : '';
            var dateLabel = (otherDate && otherDate !== d.date)
              ? (d.occurred ? ('Ex ' + escapeHtml(d.date) + ' / Pay ' + (payIsEstimated ? '~' : '') + escapeHtml(otherDate) + payEstimateNote) : ('Ex ' + escapeHtml(otherDate) + ' / Pay ' + escapeHtml(d.date)))
              : (d.occurred ? 'Ex ' : 'Pay ') + escapeHtml(d.date);
            return '<li>' + dateLabel + ': ' + fmtMoney(d.amount) + (pct ? ' (' + pct + ')' : '') + occurredTag + '</li>';
          }).join('') + '</ul>'
      ) + nextYearNote;
      var actionHtml = removed
        ? '<button class="small" disabled>Remove</button> <button class="small dividend-schedule-undo-btn" data-symbol="' + escapeHtml(symbol) + '">Restore</button>'
        : '<button class="small dividend-schedule-remove-btn" data-symbol="' + escapeHtml(symbol) + '">Remove</button>';
      return '<tr' + (removed ? ' class="removed-row"' : '') + '>' +
        '<td>' + escapeHtml(symbol) + '</td>' +
        '<td>' + listHtml + '</td>' +
        '<td>' + actionHtml + '</td>' +
        '</tr>';
    }

    // Live and removed symbols are merged into one alphabetically-sorted
    // list rather than rendered as two separate blocks, so removing a
    // row grays it out at its own alphabetical position instead of
    // moving it to the bottom of the table.
    var allSymbols = liveSymbols.concat(removedSymbols).sort();
    var rowsHtml = allSymbols.map(function (symbol) {
      return schedule.hasOwnProperty(symbol)
        ? rowHtml(symbol, schedule[symbol], false)
        : rowHtml(symbol, removedDividendScheduleEntries[symbol], true);
    }).join('');

    container.innerHTML = '<table><thead><tr>' +
      '<th>Symbol</th><th>Projected Distributions This Year (date: $/share, %)</th><th></th>' +
      '</tr></thead><tbody>' + rowsHtml + '</tbody></table>';

    container.querySelectorAll('.dividend-schedule-remove-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var symbol = btn.dataset.symbol;
        removedDividendScheduleEntries[symbol] = schedule[symbol];
        delete state.imports.dividendSchedule[symbol];
        applyImports(); // re-renders this table itself, among everything else it keeps in sync
      });
    });
    container.querySelectorAll('.dividend-schedule-undo-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var symbol = btn.dataset.symbol;
        state.imports.dividendSchedule[symbol] = removedDividendScheduleEntries[symbol];
        delete removedDividendScheduleEntries[symbol];
        applyImports();
      });
    });
  }

  // The same income events projectDividendIncomeEvents() feeds into this
  // year's tax totals (one row per held symbol's distribution still
  // counted on/after the Dividend Projection Start Date, actual-history
  // "occurred" ones included), surfaced here rather than in Transaction
  // Detail -- these aren't a real imported file's transactions, just a
  // live multiplication of the schedule CSV against the holdings table
  // above, so they don't belong in that file-by-file view.
  function renderProjectedDividendIncomeTable() {
    var container = $('projected-dividend-income-view');
    var events = sortByDate(projectDividendIncomeEvents().incomeEvents);

    if (events.length === 0) {
      container.innerHTML = '<p class="empty-note">No projected dividend income yet — add a holding above with shares or a value, and import its dividend-schedule CSV.</p>';
      return;
    }

    var rowsHtml = events.map(function (e) {
      var occurredTag = e.occurred ? ' <span class="muted" title="A real, already-paid distribution per the schedule CSV, not yet matched by an imported brokerage transaction -- a rough stand-in preview until you import the real one.">(already happened)</span>' : '';
      return '<tr><td>' + escapeHtml(e.date || '') + occurredTag + '</td><td>' + escapeHtml(e.symbol) + '</td><td class="num">' + fmtMoney(e.amount) + '</td></tr>';
    }).join('');
    var total = events.reduce(function (sum, e) { return sum + e.amount; }, 0);

    container.innerHTML = '<table><thead><tr><th>Pay Date</th><th>Symbol</th><th class="num">Projected Amount</th></tr></thead><tbody>' +
      rowsHtml + '</tbody><tfoot><tr><td></td><td>Total</td><td class="num">' + fmtMoney(total) + '</td></tr></tfoot></table>';
  }

  // The two dividend-projection warning types that are specifically about
  // the Dividend Projection Start Date field -- a distribution dropped
  // entirely because it falls before that date (projectHoldings'
  // startDateWarnings), and an imported (actual) dividend landing on/after
  // that date that might double-count a projected one
  // (actualDividendActivitySinceWarnings) -- render directly below that
  // field instead of mixing into the general Warnings section (the user,
  // 2026-12-06). Called alongside renderProjectedDividendIncomeTable() at
  // every one of its call sites, since both are driven by the same fresh
  // projectDividendIncomeEvents() + start date.
  function renderDividendStartDateWarnings() {
    var container = $('dividend-start-date-warnings');
    if (!container) return;
    var startDate = dividendProjectionStartDate();
    var dividendProjection = projectDividendIncomeEvents();
    // state.imports.incomeEvents' own .date can be whatever format the
    // source brokerage's adapter left it in (e.g. Fidelity's MM/DD/YYYY,
    // see toIsoDateForInput) -- normalized to ISO here (in a copy; the
    // real records are left alone) before comparing against the start
    // date field's own ISO value, same conversion lastDividendDateForSymbol
    // above already relies on for the same reason.
    var actualIncomeEvents = state.imports.incomeEvents
      .filter(function (e) { return e.brokerage !== 'projected'; })
      .map(function (e) {
        return { brokerage: e.brokerage, symbol: e.symbol, date: toIsoDateForInput(e.date) || e.date, amount: e.amount, category: e.category, _removed: e._removed };
      });
    var warnings = dividendProjection.startDateWarnings.concat(
      Dividends.actualDividendActivitySinceWarnings(actualIncomeEvents, startDate)
    );

    if (warnings.length === 0) {
      container.innerHTML = '';
      return;
    }
    container.innerHTML = '';
    warnings.forEach(function (w) {
      var div = document.createElement('div');
      div.className = 'attention-item';
      div.textContent = w;
      container.appendChild(div);
    });
  }

  function applyImports() {
    // See preserveScrollAcrossRerender's own comment -- every renderX()
    // call below rebuilds its table's rows from scratch, which can shift
    // the row the user was just looking at (the user, 2026-12-08: "after
    // I enter the cost basis for a bond redemption, the viewport shifts
    // quite drastically").
    preserveScrollAcrossRerender(function () {
      var flaggedDuplicates = computeSuspectedDuplicates();
      // Re-derives state.imports.incomeEvents' 'projected' entries (synthetic
      // dividend-schedule projections -- see dividends.js's projectHoldings)
      // from the current holdings/schedule/start-date on every call, so a
      // holding/start-date edit's own applyImports() (see its callers)
      // always recomputes projections fresh too, not just on import.
      var dividendProjection = projectDividendIncomeEvents();
      var actualIncomeEvents = state.imports.incomeEvents.filter(function (e) { return e.brokerage !== 'projected'; });
      state.imports.incomeEvents = actualIncomeEvents.concat(dividendProjection.incomeEvents);
      // Tags (not removes) an actual January distribution that's really the
      // PRIOR tax year's spillover income -- see transactions.js's own
      // comment on flagPriorYearSpilloverDividends. Recomputed fresh every
      // call, same as the projected entries just above, so a tax-year change
      // or a newly-imported/updated Dividend Schedule always takes effect
      // immediately.
      Transactions.flagPriorYearSpilloverDividends(state.imports.incomeEvents, state.imports.dividendSchedule, TaxConfig.year);
      var aggregation = Transactions.aggregateTransactions({
        saleLots: effectiveSaleLots(),
        incomeEvents: state.imports.incomeEvents,
        symbolMap: state.symbolMap,
        treasuryBuys: state.imports.treasuryBuys,
        treasuryRedemptions: state.imports.treasuryRedemptions,
        warnings: state.imports.adapterWarnings.concat(dividendProjection.warnings)
      });
      state.lastAggregation = aggregation;

      setFieldValue('qualifiedDividends', aggregation.qualifiedDividends);
      setFieldValue('nonQualifiedDividends', aggregation.nonQualifiedDividends);
      setFieldValue('taxableInterest', aggregation.taxableInterest);
      setFieldValue('capitalGainDistributions', aggregation.capitalGainDistributions);
      setFieldValue('caTaxableOutOfStateMuniAndPAB', aggregation.caTaxableOutOfStateMuniAndPAB);
      setFieldValue('shortTermCapitalGainLoss', aggregation.shortTermCapitalGainLoss);
      setFieldValue('longTermCapitalGainLoss', aggregation.longTermCapitalGainLoss);

      renderNeedsAttention(aggregation);
      renderDividendScheduleTable();
      renderDividendScheduleFilesList();
      renderProjectedDividendIncomeTable();
      renderDividendStartDateWarnings();
      renderTransactionDetail();
      renderDuplicateTradesPanel(flaggedDuplicates);
      renderMonthlyChart();
      renderCapitalGainsChart();
      $('import-status').textContent = 'Applied imports: ' + aggregation.needsMapping.length +
        ' symbol(s) need mapping, ' + aggregation.warnings.length + ' warning(s).' +
        (flaggedDuplicates.length ? ' ' + flaggedDuplicates.length + ' possible duplicate trade(s) excluded — see Import Brokerage Exports above.' : '');
      $('dividend-schedule-import-status').textContent = Object.keys(state.imports.dividendSchedule).length + ' symbol(s) in the imported schedule.';

      // Every renderX() call above rebuilds its own money-input elements
      // from scratch (buildMoneyInput etc.) with plain unformatted values --
      // formatAllMoneyInputs() only ran once, at startup, right after the
      // very first render. Without this, any table rebuilt by an edit (not
      // just the initial page load) would show raw "1234.5" instead of
      // "$1,234.50" until the next full page reload (the user, 2026-12-08).
      formatAllMoneyInputs();
      recompute();
    });
  }

  // ---------- collapsible sections ----------

  // Wraps each top-level <section>'s content (everything after its <h2>)
  // into a toggleable body, and does the same for each <h3>-delimited
  // sub-block within it, so a sub-section collapses independently but
  // also collapses for free when its parent section does (it's just
  // hidden along with everything else inside the section's body). Runs
  // once at startup -- the wrapper divs are plain DOM structure, not
  // re-rendered, so every renderX() function that targets a child by id
  // (e.g. $('needs-mapping-list')) keeps working unchanged regardless of
  // how deeply it now sits nested.
  function wireCollapsibleSections() {
    var ARROW_OPEN = '▾';   // ▾
    var ARROW_CLOSED = '▸'; // ▸
    var allToggles = [];

    function makeToggle(heading, body) {
      var arrow = document.createElement('span');
      arrow.className = 'collapse-arrow';
      arrow.textContent = ARROW_OPEN;
      arrow.setAttribute('aria-hidden', 'true');
      heading.insertBefore(arrow, heading.firstChild);
      heading.classList.add('collapsible-heading');
      heading.setAttribute('role', 'button');
      heading.setAttribute('tabindex', '0');
      heading.setAttribute('aria-expanded', 'true');

      function setCollapsed(collapsed) {
        body.classList.toggle('collapsed', collapsed);
        arrow.textContent = collapsed ? ARROW_CLOSED : ARROW_OPEN;
        heading.setAttribute('aria-expanded', String(!collapsed));
      }
      heading.addEventListener('click', function () { setCollapsed(!body.classList.contains('collapsed')); });
      heading.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCollapsed(!body.classList.contains('collapsed')); }
      });
      allToggles.push(setCollapsed);
    }

    document.querySelectorAll('section').forEach(function (section) {
      var h2 = section.querySelector(':scope > h2');
      if (!h2) return;

      // Sub-sections first: each direct-child <h3> plus the elements
      // following it up to the next <h3> (or the section's end).
      var h3s = Array.prototype.filter.call(section.children, function (c) { return c.tagName === 'H3'; });
      h3s.forEach(function (h3) {
        var subBody = document.createElement('div');
        subBody.className = 'subsection-body';
        var sibling = h3.nextElementSibling;
        while (sibling && sibling.tagName !== 'H3') {
          var toMove = sibling;
          sibling = sibling.nextElementSibling;
          subBody.appendChild(toMove);
        }
        h3.insertAdjacentElement('afterend', subBody);
        makeToggle(h3, subBody);
      });

      // Then the section itself: everything after <h2> (including the
      // h3s/subsection-bodies just built above).
      var sectionBody = document.createElement('div');
      sectionBody.className = 'section-body';
      var sibling = h2.nextElementSibling;
      while (sibling) {
        var toMove = sibling;
        sibling = sibling.nextElementSibling;
        sectionBody.appendChild(toMove);
      }
      section.appendChild(sectionBody);
      makeToggle(h2, sectionBody);
    });

    $('btn-collapse-all').addEventListener('click', function () { allToggles.forEach(function (t) { t(true); }); });
    $('btn-expand-all').addEventListener('click', function () { allToggles.forEach(function (t) { t(false); }); });
  }

  // Slide-over left nav: position:fixed (see CSS) keeps it out of
  // document flow entirely, so opening it never shifts the page --
  // it's always an overlay on top.
  function wireSideNav() {
    var toggleBtn = $('btn-toggle-nav');
    var nav = $('side-nav');
    var backdrop = $('nav-backdrop');

    function setOpen(open) {
      nav.classList.toggle('open', open);
      backdrop.classList.toggle('visible', open);
      nav.setAttribute('aria-hidden', String(!open));
      toggleBtn.setAttribute('aria-expanded', String(open));
    }

    toggleBtn.addEventListener('click', function () { setOpen(!nav.classList.contains('open')); });
    backdrop.addEventListener('click', function () { setOpen(false); });
    // Close after following a link, so the panel doesn't sit on top of
    // the section the user just navigated to.
    nav.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () { setOpen(false); });
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && nav.classList.contains('open')) setOpen(false);
    });
  }

  // Floating Fed/CA tax estimate widget -- totals only (ignores
  // scripts/fetch_dividend_schedule.py-unrelated Estimated Tax Payments
  // entirely; see renderFloatingTaxSummary's callers in recompute()).
  function wireFloatingTaxSummary() {
    var widget = $('floating-tax-summary');
    var header = $('ft-header');
    var arrow = $('ft-arrow');

    function setCollapsed(collapsed) {
      widget.classList.toggle('collapsed', collapsed);
      arrow.innerHTML = collapsed ? '&#9656;' : '&#9662;';
      header.setAttribute('aria-expanded', String(!collapsed));
    }
    header.addEventListener('click', function () { setCollapsed(!widget.classList.contains('collapsed')); });
    header.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCollapsed(!widget.classList.contains('collapsed')); }
    });
  }

  function renderFloatingTaxSummary(federalTotalTax, caTotalTax) {
    $('ft-fed-total').textContent = fmtMoney(federalTotalTax);
    $('ft-ca-total').textContent = fmtMoney(caTotalTax);
  }

  function wireButtons() {
    $('btn-add-symbol-row').addEventListener('click', function () {
      $('symbol-map-body').appendChild(buildSymbolRow('', {}));
    });
    $('btn-clear-imports').addEventListener('click', function () {
      if (!confirm('Clear all imported brokerage data (uploaded files\' parsed results, pending items)? This also zeroes out the Dividends/Interest/Capital Gains fields that importing filled in — including any manual edits made to them since. Dividend-schedule data (see Dividend Projections below) is separate and not affected -- use its own Clear button.')) return;
      state.imports.saleLots = [];
      state.imports.incomeEvents = [];
      state.imports.treasuryBuys = [];
      state.imports.treasuryRedemptions = [];
      state.imports.adapterWarnings = [];
      state.imports.pendingVanguardCostBasis = [];
      state.imports.resolvedVanguardLots = [];
      state.imports.taxSummaryCrossChecks = [];
      state.imports.importedFiles = [];
      state.imports.duplicateOverrides = {};
      state.lastAggregation = null;
      // A brand-new state.imports above has no stale _removed/_original/
      // edited flags of its own, but these lists (see their declaration
      // near the top of this file) hold detached copies of OLD records
      // outside state.imports entirely -- without clearing them too, a
      // file/transaction removed before this click would keep showing up
      // here, grayed out with a working Restore button, for data that's
      // otherwise completely gone. removedHoldings/removedSymbolMapEntries/
      // removedDividendScheduleEntries/removedDividendScheduleFiles are
      // deliberately left alone -- holdings, the Symbol Map, and the
      // dividend schedule are not what this button clears.
      removedTransactionRecords = [];
      removedImportedFiles = [];
      applyImports(); // recomputes (all-zero, nothing left to aggregate) and re-renders/saves, including state.imports.incomeEvents' projected entries, which this button leaves alone
      $('import-status').textContent = 'Imported data cleared.';
    });
    $('btn-add-holding-row').addEventListener('click', function () {
      var tbody = $('holdings-body');
      var firstRemovedRow = tbody.querySelector('.removed-row');
      var newRow = buildHoldingRow({});
      if (firstRemovedRow) tbody.insertBefore(newRow, firstRemovedRow); else tbody.appendChild(newRow);
    });
    $('btn-reload-all-files').addEventListener('click', reloadAllImportedFiles);
    $('btn-remove-all-files').addEventListener('click', removeAllImportedFiles);
    $('btn-reload-all-dividend-schedule-files').addEventListener('click', reloadAllDividendScheduleFiles);
    $('btn-remove-all-dividend-schedule-files').addEventListener('click', removeAllDividendScheduleFiles);
    $('btn-clear-dividend-schedule').addEventListener('click', function () {
      if (!confirm('Clear all imported dividend-schedule data (uploaded files, the Dividend Yield & Schedule table)? This also zeroes out the projected distributions it fed into the Dividends total. Holdings and brokerage imports are separate and not affected.')) return;
      state.imports.dividendSchedule = {};
      state.imports.dividendScheduleFiles = [];
      removedDividendScheduleEntries = {};
      removedDividendScheduleFiles = [];
      clearDividendScheduleImportLog();
      applyImports();
    });
    $('btn-auto-import-dividend-symbols').addEventListener('click', autoImportDividendSymbols);
    $('btn-generate-holdings-csv').addEventListener('click', generateHoldingsCsv);
    $('btn-export-state').addEventListener('click', exportStateFile);
    $('btn-export-report').addEventListener('click', exportReport);
    $('btn-import-state-trigger').addEventListener('click', function () { $('file-import-state').click(); });
    $('file-import-state').addEventListener('change', function () {
      var file = this.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function (e) { importStateFile(e.target.result); };
      reader.onerror = function () { $('backup-status').textContent = 'Could not read that file.'; };
      reader.readAsText(file);
      this.value = '';
    });
  }

  // ---------- persistence ----------

  function collectFieldValues() {
    var result = {};
    document.querySelectorAll('input[id], select[id]').forEach(function (el) {
      if (el.type === 'file') return;
      result[el.id] = el.value;
    });
    return result;
  }

  function restoreFieldValues(values) {
    if (!values) return;
    Object.keys(values).forEach(function (id) {
      var el = $(id);
      if (el && el.type !== 'file') el.value = values[id];
    });
  }

  // Shared by localStorage persistence AND the portable Export/Import
  // State file below — same shape either way, since this app keeps no
  // server copy of anything and a downloaded state file is the only
  // backup that survives a cleared cache or a different machine.
  function buildStateSnapshot() {
    return {
      fields: collectFieldValues(),
      symbolMap: state.symbolMap,
      imports: state.imports,
      lastAggregation: state.lastAggregation,
      holdings: state.holdings,
      rentalDepreciationAssumptions: state.rentalDepreciationAssumptions,
      // The removedXxx lists (see their declaration above) so Restore
      // keeps working across a reload, not just within the session that
      // clicked Remove.
      removedTransactionRecords: removedTransactionRecords,
      removedImportedFiles: removedImportedFiles,
      removedHoldings: removedHoldings,
      removedSymbolMapEntries: removedSymbolMapEntries,
      removedDividendScheduleEntries: removedDividendScheduleEntries,
      removedDividendScheduleFiles: removedDividendScheduleFiles
    };
  }

  // Every bucket key a transaction record can carry a recordId in --
  // shared between seedNextUndoId (below) and backfillLegacyRecordMetadata,
  // since both need to walk the exact same set of record arrays.
  var RECORD_ID_BUCKET_KEYS = ['saleLots', 'resolvedVanguardLots', 'incomeEvents', 'treasuryBuys', 'treasuryRedemptions', 'pendingVanguardCostBasis'];

  // nextUndoId restarts at 1 every page load, but recordId
  // (tagRecordsWithSource), a holding's _rowOrder (buildHoldingRow), and
  // every removedXxx list's own {id, ...} entries (see their declaration
  // above) are all derived from it AND persisted -- without this, a value
  // assigned fresh this session could collide with one saved from a
  // previous session (most visibly: a holding added after reload could
  // sort to the very top instead of the end, since its _rowOrder would
  // tie or undercut an existing holding's; or a freshly-removed record
  // could reuse a still-active Restore button's id and restore the wrong
  // one). Seeding past every persisted id up front means a fresh one is
  // always strictly the highest. removedImportedFiles entries nest their
  // own copies of the per-bucket record arrays (the file's removed
  // records), which carry recordIds of their own needing the same scan.
  function seedNextUndoId(parsed) {
    var maxSeen = 0;
    function noteId(recordId) {
      var m = /(\d+)$/.exec(recordId || '');
      if (m) maxSeen = Math.max(maxSeen, parseInt(m[1], 10));
    }
    function noteNum(n) {
      if (typeof n === 'number') maxSeen = Math.max(maxSeen, n);
    }
    if (parsed.imports) {
      RECORD_ID_BUCKET_KEYS.forEach(function (key) {
        (parsed.imports[key] || []).forEach(function (r) { noteId(r.recordId); });
      });
    }
    (parsed.holdings || []).forEach(function (h) { noteNum(h._rowOrder); });
    (parsed.removedTransactionRecords || []).forEach(function (r) { noteId(r.recordId); noteNum(r._removedId); });
    (parsed.removedImportedFiles || []).forEach(function (r) {
      noteNum(r.id);
      RECORD_ID_BUCKET_KEYS.forEach(function (key) { (r[key] || []).forEach(function (rec) { noteId(rec.recordId); }); });
    });
    (parsed.removedHoldings || []).forEach(function (r) { noteNum(r.id); noteNum(r.rowOrder); });
    (parsed.removedSymbolMapEntries || []).forEach(function (r) { noteNum(r.id); });
    (parsed.removedDividendScheduleFiles || []).forEach(function (r) { noteNum(r.id); });
    if (maxSeen >= nextUndoId) nextUndoId = maxSeen + 1;
  }

  // A record imported before this app had per-transaction Remove/Revert
  // (recordId/_original, see tagRecordsWithSource) is still sitting in
  // some users' saved state exactly as it was first imported -- re-
  // dropping the same file is treated as a duplicate and skipped, so
  // those records never pick up the new fields on their own. Without
  // recordId, sortByDate/recordOrderNum's tiebreak always falls back to
  // 0 for them, so a removed-then-reinserted one can lose its spot to a
  // same-date sibling; without _original, isRecordEdited always reports
  // "not edited," so Revert can never appear at all. Backfilling both
  // here (after seedNextUndoId, so new ids don't collide with real ones)
  // brings every legacy record up to the same shape a fresh import gets,
  // using its current field values as "original" since the true original
  // was never captured.
  function backfillLegacyRecordMetadata(parsed) {
    if (!parsed.imports) return;
    RECORD_ID_BUCKET_KEYS.forEach(function (key) {
      (parsed.imports[key] || []).forEach(function (r) {
        if (!r.recordId) r.recordId = 'rec' + (nextUndoId++);
        if (!r._original) r._original = Object.assign({}, r);
      });
    });
  }

  function applyStateSnapshot(parsed) {
    if (!parsed) return;
    seedNextUndoId(parsed);
    backfillLegacyRecordMetadata(parsed);
    if (parsed.symbolMap) state.symbolMap = parsed.symbolMap;
    if (parsed.imports) {
      state.imports = parsed.imports;
      if (!state.imports.importedFiles) state.imports.importedFiles = []; // older saved state predates per-file dedupe
      if (!state.imports.duplicateOverrides) state.imports.duplicateOverrides = {}; // older saved state predates duplicate detection
      if (!state.imports.dividendSchedule) state.imports.dividendSchedule = {}; // older saved state predates the dividend-schedule/holdings split
      if (!state.imports.dividendScheduleFiles) state.imports.dividendScheduleFiles = []; // older saved state predates the dividend-schedule upload's own dedupe registry
    }
    if (parsed.lastAggregation) state.lastAggregation = parsed.lastAggregation;
    if (parsed.holdings) state.holdings = parsed.holdings;
    if (parsed.rentalDepreciationAssumptions) state.rentalDepreciationAssumptions = parsed.rentalDepreciationAssumptions;
    // Unconditional (not "if present, else leave current value" like the
    // fields above) -- a snapshot from before this feature existed, or a
    // backup state file imported over an in-progress session (see
    // importStateFile), should reset these to empty rather than leave
    // whatever this session had already removed still sitting around.
    removedTransactionRecords = parsed.removedTransactionRecords || [];
    removedImportedFiles = parsed.removedImportedFiles || [];
    removedHoldings = parsed.removedHoldings || [];
    removedSymbolMapEntries = parsed.removedSymbolMapEntries || [];
    removedDividendScheduleEntries = parsed.removedDividendScheduleEntries || {};
    removedDividendScheduleFiles = parsed.removedDividendScheduleFiles || [];
    restoreFieldValues(parsed.fields);
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(buildStateSnapshot()));
      $('save-indicator').textContent = 'Saved locally ' + new Date().toLocaleTimeString();
    } catch (e) {
      // localStorage can fail (private browsing, quota) — not fatal, just don't persist.
    }
  }

  // Returns true if saved state existed and was applied — callers (see
  // wireRentalDepreciationTooltip) use this to tell "nothing saved yet,
  // a config-derived default is fair to pre-fill" apart from "something
  // was saved (even if to 0), leave it alone."
  function loadState() {
    var raw;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch (e) {
      return false;
    }
    if (!raw) return false;

    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return false;
    }

    applyStateSnapshot(parsed);
    return true;
  }

  function exportStateFile() {
    var stamp = new Date().toISOString().slice(0, 10);
    triggerDownload('tax-forecast-state-' + stamp + '.json', JSON.stringify(buildStateSnapshot(), null, 2), 'application/json');
    $('backup-status').textContent = 'Exported state as of ' + new Date().toLocaleString() + '.';
  }

  function importStateFile(text) {
    var parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      $('backup-status').textContent = 'That file isn\'t valid JSON — not imported.';
      return;
    }
    if (!confirm('Import this state file? It will overwrite every field, the Symbol Map, and all imported transaction data currently in the app with what\'s in the file.')) return;

    renderEstimatedPaymentsTableStructure(); // must exist before applyStateSnapshot restores the Q1-Q4 field values
    applyStateSnapshot(parsed);
    renderSymbolMapTable();
    renderHoldingsTable();
    renderNeedsAttention(state.lastAggregation);
    renderDividendScheduleTable();
    renderProjectedDividendIncomeTable();
    renderDividendStartDateWarnings();
    renderTransactionDetail();
    renderDuplicateTradesPanel(computeSuspectedDuplicates());
    renderMonthlyChart();
    recompute();
    $('backup-status').textContent = 'State imported.';
  }

  // ---------- offline report export ----------
  //
  // A self-contained HTML snapshot of both the numbers AND the rules/
  // config that produced them — meant to survive outside the app
  // entirely, since nothing here is saved anywhere but this browser.
  // Reuses the already-rendered result panels' HTML directly (they're
  // already the right content) rather than re-deriving it; builds fresh,
  // button-free markup only for the parts whose live DOM version has
  // interactive controls (inputs, "Remove"/"Resolve" buttons).

  function buildFieldSnapshotTable() {
    var rows = '';
    document.querySelectorAll('input[id], select[id]').forEach(function (el) {
      if (el.type === 'file') return;
      var label = document.querySelector('label[for="' + el.id + '"]');
      if (!label) return; // dynamic table inputs (Symbol Map, Holdings, estimated-payment quarters) have no <label for>, and are covered elsewhere
      rows += row(label.textContent, escapeHtml(el.value));
    });
    return '<table><tbody>' + rows + '</tbody></table>';
  }

  function buildSymbolMapSnapshotTable() {
    var symbols = Object.keys(state.symbolMap).sort();
    if (symbols.length === 0) return '<p class="empty-note">No Symbol Map entries.</p>';
    var html = '<table><thead><tr><th>Symbol</th><th class="num">Qualified %</th><th class="num">US Gov\'t Obl. %</th><th class="num">CA Muni %</th><th class="num">Out-of-State Muni %</th><th class="num">PAB %</th></tr></thead><tbody>';
    symbols.forEach(function (symbol) {
      var e = state.symbolMap[symbol] || {};
      html += '<tr><td>' + escapeHtml(symbol) + '</td>' +
        PCT_FIELDS.map(function (f) { return '<td class="num">' + fmtPct(e[f] || 0) + '</td>'; }).join('') + '</tr>';
    });
    return html + '</tbody></table>';
  }

  function buildNeedsAttentionSnapshotHtml() {
    var agg = state.lastAggregation;
    var html = '<h4>Symbols Needing a Map Entry</h4>';
    var needsMapping = agg ? agg.needsMapping : [];
    html += (!needsMapping || needsMapping.length === 0)
      ? '<p class="empty-note">None.</p>'
      : '<ul>' + needsMapping.map(function (i) { return '<li>' + escapeHtml(i.symbol) + ' — ' + fmtMoney(i.ytdAmount) + '</li>'; }).join('') + '</ul>';

    if (state.imports.pendingVanguardCostBasis.length > 0) {
      html += '<h4>Vanguard Sales Missing Cost Basis</h4><p class="muted">Resolve these in Transaction Detail\'s Sales table above; shown here only because this snapshot was exported before they were.</p>' +
        '<ul>' + state.imports.pendingVanguardCostBasis.map(function (i) {
          return '<li>' + escapeHtml(i.symbol) + ' sold ' + escapeHtml(i.dateSold) + ' for ' + fmtMoney(i.proceeds) + ' (' + (i.shares == null ? i.shares : Math.abs(i.shares)) + ' shares)</li>';
        }).join('') + '</ul>';
    }

    // Any brokerage's regular saleLot can also come in with no reported
    // cost basis (see adapter-fidelity.js/adapter-schwab.js) -- a separate
    // list from the one above since these already have real lot detail
    // (dates, term) and just need a dollar figure, not the Vanguard
    // child-lot-splitting UI.
    var lotsMissingCostBasis = state.imports.saleLots.concat(state.imports.resolvedVanguardLots)
      .filter(function (lot) { return lot.costBasis == null; });
    if (lotsMissingCostBasis.length > 0) {
      html += '<h4>Sales Missing Cost Basis</h4><p class="muted">Counted at an assumed $0 in the totals above until resolved in Transaction Detail\'s Sales table.</p>' +
        '<ul>' + lotsMissingCostBasis.map(function (lot) {
          return '<li>' + escapeHtml(lot.symbol) + ' sold ' + escapeHtml(lot.dateSold || '') + ' for ' + fmtMoney(lot.proceeds) +
            ' (' + escapeHtml(brokerageLabel(lot.brokerage)) + ')</li>';
        }).join('') + '</ul>';
    }

    html += '<h4>Warnings</h4>';
    var warnings = agg ? agg.warnings : state.imports.adapterWarnings;
    html += (!warnings || warnings.length === 0)
      ? '<p class="empty-note">None.</p>'
      : '<ul>' + warnings.map(function (w) { return '<li>' + escapeHtml(w) + '</li>'; }).join('') + '</ul>';

    return html;
  }

  function buildBracketListHtml(brackets) {
    var floor = 0;
    return brackets.map(function (b) {
      var range = b.upTo === Infinity ? (fmtMoney(floor) + '+') : (fmtMoney(floor) + '–' + fmtMoney(b.upTo));
      floor = b.upTo;
      return fmtPct(b.rate) + ' (' + range + ')';
    }).join(', ');
  }

  // Bolding just the label (not the value) is the "visual distinction"
  // this list needs — these lines mix single numbers, single/MFJ pairs,
  // and full bracket tables, so a two-column table would need a different
  // shape per row; a label/value split within one <li> fits all of them.
  function ruleItem(label, valueHtml) {
    return '<li><strong>' + escapeHtml(label) + ':</strong> <span class="rule-value">' + valueHtml + '</span></li>';
  }

  function buildRulesAppliedHtml() {
    var fed = TaxConfig.federal, ca = TaxConfig.ca, dep = getRentalDepreciationAssumptions();
    return '<ul class="rules-list">' +
      ruleItem('Tax year', TaxConfig.year) +
      ruleItem('Federal standard deduction', fmtMoney(fed.standardDeduction.single) + ' single / ' + fmtMoney(fed.standardDeduction.mfj) + ' MFJ') +
      ruleItem('Federal SALT cap', fmtMoney(fed.saltCap)) +
      ruleItem('NIIT', fmtPct(fed.niit.rate) + ' above ' + fmtMoney(fed.niit.threshold.single) + ' single / ' + fmtMoney(fed.niit.threshold.mfj) + ' MFJ MAGI') +
      ruleItem('Capital loss ordinary-income offset cap', fmtMoney(fed.capitalLossOrdinaryOffsetCap) + '/year') +
      ruleItem('Federal ordinary brackets (single)', buildBracketListHtml(fed.ordinaryBrackets.single)) +
      ruleItem('Federal LTCG/qualified-dividend brackets (single)', buildBracketListHtml(fed.ltcgBrackets.single)) +
      ruleItem('CA standard deduction', fmtMoney(ca.standardDeduction.single) + ' single / ' + fmtMoney(ca.standardDeduction.mfj) + ' MFJ') +
      ruleItem('CA exemption credit', fmtMoney(ca.exemptionCredit.single) + ' single / ' + fmtMoney(ca.exemptionCredit.mfj) + ' MFJ / ' + fmtMoney(ca.exemptionCredit.dependent) + ' per dependent') +
      ruleItem('CA Mental Health Services Tax', fmtPct(ca.mentalHealthSurcharge.rate) + ' above ' + fmtMoney(ca.mentalHealthSurcharge.threshold) + ' (not doubled for MFJ)') +
      ruleItem('CA brackets (single)', buildBracketListHtml(ca.brackets.single)) +
      (dep ? ruleItem('Rental depreciation default', fmtMoney(dep.buildingBasis) + ' building basis ÷ ' + dep.usefulLifeYears + '-year useful life (' + dep.method + '), placed in service ' + dep.placedInServiceDate + ' = ' + fmtMoney(dep.annualDepreciation) + '/yr — overridable in the Rental Property field above') : '') +
      ruleItem('Estimated payment schedule', 'federal ' + TaxConfig.estimatedPayments.federalSchedule.map(function (p) { return (p * 100) + '%'; }).join('/') +
        ', CA ' + TaxConfig.estimatedPayments.caSchedule.map(function (p) { return (p * 100) + '%'; }).join('/') +
        ' across due dates ' + TaxConfig.estimatedPayments.dueDates.join(', ')) +
      '</ul>';
  }

  function renderRulesApplied() {
    $('rules-config').innerHTML = buildRulesAppliedHtml();
  }

  function buildReportHtml() {
    var generated = new Date().toLocaleString();
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>2026 Tax Forecast — Report (' + generated + ')</title>' +
      '<style>' +
      'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#1a1a1a;}' +
      'h1{margin-bottom:0.25rem;} h2{margin-top:2rem;border-bottom:1px solid #d8dce1;padding-bottom:0.35rem;} h3,h4{margin-bottom:0.4rem;}' +
      'table{width:100%;border-collapse:collapse;margin:0.5rem 0;} th,td{text-align:left;padding:0.35rem 0.5rem;border-bottom:1px solid #d8dce1;font-size:0.9rem;}' +
      'th{color:#6b7280;} td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;} .total-row td{font-weight:700;border-top:2px solid #333;border-bottom:none;}' +
      '.bar-row{display:flex;align-items:center;gap:0.5rem;margin:0.15rem 0;} .bar-label{width:160px;font-size:0.8rem;color:#6b7280;flex-shrink:0;}' +
      '.bar-track{flex:1;background:#f6f7f9;border-radius:3px;height:14px;overflow:hidden;} .bar-fill{display:block;height:100%;background:#2563eb;}' +
      '.bar-fill-add{height:100%;background:#0a7d2c;} .bar-fill-subtract{height:100%;background:#c62828;} .bar-fill-result{height:100%;background:#2563eb;}' +
      '.bar-amount{width:110px;text-align:right;font-size:0.8rem;font-variant-numeric:tabular-nums;flex-shrink:0;} .empty-note{color:#6b7280;font-style:italic;}' +
      '.muted{color:#6b7280;font-size:0.85rem;} .calc-explain{display:block;font-size:0.78em;font-style:italic;font-weight:normal;color:#6b7280;margin-top:0.2rem;line-height:1.3;}' +
      'p.calc-explain-block{font-style:italic;font-size:0.85em;margin-top:-0.25rem;}' +
      '.form-ref{display:inline-block;font-size:0.72em;font-weight:normal;font-style:normal;color:#4b5563;background:#f3f4f6;border-radius:3px;padding:0.05rem 0.4rem;margin-left:0.5rem;vertical-align:middle;}' +
      '.rules-list{padding-left:1.25rem;} .rules-list li{margin-bottom:0.4rem;line-height:1.4;} .rules-list strong{color:#1a1a1a;} .rule-value{color:#6b7280;}' +
      '@media print{body{margin:0.5rem auto;}}' +
      '</style></head><body>' +
      '<h1>2026 Tax Forecast — Report</h1>' +
      '<p class="muted">Generated ' + escapeHtml(generated) + ' by the tax_estimator app. Self-contained — this file has no dependency on the app or any server; open and print it anytime. The small italic lines below each calculated value show the real numbers behind it.</p>' +
      '<h2>Filing Profile &amp; Inputs</h2>' + buildFieldSnapshotTable() +
      '<h2>Results</h2>' + ($('results-summary').innerHTML || '') +
      '<h3>How This Adds Up</h3>' + ($('tax-flow-narrative').innerHTML || '') + ($('tax-flow-chart').innerHTML || '') +
      '<h3>Federal Bracket Breakdown</h3>' + ($('federal-waterfall').innerHTML || '') +
      '<h3>California Bracket Breakdown</h3>' + ($('ca-waterfall').innerHTML || '') +
      '<h2>Roth Conversion Scenario</h2>' + ($('roth-analysis').innerHTML || '') +
      '<h2>Estimated Tax Payments</h2>' + ($('estimated-payments-summary').innerHTML || '') +
      '<h2>Symbol Map</h2>' + buildSymbolMapSnapshotTable() +
      '<h2>Needs Attention (at time of export)</h2>' + buildNeedsAttentionSnapshotHtml() +
      '<h2>Rules &amp; Config Applied (tax year ' + TaxConfig.year + ')</h2>' + buildRulesAppliedHtml() +
      '</body></html>';
  }

  function exportReport() {
    var stamp = new Date().toISOString().slice(0, 10);
    triggerDownload('tax-forecast-report-' + stamp + '.html', buildReportHtml(), 'text/html');
  }

  // ---------- recompute + init ----------

  function recompute() {
    var federalInput = buildFederalInput();
    var caInput = buildCaInput();
    var federalResult = FederalTax.computeFederalTax(federalInput);
    var caResult = CaliforniaTax.computeCaliforniaTax(caInput);

    $('rentalNetDisplay').textContent = fmtMoney(computeNetRentalIncome());
    renderRentalFlow();
    $('caEstimatedPaymentsSubtotalDisplay').value = fmtMoney(computeCaEstimatedPaymentsTotal());
    $('stateIncomeTaxCombinedDisplay').value = fmtMoney(federalInput.itemizedDeductionInputs.stateIncomeTaxPaid);

    renderResults(federalInput, federalResult, caInput, caResult);
    renderTaxFlow(federalInput, federalResult, caInput, caResult);
    renderFederalWaterfall(federalResult, federalInput.filingStatus);
    renderCaWaterfall(caResult, caInput.filingStatus);
    renderRothPanel(federalInput, caInput);
    renderEstimatedPaymentsSummary(federalResult.totalTax, caResult.totalTax);
    renderFloatingTaxSummary(federalResult.totalTax, caResult.totalTax);

    saveState();
  }

  function wireGlobalRecompute() {
    document.addEventListener('input', function (e) {
      if (e.target.type === 'file') return;
      recompute();
    });
    document.addEventListener('change', function (e) {
      if (e.target.type === 'file') return;
      recompute();
    });
  }

  function init() {
    wireCollapsibleSections(); // before anything else renders into section children by id -- it only wraps, never replaces, so render order after this doesn't matter
    wireColumnMenuGlobalHandlers(); // before renderTransactionDetail() ever opens one
    renderEstimatedPaymentsTableStructure(); // must exist before loadState restores Q1-Q4 field values
    var hadSavedState = loadState();
    // Defaults to today, same as the field's own placeholder behavior --
    // only on a truly fresh load (nothing restored it from a saved
    // snapshot/export, including one from before this field existed).
    if (!$('dividend-projection-start-date').value) {
      $('dividend-projection-start-date').value = new Date().toISOString().slice(0, 10);
    }
    $('dividend-projection-start-date').addEventListener('change', applyImports);
    wireRentalDepreciationTooltip(hadSavedState); // after loadState — needs its read-through fallback (getRentalDepreciationAssumptions) in place
    renderRulesApplied();
    renderSymbolMapTable();
    renderHoldingsTable();
    wireDuplicateTradesPanel();
    wireChartFilters();
    wireChartLegend();
    wireCapitalGainsChartFilters();
    wireCapitalGainsChartLegend();
    wireFileImports();
    wireDividendScheduleFileImports();
    wireButtons();
    wireSideNav();
    wireFloatingTaxSummary();
    wireGlobalRecompute();
    wireScrollAnchorTracking();
    wireMoneyInputFormatting();
    // Runs the exact same projected-dividend merge + aggregation +
    // render pipeline a later edit would trigger -- a fresh load used to
    // skip straight to rendering each table from whatever
    // state.imports.incomeEvents/lastAggregation a prior session had
    // last SAVED, rather than recomputing it fresh now. A session with
    // an imported Dividend Schedule but no edit since the last save
    // showed no projected dividends at all -- not on the chart, not in
    // Needs Attention, not in the tax total fields -- until some
    // unrelated edit happened to trigger applyImports() (the user,
    // 2026-12-08: a fresh load's chart was missing the projected bars
    // entirely). This supersedes the individual renderNeedsAttention/
    // renderDividendScheduleTable/renderProjectedDividendIncomeTable/
    // renderDividendStartDateWarnings/renderTransactionDetail/
    // renderDuplicateTradesPanel/renderMonthlyChart/renderCapitalGainsChart/
    // formatAllMoneyInputs/recompute calls this used to make directly --
    // applyImports() already makes every one of them itself, from a
    // freshly computed aggregation instead of a stale persisted one.
    applyImports();
  }

  init();
})();
