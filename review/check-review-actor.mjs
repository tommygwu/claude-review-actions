#!/usr/bin/env node

import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { SKIP_MARKER_FILENAME } from "./detect-workflow-validation-skip.mjs";

// claude-code-action refuses a run whose actor is not a User account unless the actor is on its allowed_bots input. It throws before the reviewer starts and leaves no execution file, which the classifier cannot tell from any other startup fault. This script makes the same decision first, so the refusal gets its own skip marker and failure class.
//
// Verified against anthropics/claude-code-action src/github/validation/actor.ts at v1 (2026-12): the actor is GITHUB_ACTOR, its type comes from the Users API, a 404 counts as a non-human app, and names match case-insensitively with a trailing "[bot]" removed.

export const ALLOWED_BOTS = Object.freeze(["dependabot[bot]", "google-labs-stitch[bot]"]);

export const ACTOR_SKIP_REASON = "actor-not-allowed";

const LOOKUP_TIMEOUT_MS = 10_000;

function normalize(login) {
  return login
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/, "");
}

export function isAllowedBot(actor, allowedBots = ALLOWED_BOTS) {
  return allowedBots.map(normalize).includes(normalize(actor));
}

// "human" | "bot" | "unverified". Unverified never blocks: the upstream check
// still runs and stays the authority.
export async function actorKind({ actor, apiUrl, token, fetchImpl = globalThis.fetch }) {
  if (typeof actor !== "string" || actor.trim() === "") {
    return "unverified";
  }
  try {
    const response = await fetchImpl(`${apiUrl}/users/${encodeURIComponent(actor)}`, {
      headers: {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (response.status === 404) {
      return "bot";
    }
    if (!response.ok) {
      return "unverified";
    }
    const body = await response.json();
    if (typeof body?.type !== "string") {
      return "unverified";
    }
    return body.type === "User" ? "human" : "bot";
  } catch {
    return "unverified";
  }
}

export function annotationFor(actor) {
  return (
    `::error::claude-review did not run because ${actor} triggered this run and is not on the review action's bot allow list ` +
    `(skip_reason=${ACTOR_SKIP_REASON}). Reruns cannot fix this. Add the bot to ALLOWED_BOTS in ` +
    `review/check-review-actor.mjs of claude-review-actions, or review this pull request by hand.`
  );
}

export async function main({ env, fetchImpl = globalThis.fetch }) {
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `allowed_bots=${ALLOWED_BOTS.join(",")}\n`);
  }
  const actor = env.ACTOR ?? "";
  const kind = await actorKind({
    actor,
    apiUrl: env.GITHUB_API_URL || "https://api.github.com",
    token: env.GITHUB_TOKEN_FOR_CHECK,
    fetchImpl,
  });
  if (kind !== "bot" || isAllowedBot(actor)) {
    return { allowed: true, kind };
  }
  if (env.RUNNER_TEMP) {
    writeFileSync(
      path.join(env.RUNNER_TEMP, SKIP_MARKER_FILENAME),
      `${JSON.stringify({ version: 1, reason: ACTOR_SKIP_REASON, actor })}\n`
    );
  }
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `skip_reason=${ACTOR_SKIP_REASON}\n`);
  }
  return { allowed: false, kind, annotation: annotationFor(actor) };
}

if (
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = await main({ env: process.env });
  if (!result.allowed) {
    process.stdout.write(`${result.annotation}\n`);
    process.exitCode = 1;
  }
}
