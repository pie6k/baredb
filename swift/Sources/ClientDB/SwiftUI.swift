#if canImport(SwiftUI)
  import ClientDBCore
  import SwiftUI

  /// A live query in a SwiftUI view. Reads the database from the environment (`.environment(db)`):
  ///
  ///     @Live(.where(\.teamId == teamID).sorted(by: \.updatedAt, .descending)) var issues: [Issue]
  ///
  /// `$issues` is the underlying `LiveQuery` (count, status, `load()`).
  @MainActor
  @propertyWrapper
  public struct Live<T: Entity>: DynamicProperty {
    @Environment(ClientDB.self) private var db
    @State private var holder = Holder()
    private let query: Query<T>

    public init(_ query: Query<T> = .all) { self.query = query }

    public var wrappedValue: [T] { resolved.rows }
    public var projectedValue: LiveQuery<T> { resolved }

    public func update() { _ = resolved }

    private var resolved: LiveQuery<T> {
      if let live = holder.query as? LiveQuery<T>, live.spec == query.spec { return live }
      let live = db.query(T.self, query)
      holder.query = live
      return live
    }

    /// Keeps the query alive while the view is; not observed itself.
    private final class Holder {
      var query: AnyObject?
    }
  }

  extension View {
    /// Pulls (and pushes pending writes) whenever the scene becomes active.
    public func syncsOnForeground(_ db: ClientDB) -> some View { modifier(SyncOnForeground(db: db)) }
  }

  private struct SyncOnForeground: ViewModifier {
    let db: ClientDB
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
      content.onChange(of: phase) { _, phase in
        if phase == .active { Task { try? await db.sync() } }
      }
    }
  }
#endif
