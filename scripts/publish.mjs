import { cpSync, readFileSync, readdirSync, writeFileSync } from "node:fs";

// Keep the exported artifacts byte-identical in git. Only the served copies
// use the shared persistence adapter.
const dir = "published";
cpSync("deploy/uo-onboarding", dir, { recursive: true });
cpSync("scripts/pack.js", dir + "/pack.js");
for (const entry of readdirSync(dir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const path = dir + "/" + entry.name + "/index.html";
  const html = readFileSync(path, "utf8");
  const match = html.match(/<script type="__bundler\/template">([\s\S]*?)<\/script>/);
  if (!match) throw new Error("Unknown export format: " + path);
  const source = JSON.parse(match[1]);
  if (!source.includes("/api/state/")) {
    if (/fields\.capi|api\/state/.test(source)) throw new Error("Check local form: " + path);
    continue;
  }
  const credentialField = /<label\b[^>]*>\s*<span\b[^>]*>Paste your CAPI token<\/span>\s*<textarea\b[^>]*fields\.capi[^>]*>\s*<\/textarea>\s*<span\b[^>]*>A correctly copied token[^<]*<\/span>\s*<\/label>/g;
  const credentialCount = [...source.matchAll(/<textarea\b[^>]*fields\.capi/g)].length;
  const template = source
    .replace("<head>", '<head><script src="/pack.js"></script>')
    .replaceAll(/fetch\(this\.([dl]?StateUrl|stateUrl)\(\),/g, "window.packFetch(this.$1(),")
    .replaceAll(/localStorage\.getItem\(this\.storeKey\(\)\)/g, "localStorage.removeItem(this.storeKey())")
    .replaceAll(/localStorage\.setItem\(this\.storeKey\(\), JSON\.stringify\(\{ (?:done: done, )?fields: fields \}\)\)/g, "localStorage.removeItem(this.storeKey())")
    .replaceAll(/localStorage\.getItem\(this\.dStoreKey\(\)\)/g, "localStorage.removeItem(this.dStoreKey())")
    .replaceAll(/localStorage\.setItem\(this\.dStoreKey\(\), JSON\.stringify\(\{ done: done, fields: fields \}\)\)/g, "localStorage.removeItem(this.dStoreKey())")
    .replaceAll("sign: () => {", "sign: () => { if (!window.packReady()) return;")
    .replaceAll(credentialField, '<div data-pack-credential="true"></div>');
  if (!template.includes("/pack.js") || !template.includes("window.packFetch") ||
      /\bfetch\(|localStorage\.(get|set)Item\(this\.storeKey/.test(template) ||
      /<textarea\b[^>]*fields\.capi/.test(template) ||
      [...template.matchAll(/data-pack-credential="true"/g)].length !== credentialCount) {
    throw new Error("Check progress adapter: " + path);
  }
  const encoded = JSON.stringify(template).replaceAll("</", "<\\/");
  writeFileSync(path, html.replace(match[1], () => "\n" + encoded + "\n"));
}
