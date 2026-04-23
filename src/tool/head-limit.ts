/**
 * Head-limit helper for tools that return lists (file search, directory
 * listings). Returns the first N items plus a flag indicating whether
 * there were more. The tool signals `wasTruncated` back to the agent so
 * it can refine its query (tighter pattern, narrower path) rather than
 * silently losing results.
 */

export interface HeadLimitResult<T> {
  items: T[];
  wasTruncated: boolean;
  /** Total item count observed, regardless of the limit. */
  totalSeen: number;
}

export function applyHeadLimit<T>(
  items: readonly T[],
  limit: number,
): HeadLimitResult<T> {
  return {
    items: items.slice(0, limit),
    wasTruncated: items.length > limit,
    totalSeen: items.length,
  };
}
