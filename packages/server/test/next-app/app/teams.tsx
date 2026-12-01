"use client";
import { useEffect, useState } from "react";
import { createSyncClient, type SyncClient } from "@clientdb/client";
import { issuesSchema, type IssuesSchema } from "@clientdb/fixtures";
import { live, useLive } from "@clientdb/react";

type Sync = SyncClient<IssuesSchema, {}>;
type Team = NonNullable<ReturnType<Sync["db"]["team"]["get"]>>;

const TeamRow = live(({ team }: { team: Team }) => (
  <li>
    {team.name} · {team.issues.count} issues
  </li>
));

function TeamList({ sync }: { sync: Sync }) {
  const teams = useLive(() => sync.db.team.all);
  return <ul>{teams.map((t) => <TeamRow key={t.id} team={t} />)}</ul>;
}

export function Teams() {
  const [sync, setSync] = useState<Sync | null>(null);
  useEffect(() => {
    // Default url "/api/sync", resolved against the page.
    const client = createSyncClient({ schema: issuesSchema, viewerId: "alice", auth: () => "alice", realtime: false });
    setSync(client);
    return () => void client.close();
  }, []);
  return sync ? <TeamList sync={sync} /> : <p>Loading…</p>;
}
