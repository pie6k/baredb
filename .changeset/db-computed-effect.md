---
"@clientdb/client": minor
"@clientdb/mobx": minor
---

`db.$computed(fn)` and `db.$effect(fn)` derive values and run effects with whichever reactivity the client uses (built-in signals or MobX), so there is no `computed` to pick from the right package. `mobxReactivity()` no longer needs the `mobx` module passed in: it uses the app's `mobx` (a peer dependency); passing one still works.
