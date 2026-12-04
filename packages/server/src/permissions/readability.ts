import type { Atom, Term } from "@clientdb/core";
import type { AnySchema } from "@clientdb/schema";
import type { CompiledAccess, ViewerKind } from "./plan";

/**
 * Required to-one relations whose target the rules don't prove readable wherever the row is: a client holding the
 * row would read the relation as missing although its type says it is always there. The proof is conservative, per
 * read term of the row: the term holds through `$.canRead` of that relation; or some term of the target holds on
 * atoms the row's term already has: the same claims, `public`, `authenticated` or viewer-row conditions, or the
 * viewer-side membership the row names through the relation's own foreign key (`isMember(row.team)` against the
 * team's `isMember(team)`), or a narrower one (`isAdmin(row.team)`: the same membership with a filter).
 */
export function unprovenRelations(schema: AnySchema, compiled: CompiledAccess, mayBeUnreadable: (model: string, relation: string) => boolean): string[] {
  const { plan, kinds } = compiled;
  const out: string[] = [];
  for (const [model, meta] of Object.entries(schema.meta)) {
    const access = plan.models[model];
    if (!access || !access.read.length) continue;
    for (const relation of Object.values(meta.forward)) {
      if (relation.nullable || mayBeUnreadable(model, relation.name)) continue;
      const target = plan.models[relation.target];
      if (!target) continue;
      const proven = access.read.every((term) => termProves(term, relation.name, relation.fk, target.read, kinds));
      if (!proven) out.push(`${model}.${relation.name}`);
    }
  }
  return out;
}

type Kinds = ReadonlyMap<string, ViewerKind>;

function termProves(term: Term, relation: string, fk: string, targetTerms: readonly Term[], kinds: Kinds): boolean {
  if (term.atoms.some((atom) => atom.type === "edge" && atom.relation === relation)) return true;
  return targetTerms.some((targetTerm) => targetTerm.atoms.every((atom) => implied(atom, term.atoms, fk, kinds)));
}

function implied(targetAtom: Atom, atoms: readonly Atom[], fk: string, kinds: Kinds): boolean {
  switch (targetAtom.type) {
    case "public":
      return true;
    case "authenticated":
      return atoms.some((atom) => atom.type !== "public");
    case "claim":
    case "global":
      return atoms.some((atom) => atom.type === targetAtom.type && sameJson(atom, targetAtom));
    case "id":
      return atoms.some((atom) => namesTarget(atom, targetAtom.kind, fk, kinds));
    case "token":
      return targetAtom.column === "id" && atoms.some((atom) => namesTarget(atom, targetAtom.kind, fk, kinds));
    default:
      return false;
  }
}

/** The row's atom is a token `kind|<target id>` (or one implying it), read through the relation's foreign key. */
function namesTarget(atom: Atom, kind: string, fk: string, kinds: Kinds): boolean {
  return (atom.type === "token" || atom.type === "fkToken") && atom.column === fk && implies(atom.kind, kind, kinds);
}

/** Every viewer holding `narrow|x` holds `wide|x`: the same anchor, with at most the narrow kind's filters. */
function implies(narrow: string, wide: string, kinds: Kinds): boolean {
  if (narrow === wide) return true;
  const a = kinds.get(narrow);
  const b = kinds.get(wide);
  if (!a || !b) return false;
  const { filter: filterA = null, ...anchorA } = a.anchor as { readonly filter?: unknown };
  const { filter: filterB = null, ...anchorB } = b.anchor as { readonly filter?: unknown };
  const covers = (wider: unknown, narrower: unknown) => wider === null || sameJson(wider, narrower);
  return sameJson(anchorA, anchorB) && covers(filterB, filterA) && covers(b.viewerFilter, a.viewerFilter);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
