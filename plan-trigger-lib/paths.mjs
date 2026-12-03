// Single source for the default state root.
//
// logger.mjs, state.mjs and trigger.mjs all need the same directory: the log file,
// the per-plan state file and the cross-process claim records live side by side.
// When each module hardcoded its own copy, the claim store ended up disagreeing
// with the others and the plugin entry (which never passes stateDir) crashed at
// load time (issue 0daf3f85 P0).
import { homedir } from "node:os";
import { join } from "node:path";

export function defaultStateDir() {
  return join(homedir(), ".local", "state", "opencode-plan-trigger");
}
