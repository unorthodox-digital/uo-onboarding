import assert from "node:assert/strict";
import { after, test } from "node:test";
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { GET, PUT } from "../api/state/[slug].ts";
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

test("progress round-trips privately and stays isolated between environments", async () => {
  process.env.VERCEL_ENV = "preview";
  const stored = { done: { first: true }, fields: { adbudget: "100", adgeo: "Test Region" } };
  const draft = { ...stored, done: { first: true, second: false }, fields: { ...stored.fields, unused: 0 } };
  const preview = "state/preview/" + slug + ".json";
  store.intercept({
    method: "PUT",
    path: "/?" + new URLSearchParams({ pathname: preview }),
    headers: { "x-vercel-blob-access": "private", "x-allow-overwrite": "1", "x-add-random-suffix": "0" },
    body: JSON.stringify(stored),
  }).reply(200, { pathname: preview });
  const save = await PUT(request(path, { method: "PUT", body: JSON.stringify(draft) }));
  assert.deepEqual(await save.json(), stored);
  reads.intercept({ path: "/" + preview + "?cache=0" }).reply(200, stored);
  const progress = await GET(request(path));
  assert.equal(progress.headers.get("cache-control"), "no-store");
  assert.deepEqual(await progress.json(), stored);

  process.env.VERCEL_ENV = "production";
  reads.intercept({ path: "/state/production/" + slug + ".json?cache=0" }).reply(404);
  assert.deepEqual(await (await GET(request(path))).json(), { done: {}, fields: {} });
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
