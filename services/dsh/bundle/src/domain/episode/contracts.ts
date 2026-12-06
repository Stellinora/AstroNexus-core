export interface EpisodeMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly seq: number;
}

export interface Episode {
  readonly episodeId: number;
  readonly sessionId: string;
  readonly turn: number;
  readonly transcript: readonly EpisodeMessage[];
  readonly startedAt: number;
  readonly endedAt: number;
  readonly reflectedAt: number | null;
  /** Reflexion attempts already spent on this episode; unreflected episodes stop being retried at the cap. */
  readonly attempts: number;
}

export interface EpisodeInput {
  readonly sessionId: string;
  readonly turn: number;
  readonly transcript: readonly EpisodeMessage[];
  readonly startedAt: number;
  readonly endedAt: number;
}

export interface EpisodeStore {
  record(input: EpisodeInput): Promise<Episode>;
  /**
   * Episodes awaiting reflection, oldest first.
   * @param limit maximum rows to return.
   * @param maxAttempts episodes with this many failed attempts are skipped, so one unusable
   * transcript cannot block the queue forever.
   */
  recentUnreflected(limit?: number, maxAttempts?: number): Promise<readonly Episode[]>;
  markReflected(episodeIds: readonly number[]): Promise<void>;
  /** Record one failed distillation attempt without consuming the episode. */
  markAttempt(episodeIds: readonly number[]): Promise<void>;
  /** Unreflected episodes that already hit the attempt cap and will not be retried. */
  countAbandoned(maxAttempts?: number): Promise<number>;
  /**
   * Drop reflected transcripts older than the cutoff. Unreflected episodes are never touched:
   * they are still the only copy of something the reflection pipeline has not consumed yet.
   * @param olderThanMs - retention window; a non-positive window disables pruning.
   * @param now - cloud time.
   * @returns how many rows were removed.
   */
  pruneReflected(olderThanMs: number, now?: number): Promise<number>;
  close(): Promise<void>;
}
