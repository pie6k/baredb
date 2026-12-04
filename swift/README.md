# clientdb for Swift

The iPhone and Mac client for [clientdb](https://clientdb.com). Build your native apps on the same data as your web app: each keeps its own copy on the device, in SQLite, so it opens instantly, works offline, and shows a change from another device as soon as it's saved.

Models are generated from your schema, so `todo.title`, `project.todos` and `Todo.Insert` are typed. Reading is a plain property access, and a change shows on screen immediately and is saved in the background.

iOS 17 / macOS 14+, Swift 6. Linux builds and tests everything except the SwiftUI helpers.

## Install

1. Export the schema from your server project, with `exportSchema` from `@clientdb/schema` (the Prisma generator writes it too):

```ts
// scripts/export-schema.ts
import { writeFileSync } from "node:fs";
import { exportSchema } from "@clientdb/schema";
import { schema } from "../src/sync/schema";

writeFileSync("clientdb.schema.json", JSON.stringify(exportSchema(schema)));
```

2. Add the package. In Xcode: **File → Add Package Dependencies…**, paste `https://github.com/pie6k/clientdb`, choose "Up to Next Major Version" from `0.8.1`, and add the **ClientDB** and **ClientDBSQLite** products to your app target. (`ClientDBCore` comes with them; add it alone only if you build your own client on the replica.)

3. Put `clientdb.schema.json` in your app target, then enable the plugin that generates the models: target → **Build Phases → Run Build Tool Plug-ins → +** → **ClientDBPlugin**. On the first build Xcode asks you to trust the plugin once: choose **Trust & Enable**. Headless builds on CI can't answer that prompt: pass `-skipPackagePluginValidation` to `xcodebuild`, or it stops at "Validate plug-in ClientDBPlugin".

With SwiftPM instead of an Xcode project:

```swift
// Package.swift
dependencies: [
  .package(url: "https://github.com/pie6k/clientdb", from: "0.8.1"),
],
targets: [
  .target(
    name: "App",
    dependencies: [
      .product(name: "ClientDB", package: "clientdb"),
      .product(name: "ClientDBSQLite", package: "clientdb"),
    ],
    plugins: [.plugin(name: "ClientDBPlugin", package: "clientdb")]
  ),
]
```

## Example

The same todo app as on [clientdb.com](https://clientdb.com): projects, members and todos.

```swift
// TodosApp.swift
import ClientDB
import ClientDBSQLite
import SwiftUI

@main
struct TodosApp: App {
  @State private var db: ClientDB?

  var body: some Scene {
    WindowGroup {
      if let db {
        TodosView().environment(db).syncsOnForeground(db)
      } else {
        ProgressView().task { db = try? await openDatabase() }
      }
    }
  }
}

@MainActor
func openDatabase() async throws -> ClientDB {
  let db = try await ClientDB.open(
    schema: .generated,
    storage: SQLiteStorage(applicationSupport: "clientdb.sqlite"),
    sync: SyncOptions(
      url: URL(string: "https://app.example.com/api/sync")!, // the endpoint from @clientdb/server
      realtime: true,
      token: { await Session.current.token() } // your auth; the server decides who the user is
    )
  )
  try await db.ready() // usable from the device copy, or the network on first launch
  return db
}
```

```swift
// TodosView.swift
import ClientDB
import SwiftUI

struct TodosView: View {
  @Environment(ClientDB.self) private var db
  @Live(.where(\.done == false).sorted(by: \.createdAt)) var todos: [Todo]

  var body: some View {
    List(todos) { todo in
      Toggle(todo.title, isOn: Binding(
        get: { todo.done },
        set: { done in try? todo.update { $0.done = done } } // on screen now, saved in the background
      ))
    }
    .toolbar {
      Button("Add") {
        guard let projectID = todos.first?.projectId, let viewerID = db.session.viewerId else { return }
        _ = try? db.todos.create(.init(title: "New todo", projectId: projectID, authorId: viewerID))
      }
    }
  }
}
```

`Insert` has every field the client may write, including `authorId`: pass `db.session.viewerId` yourself. The server's rules check the value (`enforce: ($) => ({ authorId: $.viewer.id })`) and reject a write that names someone else; they never fill it in.

More in the [Swift guide](https://clientdb.com/docs/swift):

- Queries chain and stay current as data changes: `db.todos.where(\.done == false).sorted(by: \.createdAt).limit(20)`, relations like `project.todos`, and `db.live(Query<Todo>.where(\.projectId == id))` for a query built elsewhere.
- Server queries search rows that aren't on the device: `db.todos.query(where: .contains(\.title, "launch", caseInsensitive: true), sortedBy: \.createdAt, .descending, limit: 20)` returns a `ServerQuery` with `rows`, `status`, `hasMore`, `loadMore()` and `refresh()`. The model's `query` rules on the server say which fields and operators are allowed. Alternatives: `.or([.contains(\.name, text, caseInsensitive: true)], [.contains(\.email, text, caseInsensitive: true)])`.
- Writes: `create`, `update`, `archive`, `delete`, `db.transaction { … }` for several changes saved together, and `db.undo()`.
- Cascades follow the schema's `onDelete`: deleting a team deletes the rows whose relation to it says `cascade` (`onDelete: Cascade` in `schema.prisma`), and undo restores them; `setNull` references are cleared and `restrict` ones refuse the delete. A row counts as archived (`isArchived`, hidden by default) while any row it cascades from is archived.
- Forms: `todo.edit { … }` keeps unsaved edits on top of the row, then `save()` or `revert()`.
- Server actions: `try await db.action(optimistic: { db in try db.todos[id]!.update { $0.done = true } }) { try await api.complete(id) }` shows the change at once and drops it once the server's own write has synced. `db.preview { … }` and `db.discardPreview(_:)` do the same by hand.
- Loading: models are `eager` (loaded at sign-in) or `lazy` (fetched by the key a read uses, like `todo.comments`, or whole on other reads). `todo.comments.status`, `todo.comments.preload()`. `ClientDB.open(…, load: .lazy)` makes every model lazy, and `load: .all` every model eager (when the server's session allows it; otherwise `SyncError.notAllowed(permission: .load, …)`).
- Repairs: `try await todo.forceSync()` or `try await db.todos.forceSync(ids)` asks the server to re-read rows (and their eager children) from its database and send every difference to every device; the session must allow `forceSync`.
- Memory: `ClientDB.open(…, eviction: .maxRows(5_000))` keeps at most that many rows. Past it, the loads used longest ago (a todo's comments, a server query's pages) are dropped whole, and a query over them reads `.partial` and loads again when read. What the app still holds stays: a `LiveQuery`, a `ServerQuery` or an entity keeps the loads it reads. Eager models and rows with unsent writes or drafts always stay.
- Session: `db.session` has the signed-in `viewer` (`viewerId`), its claims and `readOnly`. Declare a claim with the server's name and kind (`let staff = Claim("staff")`, `Claim("currentTeam").uuid()`) and read it with `db.session.claim(staff)`; `db.viewer(User.self)` is the viewer's row. Writes in a read-only session (or with `open(…, readOnly: true)`) throw `CoreError` `.readOnly`. Restricted fields the viewer may not read are `nil`, with `todo.isHidden(\.secret)`; generated fields are read-only.
- `try await db.sync()` returns once the device has everything the server had when it was called. `await db.clear()` deletes the local data and loads it again (signing out); a different viewer's stored data is deleted automatically.
- `db.syncStatus` is `bootstrapping`, `syncing`, `online`, `offline(reason)` (retried with backoff) or `outdated` (the server runs a newer protocol, or changed a model this build uses; update the app). `db.version` is `.current`, `.updateAvailable` (the server only added models; sync goes on) or `.reloadRequired` (writes throw; `SyncOptions(onReloadRequired:)` runs once).

Add your own logic in extensions of the generated classes; never edit the generated files:

```swift
extension Todo {
  func rename(_ title: String) throws {
    try update { $0.title = title.trimmingCharacters(in: .whitespaces) }
  }
}
```

## Modules

| Module | What |
|---|---|
| `ClientDB` | The app-facing database: typed entities, live queries, writes, undo, sync over HTTP and WebSocket. Observation-based. |
| `ClientDBSQLite` | SQLite storage on GRDB: rows, sync state, and the queue of unsent changes. |
| `ClientDBPlugin` | SwiftPM build-tool plugin: generates the model classes from `clientdb.schema.json`. |
| `ClientDBCore` | The platform-neutral replica ([`spec/replica.md`](../spec/replica.md)); passes every vector in [`spec/vectors`](../spec/vectors). |

## Tests

```sh
swift test                                             # vectors, codegen golden files, client, storage, sync (fake server)
CLIENTDB_TEST_PG=postgres://… swift/E2E/run.sh         # against the real server (needs `corepack enable && yarn install` at the repo root)
CLIENTDB_UPDATE_GOLDEN=1 swift test --filter Golden    # after a generator change
```

On Linux, `URLSession` WebSockets need a libcurl built with WebSocket support (Ubuntu's is not); without one, realtime falls back to polling. CI builds one so the e2e job covers the live path.

## License

Apache-2.0. See [LICENSE](LICENSE).
