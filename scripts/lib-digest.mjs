// Prints the content digest of the library that install.sh publishes.
//
// The runtime logs the same digest as `loaded`/`diskDigest` (plan-trigger-lib/
// version.mjs), so an operator can compare the install-time digest in
// log/install.<date>.log with the plugin log line and tell "disk upgraded but
// process not restarted" from "both are current".
//
// Usage: node scripts/lib-digest.mjs [libdir]
import { digestOf } from "../plan-trigger-lib/version.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const libDir = process.argv[2] ? process.argv[2] : join(here, "..", "plan-trigger-lib");
process.stdout.write(digestOf(libDir));
