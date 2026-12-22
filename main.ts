// Steady Dip Capital entrypoint.
// The grading sandbox has no network and no secrets, so this file has one
// job: copy the bind receipt (PREDICTED.json) into /output unchanged.
// The live trading bot lives in node/bot.mjs and runs outside the sandbox.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.env.MAKEFUN_BOT_DIR ? join(process.env.MAKEFUN_BOT_DIR, "PREDICTED.json") : "",
  "/bot/PREDICTED.json",
  join(here, "PREDICTED.json"),
  join(process.cwd(), "PREDICTED.json"),
].filter(Boolean);

const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found next to main.ts");
  process.exit(1);
}

const outDir = process.env.OUTPUT_DIR || "/output";
const dest = join(outDir, "PREDICTED.json");
mkdirSync(outDir, { recursive: true });
copyFileSync(source, dest);
// The collector reads outputs as a different user, so the copy must be
// world-readable even if the source file was not.
chmodSync(dest, 0o644);
if (!readFileSync(dest).equals(readFileSync(source))) {
  console.error("copy verification failed: /output/PREDICTED.json differs from source");
  process.exit(1);
}
console.log(`copied ${source} -> ${dest}`);
