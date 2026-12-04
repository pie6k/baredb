/**
 * Deliberately broken variants of the protocol. Each turns off one rule docs/sync-architecture.md depends on; the
 * simulator must find a violation for every one of them (`test/simulator.test.ts`), which shows it can catch the
 * bug class each rule prevents.
 */
/** One broken rule, or several joined with `+` (to show which rules back each other up). */
export type Variant =
  | "correct"
  | `${string}+${string}`
  /** The drain takes a row's new tokens from its current state instead of the captured new values (review finding 1). */
  | "newFromCurrent"
  /** Upserts decided from visibility at send time only, ignoring the action's own new state (finding 1). */
  | "sendTimeOnly"
  /** Merge a row's changes across transactions even when its tokens changed (finding 1). */
  | "mergeAcrossTokens"
  /** Merged changes keep only the first old value (finding 5). */
  | "firstOldOnly"
  /** Client keeps no tombstones (finding 6). */
  | "noTombstones"
  /** Client evaluates against parent presence, not the least fixpoint (finding 2). */
  | "greatestFixpoint"
  /** Client doesn't load a parent's subtree (or revalidate its keys) when the parent appears (§5.7). */
  | "noSubtreeOnAppear"
  /** Lazy clients don't revalidate on a token gain (finding 3). */
  | "noLazyRevalidateOnGain"
  /** A parent's `parentCondition` columns changing doesn't refresh its dependents. */
  | "noConditionRefresh"
  /** A parent the server deleted counts as "not yet shipped": its children are staged and refetched, not cascaded. */
  | "stageDeletedParents"
  /** Lazy answers older than the stream position aren't caught up for their addresses (D4 `since`). */
  | "noReplaySince"
  /** Lazy collection keys don't follow their parent row (a parent becoming visible doesn't refresh the key). */
  | "noKeyParentInterest"
  /** Answers computed under an older access plan are applied instead of re-requested. */
  | "applyStalePlanAnswers"
  /** No lazy-key invalidation when a row's access changes (children it grants or hides go unnoticed by lazy keys). */
  | "noLazyAccessInvalidation"
  /** A held row whose routing columns change doesn't revalidate its held subtree (finding 1, client side). */
  | "noRoutingRefresh"
  /** Sent rows carry their current routing values instead of the action's (hides intermediate routing states). */
  | "currentRouting"
  /** Token losses are evaluated only at the end of a batch (a token lost and regained in one batch hides the gap). */
  | "batchTokenLoss"
  /** Rows kept through a parent that isn't on the device fetch only the parent, not themselves (finding 10). */
  | "absentAlwaysPasses"
  /** A lazy pull's interest is fixed at its start (rows first delivered in it miss its later actions). */
  | "staticInterest"
  /** Answers read before the client's tokens last changed are applied instead of re-requested. */
  | "applyPreTokenAnswers"
  /** A key revalidation removes held rows the key no longer returns without re-reading them by id. */
  | "keyRemovalWithoutIds"
  /** Rows removed by the client's evaluation leave no tombstone (a stale answer can bring them back). */
  | "noEvaluationTombstones"
  /** Bulk markers carry only the touched rows' own tokens, even for models readable through edges. */
  | "bulkOwnTokensOnly"
  /** Answers read ahead of the stream are applied before the stream catches up. */
  | "answersAheadOfStream"
  /** A revalidation answer's tokens replace the client's only when it is at the cursor; a token the answer lacks is asked about again. */
  | "tokensOnlyAtCursor"
  /** A pull doesn't send the session's own token changes (claims), only the logged ones. */
  | "noSessionDelta"
  /** A token load leaves out what the server's other tokens grant, not what the client's did (a session's claim it doesn't know of yet). */
  | "tokensFromServerOnly"
  /** Edge keys come from the parent's current state only, not its state before committed changes not logged yet. */
  | "edgeKeysFromCurrent"
  /** A pull's token change takes its position only from a later head, not from the head the pull ended at when nothing was logged meanwhile. */
  | "tokensPositionedByNewHead"
  /** Not broken: decides visibility by a full evaluation at send time instead of the drain's exact readers. */
  | "sendTimeVisibility";

export const BROKEN_VARIANTS: readonly Exclude<Variant, "correct">[] = [
  "newFromCurrent",
  "sendTimeOnly",
  "mergeAcrossTokens",
  "firstOldOnly",
  "noTombstones",
  "greatestFixpoint",
  "noSubtreeOnAppear",
  "noLazyRevalidateOnGain",
  "noConditionRefresh",
  "stageDeletedParents",
  "noReplaySince",
  "noKeyParentInterest",
  "applyStalePlanAnswers",
  "noLazyAccessInvalidation",
  "noRoutingRefresh",
  "currentRouting",
  "batchTokenLoss",
  "absentAlwaysPasses",
  "staticInterest",
  "applyPreTokenAnswers",
  "keyRemovalWithoutIds",
  "noEvaluationTombstones",
  "bulkOwnTokensOnly",
  "answersAheadOfStream",
  "tokensOnlyAtCursor",
  "noSessionDelta",
];
