// 2026 Tax Forecast Webapp — rules/2026.js
//
// All 2026-specific numbers live here so a future year's update is "copy
// this file to rules/<year>.js, bump the numbers, point index.html (and
// the other modules' require paths) at the new file." Nothing in
// federal.js / ca.js / roth.js should hardcode a bracket, rate, or
// threshold directly.
//
// This file holds only shared tax-law constants — the same for any
// filer in a given year. Anything personal (a specific rental
// property's basis, placed-in-service date, etc.) belongs in
// me.local.js instead — see me.local.example.js.
//
// Bracket arrays are ascending and cumulative: each entry's `upTo` is the
// top of that bracket (Infinity for the top one). See federal.js
// `computeBracketTax` for how these are walked.

(function (global) {
  'use strict';

  var TaxConfig = {
    year: 2026,

    federal: {
      // Source: IRS Rev. Proc. 2025-32 (the actual tax-year-2026 inflation
      // adjustments, published Oct. 2025) -- these replace an earlier pass
      // at this file that had 2025's figures in here instead (caught
      // 2026-12-05 while double-checking the capital-gains thresholds
      // specifically; the single-filer 35% "upTo" was also, separately,
      // the 2025 *MFS* figure, not Single's). Cross-checked against the
      // IRS's own tax-year-2026 inflation-adjustments news release
      // (irs.gov/newsroom) for the ordinary brackets, and against Tax
      // Foundation's Rev.-Proc.-2025-32-sourced table for the LTCG
      // breakpoints specifically (the Rev. Proc. PDF itself didn't have
      // an extractable text layer at the time).
      ordinaryBrackets: {
        single: [
          { upTo: 12400, rate: 0.10 },
          { upTo: 50400, rate: 0.12 },
          { upTo: 105700, rate: 0.22 },
          { upTo: 201775, rate: 0.24 },
          { upTo: 256225, rate: 0.32 },
          { upTo: 640600, rate: 0.35 },
          { upTo: Infinity, rate: 0.37 }
        ],
        mfj: [
          { upTo: 24800, rate: 0.10 },
          { upTo: 100800, rate: 0.12 },
          { upTo: 211400, rate: 0.22 },
          { upTo: 403550, rate: 0.24 },
          { upTo: 512450, rate: 0.32 },
          { upTo: 768700, rate: 0.35 },
          { upTo: Infinity, rate: 0.37 }
        ]
      },

      // LTCG / qualified dividend brackets. These stack on top of ordinary
      // taxable income — see federal.js `computeStackedBracketTax`.
      ltcgBrackets: {
        single: [
          { upTo: 49450, rate: 0.00 },
          { upTo: 545500, rate: 0.15 },
          { upTo: Infinity, rate: 0.20 }
        ],
        mfj: [
          { upTo: 98900, rate: 0.00 },
          { upTo: 613700, rate: 0.15 },
          { upTo: Infinity, rate: 0.20 }
        ]
      },

      standardDeduction: { single: 16100, mfj: 32200 },

      saltCap: 40000, // 2026 figure (not the permanent "no cap" rule)

      niit: {
        rate: 0.038,
        threshold: { single: 200000, mfj: 250000 }
      },

      // $3,000 of net capital loss (after ST/LT netting) can offset
      // ordinary income per year; the rest carries forward.
      capitalLossOrdinaryOffsetCap: 3000
    },

    ca: {
      // Source: FTB 2026 indexing announcement.
      brackets: {
        single: [
          { upTo: 11456, rate: 0.01 },
          { upTo: 27157, rate: 0.02 },
          { upTo: 42861, rate: 0.04 },
          { upTo: 59498, rate: 0.06 },
          { upTo: 75197, rate: 0.08 },
          { upTo: 384109, rate: 0.093 },
          { upTo: 460927, rate: 0.103 },
          { upTo: 768213, rate: 0.113 },
          { upTo: Infinity, rate: 0.123 }
        ],
        mfj: [
          { upTo: 22912, rate: 0.01 },
          { upTo: 54314, rate: 0.02 },
          { upTo: 85722, rate: 0.04 },
          { upTo: 118996, rate: 0.06 },
          { upTo: 150394, rate: 0.08 },
          { upTo: 768218, rate: 0.093 },
          { upTo: 921854, rate: 0.103 },
          { upTo: 1536426, rate: 0.113 },
          { upTo: Infinity, rate: 0.123 }
        ]
      },

      standardDeduction: { single: 5900, mfj: 11800 },

      // Form 540 line 32 — a credit against tax, not a deduction against
      // income.
      exemptionCredit: {
        single: 158,
        mfj: 316,
        dependent: 491
      },

      // 1% Mental Health Services Tax surcharge. Not doubled for MFJ —
      // same $1,000,000 threshold either way.
      mentalHealthSurcharge: {
        threshold: 1000000,
        rate: 0.01
      }
    },

    // Quarterly estimated-payment due dates and each jurisdiction's own
    // schedule weights (used by ui.js to show required-to-date vs. paid,
    // and to split a remaining balance across quarters not yet paid).
    // Federal is even 25/25/25/25; CA's is uneven (30/40/0/30).
    estimatedPayments: {
      dueDates: ['2026-04-15', '2026-06-15', '2026-09-15', '2027-01-15'],
      federalSchedule: [0.25, 0.25, 0.25, 0.25],
      caSchedule: [0.30, 0.40, 0.00, 0.30]
    }
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = TaxConfig;
  } else {
    global.TaxConfig = TaxConfig;
  }
})(typeof window !== 'undefined' ? window : globalThis);
