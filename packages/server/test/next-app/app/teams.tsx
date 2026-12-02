"use client";
import { createDatabaseClient, type EntitiesOf } from "@clientdb/client";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { DatabaseProvider, live, useLive } from "@clientdb/react";

// Default url "/api/sync", resolved against the page. Creating the client does no IO (safe during SSR).
const db = createDatabaseClient({ schema: issuesSchema, token: () => "alice" });

type Team = EntitiesOf<IssuesSchema>["Team"];

const TeamRow = live(({ team }: { team: Team }) => {
  return (
    <li>
      {team.name} · {team.issues.count} issues
    </li>
  );
});

function TeamList() {
  const teams = useLive(() => {
    return db.team.all;
  });
  return (
    <ul>
      {teams.map((team) => (
        <TeamRow key={team.id} team={team} />
      ))}
    </ul>
  );
}

export function Teams() {
  return (
    <DatabaseProvider db={db} ready fallback={<p>Loading…</p>}>
      <TeamList />
    </DatabaseProvider>
  );
}
