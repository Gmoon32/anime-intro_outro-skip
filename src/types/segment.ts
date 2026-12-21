export type SegmentType = 'intro' | 'outro';
export type SegmentSource = 'sponsorblock' | 'chapters' | 'heuristic';

export interface SkipSegment {
  start: number;
  end: number;
  type: SegmentType;
  source: SegmentSource;
  /** Optional seek boundary when the suggestion hides before the episode ends. */
  skipLimit?: number;
}
