// Minimal assertion helper for the known-answer tests. No framework/install
// needed — plain Node (`node tests/run-tests.js`) or load via <script> in a
// browser test page later if wanted.

(function (global) {
  'use strict';

  var results = { passed: 0, failed: 0, failures: [] };

  function assertClose(actual, expected, message, tolerance) {
    tolerance = tolerance === undefined ? 0.01 : tolerance;
    var diff = Math.abs(actual - expected);
    if (diff > tolerance) {
      results.failed++;
      results.failures.push(message + ': expected ' + expected + ', got ' + actual + ' (diff ' + diff.toFixed(4) + ')');
    } else {
      results.passed++;
    }
  }

  function assertEqual(actual, expected, message) {
    if (actual !== expected) {
      results.failed++;
      results.failures.push(message + ': expected ' + expected + ', got ' + actual);
    } else {
      results.passed++;
    }
  }

  function report() {
    console.log(results.passed + ' passed, ' + results.failed + ' failed');
    if (results.failures.length > 0) {
      results.failures.forEach(function (f) { console.log('  FAIL: ' + f); });
    }
    return results.failed === 0;
  }

  var Assert = { assertClose: assertClose, assertEqual: assertEqual, report: report, results: results };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Assert;
  } else {
    global.Assert = Assert;
  }
})(typeof window !== 'undefined' ? window : globalThis);
