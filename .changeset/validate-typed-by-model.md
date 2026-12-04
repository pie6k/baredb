---
"@clientdb/server": patch
---

`validate` is typed by model. `before` and `after` are rows of the model the rules are for, so a misspelled field is a compile error. `db.find(model, field, value)` takes a model name and one of its fields, and returns that model's rows. `ValidateInput` takes the row type, and `ValidateDatabase<Schema>` is exported.
