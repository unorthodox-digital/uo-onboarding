import { createHash, timingSafeEqual } from "node:crypto";
// Vercel runs the emitted JavaScript; use a JavaScript module at this path.
import { open, protect } from "../../lib/credentials.js";
import { isStateSlug } from "../../lib/page-names.js";
import { get, put, BlobPreconditionFailedError } from "@vercel/blob";

/**
 * Shared checklist progress for one client onboarding page.
 *
 *   GET  /api/state/<slug>  -> { done: {...}, fields: {...} }
 *   PUT  /api/state/<slug>  <- { done: {...}, fields: {...} }
 *
 * The page bundles ship with their progress in localStorage, which means only
 * the person who ticked a box can see it. This moves that state to Vercel Blob
 * so the client and the team see the same checklist.
 *
 * It lives OUTSIDE the publish directory, so it is deployed once and serves
 * every client page — including pages published later, whose exports know
 * nothing about it. /newpage only ever writes under
 * deploy/uo-onboarding/<slug>/, so a publish can never overwrite it.
 */

const KEY_RE = /^[A-Za-z0-9_-]{1,40}$/;

const MAX_BODY_BYTES = 64 * 1024;
const MAX_DONE_KEYS = 200;
const MAX_FIELD_KEYS = 100;
const MAX_FIELD_CHARS = 4000;

interface PageState {
  credentialV1?: string;
  credentialAddedAt?: string;
  done: Record<string, true>;
  fields: Record<string, string>;
}

const EMPTY: PageState = { done: {}, fields: {} };

/**
 * Preview and development deploys must never read or write live client
 * progress. Netlify gave us a deploy-scoped store for this; Vercel Blob has one
 * store per project, so the environment goes in the pathname instead. Same
 * guarantee, different mechanism.
 */
function pathFor(slug: string): string {
  const env = process.env.VERCEL_ENV === "production" ? "production" : "preview";
  return `state/${env}/${slug}.json`;
}

/** Keep only the shape the page actually uses, within fixed bounds. */
function sanitise(input: unknown): PageState {
  const src = (input ?? {}) as Record<string, unknown>;
  const state: PageState = { done: Object.create(null), fields: Object.create(null) };

  const done = (src.done ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(done).slice(0, MAX_DONE_KEYS)) {
    // Only ticked boxes are stored; an untick removes the key entirely.
    if (KEY_RE.test(key) && done[key] === true) state.done[key] = true;
  }

  const fields = (src.fields ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(fields).slice(0, MAX_FIELD_KEYS)) {
    const value = fields[key];
    if (KEY_RE.test(key) && typeof value === "string") {
      state.fields[key] = value.slice(0, MAX_FIELD_CHARS);
    }
  }

  return state;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // Progress must never be served from a CDN or browser cache; a stale read
      // here is indistinguishable from lost work.
      "cache-control": "no-store",
    },
  });
}

