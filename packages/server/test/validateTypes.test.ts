import { afterEach, expect, it } from "vitest";
import { issuesSchema } from "@clientdb/fixtures";
import { generateId } from "@clientdb/schema";
import { createSession, defineModelRules, definePermissions } from "@clientdb/server";
import { describePg, freshEngine } from "./pg";
import { commentRules } from "./issuesRules/comment";
import { isAdmin, isMember, teamRules } from "./issuesRules/team";
import { teamMemberRules } from "./issuesRules/teamMember";
import { userRules } from "./issuesRules/user";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const issueRules = defineModelRules(issuesSchema, "issue", {
  read: (issue, $) => $.anyOf({ visible: [$.not(issue.hidden), isMember(issue.team)], hidden: [issue.hidden, isAdmin(issue.team)] }),
  create: { when: (issue) => isMember(issue.team) },
  update: [
    { when: (issue) => isMember(issue.team), fields: ["title"] },
    { when: (issue) => isAdmin(issue.team), fields: ["hidden"] },
  ],
  validate: async ({ operation, before, after, db }) => {
    // `before` and `after` are issues: their fields are typed, and a misspelled one doesn't compile.
    const title: string | undefined = after?.title;
    // @ts-expect-error `titel` is not a field of issue
    void after?.titel;
    // `db.find` takes a model and one of its fields, and returns that model's rows.
    const sameTitle = after ? await db.find("issue", "title", after.title) : [];
    const teams: { name: string }[] = after ? await db.find("team", "id", after.teamId) : [];
    // @ts-expect-error `slug` is not a field of team
    if (false as boolean) await db.find("team", "slug", "x");
    if (operation === "create" && sameTitle.some((issue) => issue.id !== after!.id && issue.teamId === after!.teamId)) return `${teams[0]?.name ?? "the team"} already has an issue titled "${title}"`;
    if (operation === "update" && before?.hidden === false && after?.hidden === true && after.title.startsWith("Pinned")) return "pinned issues can't be hidden";
    return null;
  },
});

describePg("validate typed by model", () => {
  it("receives the model's rows and the schema's reads, and refuses with its message", async () => {
    const permissions = definePermissions(issuesSchema, [userRules, teamRules, teamMemberRules, issueRules, commentRules]);
    const env = await freshEngine(issuesSchema, permissions);
    cleanups.push(env.close);
    const [alice, team, member] = [generateId(), generateId(), generateId()];
    await env.engine.systemWrite([
      { type: "create", model: "user", id: alice, data: { id: alice, name: "Alice" } },
      { type: "create", model: "team", id: team, data: { id: team, name: "Core" } },
      { type: "create", model: "teamMember", id: member, data: { id: member, userId: alice, teamId: team, role: "admin" } },
    ]);
    const session = createSession(alice);
    const create = (id: string, title: string) => env.engine.mutate({ session, clientId: "c1" }, { clientId: "c1", clientTransactionId: generateId(), operations: [{ type: "create", model: "issue", id, data: { id, teamId: team, title, hidden: false, assigneeId: null, updatedAt: 0, archivedAt: null, archivedBy: null } }] });
    const first = generateId();
    expect(await create(first, "Pinned: release")).toEqual({ ok: true });
    const duplicate = await create(generateId(), "Pinned: release");
    expect(duplicate).toMatchObject({ ok: false, rejection: { code: "Validation", message: 'Core already has an issue titled "Pinned: release"' } });
    const hide = await env.engine.mutate({ session, clientId: "c1" }, { clientId: "c1", clientTransactionId: generateId(), operations: [{ type: "update", model: "issue", id: first, data: { hidden: true } }] });
    expect(hide).toMatchObject({ ok: false, rejection: { code: "Validation", message: "pinned issues can't be hidden" } });
  });
});
