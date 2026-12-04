import { createEngine } from "@clientdb/server";
import { permissions } from "./permissions";

export const engine = createEngine({ permissions });
