import ClientDBCore
import Foundation

#if canImport(FoundationNetworking)
  import FoundationNetworking
#endif

public enum SyncError: Error, Sendable, Equatable, CustomStringConvertible {
  case notConnected
  case unauthorized
  case http(status: Int, body: String)
  /// The server answered with a protocol `error` (e.g. `ProtocolMismatch`).
  case server(code: String, message: String)
  /// The server runs another schema version; the app must update.
  case schemaOutdated(server: String, client: String)
  /// The session may not do what the client asked (`NotAllowed`): download more than its load mode (sync stops), or
  /// force sync rows.
  case notAllowed(permission: SessionPermission, message: String)
  case badResponse(String)

  /// The error for a protocol `error` the server answered with.
  static func server(code: String, message: String, permission: SessionPermission?) -> SyncError {
    if code == "NotAllowed", let permission { return .notAllowed(permission: permission, message: message) }
    return .server(code: code, message: message)
  }

  public var description: String {
    switch self {
    case .notConnected: "Not connected to a sync server"
    case .unauthorized: "Unauthorized"
    case .http(let status, let body): "HTTP \(status): \(body)"
    case .server(let code, let message): "\(code): \(message)"
    case .schemaOutdated(let server, let client): "Schema outdated (server \(server), client \(client))"
    case .notAllowed(let permission, let message): "Not allowed (\(permission.rawValue)): \(message)"
    case .badResponse(let s): "Bad response: \(s)"
    }
  }
}

/// A realtime connection (`WS …/live`): server messages in order, and transactions up.
public protocol LiveConnection: Sendable {
  var messages: AsyncThrowingStream<ServerMessage, Error> { get }
  func send(_ message: ClientMessage) async throws
  func close()
}

/// The sync endpoints (`spec/protocol.md`). `HTTPTransport` talks to a real server; tests inject fakes.
public protocol SyncTransport: Sendable {
  /// `models`: only these of the models `load` holds whole (`.lazy`: no rows at all, the session's meta only).
  func bootstrap(models: [String]?, load: LoadMode) async throws -> AsyncThrowingStream<StreamMessage, Error>
  func pull(_ request: PullRequest) async throws -> AsyncThrowingStream<StreamMessage, Error>
  func push(clientId: String, transactions: [WireTransaction]) async throws -> [PushResult]
  /// Rows of lazy models for every load key in `loads` (with their eager relations), in one request.
  func partial(_ loads: [LoadKey]) async throws -> LoadResult
  /// The same, naming the asking client (see `RevalidateRequest.clientId`).
  func partial(_ loads: [LoadKey], clientId: String?) async throws -> LoadResult
  /// One page of a server query.
  func query(_ request: QueryRequest) async throws -> QueryResult
  /// Reads held rows again (`POST …/revalidate`).
  func revalidate(_ request: RevalidateRequest) async throws -> RevalidateResult
  /// Reads rows again from the database (`POST …/force-sync`).
  func forceSync(_ request: ForceSyncRequest) async throws -> ForceSyncResult
  func connect(_ hello: Hello) async throws -> any LiveConnection
  /// This transport naming `schema` on every request (`ClientDB-Schema`, the WebSocket `hello`'s `schema`).
  func forSchema(_ schema: Schema) -> any SyncTransport
  /// Records the client's manifest on the server (`POST …/schema`) after it answered `SchemaUnknown`.
  func registerSchema() async throws
}

extension SyncTransport {
  public func partial(_ loads: [LoadKey], clientId: String?) async throws -> LoadResult { try await partial(loads) }
  public func forSchema(_ schema: Schema) -> any SyncTransport { self }
  public func registerSchema() async throws {}
}

/// URLSession transport: NDJSON over HTTP and a WebSocket, both with `Authorization: Bearer`.
public struct HTTPTransport: SyncTransport {
  public let baseURL: URL
  public let token: @Sendable () async throws -> String?
  public let session: URLSession
  /// The client's schema id and manifest (`forSchema`): every request names the id, and `registerSchema` sends the manifest.
  public private(set) var schemaId: String?
  private var manifest: [String: String]?

