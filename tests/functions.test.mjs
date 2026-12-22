import assert from "node:assert/strict";
import { after, test } from "node:test";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { open, protect } from "../lib/credentials.js";
import { GET, PUT, POST as access } from "../api/state/[slug].ts";
import { POST } from "../api/remove-page.ts";
import middleware from "../middleware.ts";

// Exercise the installed Blob SDK, including its private, uncached read path.
// These fixtures run in a separate test process. Never contact a live store.
const original = getGlobalDispatcher();
const network = new MockAgent();
network.disableNetConnect();
setGlobalDispatcher(network);
after(async () => {
  setGlobalDispatcher(original);
  await network.close();
});

const fixtureApi = "https://blob.invalid";
Object.assign(process.env, {
  VERCEL_ENV: "preview",
  VERCEL_BLOB_API_URL: fixtureApi,
  VERCEL_BLOB_RETRIES: "0",
  BLOB_STORE_ID: "store_fixture",
  VERCEL_OIDC_TOKEN: "fixture." + Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url") + ".fixture",
  PACK_ENCRYPTION_KEY: "b".repeat(64),
  LIBRARY_PASSWORD: "test-only",
  GITHUB_TOKEN: "fixture",
  UO_ONBOARDING_REPO: "example/fixture",
  UO_ONBOARDING_BRANCH: "main",
});
delete process.env.BLOB_READ_WRITE_TOKEN;

const store = network.get(fixtureApi);
const reads = network.get("https://fixture.private.blob.vercel-storage.com");
const request = (path, options) => new Request("https://example.invalid" + path, options);
const slug = "zz-fixture";
const path = "/api/state/" + slug;
const prefix = "deploy/uo-onboarding/";

