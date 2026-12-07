// 2026 Tax Forecast Webapp — csv.js
//
// Minimal CSV parser shared by the brokerage adapters. Handles quoted
// fields, embedded commas, and the "" escaped-quote convention — enough
// for the brokerage exports this app reads. Not a general CSV library.

(function (global) {
  'use strict';

  // Parses CSV text into an array of rows, each an array of string cells.
  function parseCsv(text) {
    var rows = [];
    var row = [];
    var field = '';
    var inQuotes = false;
    var i = 0;

    function endField() {
      row.push(field);
      field = '';
    }

    function endRow() {
      endField();
      rows.push(row);
      row = [];
    }

    while (i < text.length) {
      var ch = text[i];

      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          inQuotes = false;
          i++;
          continue;
        }
        field += ch;
        i++;
        continue;
      }

      if (ch === '"') {
        inQuotes = true;
        i++;
        continue;
      }
      if (ch === ',') {
        endField();
        i++;
        continue;
      }
      if (ch === '\r') {
        i++; // normalize CRLF -> LF; the \n right after ends the row
        continue;
      }
      if (ch === '\n') {
        endRow();
        i++;
        continue;
      }
      field += ch;
      i++;
    }

    // Final field/row if the text didn't end with a newline.
    if (field.length > 0 || row.length > 0) {
      endRow();
    }

    return rows;
  }

  // Converts rows into objects keyed by the header row at `headerRowIndex`
  // (0-based). Rows before the header are skipped, as are blank rows.
  // Each object carries a non-enumerable-in-spirit (but plain, since this
  // app has no reason to hide it) `__rowIndex` — its position in the
  // `rows` array `parseCsv` returned, which an adapter can pass straight
  // through onto an emitted record as `sourceRowIndex` so the UI can point
  // back at the original file (see `splitRawLines` below for turning that
  // back into a displayable line).
  function rowsToObjects(rows, headerRowIndex) {
    var header = rows[headerRowIndex] || [];
    var objects = [];

    for (var i = headerRowIndex + 1; i < rows.length; i++) {
      var row = rows[i];
      var isBlank = row.length === 0 || (row.length === 1 && row[0].trim() === '');
      if (isBlank) continue;

      var obj = { __rowIndex: i };
      for (var c = 0; c < header.length; c++) {
        obj[header[c]] = row[c] !== undefined ? row[c] : '';
      }
      objects.push(obj);
    }

    return objects;
  }

  // Splits raw file text into lines the same way `parseCsv` walks rows, so
  // `splitRawLines(text)[record.__rowIndex]` recovers the original line
  // for display (a hover preview, "jump to row N", etc.) without having to
  // re-serialize the parsed cells, which would lose the original quoting.
  // Assumes no quoted field contains an embedded newline, same as every
  // brokerage export this app has actually seen — if that ever changes for
  // a new format, row indices and raw lines would desync for rows after
  // the embedded newline.
  function splitRawLines(text) {
    return (text || '').split(/\r\n|\r|\n/);
  }

  // Strips "$", ",", and a parentheses-as-negative convention from a
  // money/number string. "" or "-" (brokerages' way of writing zero)
  // returns 0. Also handles a leading "-" directly.
  function parseMoney(str) {
    if (str === undefined || str === null) return 0;
    str = String(str).trim();
    if (str === '' || str === '-') return 0;

    var negative = false;
    if (str[0] === '(' && str[str.length - 1] === ')') {
      negative = true;
      str = str.slice(1, -1);
    }
    if (str[0] === '-') {
      negative = true;
      str = str.slice(1);
    }

    var cleaned = str.replace(/[$,]/g, '').trim();
    var value = cleaned === '' ? 0 : parseFloat(cleaned);
    if (isNaN(value)) value = 0;
    return negative ? -value : value;
  }

  var Csv = {
    parseCsv: parseCsv,
    rowsToObjects: rowsToObjects,
    splitRawLines: splitRawLines,
    parseMoney: parseMoney
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Csv;
  } else {
    global.Csv = Csv;
  }
})(typeof window !== 'undefined' ? window : globalThis);
