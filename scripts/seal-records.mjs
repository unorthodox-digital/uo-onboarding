import { get, list, put } from "@vercel/blob";
import { key, open, protect } from "../lib/credentials.js";

// Offline rollout tool. Dry run unless both the environment and write flag are explicit.
export async function migrate(store, environment, apply) {
  key();
  if (!["production", "preview"].includes(environment)) throw new Error("Select a store");
  const prefix = "state/" + environment + "/";
  const counts = { scanned: 0, pending: 0, verified: 0 };
  let cursor;
  do {
    const page = await store.list({ prefix, cursor });
    for (const item of page.blobs) {
      const path = item.pathname;
      if (!path.startsWith(prefix) || !path.endsWith(".json")) throw new Error("Unexpected record");
      const read = async () => {
        const result = await store.get(path, {
          access: "private", useCache: false, headers: { "accept-encoding": "identity" },
        });
        if (!result?.stream || !result.blob.etag) throw new Error("Unreadable record");
        return { data: await new Response(result.stream).json(), etag: result.blob.etag };
      };
      const { data, etag } = await read();
      counts.scanned++;
      if (data.credentialV1) {
        open(data.credentialV1, path);
        if (data.fields.capi) throw new Error("Ambiguous record");
        counts.verified++;
      } else if (data.fields.capi) {
        const original = data.fields.capi;
        if (!apply) {
          counts.pending++;
          continue;
        }
        protect(data, path);
        await store.put(path, JSON.stringify(data), {
          access: "private", ifMatch: etag, addRandomSuffix: false,
          contentType: "application/json", cacheControlMaxAge: 60,
        });
        const check = await read();
        if (check.data.fields.capi || open(check.data.credentialV1, path) !== original) {
          throw new Error("Verification failed");
        }
        counts.verified++;
      }
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return counts;
}

if (import.meta.main) {
  try {
    console.log(await migrate({ get, list, put }, process.argv[2], process.argv[3] === "--apply"));
  } catch {
    console.error("Migration stopped. Verify store, key and revision before retrying.");
    process.exitCode = 1;
  }
}
