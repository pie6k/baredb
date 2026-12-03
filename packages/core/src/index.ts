export * from "./protocol";
export { InterestError, InterestMatcher, InterestSet, buildInterestFilter, earlierPosition, interestValue, loadInterestKey, positionSequence, wholeModelKey } from "./interest";
export { CoreError, completeRow, completeUpdate, toRowArray, toRowObject, type CoreErrorCode, type ClientEnvironment } from "./rows";
export {
  Replica,
  RowState,
  Table,
  coverageKey,
  type ChangeSet,
  type PersistDelta,
  type PersistRow,
  type ReplicaOptions,
  type RowChange,
  type Settled,
  type LocalTransaction,
  type TrackedLoad,
  type TransactionMode,
  type UndoEntry,
  type UndoStep,
} from "./replica";
export {
  RANGE_OPERATORS,
  TEXT_OPERATORS,
  WHERE_OPERATORS,
  assertFieldValue,
  compareFieldValues,
  conditionMatcher,
  isOrderable,
  isRangeOperator,
  isTextKind,
  isTextOperator,
  isWritableValue,
  operatorsFor,
  parseWhere,
  rowMatcher,
  validateCondition,
} from "./where";
export { checkVector, createReplica, normalize, observe, runStep, type Observation, type Step, type StepInput, type Vector } from "./conformance";