test("a newly added export is adapted and an unfamiliar token input fails the build", async () => {
  const directory = await mkdtemp(join(resolve("node_modules"), ".onboarding-publish-"));
  const slug = "zz-" + "n".repeat(71);
  const original = join(directory, "deploy", "uo-onboarding", slug, "index.html");
  const published = join(directory, "published", slug, "index.html");
  const script = resolve("scripts/publish.mjs");
  const tokenField = '<label><span>Paste your CAPI token</span><textarea value="{{ fields.capi }}"></textarea><span>A correctly copied token runs to roughly 200 characters.</span></label>';
  const template = field => '<html><head></head><body>' + field +
    '<script>function sync(){return fetch(this.stateUrl(), {});}</script><span>/api/state/</span></body></html>';
  const exportPage = field => '<script type="__bundler/template">' +
    JSON.stringify(template(field)).replaceAll("</", "<\\/") + '</script>';
  try {
    await mkdir(join(directory, "deploy", "uo-onboarding", slug), { recursive: true });
    await mkdir(join(directory, "scripts"));
    await copyFile("scripts/pack.js", join(directory, "scripts", "pack.js"));
    await writeFile(original, exportPage(tokenField));
    const run = () => spawnSync(process.execPath, [script], { cwd: directory, encoding: "utf8" });
    const built = run();
    assert.equal(built.status, 0, built.stderr);
    const result = await readFile(published, "utf8");
    assert.ok(result.includes("data-pack-credential"));
    assert.ok(result.includes("window.packFetch"));
    assert.equal(await readFile(original, "utf8"), exportPage(tokenField));
    await writeFile(original, exportPage(tokenField.replace(/<textarea[^>]*><\/textarea>/, '<input value="{{ fields.capi }}">')));
    const unfamiliar = run();
    assert.notEqual(unfamiliar.status, 0);
    assert.match(unfamiliar.stderr, /Check progress adapter/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the emitted JavaScript handler loads its credential module in the production layout", async () => {
  const parent = resolve("node_modules");
  const directory = await mkdtemp(join(parent, ".onboarding-runtime-"));
  try {
    await mkdir(join(directory, "api", "state"), { recursive: true });
    await mkdir(join(directory, "lib"));
    await writeFile(join(directory, "package.json"), '{"type":"module"}');
    const source = await readFile("api/state/[slug].ts", "utf8");
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
    }).outputText;
    const handler = join(directory, "api", "state", "[slug].js");
    await writeFile(handler, output);
    await copyFile("lib/credentials.js", join(directory, "lib", "credentials.js"));
    await copyFile("lib/page-names.js", join(directory, "lib", "page-names.js"));
    const runtime = await import(pathToFileURL(handler).href);
    reads.intercept({ path: "/state/preview/" + slug + ".json?cache=0" }).reply(404);
    const response = await runtime.GET(request(path));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { done: {}, fields: {} });
    network.assertNoPendingInterceptors();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("public progress round-trips through private storage and stays isolated between environments", async () => {
  process.env.VERCEL_ENV = "preview";
  const stored = { done: { first: true }, fields: { adbudget: "100", adgeo: "Test Region" } };
  const draft = { ...stored, done: { first: true, second: false }, fields: { ...stored.fields, unused: 0 } };
  const preview = "state/preview/" + slug + ".json";
  reads.intercept({ path: "/" + preview + "?cache=0" }).reply(404);
  const headers = { "content-type": "application/json" };
  store.intercept({
    method: "PUT",
    path: "/?" + new URLSearchParams({ pathname: preview }),
    headers: { "x-vercel-blob-access": "private", "x-allow-overwrite": "0", "x-add-random-suffix": "0" },
    body: JSON.stringify(stored),
  }).reply(200, { pathname: preview });
  const save = await PUT(request(path, { method: "PUT", headers, body: JSON.stringify(draft) }));
  assert.deepEqual(await save.json(), stored);
  reads.intercept({ path: "/" + preview + "?cache=0" }).reply(200, stored);
  const progress = await GET(request(path, { headers }));
  assert.equal(progress.headers.get("cache-control"), "no-store");
  assert.deepEqual(await progress.json(), stored);

  process.env.VERCEL_ENV = "production";
  reads.intercept({ path: "/state/production/" + slug + ".json?cache=0" }).reply(404);
  assert.deepEqual(await (await GET(request(path, { headers }))).json(), { done: {}, fields: {} });
  network.assertNoPendingInterceptors();
});

test("published long page names and the delivery suffix can save progress", async () => {
  process.env.VERCEL_ENV = "preview";
  const names = ["zz-" + "a".repeat(71), "zz-" + "b".repeat(125) + "--delivery"];
  for (const name of names) {
    const pathname = "state/preview/" + name + ".json";
    const url = "/api/state/" + name;
    const state = { done: { first: true }, fields: { note: "test" } };
    reads.intercept({ path: "/" + pathname + "?cache=0" }).reply(404);
    store.intercept({
      method: "PUT", path: "/?" + new URLSearchParams({ pathname }),
      headers: { "x-allow-overwrite": "0" }, body: JSON.stringify(state),
    }).reply(200, { pathname });
    assert.deepEqual(await (await PUT(request(url, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(state),
    }))).json(), state);
    reads.intercept({ path: "/" + pathname + "?cache=0" }).reply(200, state);
    assert.deepEqual(await (await GET(request(url))).json(), state);
  }
  for (const name of ["a".repeat(129), "a".repeat(129) + "--delivery", "invalid_name"]) {
    assert.equal((await GET(request("/api/state/" + name))).status, 400);
  }
  network.assertNoPendingInterceptors();
});

async function signIn() {
  const response = await middleware(request("/", {
    method: "POST",
    body: new URLSearchParams({ password: process.env.LIBRARY_PASSWORD }),
  }));
  assert.equal(response.status, 303);
  return response.headers.get("set-cookie").split(";")[0];
}

const remove = (cookie, value = slug) => POST(request("/api/remove-page", {
  method: "POST", headers: { cookie }, body: JSON.stringify({ slug: value }),
}));

test("removal requires a team session, an exact slug and a matching environment", async (t) => {
  const github = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected GitHub request"));
  process.env.VERCEL_ENV = "production";
  assert.equal((await remove("")).status, 401);
  const cookie = await signIn();
  assert.equal((await middleware(request("/pages.json", { headers: { cookie } }))).status, 200);
  for (const invalid of [[slug], 123, false, null]) {
    assert.equal((await remove(cookie, invalid)).status, 400);
  }
  process.env.UO_ONBOARDING_BRANCH = "test-preview";
  assert.equal((await remove(cookie)).status, 403);
  assert.equal((await remove(cookie, "zz-" + "a".repeat(71))).status, 403);
  assert.equal((await remove(cookie, "a".repeat(129))).status, 400);
  process.env.UO_ONBOARDING_BRANCH = "main";
  process.env.VERCEL_ENV = "preview";
  assert.equal((await remove(cookie)).status, 403);
  assert.equal(github.mock.callCount(), 0);
});

test("removal preserves other entries and clears progress only after the branch advances", async (t) => {
  process.env.VERCEL_ENV = "production";
  const cookie = await signIn();
  const keep = { slug: "zz-other", clientName: "Tést" };
  const manifestPath = prefix + "pages.json";
  const files = [{ type: "blob", path: prefix + slug + "/index.html" }];
  const mutations = [];
  const blob = t.mock.method(network, "dispatch");
  let branchMoved = true;
  let manifest;
  t.mock.method(globalThis, "fetch", (url, { method, body }) => {
    assert.ok(url.startsWith("https://api.github.com/repos/example/fixture/git/"));
    if (method !== "GET") {
      mutations.push([method, JSON.parse(body)]);
      if (method === "PATCH" && branchMoved) return new Response(null, { status: 409 });
      return Response.json({ sha: "next" });
    }
    if (url.includes("/ref/heads/")) return Response.json({ object: { sha: "head" } });
    if (url.includes("/commits/")) return Response.json({ tree: { sha: "base" } });
    if (url.includes("/trees/")) return Response.json({ tree: files });
    assert.ok(url.endsWith("/blobs/manifest"));
    return Response.json({ content: Buffer.from(JSON.stringify(manifest)).toString("base64") });
  });
  assert.equal((await remove(cookie)).status, 409);
  files.push({ type: "blob", path: manifestPath, sha: "manifest" });
  for (manifest of [{}, [null], [keep], [{ slug }, { slug }]]) {
    assert.equal((await remove(cookie)).status, 409);
  }
  assert.deepEqual(mutations, []);

  manifest = [{ slug }, keep];
  const expectedError = t.mock.method(console, "error", () => {});
  assert.equal((await remove(cookie)).status, 502);
  expectedError.mock.restore();
  assert.deepEqual(mutations.map(([method]) => method), ["POST", "POST", "PATCH"]);
  assert.equal(blob.mock.callCount(), 0);

  branchMoved = false;
  mutations.length = 0;
  let methodsAtDelete;
  store.intercept({
    method: "POST", path: "/delete",
    body: JSON.stringify({ urls: ["state/production/" + slug + ".json"] }),
  }).reply(() => {
    methodsAtDelete = mutations.map(([method]) => method);
    return { statusCode: 200, data: {} };
  });
  assert.equal((await remove(cookie)).status, 200);
  assert.equal(blob.mock.callCount(), 1);
  assert.deepEqual(methodsAtDelete, ["POST", "POST", "PATCH"]);
  const { tree } = mutations[0][1];
  assert.equal(tree.length, 2);
  assert.equal(tree[0].path, files[0].path);
  assert.equal(tree[0].sha, null);
  assert.equal(tree[1].path, manifestPath);
  assert.deepEqual(JSON.parse(tree[1].content), [keep]);
  assert.deepEqual(mutations[1][1].parents, ["head"]);
  assert.deepEqual(mutations[2][1], { sha: "next" });
  network.assertNoPendingInterceptors();
});

const recordPath = "state/preview/" + slug + ".json";
function readRecord(value) {
  reads.intercept({ path: "/" + recordPath + "?cache=0" })
    .reply(200, value, { headers: { etag: '"rev1"' } });
}
async function post(action, cookie = "", body = "", url = path) {
  return access(request(url, { method: "POST", body: JSON.stringify(body), headers: {
    "content-type": "application/json", ...(cookie ? { cookie } : {}), "x-pack-action": action
  } }));
}

test("public progress exposes only a masked token and preserves existing agreements", async () => {
  process.env.VERCEL_ENV = "preview";
  const team = await signIn();
  assert.equal((await post("copy")).status, 403);
  assert.equal((await post("copy", "uo_lib=wrong")).status, 403);
  assert.equal((await post("copy", "__Host-pack-zz-fixture=old-session")).status, 403);
  assert.equal((await post("invite", team)).status, 405);
  assert.equal((await post("unlock", "", "old-code")).status, 405);
  for (const method of ["GET", "PUT"]) {
    const headers = { "x-pack-action": "copy", "content-type": "application/json" };
    assert.equal((await ({ GET, PUT }[method])(request(path, { method, headers }))).status, 405);
  }
  const stored = { fields: { capi: "test-secret", sig_name: "Original", sig_at: "2026" }, done: { contract: true } };
  readRecord(stored);
  const headers = { "content-type": "application/json" };
  const result = await GET(request(path, { headers }));
  const legacy = await result.json();
  assert.equal(legacy.fields.capi, "Saved");
  assert.deepEqual(legacy.credential, { last4: "cret", addedAt: null });
  assert.ok(!JSON.stringify(legacy).includes("test-secret"));
  readRecord(stored);
  let written;
  store.intercept({ method: "PUT", path: "/?" + new URLSearchParams({ pathname: recordPath }),
    headers: { "x-if-match": '"rev1"' }
  }).reply(200, ({ body }) => {
    written = JSON.parse(body);
    return { pathname: recordPath };
  });
  const body = JSON.stringify({ done: {}, fields: { capi: "another", sig_name: "Other" } });
  const saved = await PUT(request(path, { method: "PUT", headers, body }));
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ...stored, fields: { ...stored.fields, capi: "Saved" },
    credential: { last4: "cret", addedAt: null } });
  assert.ok(!JSON.stringify(written).includes("test-secret"));
  readRecord(written);
  assert.deepEqual(await (await post("copy", team)).json(), { token: "test-secret" });
  network.assertNoPendingInterceptors();
});

