import ClientDBCore
import Foundation
import Testing

@Suite("Wire protocol v4 (spec/protocol.md)")
struct ProtocolTests {
  let hello = Hello(clientId: "c1", sinceSyncId: "4-abc", knownTokens: ["public|*"], planHash: "p1", clientIds: ["c0"], load: .lazy, interest: ["issue:i1"])

  @Test func theSocketHelloNamesTheClientAndWhereItsStreamStarts() {
    let json = ClientMessage.hello(hello, schema: "s1").json
    #expect(json["type"] == "hello")
    #expect(json["protocol"]?.intValue == protocolVersion)
    #expect(json["schema"] == "s1")
    #expect(json["clientId"] == "c1")
    #expect(json["planHash"] == "p1")
    #expect(json["sinceSyncId"] == "4-abc")
    #expect(json["clientIds"] == ["c0"])
    #expect(json["load"] == "lazy")
    #expect(json["interest"] == ["issue:i1"])
    #expect(ClientMessage.sync(id: "b1").json == ["type": "sync", "id": "b1"])
  }

  @Test func aPullBodyCarriesOnlyWhereItsStreamStarts() throws {
    let transaction = WireTransaction(clientId: "c1", clientTransactionId: "t1", operations: [], baseSyncId: "3-x")
    let pull = PullRequest(hello: hello, interestHash: "1.ab", interestChange: InterestChange(baseHash: "0.00", add: ["a:1"], remove: []), transactions: [transaction])
    let json = pull.json
    for header in ["protocol", "clientId", "planHash", "schema", "type"] { #expect(json[header] == nil, "\(header) goes in a header") }
    #expect(json["sinceSyncId"] == "4-abc")
    #expect(json["interestChange"]?["baseHash"] == "0.00")
    #expect(json["transactions"]?.arrayValue?.first?["baseSyncId"] == "3-x")
    #expect(try WireTransaction(json: transaction.json).baseSyncId == "3-x")
  }

  @Test func requestBodiesLeaveTheClientToTheHeaders() {
    let revalidate = RevalidateRequest(items: [.ids(model: "issue", ids: ["i1"])], digests: [:], planHash: "p1").json
    #expect(revalidate["planHash"] == nil)
    #expect(revalidate["clientId"] == nil)
    #expect(ForceSyncRequest(model: "issue", ids: ["i1"]).json == ["model": "issue", "ids": ["i1"]])
    #expect(Replay(id: "r1", addresses: ["a:1"], sinceStamp: 3, tokens: []).json["sinceStamp"]?.intValue == 3)
  }

  @Test func readsLimitsFromMetaAndTheSocketHello() throws {
    let limits: JSONValue = ["loads": 2, "forceSyncIds": 1, "bodyBytes": 100]
    guard case .meta(_, _, _, _, _, _, let fromMeta) = try StreamMessage(json: ["type": "meta", "syncId": "0", "limits": limits]) else {
      Issue.record("not meta")
      return
    }
    #expect(fromMeta == Limits(loads: 2, forceSyncIds: 1, bodyBytes: 100))
    guard case .hello(_, _, let fromHello) = try ServerMessage(json: ["type": "hello", "limits": limits]) else {
      Issue.record("not hello")
      return
    }
    #expect(fromHello == fromMeta)
  }

  @Test func dropsActionsOfUnknownTypesAndSaysSo() throws {
    let packet = try SyncPacket(json: ["syncId": "5", "actions": [["type": "tokens", "add": ["a|1"], "remove": []], ["type": "teleport", "where": "mars"]]])
    #expect(packet.actions == [.tokens(add: ["a|1"], remove: [])])
    #expect(packet.droppedUnknownActions)
    let replay = try ReplayResult(json: ["id": "r1", "stamp": 5, "actions": [["type": "teleport"]]])
    #expect(replay.stamp == 5)
    #expect(replay.actions == [])
    #expect(replay.droppedUnknownActions)
    guard case .actions(let actions, true) = try StreamMessage(json: ["type": "actions", "actions": [["type": "teleport"]]]) else {
      Issue.record("unknown actions not flagged")
      return
    }
    #expect(actions.isEmpty)
    #expect(try !SyncPacket(json: ["syncId": "5", "actions": []]).droppedUnknownActions)
  }

  @Test func messagesAndErrorCodesOfAnotherVersionAreAMismatch() throws {
    for json: JSONValue in [["type": "bogus"], ["t": "meta"], ["type": "error", "code": "Teapot", "message": "short and stout"]] {
      #expect(throws: ProtocolError.self) { try StreamMessage(json: json) }
      do {
        _ = try StreamMessage(json: json)
      } catch let error as ProtocolError {
        #expect(error.mismatch)
      }
    }
    #expect(throws: ProtocolError.self) { try ServerMessage(json: ["type": "bogus"]) }
    guard case .error("Unavailable", "later", nil) = try ServerMessage(json: ["type": "error", "code": "Unavailable", "message": "later"]) else {
      Issue.record("known code not read")
      return
    }
  }

  @Test func closeCodesMirrorHTTPStatuses() {
    #expect(CloseCode.unauthorized == 4401)
    #expect(CloseCode.notAllowed == 4403)
    #expect(CloseCode.protocolMismatch == 4409)
    #expect(CloseCode.schemaUnknown == 4412)
    #expect(CloseCode.sessionChanged == 4300)
    #expect(CloseCode.startOver == 4205)
  }
}
