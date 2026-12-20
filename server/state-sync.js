// server/state-sync.js — off-box persistence for the small JSON state files
// (users.json, licenses.json, orders.json, announcements.json) via a private GitHub
// repository's Contents API.
//
// Why: Render's free plan has an ephemeral filesystem. With SPECTRE_STATE_REPO and
// SPECTRE_STATE_TOKEN set, boot restores any missing local file from the repo and
// every save mirrors the file back, so the owner account, registered operators, and
// minted license keys survive restarts and redeploys. Unset either variable and the
// sync is a no-op (local disk only, the default for self-hosting).
//
// GitHub Contents API gotchas handled here:
//  * PUT over an existing file needs its current blob sha; a stale sha answers 409.
//  * GET on a >1 MB file omits `content` — our state files stay far below that.
//  * A brand-new empty repo has no branch yet; PUT with no sha creates the first file.
//  * Only a valid JSON document is ever written locally from a remote copy.

import fs from "node:fs";
import path from "node:path";

const GITHUB_API = "https://api.github.com";
const DEFAULT_FILES = Object.freeze(["users.json", "licenses.json", "orders.json", "announcements.json"]);

/**
 * Build a sync handle from environment variables. Returns a disabled handle when
 * the repo or token is missing or the repo slug is malformed.
 * @param {{env?: Record<string, string|undefined>, dir: string, log?: (level:string, message:string)=>void, fetchImpl?: typeof fetch, files?: readonly string[]}} options
 */
export function createStateSync({ env = process.env, dir, log = () => {}, fetchImpl = fetch, files = DEFAULT_FILES } = {}) {
  const repo = String(env?.SPECTRE_STATE_REPO || "").trim();
  const token = String(env?.SPECTRE_STATE_TOKEN || "").trim();
  const valid = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo);
  if (!valid || !token || !dir) {
    return { enabled: false, repo: null, pull: async () => 0, push: async () => false, flush: async () => {}, onPersist: () => {} };
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "spectre-state-sync",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  /** @type {Map<string, Promise<unknown>>} */
  const queues = new Map();

  const contentsUrl = (name) => `${GITHUB_API}/repos/${repo}/contents/${encodeURIComponent(name)}`;

  /** @returns {Promise<{sha: string, text: string} | null>} */
  async function getRemote(name) {
    const res = await fetchImpl(contentsUrl(name), { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GET ${name}: HTTP ${res.status}`);
    const data = await res.json();
    if (!data || typeof data.content !== "string") return null;
    return { sha: data.sha, text: Buffer.from(data.content.replace(/\s+/g, ""), "base64").toString("utf8") };
  }

  async function putRemote(name, text, sha) {
    const body = { message: `state: update ${name}`, content: Buffer.from(text, "utf8").toString("base64") };
    if (sha) body.sha = sha;
    return fetchImpl(contentsUrl(name), {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** Fill local files that do not exist yet from the remote copy. Local files always win. */
  async function pull() {
    let restored = 0;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* loaders will surface a real directory failure */
    }
    for (const name of files) {
      const local = path.join(dir, name);
      if (fs.existsSync(local)) continue;
      try {
        const remote = await getRemote(name);
        if (!remote) continue;
        JSON.parse(remote.text); // refuse to restore a corrupt document
        const tmp = `${local}.${process.pid}.${Date.now()}.pull.tmp`;
        fs.writeFileSync(tmp, remote.text, { encoding: "utf8", mode: 0o600 });
        fs.renameSync(tmp, local);
        restored += 1;
        log("info", `state-sync: restored ${name} from ${repo}`);
      } catch (error) {
        log("warn", `state-sync: could not restore ${name} (${error.message}) — continuing with local state`);
      }
    }
    return restored;
  }

  /** Queue one upload; serialized per file so rapid saves cannot interleave. */
  function push(name) {
    const prior = queues.get(name) || Promise.resolve();
    const next = prior
      .catch(() => {})
      .then(async () => {
        const local = path.join(dir, name);
        let text;
        try {
          text = fs.readFileSync(local, "utf8");
        } catch {
          return false;
        }
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const remote = await getRemote(name);
            if (remote && remote.text === text) return false;
            // Never mirror a users.json shrink to zero accounts: that is the signature of a
            // failed local read, not a real edit, and it would destroy the only surviving copy.
            if (name === "users.json" && remote) {
              try {
                const before = JSON.parse(remote.text);
                const after = JSON.parse(text);
                if (Array.isArray(before?.users) && before.users.length > 0 && (!Array.isArray(after?.users) || after.users.length === 0)) {
                  log("warn", `state-sync: refusing to overwrite ${name} in ${repo} with an empty account list`);
                  return false;
                }
              } catch {
                /* a local parse failure is handled by the caller; fall through to the normal push */
              }
            }
            const res = await putRemote(name, text, remote?.sha);
            if (res.ok) {
              log("info", `state-sync: pushed ${name} to ${repo}`);
              return true;
            }
            if (res.status === 409 && attempt === 0) continue; // sha moved under us — refetch once
            const detail = (await res.text().catch(() => "")).slice(0, 160);
            log("warn", `state-sync: push ${name} failed (HTTP ${res.status}${detail ? ` ${detail}` : ""})`);
            return false;
          } catch (error) {
            if (attempt === 0) continue;
            log("warn", `state-sync: push ${name} failed (${error.message})`);
            return false;
          }
        }
        return false;
      });
    queues.set(name, next);
    return next;
  }

  /** Wait for every queued upload to settle (bounded by the caller when shutting down). */
  function flush() {
    return Promise.allSettled([...queues.values()]);
  }

  /** Callback handed to AuthStore / LicenseStore: fire-and-forget push of one file. */
  const onPersist = (name) => {
    if (files.includes(name)) void push(name);
  };

  return { enabled: true, repo, pull, push, flush, onPersist };
}
