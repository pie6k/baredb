import ClientDBCore
import Foundation
import Testing

@Suite("Completing writes (spec/replica.md §4.1)")
struct RowsTests {
  private let environment = ClientEnvironment(now: { 1234 }, newId: { "generated" })

  @Test func updatedAtIsStampedOnUpdatesThatChangeSomething() throws {
    // spec/schemas/agency.json: `task.updatedAt` is an updatedAt field.
    let schema = try Schema(data: Data(contentsOf: specURL.appendingPathComponent("schemas/agency.json")))
    let task = try #require(schema["task"])
    #expect(task.updatedAtFields == ["updatedAt"])
    var current = [JSONValue](repeating: .null, count: task.fieldNames.count)
    current[task.fieldIndex["title"]!] = .string("a")
    current[task.fieldIndex["updatedAt"]!] = .number(1)

    #expect(completeUpdate(task, ["title": .string("b")], current: current, environment: environment) == ["title": .string("b"), "updatedAt": .number(1234)])
    #expect(completeUpdate(task, ["title": .string("a")], current: current, environment: environment) == ["title": .string("a")])
    #expect(
      completeUpdate(task, ["title": .string("b"), "updatedAt": .number(5)], current: current, environment: environment)
        == ["title": .string("b"), "updatedAt": .number(5)]
    )
  }
}
