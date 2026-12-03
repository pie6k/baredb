import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FsSnapshotStore } from "@clientdb/server";

describe("FsSnapshotStore", () => {
  const directories: string[] = [];
  afterEach(async () => {
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
  });

  it("stores chunks of any key, including groups anchored on long client-chosen ids, inside its directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "clientdb-snapshots-"));
    directories.push(directory);
    const store = new FsSnapshotStore(directory);
    const chunk = { syncId: 7, rows: [["row"]] };
    const keys = [`default/issue/team.members|${"x".repeat(400)}`, "default/issue/team.members|../../escape", "default/issue/team.members|a"];
    for (const key of keys) await store.put(key, chunk);
    for (const key of keys) expect(await store.get(key)).toEqual(chunk);
    expect(await store.get("default/issue/team.members|b")).toBeNull();
    expect(await readdir(directory)).toHaveLength(keys.length);
  });
});