function isTeam(req: Request): boolean {
  const password = process.env.LIBRARY_PASSWORD;
  if (!password) return false;
  const cookie = (req.headers.get("cookie") || "").split(";")
    .map(part => part.trim()).find(part => part.startsWith("uo_lib="))?.slice("uo_lib=".length) || "";
  const actual = Buffer.from(cookie);
  const expected = Buffer.from(createHash("sha256").update(password).digest("hex"));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Vercel routes a request to the named export matching its method. A default
 * export would get the Node (req, res) signature instead, and a returned
 * Response is silently discarded — the request then hangs until it times out.
 */
async function handler(req: Request): Promise<Response> {
  // req.url is a RELATIVE path on Vercel (it was absolute on Netlify), so a
  // bare new URL(req.url) throws. The base is only there to make it parse.
  const slug =
    new URL(req.url, "http://localhost").pathname.split("/").filter(Boolean).pop() ??
    "";
  if (!isStateSlug(slug)) return json({ error: "invalid slug" }, 400);

  const action = req.headers.get("x-pack-action");
  if (req.method !== "GET" && (req.headers.get("sec-fetch-site") === "cross-site" ||
      !req.headers.get("content-type")?.startsWith("application/json"))) {
    return json({ error: "Request not allowed" }, 403);
  }
  // Clients use the public onboarding link for ordinary progress, signing and
  // the first token submission. Reading or replacing the token requires the
  // signed-in team library, regardless of the caller's page or other cookies.
  if (req.method === "POST") {
    if (action === "copy" || action === "replace-token") {
      if (!isTeam(req)) return json({ error: "Team access required" }, 403);
    } else if (action !== "submit-token") {
      return json({ error: "Unsupported operation" }, 405);
    }
  } else if (action || (req.method !== "GET" && req.method !== "PUT")) {
    return json({ error: "Unsupported operation" }, 405);
  }

  const pathname = pathFor(slug);
  // Compressed Blob responses can carry weak ETags that conditional writes
  // reject. Read the original representation to obtain a strong revision.
  const found = await get(pathname, {
    access: "private", useCache: false, headers: { "accept-encoding": "identity" },
  });
  let current = EMPTY;
  if (found) {
    if (!found.stream) return json({ error: "Reload required" }, 409);
    current = JSON.parse(await new Response(found.stream).text());
    if (!current?.fields || !current.done || Array.isArray(current.fields) ||
        typeof current.fields !== "object" || typeof current.done !== "object") {
      return json({ error: "Contact support" }, 409);
    }
  }
  if (action === "copy") {
    return json({ token: storedToken(current, pathname) });
  }
  if (req.method === "GET") return progress(current, pathname);

  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return json({ error: "state too large" }, 413);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json({ error: "invalid json" }, 400);
  }
  if (action === "submit-token" || action === "replace-token") {
    const existing = storedToken(current, pathname);
    if (action === "submit-token" && existing) {
      return json({ error: "Token already saved", ...progressBody(current, pathname) }, 409);
    }
    if (action === "replace-token" && !existing) {
      return json({ error: "No token saved yet" }, 409);
    }
    const token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
    if (token.length < 8 || token.length > MAX_FIELD_CHARS || /\s/.test(token) || token === SAVED) {
      return json({ error: "Enter a complete token without spaces or line breaks." }, 400);
    }
    const state: PageState = {
      ...current,
      credentialV1: undefined,
      credentialAddedAt: new Date().toISOString(),
      fields: { ...current.fields, capi: token },
    };
    protect(state, pathname);
    return saveState(state, pathname, found);
  }
  if (!parsed?.fields || !parsed.done || typeof parsed.fields !== "object" ||
      typeof parsed.done !== "object" || Array.isArray(parsed.fields) || Array.isArray(parsed.done)) {
    return json({ error: "Invalid progress" }, 400);
  }
  const state = sanitise(parsed);
  const old = current.fields;
  const fields = state.fields;
  if (current.credentialV1) {
    if (old.capi) return json({ error: "Contact support" }, 409);
    state.credentialV1 = current.credentialV1;
    if (current.credentialAddedAt) state.credentialAddedAt = current.credentialAddedAt;
    delete fields.capi;
  } else if (old.capi) fields.capi = old.capi;
  else delete fields.capi;

  if (old.sig_at || old.sig_name) {
    for (const key of ["sig_at", "sig_name"]) {
      if (key in old) fields[key] = old[key]!;
      else delete fields[key];
    }
  } else if (fields.sig_name?.trim() && fields.sig_at) {
    fields.sig_at = new Date().toISOString();
  } else {
    delete fields.sig_name;
    delete fields.sig_at;
  }
  if (fields.sig_at) state.done.contract = true;
  protect(state, pathname);
  return saveState(state, pathname, found);
}

async function saveState(state: PageState, pathname: string, found: Awaited<ReturnType<typeof get>>) {
  // Never turn a stale read or a concurrent first save into an unconditional overwrite.
  if (found && !found.blob.etag) return json({ error: "Reload required" }, 409);
  try {
    await put(pathname, JSON.stringify(state), {
      access: "private",
      ...(found ? { ifMatch: found.blob.etag } : { allowOverwrite: false }),
      addRandomSuffix: false,
      contentType: "application/json",
      cacheControlMaxAge: 60,
    });
  } catch (err) {
    if (!found || err instanceof BlobPreconditionFailedError) {
      return json({ error: "Reload and try again" }, 409);
    }
    throw err;
  }
  return progress(state, pathname);
}

const SAVED = "Saved";
function storedToken(state: PageState, pathname: string) {
  if (state.credentialV1 && state.fields.capi) throw new Error("Ambiguous record");
  return state.credentialV1 ? open(state.credentialV1, pathname) : state.fields.capi || null;
}

function progressBody(state: PageState, pathname: string) {
  const fields = { ...state.fields };
  const token = storedToken(state, pathname);
  if (token) {
    fields.capi = SAVED;
    return {
      done: state.done,
      fields,
      credential: {
        last4: token.length > 4 ? token.slice(-4) : null,
        addedAt: state.credentialAddedAt || null,
      },
    };
  }
  return { done: state.done, fields };
}

function progress(state: PageState, pathname: string) {
  return json(progressBody(state, pathname));
}

async function serve(req: Request) {
  try {
    return await handler(req);
  } catch {
    return json({ error: "Progress unavailable" }, 503);
  }
}

export const GET = serve;
export const PUT = serve;
export const POST = serve;
