export interface RoundRobinCandidate {
  userId: string;
  /** Higher weight => selected more often. */
  priority: number;
  /** Count of bookings already assigned in the balancing window. */
  currentLoad: number;
}

/**
 * Pick the next host for a round-robin event type: the candidate whose share
 * would be lowest AFTER taking this booking, (load + 1) / priority. Scoring the
 * next share rather than the current one (load / priority) makes weights count
 * from the very first booking - with everyone at zero load, load / priority ties
 * at 0 for every host and the pick fell to userId order, so a heavily weighted
 * host could go unpicked until the others had caught up. Ties go to the higher
 * priority, then userId for stability.
 */
export function roundRobinPick(candidates: RoundRobinCandidate[]): RoundRobinCandidate | null {
  const eligible = candidates.filter((c) => c.priority > 0);
  if (eligible.length === 0) return null;

  return eligible.slice().sort((a, b) => {
    const aScore = (a.currentLoad + 1) / a.priority;
    const bScore = (b.currentLoad + 1) / b.priority;
    if (aScore !== bScore) return aScore - bScore;
    if (a.priority !== b.priority) return b.priority - a.priority;
    return a.userId < b.userId ? -1 : 1;
  })[0]!;
}
