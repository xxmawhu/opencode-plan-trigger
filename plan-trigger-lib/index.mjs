// plan-trigger shared library (no runtime dependencies, Node/Bun built-ins only).
export { createPlanTrigger, buildPlanPrompt, PROMPT_TEMPLATE } from "./trigger.mjs";
export { createPlanWatcher } from "./watcher.mjs";
export { createInjector } from "./injector.mjs";
export { createSessionTracker } from "./session-tracker.mjs";
export { createStateStore } from "./state.mjs";
export { createClaimStore, planKey, claimKey } from "./claims.mjs";
export { createLogger } from "./logger.mjs";
export { resolveProjectRoot, resolvePlanDir } from "./project.mjs";
export { buildInfo, digestOf, loadedDigest, LIB_DIR } from "./version.mjs";
