import { declareClaim } from "@clientdb/schema";

export const currentTeamClaim = declareClaim("currentTeam").uuid();
