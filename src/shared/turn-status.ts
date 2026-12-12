export const TURN_STATUSES = ['generating', 'completed', 'refunded'] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];
