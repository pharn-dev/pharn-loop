// Loaded by NODE_OPTIONS (endsSoon in let-end.ts), so that the built binary gives what is not told from a step's own
// processes half a second to end by itself, and not a minute. The product reads no such variable: only this file does.
import { LET_END } from "../../dist/left-running.js";

LET_END.ms = 500;
