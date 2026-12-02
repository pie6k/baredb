# @clientdb/mobx

## 0.5.0

### Patch Changes

- @clientdb/client@0.5.0

## 0.4.0

### Minor Changes

- 1bd77f8: `db.$computed(fn)` and `db.$effect(fn)` derive values and run effects with whichever reactivity the client uses (built-in signals or MobX), so there is no `computed` to pick from the right package. `mobxReactivity()` no longer needs the `mobx` module passed in: it uses the app's `mobx` (a peer dependency); passing one still works.

### Patch Changes

- Updated dependencies [1bd77f8]
- Updated dependencies [ae2dfe1]
- Updated dependencies [a5c02b9]
- Updated dependencies [7725846]
- Updated dependencies [5ea54c1]
- Updated dependencies [5bb3959]
- Updated dependencies [cd181ea]
- Updated dependencies [bc76ce5]
  - @clientdb/client@0.4.0
