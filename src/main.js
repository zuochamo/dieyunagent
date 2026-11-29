'use strict';

try {
  require('../scripts/win-utf8-console.cjs');
} catch (_) {
  /* ignore */
}
require('./app-paths').configure();
require('./main-entry.js');
