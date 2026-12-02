/** A Prisma datamodel (as the generator emits it) with database-generated, decimal and unique columns. */
const scalar = {
  kind: "scalar",
  isList: false,
  isRequired: true,
  isId: false,
  isUnique: false,
  isUpdatedAt: false,
  hasDefaultValue: false,
  default: null,
  dbName: null,
  nativeType: null,
  relationName: null,
  relationFromFields: null,
  relationToFields: null,
  relationOnDelete: null,
  documentation: null,
} as const;

export const invoices = {
  models: [
    {
      name: "Invoice",
      dbName: null,
      primaryKey: null,
      fields: [
        { ...scalar, name: "id", type: "String", isId: true, hasDefaultValue: true, default: { name: "uuid", args: [] } },
        { ...scalar, name: "number", type: "Int", hasDefaultValue: true, default: { name: "autoincrement", args: [] } },
        { ...scalar, name: "reference", type: "String", hasDefaultValue: true, default: { name: "dbgenerated", args: ["'R-' || nextval('invoice_reference')"] } },
        { ...scalar, name: "total", type: "Decimal", nativeType: ["Decimal", ["10", "2"]] },
        { ...scalar, name: "code", type: "String", isUnique: true },
      ],
    },
  ],
  enums: [],
} as const;

/** The table `invoices` maps to, as Prisma Migrate would create it, plus the engine's row metadata table. */
export const invoicesSql = [
  `CREATE SEQUENCE invoice_reference`,
  `CREATE TABLE "Invoice" (id text PRIMARY KEY, number serial NOT NULL, reference text NOT NULL DEFAULT 'R-' || nextval('invoice_reference'), total numeric(10, 2) NOT NULL, code text NOT NULL UNIQUE)`,
  `CREATE TABLE clientdb_row (tenant_id text NOT NULL, model text NOT NULL, id text NOT NULL, revision bigint NOT NULL, groups text[] NOT NULL, data jsonb NOT NULL, PRIMARY KEY (tenant_id, model, id))`,
];
