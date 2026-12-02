# clientdb for Swift

The Swift client for clientdb (wire protocol v2). iOS 17 / macOS 14+, Swift 6. Linux builds and tests everything except the SwiftUI helpers.

| Module | What |
|---|---|
| `ClientDBCore` | The pure `Replica` (`spec/replica.md`): rows, overlay, `expand`, drafts, undo, server input. Passes every vector in `spec/vectors/`. |
| `ClientDB` | The app-facing store: typed entities, live queries, mutations, undo, sync (HTTP and WebSocket). Observation-based. |
| `ClientDBSQLite` | SQLite storage on GRDB: `rows`, `meta`, and an `outbox` journal with one record per transaction. |
| `ClientDBPlugin` | SwiftPM build-tool plugin: generates the model classes from `clientdb.schema.json`. |

## Setup

1. Export the schema from the server project: `writeFileSync("clientdb.schema.json", JSON.stringify(exportSchema(schema)))` (from `@clientdb/schema`; the Prisma generator emits it too).
2. Put `clientdb.schema.json` in your app target's sources and add the plugin:

```swift
.target(name: "App", dependencies: [.product(name: "ClientDB", package: "clientdb"), .product(name: "ClientDBSQLite", package: "clientdb")],
        plugins: [.plugin(name: "ClientDBPlugin", package: "clientdb")])
```

In an Xcode project, add the package and enable the plugin under the target's Build Phases → Run Build Tool Plug-ins.

Every build regenerates the models: one class per model with typed fields, nested enums, forward relations (`issue.team`), inverse relations as live queries (`team.issues`), and `Insert` / `Changes` structs. Never edit them; add app logic in extensions:

```swift
extension Issue {
  var isMine: Bool { assigneeId == Session.current.userId }
  func rename(_ title: String) throws { try update { $0.title = title } }
}
```

## Use

```swift
let db = try await ClientDB.open(
  schema: .generated,
  storage: SQLiteStorage(applicationSupport: "clientdb-\(userId).sqlite"),
  sync: SyncOptions(url: URL(string: "https://app.example.com/api/sync")!, realtime: true, token: { await session.token() }))
try await db.ready(.critical)   // critical models usable, from storage or the network (`.all` waits for everything)
db.viewerId                     // the signed-in user, as the server verified it from the token

// Reads: entities are Observable per field, queries are maintained incrementally.
let open = db.issues.query(.where(\.teamId == teamID, \.hidden == false).sorted(by: \.updatedAt, .descending).limit(50))
open.rows      // [Issue]
open.count     // ignoring the limit
team.issues    // the same kind of query, interned per team

// Writes are visible at once and sent in the background.
let issue = try db.issues.create(.init(teamId: teamID, title: "New"))
try issue.update { $0.title = "Renamed" }
try await issue.archive().confirmed()       // throws the TransactionRejection if the server refuses
try db.transaction { tx in
  let other = try tx.create(Issue.self, .init(teamId: teamID, title: "Second"))
  try tx.update(other) { $0.assigneeId = me.id }
}
try db.undo()                               // reports fields someone else changed meanwhile

// Forms: drafts are unsaved edits on top of the row.
try issue.edit { $0.title = "Typing…" }
try issue.save()                            // or issue.revert()

// Partially loaded models (load: { partial: [...] }) fetch when read: a list whose rows each read
// `issue.comments.count` makes one request, and the counts fill in when the rows arrive.
issue.comments.status                       // .partial, .loading, .complete or .failed; also `isLoading`
try await issue.comments.preload()          // fetch without reading, e.g. before navigating
```

SwiftUI: put the database in the environment and use `@Live`:

```swift
ContentView().environment(db).syncsOnForeground(db)

struct IssuesView: View {
  @Live(.where(\.hidden == false).sorted(by: \.updatedAt, .descending)) var issues: [Issue]
  var body: some View { List(issues) { Text($0.title) } }
}
```

`Insert` has every field, including fields like `authorId`: pass `db.viewerId` yourself. The server's rules check the value (`enforce: { authorId: $.viewer.id }`) and reject a write that names someone else; they never fill it in.

`db.syncStatus` is `bootstrapping`, `syncing`, `online`, `offline(reason)` (retried with backoff) or `outdated` (the server runs another protocol or schema version; update the app). Concurrency: the store and entities live on the main actor; network IO and JSON decoding run off it.

## Tests

```sh
swift test                         # vectors, codegen golden files, client, storage, sync (fake server)
CLIENTDB_TEST_PG=postgres://… swift/E2E/run.sh   # against the real server (needs `corepack enable && yarn install` at the repo root)
CLIENTDB_UPDATE_GOLDEN=1 swift test --filter Golden   # after a generator change
```

On Linux, `URLSession` WebSockets need a libcurl built with WebSocket support (Ubuntu's is not); without one, realtime falls back to polling. CI builds one so the e2e job covers the live path.