test("anonymous client saves a token once and only the team can replace it", async () => {
  process.env.VERCEL_ENV = "preview";
  const team = await signIn();
  const client = "";
  const headers = { "content-type": "application/json" };
  const draft = { done: { first: true, contract: true }, fields: { sig_name: "Original", sig_at: "2026" } };
  const token = "ZZ-TEST-TOKEN-ZDZD";
  const replacement = "ZZ-REPLACEMENT-ABCD";

  assert.equal((await post("replace-token", client, { token: replacement })).status, 403);
  assert.equal((await access(request(path, { method: "POST",
    headers: { ...headers, cookie: team, "x-pack-action": "replace-token", "sec-fetch-site": "cross-site" },
    body: JSON.stringify({ token: replacement }),
  }))).status, 403);
  readRecord(draft);
  assert.equal((await post("submit-token", client, { token: "bad token" })).status, 400);
  readRecord(draft);
  assert.equal((await post("replace-token", team, { token: replacement })).status, 409);
  readRecord(draft);
  let written;
  function expectWrite() {
    store.intercept({
      method: "PUT", path: "/?" + new URLSearchParams({ pathname: recordPath }),
      headers: { "x-if-match": '"rev1"' },
    }).reply(200, ({ body }) => {
      written = JSON.parse(body);
      return { pathname: recordPath };
    });
  }
  expectWrite();
  const submitted = await post("submit-token", client, { token });
  assert.equal(submitted.status, 200);
  const summary = await submitted.json();
  assert.equal(summary.credential.last4, "ZDZD");
  assert.ok(Math.abs(Date.now() - Date.parse(summary.credential.addedAt)) < 5000);
  assert.equal(open(written.credentialV1, recordPath), token);
  assert.equal(written.credentialAddedAt, summary.credential.addedAt);
  assert.deepEqual(written.done, draft.done);
  assert.deepEqual(written.fields, draft.fields);
  assert.ok(!JSON.stringify(summary).includes(token));
  const first = written;

  readRecord(first);
  const duplicate = await post("submit-token", client, { token: replacement });
  assert.equal(duplicate.status, 409);
  assert.deepEqual((await duplicate.json()).credential, summary.credential);
  readRecord(first);
  expectWrite();
  const ordinary = await PUT(request(path, {
    method: "PUT", headers, body: JSON.stringify({ ...draft, fields: { ...draft.fields, capi: replacement } }),
  }));
  assert.equal(ordinary.status, 200);
  assert.deepEqual((await ordinary.json()).credential, summary.credential);
  assert.equal(written.credentialV1, first.credentialV1);
  assert.equal(written.credentialAddedAt, first.credentialAddedAt);

  readRecord(written);
  expectWrite();
  const updated = await post("replace-token", team, { token: replacement });
  assert.equal(updated.status, 200);
  const updatedSummary = await updated.json();
  assert.equal(updatedSummary.credential.last4, "ABCD");
  assert.equal(written.credentialAddedAt, updatedSummary.credential.addedAt);
  assert.equal(open(written.credentialV1, recordPath), replacement);
  assert.deepEqual(written.done, draft.done);
  assert.deepEqual(written.fields, draft.fields);
  assert.ok(!JSON.stringify(updatedSummary).includes(replacement));
  readRecord(written);
  assert.deepEqual(await (await post("copy", team)).json(), { token: replacement });
  readRecord(written);
  assert.deepEqual((await (await GET(request(path, { headers }))).json()).credential, updatedSummary.credential);
  network.assertNoPendingInterceptors();
});