  /// `baseURL` is the sync mount point, e.g. `https://app.example.com/api/sync`.
  public init(baseURL: URL, session: URLSession = .shared, token: @escaping @Sendable () async throws -> String? = { nil }) {
    self.baseURL = baseURL
    self.session = session
    self.token = token
  }

  private func request(_ path: String, query: [URLQueryItem] = [], method: String = "GET", body: JSONValue? = nil) async throws -> URLRequest {
    var components = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
    if !query.isEmpty { components.queryItems = query }
    var request = URLRequest(url: components.url!)
    request.httpMethod = method
    request.cachePolicy = .reloadIgnoringLocalCacheData
    if let token = try await token() { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    if let schemaId { request.setValue(schemaId, forHTTPHeaderField: schemaHeader) }
    if let body {
      request.httpBody = body.data
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return request
  }

  private func check(_ response: URLResponse, body: () async throws -> Data) async throws {
    guard let http = response as? HTTPURLResponse else { throw SyncError.badResponse("not HTTP") }
    if http.statusCode == 401 { throw SyncError.unauthorized }
    guard (200..<300).contains(http.statusCode) else {
      let data = try await body()
      // A 403 is the session's refusal, unless it names what was forbidden (a server query outside its rules).
      if let json = try? JSONValue.parse(data), json["t"]?.stringValue == "error" {
        throw SyncError.server(
          code: json["code"]?.stringValue ?? "Error", message: json["message"]?.stringValue ?? "",
          permission: json["permission"]?.stringValue.flatMap(SessionPermission.init(rawValue:)))
      }
      if http.statusCode == 403 { throw SyncError.unauthorized }
      throw SyncError.http(status: http.statusCode, body: String(decoding: data, as: UTF8.self))
    }
  }

  public func forSchema(_ schema: Schema) -> any SyncTransport {
    var copy = self
    copy.schemaId = schema.id
    copy.manifest = schema.manifest
    return copy
  }

  public func registerSchema() async throws {
    guard let manifest else { return }
    let models = JSONObject(manifest.keys.sorted().map { ($0, JSONValue.string(manifest[$0]!)) })
    _ = try await sent(request("schema", method: "POST", body: ["models": .object(models)]))
  }

  /// A server that doesn't know the schema id (a client newer than the server's release) answers `SchemaUnknown`:
  /// the manifest is registered, and the request sent once more.
  private func registering<T>(_ send: () async throws -> T) async throws -> T {
    do {
      return try await send()
    } catch SyncError.server(code: "SchemaUnknown", _) where manifest != nil {
      try await registerSchema()
      return try await send()
    }
  }

  private func ndjson(_ request: URLRequest) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    try await registering { try await stream(request) }
  }

  private func stream(_ request: URLRequest) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    #if canImport(FoundationNetworking)
      // swift-corelibs-foundation has no `bytes(for:)`; read the whole response.
      let (data, response) = try await session.data(for: request)
      try await check(response) { data }
      let messages = try data.split(separator: UInt8(ascii: "\n")).map { try StreamMessage(json: JSONValue.parse([UInt8]($0))) }
      return AsyncThrowingStream { continuation in
        for message in messages { continuation.yield(message) }
        continuation.finish()
      }
    #else
      let (bytes, response) = try await session.bytes(for: request)
      try await check(response) {
        var data = Data()
        for try await b in bytes { data.append(b) }
        return data
      }
      return AsyncThrowingStream { continuation in
        let task = Task {
          do {
            for try await line in bytes.lines where !line.isEmpty { continuation.yield(try StreamMessage(json: JSONValue.parse(line))) }
            continuation.finish()
          } catch {
            continuation.finish(throwing: error)
          }
        }
        continuation.onTermination = { _ in task.cancel() }
      }
    #endif
  }

