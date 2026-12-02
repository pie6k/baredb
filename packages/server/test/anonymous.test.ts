import { afterEach, describe, expect, it, vi } from "vitest";
import { agencySchema, issuesSchema } from "@clientdb/fixtures";
import { createEngine, createFetchHandler } from "@clientdb/server";
import { agencyPermissions } from "./agency";
import { issuesPermissions } from "./issuesPermissions";

const database = "postgres://anonymous-check.invalid/app";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("anonymous and $.public", () => {
  it("warns in development when the handler and the rules disagree", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // agency rules use $.public; issues rules don't.
    expect(agencySchema.viewer).toBe("member");
    createFetchHandler(createEngine({ permissions: agencyPermissions, database }), { session: () => null });
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/use \$\.public, but this handler answers signed-out requests with 401/));
    createFetchHandler(createEngine({ permissions: issuesPermissions, database }), { session: () => null, anonymous: true });
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/no read rule uses \$\.public/));
    warn.mockClear();
    createFetchHandler(createEngine({ permissions: agencyPermissions, database }), { session: () => null, anonymous: true });
    createFetchHandler(createEngine({ schema: issuesSchema, permissions: issuesPermissions, database }), { session: () => null });
    expect(warn).not.toHaveBeenCalled();
  });
});
