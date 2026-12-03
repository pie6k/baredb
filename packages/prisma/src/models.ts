/** Tables the engine needs next to the app's own, as created by the models below. */
export const ENGINE_TABLES = [
  "clientdb_outbox",
  "clientdb_log",
  "clientdb_head",
  "clientdb_group_touch",
  "clientdb_transactions",
  "clientdb_viewer_groups",
  "clientdb_row",
  "clientdb_revision",
  "clientdb_migrations",
  "clientdb_schema",
  "clientdb_changes",
] as const;

export function missingEngineModels(tableNames: readonly string[]): string[] {
  const present = new Set(tableNames);
  return ENGINE_TABLES.filter((table) => !present.has(table));
}

/**
 * The engine's tables as Prisma models, so `prisma migrate` owns every table in the database and the engine
 * never runs DDL. Paste into schema.prisma (or a `clientdb.prisma` file of a multi-file schema).
 */
export function clientdbPrismaModels(): string {
  return `// ---------------------------------------------------------------------------------------------------------------------
// clientdb sync engine tables (from \`npx clientdb-prisma models\`; do not edit)
// ---------------------------------------------------------------------------------------------------------------------

model ClientdbOutbox {
  id         BigInt              @id @default(autoincrement())
  tenantId   String              @map("tenant_id")
  xid        Unsupported("xid8") @default(dbgenerated("pg_current_xact_id()"))
  clientId   String?             @map("client_id")
  clientTransactionId String?             @map("client_transaction_id")
  actions    Json

  @@map("clientdb_outbox")
}

model ClientdbLog {
  syncId              BigInt   @id @map("sync_id")
  tenantId            String   @map("tenant_id")
  clientId            String?  @map("client_id")
  clientTransactionId String?  @map("client_transaction_id")
  actions             Json
  createdAt           DateTime @default(now()) @map("created_at") @db.Timestamptz(6)
  nonce               String   @default("")

  @@index([tenantId, syncId], map: "clientdb_log_tenant")
  @@map("clientdb_log")
}

model ClientdbHead {
  id                  Int    @id
  head                BigInt
  transactionsHorizon BigInt @default(0) @map("transactions_horizon")

  @@map("clientdb_head")
}

model ClientdbGroupTouch {
  tenantId   String @map("tenant_id")
  groupKey   String @map("group_key")
  lastSyncId BigInt @map("last_sync_id")

  @@id([tenantId, groupKey])
  @@map("clientdb_group_touch")
}

model ClientdbTransaction {
  tenantId   String   @map("tenant_id")
  clientId   String   @map("client_id")
  clientTransactionId String   @map("client_transaction_id")
  createdAt  DateTime @default(now()) @map("created_at") @db.Timestamptz(6)
  head       BigInt?

  @@id([tenantId, clientId, clientTransactionId])
  @@map("clientdb_transactions")
}

model ClientdbViewerGroups {
  tenantId String   @map("tenant_id")
  viewerId String   @map("viewer_id")
  groups   String[]

  @@id([tenantId, viewerId])
  @@map("clientdb_viewer_groups")
}

/// Revision, routing and last synced value of every row of the app's tables that clientdb tracks.
/// fieldReaders: which groups read which restricted fields, { group: [field, …] }.
model ClientdbRow {
  tenantId     String   @map("tenant_id")
  model        String
  id           String
  revision     BigInt
  groups       String[]
  fieldReaders Json     @default("{}") @map("field_readers")
  data         Json

  @@id([tenantId, model, id])
  @@index([groups], map: "clientdb_row_groups", type: Gin)
  @@index([fieldReaders], map: "clientdb_row_field_readers", type: Gin)
  @@map("clientdb_row")
}

/// Its id sequence (clientdb_revision_id_seq) issues row revisions.
model ClientdbRevision {
  id BigInt @id @default(autoincrement())

  @@map("clientdb_revision")
}

model ClientdbMigration {
  version   Int      @id
  name      String?
  appliedAt DateTime @default(now()) @map("applied_at") @db.Timestamptz(6)

  @@map("clientdb_migrations")
}

/// Ids of rows written outside clientdb, recorded by the triggers from \`npx clientdb-prisma triggers\`.
model ClientdbChange {
  id    BigInt @id @default(autoincrement())
  model String
  rowId String @map("row_id")

  @@map("clientdb_changes")
}

model ClientdbSchema {
  id       Int  @id
  snapshot Json
  plan     Json

  @@map("clientdb_schema")
}
`;
}
