import type { AccessPlan, Atom, Term } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";

/**
 * Required to-one relations whose target the rules don't prove readable wherever the row is: a client holding the
 * row would read the relation as missing although its type says it is always there. The proof is conservative, per
 * read term of the row: the term holds through `$.canRead` of that relation; or some term of the target holds on
 * atoms the row's term already has: the same claims, `public`, `authenticated` or viewer-row conditions, or the
 * viewer-side membership the row names through the relation's own foreign key (`isMember(row.team)` against the
 * team's `isMember(team)`).
 */
export function unprovenRelations(schema: AnySchema, plan: AccessPlan, mayBeUnreadable: (model: string, relation: string) => boolean): string[] {
  const out: string[] = [];
  for (const [model, meta] of Object.entries(schema.meta)) {
    const access = plan.models[model];
    if (!access || !access.read.length) continue;
    for (const relation of Object.values(meta.forward)) {
      if (relation.nullable || mayBeUnreadable(model, relation.name)) continue;
      const target = plan.models[relation.target];
      if (!target) continue;
      const proven = access.read.every((term) => termProves(term, relation.name, relation.fk, target.read));
      if (!proven) out.push(`${model}.${relation.name}`);
    }
  }
  return out;
}

function termProves(term: Term, relation: string, fk: string, targetTerms: readonly Term[]): boolean {
  if (term.atoms.some((atom) => atom.t === "edge" && atom.relation === relation)) return true;
  return targetTerms.some((targetTerm) => targetTerm.atoms.every((atom) => implied(atom, term.atoms, fk)));
}

function implied(targetAtom: Atom, atoms: readonly Atom[], fk: string): boolean {
  switch (targetAtom.t) {
    case "public":
      return true;
    case "authenticated":
      return atoms.some((atom) => atom.t !== "public");
    case "claim":
    case "global":
      return atoms.some((atom) => atom.t === targetAtom.t && sameJson(atom, targetAtom));
    case "id":
      return atoms.some((atom) => namesTarget(atom, targetAtom.kind, fk));
    case "token":
      return targetAtom.column === "id" && atoms.some((atom) => namesTarget(atom, targetAtom.kind, fk));
    default:
      return false;
  }
}

/** The row's atom is the token `kind|<target id>`, read through the relation's foreign key. */
function namesTarget(atom: Atom, kind: string, fk: string): boolean {
  return (atom.t === "token" || atom.t === "fkToken") && atom.kind === kind && atom.column === fk;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
