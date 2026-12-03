import ClientDB
import ClientDBCore
import Testing

/// The agency schema exercises keyword names (`private`), enums, cascading chains and partial models.
@MainActor
@Suite struct AgencyModelsTests {
  @Test func generatedModelsWork() throws {
    let db = ClientDB(schema: .generated)
    let org = try db.clientOrgs.create(.init(name: "Acme"))
    let member = try db.members.create(.init(name: "Ann", role: .admin, orgId: org.id))
    try db.memberPrivates.create(.init(memberId: member.id, email: "ann@example.com"))
    #expect(member.role == .admin)
    #expect(member.status == .active)
    #expect(member.org?.id == org.id)
    #expect(org.guests.rows.map(\.id) == [member.id])
    #expect(member.private.rows.map(\.email) == ["ann@example.com"])

    // setNull: deleting the org clears member.orgId; memberPrivate (cascading from member) is untouched.
    try org.delete()
    #expect(member.orgId == nil)
    try db.undo()
    #expect(member.orgId == org.id)
  }
}
