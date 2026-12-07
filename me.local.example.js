// 2026 Tax Forecast Webapp — me.local.example.js
//
// Template for personal, property-specific numbers that don't belong in
// rules/2026.js (which is meant to be the same for any filer, not
// specific to one person's rental). Copy this file to me.local.js
// (already in .gitignore — never committed) and fill in your own
// numbers. index.html loads me.local.js right after rules/2026.js, if
// it exists; if it doesn't, the app just skips the rental-depreciation
// default and explanatory note — the Depreciation field still works,
// you just type your own number directly instead of getting one
// pre-filled.
//
// Whatever me.local.js supplies is always treated as the source of
// truth for this page load; the app caches the last-loaded values into
// localStorage too (see getRentalDepreciationAssumptions in ui.js), so
// a later load with this file missing still falls back to whatever was
// last seen, instead of losing the explanation entirely.

(function (global) {
  'use strict';

  var TaxConfig = (typeof module !== 'undefined' && module.exports) ? require('./rules/2026.js') : global.TaxConfig;

  TaxConfig.rental = {
    depreciation: {
      method: 'straight-line-mid-month',
      usefulLifeYears: 27.5,
      buildingBasis: 0, // your rental building's depreciable basis (not land)
      annualDepreciation: 0, // buildingBasis / usefulLifeYears, pre-computed here since the mid-month convention's first/last-year math isn't modeled
      placedInServiceDate: '' // YYYY-MM-DD
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
