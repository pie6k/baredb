import { describe, expect, it } from "vitest";
import {
  accessPlan,
  claimToken,
  effectiveTokens,
  evaluateRows,
  holdsOwnFacts,
  readers,
  sessionTokens,
  termTokens,
  type AccessPlan,
  type AccessRowSource,
  type Atom,
  type EvaluateOptions,
  type Term,
} from "@clientdb/core";
import * as simulator from "../../simulator/src/model";

/**
 * `access.ts` against the simulator's model (`packages/simulator/src/model.ts`), the reference that passed 10M
 * histories: random simulator plans, translated atom by atom, over random data must give the same visibility,
 * pending set, readers, effective tokens and own-fact decisions.
 */

const CLAIM = claimToken("staff");
const toSimulatorToken = (value: string) => (value === CLAIM ? simulator.CLAIM : value);
const fromSimulatorToken = (value: string) => (value === simulator.CLAIM ? CLAIM : value);

function atom(from: simulator.Atom): Atom {
  switch (from.t) {
    case "own":
      return { type: "token", kind: from.kind, column: from.column };
    case "ownId":
      return { type: "id", kind: from.kind };
    case "claim":
      return { type: "claim", name: "staff" };
    case "local":
      return { type: "local", condition: { type: "eq", field: from.column, value: from.value } };
    case "edge":
      return { type: "edge", relation: from.column, column: from.column, model: from.target };
    case "parentCondition":
      return { type: "parent", relation: from.column, column: from.column, model: from.target, condition: { type: "eq", field: from.field, value: from.value } };
  }
}

const terms = (formula: simulator.Formula): Term[] => formula.map((term) => ({ atoms: term.map(atom) }));

function planOf(plan: simulator.Plan): AccessPlan {
  const fields = (model: simulator.ModelName): Record<string, Term[]> => (model === "issue" ? { note: terms(plan.noteRule) } : {});
  return accessPlan(Object.fromEntries(simulator.MODELS.map((model) => [model, { read: terms(plan.rules[model]), fields: fields(model) }])));
}

function sourceOf(data: simulator.Data): AccessRowSource {
  return { rows: (model) => data[model as simulator.ModelName]?.values() ?? [], get: (model, id) => data[model as simulator.ModelName]?.get(id) };
}

function randomData(random: simulator.Random): simulator.Data {
  const data = simulator.emptyData();
  const ids = Object.fromEntries(simulator.MODELS.map((model) => [model, model === "user" ? [...simulator.USERS] : Array.from({ length: 1 + random.int(4) }, (_, index) => `${model}${index}`)])) as Record<simulator.ModelName, string[]>;
  for (const model of simulator.MODELS) {
    for (const id of ids[model]) {
      if (model !== "user" && random.chance(0.1)) continue;
      const row: Record<string, simulator.Value> = { id };
      for (const column of simulator.COLUMNS[model]) {
        if (column.nullable && random.chance(0.25)) row[column.name] = null;
        else if (column.kind === "fk") row[column.name] = random.chance(0.1) ? `${column.target}-missing` : random.pick(ids[column.target!]);
        else if (column.kind === "user") row[column.name] = random.pick(simulator.USERS);
        else if (column.kind === "bool") row[column.name] = random.chance(0.5);
        else if (column.kind === "enum") row[column.name] = random.pick(column.values!);
        else row[column.name] = `${column.name}-${random.int(3)}`;
      }
      data[model].set(id, row as simulator.Row);
    }
  }
  return data;
}

const sortedReaders = (alternatives: readonly (readonly string[])[], map: (token: string) => string) => alternatives.map((alternative) => alternative.map(map).sort().join(",")).sort();
const ids = (set: ReadonlySet<string>) => [...set].sort();

describe("access plan agrees with the simulator's model", () => {
  it("over random plans and data", () => {
    let compared = 0;
    for (let seed = 1; seed <= 2000; seed++) {
      const random = new simulator.Random(seed);
      const simulatorPlan = simulator.randomPlan(random, 1);
      const plan = planOf(simulatorPlan);
      const data = randomData(random);
      const source = sourceOf(data);
      const staged = new Set(simulator.MODELS.flatMap((model) => [...data[model].keys()].filter(() => random.chance(0.5)).map((id) => `${model}:${id}`)));
      const optionSets: { simulator: simulator.VisibilityOptions; access: EvaluateOptions }[] = [
        { simulator: {}, access: {} },
        { simulator: { absentParentPasses: true }, access: { absentParentPasses: true } },
        { simulator: { absentParentPasses: (model, id) => staged.has(`${model}:${id}`) }, access: { absentParentPasses: (model, id) => staged.has(`${model}:${id}`) } },
      ];
      for (const viewer of simulator.USERS) {
        const simulatorTokens = simulator.viewerTokens(data, viewer);
        if (random.chance(0.3)) simulatorTokens.add(simulator.CLAIM);
        const tokens = new Set([...sessionTokens(viewer), ...[...simulatorTokens].map(fromSimulatorToken)]);
        for (const options of optionSets) {
          const expected = simulator.evaluate(simulatorPlan, data, simulatorTokens, options.simulator);
          const actual = evaluateRows(plan, source, { id: viewer, tokens }, options.access);
          for (const model of simulator.MODELS) expect(ids(actual.rows[model]!), `seed ${seed} ${viewer} ${model}`).toEqual(ids(expected.rows[model]));
          expect(ids(new Set(actual.fields.issue!.keys())), `seed ${seed} ${viewer} notes`).toEqual(ids(expected.notes));
          expect(ids(actual.pending), `seed ${seed} ${viewer} pending`).toEqual(ids(expected.pending));
          compared++;
        }
        for (const model of simulator.MODELS) {
          for (const row of data[model].values()) {
            expect(holdsOwnFacts(plan.models[model]!.read, row, tokens), `seed ${seed} ${model} ${row.id}`).toBe(simulator.holdsOwnFacts(simulatorPlan.rules[model], row, simulatorTokens));
          }
        }
      }
      for (const model of simulator.MODELS) {
        const formulas: [simulator.Formula, readonly Term[]][] = [[simulatorPlan.rules[model], plan.models[model]!.read]];
        if (model === "issue") formulas.push([simulatorPlan.noteRule, plan.models.issue!.fields.note!]);
        for (const row of data[model].values()) {
          for (const [formula, accessTerms] of formulas) {
            expect(sortedReaders(readers(plan, accessTerms, source, row), toSimulatorToken), `seed ${seed} readers ${model} ${row.id}`).toEqual(sortedReaders(simulator.readers(formula, simulatorPlan, data, row), (token) => token));
            expect(termTokens(accessTerms, row).map(toSimulatorToken)).toEqual(simulator.rowTokens(formula, row));
          }
          expect(ids(new Set([...effectiveTokens(plan, source, model, row)].map(toSimulatorToken))), `seed ${seed} effective ${model} ${row.id}`).toEqual(ids(simulator.effectiveTokens(simulatorPlan, data, model, row)));
        }
      }
    }
    expect(compared).toBe(2000 * 3 * 3);
  });
});
