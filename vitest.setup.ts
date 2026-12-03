import { Replica } from "./packages/core/src/replica";

// Every incremental access evaluation in the suite is checked against a full one.
Replica.verifyAccess = true;
