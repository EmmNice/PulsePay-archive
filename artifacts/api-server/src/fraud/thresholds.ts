/**
 * Fraud engine tunables — extracted so they can be imported without pulling in the
 * engine's database dependency.
 *
 * `engine.ts` re-exports these, so existing importers are unaffected; new pure modules
 * (e.g. customerReportAlert.ts) and their unit tests import them from here directly and
 * stay database-free.
 */

/** Score at or above which a payment is refused outright. */
export const BLOCK_THRESHOLD = 70;
/** Score at or above which a payment proceeds but an alert is raised. */
export const REVIEW_THRESHOLD = 40;

export const THRESHOLDS = {
  /** Debits in this window feed the velocity rules. */
  velocityWindowMinutes: 30,
  /** More than this many debits in the window is abnormal. */
  velocityCount: 5,
  /** More than this much value in the window is abnormal. */
  velocityAmount: 200_000,
  /** A payment this many times the customer's own average is abnormal. */
  amountAnomalyMultiple: 10,
  /** Below this, "10x your average" is noise rather than signal. */
  amountAnomalyFloor: 20_000,
  /** An account younger than this moving a large sum is abnormal. */
  newAccountDays: 3,
  newAccountAmount: 100_000,
  /** A first-ever payment to a destination, this large, is abnormal. */
  newBeneficiaryAmount: 100_000,
  /** Paying this many distinct destinations in the window suggests fan-out. */
  fanoutDistinctCounterparties: 4,
  /** Silent for this long, then suddenly large. */
  dormantDays: 60,
  dormantAmount: 100_000,
  /** Repeated payments within this fraction below a round threshold. */
  structuringNearMissRatio: 0.9,
  structuringRepeats: 3,
  /**
   * How close to a threshold counts as "hugging the line" for the near-miss
   * clustering rule below. 0.85 means within the top 15% of the gate.
   */
  nearThresholdRatio: 0.85,
  /** This many simultaneous near-misses is itself a signal. */
  nearThresholdSignalCount: 3,
} as const;
