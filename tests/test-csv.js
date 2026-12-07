// Tests for csv.js.

(function (global) {
  'use strict';

  var Assert = (typeof module !== 'undefined' && module.exports) ? require('./assert.js') : global.Assert;
  var Csv = (typeof module !== 'undefined' && module.exports) ? require('../csv.js') : global.Csv;

  // --- parseCsv ---

  var simple = Csv.parseCsv('a,b,c\n1,2,3\n');
  Assert.assertEqual(simple.length, 2, 'parseCsv: two rows (header + one data row)');
  Assert.assertEqual(simple[1][1], '2', 'parseCsv: plain unquoted field');

  var quoted = Csv.parseCsv('"Symbol","Name"\n"AAPL","APPLE INC, A company"\n');
  Assert.assertEqual(quoted[1][1], 'APPLE INC, A company', 'parseCsv: comma inside a quoted field is preserved');

  var escapedQuote = Csv.parseCsv('"Field with ""quotes"" inside"\n');
  Assert.assertEqual(escapedQuote[0][0], 'Field with "quotes" inside', 'parseCsv: doubled quotes unescape to one quote');

  var noTrailingNewline = Csv.parseCsv('a,b\n1,2');
  Assert.assertEqual(noTrailingNewline.length, 2, 'parseCsv: last row without a trailing newline is still captured');
  Assert.assertEqual(noTrailingNewline[1][1], '2', 'parseCsv: last field without a trailing newline is still captured');

  var crlf = Csv.parseCsv('a,b\r\n1,2\r\n');
  Assert.assertEqual(crlf.length, 2, 'parseCsv: CRLF line endings handled the same as LF');

  // --- rowsToObjects ---

  var rows = [['title line'], ['a', 'b'], ['1', '2'], [''], ['3', '4']];
  var objects = Csv.rowsToObjects(rows, 1);
  Assert.assertEqual(objects.length, 2, 'rowsToObjects: blank row between data rows is skipped');
  Assert.assertEqual(objects[0].a, '1', 'rowsToObjects: keyed by header row');
  Assert.assertEqual(objects[1].b, '4', 'rowsToObjects: second data row after the skipped blank');

  // --- parseMoney ---

  Assert.assertEqual(Csv.parseMoney('$1,234.56'), 1234.56, 'parseMoney: dollar sign and thousands comma');
  Assert.assertEqual(Csv.parseMoney('-$40.00'), -40, 'parseMoney: leading minus with dollar sign');
  Assert.assertEqual(Csv.parseMoney('($40.00)'), -40, 'parseMoney: parentheses as negative');
  Assert.assertEqual(Csv.parseMoney('-'), 0, 'parseMoney: lone dash is zero');
  Assert.assertEqual(Csv.parseMoney(''), 0, 'parseMoney: empty string is zero');
  Assert.assertEqual(Csv.parseMoney('3,746.93'), 3746.93, 'parseMoney: thousands comma with no dollar sign');

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert.results;
  }
})(typeof window !== 'undefined' ? window : globalThis);
