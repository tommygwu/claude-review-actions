import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { extract, serialize } from "./run-context.mjs";

function main() {
  if (process.argv.length !== 3) throw new Error("run-context-output-argument-required");
  if (!process.env.GITHUB_EVENT_PATH) throw new Error("run-context-environment-missing");
  let event;
  try {
    event = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        readFileSync(process.env.GITHUB_EVENT_PATH)
      )
    );
  } catch {
    throw new Error("run-context-event-unreadable");
  }
  const result = extract(event, process.env, new Date().toISOString().replace("Z", "000+00:00"));
  const output = process.argv[2];
  try {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, serialize(result));
  } catch {
    throw new Error("run-context-output-unwritable");
  }
}

try {
  main();
} catch (error) {
  console.error(
    error.message.startsWith("run-context-") ? error.message : "run-context-input-invalid"
  );
  process.exitCode = 1;
}
