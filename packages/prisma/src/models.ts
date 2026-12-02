/** Tables the engine needs next to the app's own, as created by the models below. */
export const ENGINE_TABLES = [
  "baredb_outbox",
  "baredb_log",
  "baredb_head",
  "baredb_group_touch",
  "baredb_transactions",
  "baredb_viewer_groups",
  "baredb_row",
  "baredb_revision",
  "baredb_migrations",
  "baredb_schema",
  "baredb_changes",
] as const;

export function missingEngineModels(tableNames: readonly string[]): string[] {
  const present = new Set(tableNames);
  return ENGINE_TABLES.filter((t) => !present.has(t));
}

/**
 * The engine's tables as Prisma models, so `prisma migrate` owns every table in the database and the engine
 * never runs DDL. Paste into schema.prisma (or a `baredb.prisma` file of a multi-file schema).
 */
export function baredbPrismaModels(): string {
  return `// ---------------------------------------------------------------------------------------------------------------------
// baredb sync engine tables (from \`npx baredb-prisma models\`; do not edit)
// ---------------------------------------------------------------------------------------------------------------------

model BaredbOutbox {
  id         BigInt              @id @default(autoincrement())
  tenantId   String              @map("tenant_id")
  xid        Unsupported("xid8") @default(dbgenerated("pg_current_xact_id()"))
  clientId   String?             @map("client_id")
  clientTransactionId String?             @map("client_transaction_id")
  actions    Json

  @@map("baredb_outbox")
}

model BaredbLog {
  syncId     BigInt  @id @map("sync_id")
  tenantId   String  @map("tenant_id")
  clientId   String? @map("client_id")
  clientTransactionId String? @map("client_transaction_id")
  actions    Json

  @@index([tenantId, syncId], map: "baredb_log_tenant")
  @@map("baredb_log")
}

model BaredbHead {
  id   Int    @id
  head BigInt

  @@map("baredb_head")
}

model BaredbGroupTouch {
  tenantId   String @map("tenant_id")
  groupKey   String @map("group_key")
  lastSyncId BigInt @map("last_sync_id")

  @@id([tenantId, groupKey])
  @@map("baredb_group_touch")
}

model BaredbTransaction {
  tenantId   String   @map("tenant_id")
  clientId   String   @map("client_id")
  clientTransactionId String   @map("client_transaction_id")
  createdAt  DateTime @default(now()) @map("created_at") @db.Timestamptz(6)

  @@id([tenantId, clientId, clientTransactionId])
  @@map("baredb_transactions")
}

model BaredbViewerGroups {
  tenantId String   @map("tenant_id")
  viewerId String   @map("viewer_id")
  groups   String[]

  @@id([tenantId, viewerId])
  @@map("baredb_viewer_groups")
}

/// Revision, routing groups and last synced value of every synced row of the app's tables.
model BaredbRow {
  tenantId String   @map("tenant_id")
  model    String
  id       String
  revision      BigInt
  groups   String[]
  data     Json

  @@id([tenantId, model, id])
  @@index([groups], map: "baredb_row_groups", type: Gin)
  @@map("baredb_row")
}

/// Its id sequence (baredb_revision_id_seq) issues row revisions.
model BaredbRevision {
  id BigInt @id @default(autoincrement())

  @@map("baredb_revision")
}

model BaredbMigration {
  version   Int      @id
  name      String?
  appliedAt DateTime @default(now()) @map("applied_at") @db.Timestamptz(6)

  @@map("baredb_migrations")
}

/// Ids of rows written outside baredb, recorded by the triggers from \`npx baredb-prisma triggers\`.
model BaredbChange {
  id    BigInt @id @default(autoincrement())
  model String
  rowId String @map("row_id")

  @@map("baredb_changes")
}

model BaredbSchema {
  id       Int  @id
  snapshot Json
  plan     Json

  @@map("baredb_schema")
}
`;
}