test("ordinary progress cannot initiate a token save", async () => {
  process.env.VERCEL_ENV = "preview";
  readRecord({ done: {}, fields: {} });
  store.intercept({
    method: "PUT", path: "/?" + new URLSearchParams({ pathname: recordPath }),
    headers: { "x-if-match": '"rev1"' },
    body: JSON.stringify({ done: { first: true }, fields: {} }),
  }).reply(200, { pathname: recordPath });
  const result = await PUT(request(path, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ done: { first: true }, fields: { capi: "partial-token" } }),
  }));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { done: { first: true }, fields: {} });
  network.assertNoPendingInterceptors();
});

test("the public can sign once and later saves cannot alter or erase that signature", async () => {
  process.env.VERCEL_ENV = "preview";
  const headers = { "content-type": "application/json" };
  function save(body) {
    return PUT(request(path, { method: "PUT", headers, body: JSON.stringify(body) }));
  }
  let written;
  function expectWrite(creating = false) {
    store.intercept({
      method: "PUT", path: "/?" + new URLSearchParams({ pathname: recordPath }),
      headers: creating ? { "x-allow-overwrite": "0" } : { "x-if-match": '"rev1"' },
    }).reply(200, ({ body }) => {
      written = JSON.parse(body);
      return { pathname: recordPath };
    });
  }
  reads.intercept({ path: "/" + recordPath + "?cache=0" }).reply(404);
  expectWrite(true);
  const response = await save({ done: { first: true }, fields: { sig_name: "First signer", sig_at: "1900-01-01" } });
  assert.equal(response.status, 200);
  const signed = await response.json();
  assert.equal(signed.fields.sig_name, "First signer");
  assert.ok(Math.abs(Date.now() - Date.parse(signed.fields.sig_at)) < 5000);
  assert.equal(signed.done.contract, true);

  for (const fields of [{ sig_name: "Other signer", sig_at: "1901-01-01" }, {}]) {
    readRecord(written);
    expectWrite();
    const result = await save({ done: { other: true }, fields });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {
      done: { other: true, contract: true }, fields: signed.fields,
    });
  }
  readRecord(written);
  const resumed = await GET(request(path));
  assert.equal(resumed.status, 200);
  assert.deepEqual((await resumed.json()).fields, signed.fields);
  network.assertNoPendingInterceptors();
});

