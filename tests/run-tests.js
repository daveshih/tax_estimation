// Runs all known-answer tests. Usage: node tests/run-tests.js

var Assert = require('./assert.js');

require('./test-federal.js');
require('./test-ca.js');
require('./test-roth.js');
require('./test-csv.js');
require('./test-transactions.js');
require('./test-dividends.js');
require('./test-adapter-fidelity.js');
require('./test-adapter-schwab.js');
require('./test-adapter-vanguard.js');
require('./test-adapter-dividend-schedule.js');

var ok = Assert.report();
process.exit(ok ? 0 : 1);
