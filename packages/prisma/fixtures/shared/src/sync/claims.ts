import { declareClaim } from "@clientdb/schema";

export const supportClaim = declareClaim("support");
export const currentProjectClaim = declareClaim("currentProject").uuid();
