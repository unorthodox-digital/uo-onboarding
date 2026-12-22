import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { open, protect } from "../../lib/credentials.ts";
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

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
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
  if (!SLUG_RE.test(slug)) return json({ error: "invalid slug" }, 400);

  const pack = slug.replace(/--(delivery|launch)$/, "");
  const scope = pathFor(pack);
  const action = req.headers.get("x-pack-action");
  const password = process.env.LIBRARY_PASSWORD;
  const access = process.env.PACK_ACCESS_KEY;
  if (!access || access.length < 32) return json({ error: "Access unavailable" }, 503);
  const sign = (input: string) => createHmac("sha256", access).update(scope + ":" + input).digest("base64url");
  const equal = (a: string, b: string) => {
    const left = Buffer.from(a), right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  };
  const cookies = (req.headers.get("cookie") || "").split(/;\s*/);
  const cookie = (name: string) => cookies.find(item => item.startsWith(name + "="))?.slice(name.length + 1) || "";
  const team = password && equal(cookie("uo_lib"), createHash("sha256").update(password).digest("hex"));
  const name = "__Host-pack-" + pack;
  const today = Math.floor(Date.now() / 86400000);
  const invite = (day: number) => sign("invite:" + day).slice(0, 20);
  const denied = () => json({ error: "Access required" }, 403);
  if (req.method !== "GET" && (req.headers.get("sec-fetch-site") === "cross-site" ||
      !req.headers.get("content-type")?.startsWith("application/json"))) return denied();

  if (req.method === "POST" && action === "unlock") {
    const raw = await req.text();
    if (raw.length > 128) return denied();
    let supplied;
    try { supplied = JSON.parse(raw); } catch { return denied(); }
    if (typeof supplied !== "string") return denied();
    let valid = false;
    for (let days = 0; days < 7; days++) {
      valid = equal(supplied.trim(), invite(today - days)) || valid;
    }
    if (!valid) return denied();
    const lifetime = 30 * 86400;
    const expires = String(Date.now() + lifetime * 1000);
    const res = json({ ok: true });
    res.headers.set("set-cookie", name + "=" + expires + "." + sign(expires) +
      "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + lifetime);
    return res;
  }
  if (req.method === "POST" && action !== "submit-token") {
    if (!team) return denied();
    if (action === "invite") return json({ code: invite(today) });
    if (action !== "copy" && action !== "replace-token") return denied();
  } else {
    if (action && !(req.method === "POST" && action === "submit-token")) return denied();
    const [expiry, signature] = cookie(name).split(".");
    if (!team && !(Number(expiry) > Date.now() && equal(signature || "", sign(expiry)))) return denied();
  }

  const pathname = pathFor(slug);
  const found = await get(pathname, { access: "private", useCache: false });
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
  if (req.method !== "PUT" && req.method !== "POST") return json({ error: "Unsupported operation" }, 405);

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