test("a first token save creates a record without overwriting a concurrent writer", async () => {
  process.env.VERCEL_ENV = "preview";
  const client = "";
  const token = "ZZ-FIRST-TOKEN-FRST";
  function expectCreate() {
    reads.intercept({ path: "/" + recordPath + "?cache=0" }).reply(404);
    return store.intercept({
      method: "PUT", path: "/?" + new URLSearchParams({ pathname: recordPath }),
      headers: { "x-allow-overwrite": "0" },
    });
  }
  expectCreate().reply(409, { error: { code: "already_exists", message: "Conflict" } });
  assert.equal((await post("submit-token", client, { token })).status, 409);
  let written;
  expectCreate().reply(200, ({ body }) => {
    written = JSON.parse(body);
    return { pathname: recordPath };
  });
  const response = await post("submit-token", client, { token });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).credential.last4, "FRST");
  assert.equal(open(written.credentialV1, recordPath), token);
  assert.deepEqual(written.fields, {});
  network.assertNoPendingInterceptors();
});

test("migration retains exact values, authenticates the pack and never falls back to plaintext", () => {
  const state = { done: {}, fields: { capi: "  fixture  ", domain: "example.invalid" } };
  protect(state, recordPath);
  assert.deepEqual(state.fields, { domain: "example.invalid" });
  assert.equal(open(state.credentialV1, recordPath), "  fixture  ");
  assert.throws(() => open(state.credentialV1, recordPath + "-other"));
  const before = JSON.stringify(state);
  protect(state, recordPath);
  assert.equal(JSON.stringify(state), before);
  const key = process.env.PACK_ENCRYPTION_KEY;
  delete process.env.PACK_ENCRYPTION_KEY;
  try {
    assert.throws(() => protect({ fields: { capi: "test" } }, recordPath));
  } finally {
    process.env.PACK_ENCRYPTION_KEY = key;
  }
});