  private func json(_ request: URLRequest) async throws -> JSONValue {
    try await registering { try await sent(request) }
  }

  private func sent(_ request: URLRequest) async throws -> JSONValue {
    let (data, response) = try await session.data(for: request)
    try await check(response) { data }
    return try JSONValue.parse(data)
  }

  public func bootstrap(models: [String]?, load: LoadMode) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    var query: [URLQueryItem] = []
    if let models { query.append(URLQueryItem(name: "models", value: models.joined(separator: ","))) }
    if load != .schema { query.append(URLQueryItem(name: "load", value: load.rawValue)) }
    return try await ndjson(request("bootstrap", query: query))
  }

  public func pull(_ pull: PullRequest) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    try await ndjson(request("pull", method: "POST", body: pull.json))
  }

  public func push(clientId: String, transactions: [WireTransaction]) async throws -> [PushResult] {
    let body: JSONValue = ["clientId": .string(clientId), "transactions": .array(transactions.map(\.json))]
    let response = try await json(request("push", method: "POST", body: body))
    return try (response["results"]?.arrayValue ?? []).map(PushResult.init(json:))
  }

  public func partial(_ loads: [LoadKey]) async throws -> LoadResult {
    try await partial(loads, clientId: nil)
  }

  public func partial(_ loads: [LoadKey], clientId: String?) async throws -> LoadResult {
    var body: JSONObject = [
      "loads": .array(
        loads.map { load in
          ["model": .string(load.model), "field": load.field.map(JSONValue.string) ?? .null, "key": load.field == nil ? .null : .string(load.key.jsString)]
        })
    ]
    if let clientId { body["clientId"] = .string(clientId) }
    return try LoadResult(json: await json(request("partial", method: "POST", body: .object(body))))
  }

  public func query(_ query: QueryRequest) async throws -> QueryResult {
    try QueryResult(json: await json(request("query", method: "POST", body: query.json)))
  }

  public func revalidate(_ request: RevalidateRequest) async throws -> RevalidateResult {
    try RevalidateResult(json: await json(self.request("revalidate", method: "POST", body: request.json)))
  }

  public func forceSync(_ request: ForceSyncRequest) async throws -> ForceSyncResult {
    try ForceSyncResult(json: await json(self.request("force-sync", method: "POST", body: request.json)))
  }

  public func connect(_ hello: Hello) async throws -> any LiveConnection {
    var components = URLComponents(url: baseURL.appendingPathComponent("live"), resolvingAgainstBaseURL: false)!
    components.scheme = components.scheme == "https" ? "wss" : "ws"
    var request = URLRequest(url: components.url!)
    if let token = try await token() { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let task = session.webSocketTask(with: request)
    let connection = WebSocketConnection(task: task)
    task.resume()
    try await connection.send(.hello(hello, schema: schemaId ?? ""))
    return connection
  }
}

final class WebSocketConnection: LiveConnection, @unchecked Sendable {
  let task: URLSessionWebSocketTask
  let messages: AsyncThrowingStream<ServerMessage, Error>
  private let continuation: AsyncThrowingStream<ServerMessage, Error>.Continuation

  init(task: URLSessionWebSocketTask) {
    self.task = task
    (messages, continuation) = AsyncThrowingStream.makeStream()
    receive()
  }

  private func receive() {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        let text: String? =
          switch message {
          case .string(let s): s
          case .data(let d): String(decoding: d, as: UTF8.self)
          @unknown default: nil
          }
        if let text {
          do {
            continuation.yield(try ServerMessage(json: JSONValue.parse(text)))
          } catch {
            continuation.finish(throwing: error)
            return
          }
        }
        receive()
      case .failure(let error):
        continuation.finish(throwing: error)
      }
    }
  }

  func send(_ message: ClientMessage) async throws {
    try await task.send(.string(message.json.serialized()))
  }

  func close() {
    task.cancel(with: .normalClosure, reason: nil)
    continuation.finish()
  }
}
