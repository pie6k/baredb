// The app's tRPC setup, reduced to what the snippets call.
interface ProcedureContext<Input> {
  input: Input;
  ctx: { user: { id: string } };
}

interface Procedure {
  input(schema: unknown): { mutation<Result>(resolve: (context: ProcedureContext<any>) => Promise<Result>): unknown };
}

export declare const staffProcedure: Procedure;
export declare function router(procedures: Record<string, unknown>): unknown;
