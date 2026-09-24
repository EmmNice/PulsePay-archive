export const BLOCK_THRESHOLD = 70;
export const REVIEW_THRESHOLD = 40;

export const THRESHOLDS = {
  velocityWindowMinutes: 30,
  velocityCount: 5,
  velocityAmount: 200_000,
  amountAnomalyMultiple: 10,
  amountAnomalyFloor: 20_000,
  newAccountDays: 3,
  newAccountAmount: 100_000,
  newBeneficiaryAmount: 100_000,
  fanoutDistinctCounterparties: 4,
  dormantDays: 60,
  dormantAmount: 100_000,
  structuringNearMissRatio: 0.9,
  structuringRepeats: 3,
  nearThresholdRatio: 0.85,
  nearThresholdSignalCount: 3,
} as const;
