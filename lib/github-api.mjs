import { setTimeout as delay } from "node:timers/promises";

const ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 30_000;

export const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const positiveId = (value) => Number.isSafeInteger(value) && value > 0;

export function query(resource, values) {
  const split = resource.indexOf("?");
  const path = split === -1 ? resource : resource.slice(0, split);
  const params = new URLSearchParams(split === -1 ? "" : resource.slice(split + 1));
  for (const [key, value] of Object.entries(values)) params.set(key, value);
  return path + "?" + params;
}

function nextPage(links) {
  if (!links) return undefined;
  let next;
  for (const link of links.split(/,(?=\s*<)/)) {
    const match = link
      .trim()
      .match(/^<([^<>]+)>\s*;\s*rel\s*=\s*("([a-z]+(?:\s+[a-z]+)*)"|[a-z]+)$/i);
    if (!match) throw new Error("GitHub returned an invalid pagination link");
    if (!(match[3] ?? match[2]).toLowerCase().split(/\s+/).includes("next")) continue;
    if (next) throw new Error("GitHub returned multiple next-page links");
    next = match[1];
  }
  return next;
}

export class HistoryDrift extends Error {}

export class ApiError extends Error {
  constructor(code, method, resource) {
    super(`GitHub API ${method} ${resource} failed (HTTP ${code})`);
    this.code = code;
  }
}

export class GitHub {
  label = "github-api";

  constructor(apiUrl, repository, token, graphqlUrl) {
    this.apiRoot = apiUrl.replace(/\/+$/, "");
    this.root = `${this.apiRoot}/repos/${repository}`;
    this.graphqlUrl = graphqlUrl || `${this.apiRoot}/graphql`;
    if (new URL(this.graphqlUrl).origin !== new URL(this.apiRoot).origin) {
      throw new Error("GitHub GraphQL endpoint left the API host");
    }
    this.token = token;
  }

  transport(url, options, timeout) {
    return fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
  }

  pause(seconds) {
    return delay(seconds * 1000);
  }

  async request(method, resource, payload) {
    if (!this.token) throw new Error("github-token is required to read GitHub records");
    const url = new URL(resource.startsWith("/") ? this.root + resource : resource).href;
    let allowed = url === this.root || url === this.graphqlUrl || url.startsWith(this.root + "/");
    if (!allowed && url.startsWith(this.apiRoot + "/repositories/")) {
      if (this.repositoryId === undefined) {
        const repository = await this.get("");
        if (!positiveId(repository?.id))
          throw new Error("GitHub returned an invalid repository identity");
        this.repositoryId = repository.id;
      }
      allowed = url.startsWith(`${this.apiRoot}/repositories/${this.repositoryId}/`);
    }
    if (!allowed) throw new Error("GitHub pagination left the repository API");
    const path = new URL(url).pathname;
    const reads = method === "GET" || url === this.graphqlUrl ? ATTEMPTS : 1;
    for (let attempt = 1; attempt <= reads; attempt++) {
      let fault;
      try {
        const response = await this.transport(
          url,
          {
            method,
            body: method === "POST" ? JSON.stringify(payload ?? {}) : undefined,
            headers: {
              Authorization: `Bearer ${this.token}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "X-GitHub-Api-Version": "2022-11-28",
            },
            redirect: "manual",
          },
          REQUEST_TIMEOUT_MS
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw new ApiError(response.status, method, path);
        }
        const body = await response.text();
        return [body ? JSON.parse(body) : {}, response.headers.get("link") ?? ""];
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.code < 500 || attempt === reads) throw error;
          fault = `HTTP ${error.code}`;
        } else if (["TypeError", "TimeoutError", "AbortError"].includes(error.name)) {
          fault = error.name;
          if (reads === 1) {
            throw new Error(
              `GitHub API ${method} ${path} outcome is unknown (${fault}); check the run before retrying it`,
              { cause: error }
            );
          }
          if (attempt === reads) {
            throw new Error(
              `GitHub API is unavailable: ${method} ${path} failed ${reads} times (${fault})`,
              { cause: error }
            );
          }
        } else if (error instanceof SyntaxError) {
          throw new Error(`GitHub API ${method} ${path} returned invalid JSON`, { cause: error });
        } else {
          throw error;
        }
      }
      console.error(
        `::warning::${this.label}: rereading ${method} ${path} after ${fault} (attempt ${attempt}/${reads})`
      );
      await this.pause(attempt);
    }
  }

  async get(resource) {
    return (await this.request("GET", resource || this.root))[0];
  }

  async list(resource) {
    let url = query(resource, { per_page: 100 });
    const path = new URL(this.root + resource).pathname;
    const aliasPrefix = this.apiRoot + "/repositories/";
    const resourcePath = resource.split("?")[0];
    const seen = new Set();
    const rows = [];
    while (url) {
      if (seen.has(url)) throw new Error("GitHub pagination repeated a page");
      seen.add(url);
      const [data, links] = await this.request("GET", url);
      if (!Array.isArray(data)) throw new Error("GitHub returned a non-list response");
      for (const row of data) rows.push(row);
      url = nextPage(links);
      if (url && new URL(url).pathname !== path) {
        const alias =
          url.startsWith(aliasPrefix) &&
          url
            .slice(aliasPrefix.length)
            .split("?")[0]
            .match(/^\d+(\/.*)$/)?.[1];
        if (alias !== resourcePath) throw new Error("GitHub pagination left the requested list");
      }
    }
    return rows;
  }

  async pages(resource, field, { totalField = "total_count", cap } = {}) {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        return await this.scan(resource, field, totalField, cap);
      } catch (error) {
        if (!(error instanceof HistoryDrift) || attempt === ATTEMPTS) throw error;
        console.error(
          `::warning::${this.label}: rereading ${resource.split("?")[0]} from its first page after ${error.message} (scan ${attempt}/${ATTEMPTS})`
        );
      }
    }
  }

  async scan(resource, field, totalField, cap) {
    let url = query(resource, { per_page: 100 });
    const seen = new Set();
    const identities = new Set();
    const rows = [];
    let total;
    while (url) {
      if (seen.has(url)) throw new Error("GitHub pagination repeated a page");
      seen.add(url);
      const [data, links] = await this.request("GET", url);
      if (
        !isObject(data) ||
        !Array.isArray(data[field]) ||
        !Number.isSafeInteger(data[totalField]) ||
        data[totalField] < 0
      ) {
        throw new Error("GitHub returned an incomplete history response");
      }
      total ??= data[totalField];
      if (total !== data[totalField])
        throw new HistoryDrift("GitHub history count changed during pagination");
      for (const row of data[field]) {
        if (!isObject(row) || !positiveId(row.id))
          throw new Error("GitHub history contains invalid record identities");
        if (identities.has(row.id))
          throw new HistoryDrift("GitHub history contains duplicate record identities");
        identities.add(row.id);
        rows.push(row);
      }
      if (rows.length > total)
        throw new HistoryDrift("GitHub history contains more records than its declared count");
      if (cap && rows.length >= cap) break;
      url = links
        .split(",")
        .find((part) => part.includes('rel="next"'))
        ?.split(";")[0]
        .trim()
        .slice(1, -1);
    }
    if (rows.length < Math.min(total, cap ?? total)) {
      throw new HistoryDrift("GitHub history pagination ended before all records arrived");
    }
    return [rows, total];
  }
}
