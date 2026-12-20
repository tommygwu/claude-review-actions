import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export function environment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function flag(name, fallback) {
  const value = (process.env[name] || fallback).trim().toLowerCase();
  if (!["true", "false"].includes(value)) throw new Error(`${name} must be true or false`);
  return value === "true";
}

export function append(target, values) {
  const lines = Object.entries(values).map(([name, value]) => {
    if (/[\r\n]/u.test(String(value))) throw new Error(`${name} holds a newline`);
    return `${name}=${value}\n`;
  });
  appendFileSync(environment(target), lines.join(""), "utf8");
}

export const summarize = (value) => value.trim().replace(/\s+/gu, " ");

export function run(
  binary,
  args,
  { input, fd, cwd, env, max = 0, timeout = 120_000, diagnostic = binary } = {}
) {
  const result = spawnSync(binary, args, {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    stdio: [fd ?? "pipe", "pipe", "pipe"],
  });
  if (result.error?.code === "ETIMEDOUT")
    throw new Error(`${diagnostic} did not finish in ${timeout / 1000} seconds`);
  if (result.error) throw new Error(`${diagnostic} could not run: ${result.error.message}`);
  if (result.status === null || result.status > max) {
    throw new Error(
      `${diagnostic} exited ${result.status ?? result.signal}: ${summarize(result.stderr) || "<no stderr>"}`
    );
  }
  return result;
}

export async function cli(label, commands) {
  const [subcommand, ...unexpected] = process.argv.slice(2);
  if (!Object.hasOwn(commands, subcommand) || unexpected.length) {
    console.error(`usage: ${label} {${Object.keys(commands).join("|")}}`);
    process.exitCode = 2;
    return;
  }
  try {
    await commands[subcommand]();
  } catch (error) {
    console.error(`::error title=${label}::${summarize(error.message)}`);
    process.exitCode = 1;
  }
}