test("a stale update cannot fall back to a blind overwrite", async () => {
  process.env.VERCEL_ENV = "preview";
  readRecord({ done: {}, fields: {} });
  store.intercept({ method: "PUT", path: "/?" + new URLSearchParams({ pathname: recordPath }),
    headers: { "x-if-match": '"rev1"' }
  }).reply(412, { error: { code: "precondition_failed", message: "Conflict" } });
  const response = await PUT(request(path, { method: "PUT",
    headers: { cookie: await signIn(), "content-type": "application/json" },
    body: JSON.stringify({ done: {}, fields: { capi: "fixture" } })
  }));
  assert.equal(response.status, 409);
  network.assertNoPendingInterceptors();
});

test("large records are read uncompressed for a strong conditional-write revision", async () => {
  process.env.VERCEL_ENV = "preview";
  const stored = { done: {}, fields: { note: "x".repeat(2000) } };
  const revision = '"strong-revision"';
  reads.intercept({
    path: "/" + recordPath + "?cache=0", headers: { "accept-encoding": "identity" }
  }).reply(200, stored, { headers: { etag: revision } });
  const updated = { done: { first: true }, fields: stored.fields };
  store.intercept({
    method: "PUT", path: "/?" + new URLSearchParams({ pathname: recordPath }),
    headers: { "x-if-match": revision }, body: JSON.stringify(updated)
  }).reply(200, { pathname: recordPath });
  const response = await PUT(request(path, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(updated)
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), updated);
  network.assertNoPendingInterceptors();
});

test("rollout dry run is read-only and repeated runs verify the same credential", async () => {
  const { migrate } = await import("../scripts/seal-records.mjs");
  const fixture = { fields: { capi: " synthetic ", sig_name: "A" }, done: { contract: true } };
  let data = JSON.stringify(fixture);
  let writes = 0;
  const fake = {
    list: async () => ({ blobs: [{ pathname: recordPath }] }),
    get: async (_path, options) => {
      assert.equal(options.headers["accept-encoding"], "identity");
      return { stream: new Response(data).body, blob: { etag: "original" } };
    },
    put: async (path, body, options) => {
      assert.equal(path, recordPath);
      assert.equal(options.ifMatch, "original");
      writes++;
      data = body;
    },
  };
  assert.equal((await migrate(fake, "preview", false)).pending, 1);
  assert.equal(writes, 0);
  for (let i = 0; i < 2; i++) assert.equal((await migrate(fake, "preview", true)).verified, 1);
  assert.equal(writes, 1);
  const stored = JSON.parse(data);
  assert.equal(open(stored.credentialV1, recordPath), fixture.fields.capi);
  assert.equal(stored.fields.sig_name, "A");
  assert.deepEqual(stored.done, fixture.done);
});
