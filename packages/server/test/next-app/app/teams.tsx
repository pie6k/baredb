"use client";
import { createDatabaseClient, type EntityOf } from "@clientdb/client";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { DatabaseProvider, live, useLive } from "@clientdb/react";

// Default url "/api/sync", resolved against the page. Creating the client does no IO (safe during SSR).
const db = createDatabaseClient({ schema: issuesSchema, token: () => "alice" });

type Team = EntityOf<IssuesSchema, "team">;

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
    <DatabaseProvider db={db} ready="critical" fallback={<p>Loading…</p>}>
      <TeamList />
    </DatabaseProvider>
  );
}
