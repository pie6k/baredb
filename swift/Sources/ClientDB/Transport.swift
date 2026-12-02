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
  case badResponse(String)

  public var description: String {
    switch self {
    case .notConnected: "Not connected to a sync server"
    case .unauthorized: "Unauthorized"
    case .http(let status, let body): "HTTP \(status): \(body)"
    case .server(let code, let message): "\(code): \(message)"
    case .schemaOutdated(let server, let client): "Schema outdated (server \(server), client \(client))"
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

/// One coverage to fetch: every row of `model` with `field == key` the viewer may read (`field == nil`: the whole model).
public struct CoverageLoad: Sendable, Hashable {
  public let model: String
  public let field: String?
  public let key: JSONValue

  public init(model: String, field: String?, key: JSONValue) {
    self.model = model
    self.field = field
    self.key = key
  }
}

/// The sync endpoints (`spec/protocol.md`). `HTTPTransport` talks to a real server; tests inject fakes.
public protocol SyncTransport: Sendable {
  func bootstrap(models: [String]?) async throws -> AsyncThrowingStream<StreamMessage, Error>
  func pull(_ request: PullRequest) async throws -> AsyncThrowingStream<StreamMessage, Error>
  func push(clientId: String, transactions: [WireTransaction]) async throws -> [PushResult]
  /// Rows of partially loaded models for every coverage in `loads`, in one request.
  func partial(_ loads: [CoverageLoad]) async throws -> [SyncAction]
  func connect(_ hello: Hello) async throws -> any LiveConnection
}

/// URLSession transport: NDJSON over HTTP with `Authorization: Bearer`, WebSocket with `?token=`.
public struct HTTPTransport: SyncTransport {
  public let baseURL: URL
  public let token: @Sendable () async throws -> String?
  public let session: URLSession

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
    if let body {
      request.httpBody = body.data
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return request
  }

  private func check(_ response: URLResponse, body: () async throws -> Data) async throws {
    guard let http = response as? HTTPURLResponse else { throw SyncError.badResponse("not HTTP") }
    if http.statusCode == 401 || http.statusCode == 403 { throw SyncError.unauthorized }
    guard (200..<300).contains(http.statusCode) else {
      let data = try await body()
      if let json = try? JSONValue.parse(data), json["t"]?.stringValue == "error" {
        throw SyncError.server(code: json["code"]?.stringValue ?? "Error", message: json["message"]?.stringValue ?? "")
      }
      throw SyncError.http(status: http.statusCode, body: String(decoding: data, as: UTF8.self))
    }
  }

  private func ndjson(_ request: URLRequest) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    #if canImport(FoundationNetworking)
      // swift-corelibs-foundation has no `bytes(for:)`; read the whole response.
      let (data, response) = try await session.data(for: request)
      try await check(response) { data }
      let messages = try data.split(separator: UInt8(ascii: "\n")).map { try StreamMessage(json: JSONValue.parse([UInt8]($0))) }
      return AsyncThrowingStream { continuation in
        for m in messages { continuation.yield(m) }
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
    let (data, response) = try await session.data(for: request)
    try await check(response) { data }
    return try JSONValue.parse(data)
  }

  public func bootstrap(models: [String]?) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    try await ndjson(request("bootstrap", query: models.map { [URLQueryItem(name: "models", value: $0.joined(separator: ","))] } ?? []))
  }

  public func pull(_ pull: PullRequest) async throws -> AsyncThrowingStream<StreamMessage, Error> {
    try await ndjson(request("pull", method: "POST", body: pull.json))
  }

  public func push(clientId: String, transactions: [WireTransaction]) async throws -> [PushResult] {
    let body: JSONValue = ["clientId": .string(clientId), "transactions": .array(transactions.map(\.json))]
    let response = try await json(request("push", method: "POST", body: body))
    return try (response["results"]?.arrayValue ?? []).map(PushResult.init(json:))
  }

  public func partial(_ loads: [CoverageLoad]) async throws -> [SyncAction] {
    let body: JSONValue = [
      "loads": .array(
        loads.map { load in
          ["model": .string(load.model), "field": load.field.map(JSONValue.string) ?? .null, "key": load.field == nil ? .null : .string(load.key.jsString)]
        })
    ]
    let response = try await json(request("partial", method: "POST", body: body))
    return try (response.arrayValue ?? []).map(SyncAction.init(json:))
  }

  public func connect(_ hello: Hello) async throws -> any LiveConnection {
    var components = URLComponents(url: baseURL.appendingPathComponent("live"), resolvingAgainstBaseURL: false)!
    components.scheme = components.scheme == "https" ? "wss" : "ws"
    if let token = try await token() { components.queryItems = [URLQueryItem(name: "token", value: token)] }
    let task = session.webSocketTask(with: components.url!)
    let connection = WebSocketConnection(task: task)
    task.resume()
    try await connection.send(.hello(hello))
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
