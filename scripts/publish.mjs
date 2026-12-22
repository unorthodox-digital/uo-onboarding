import { cpSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isPageSlug } from "../lib/page-names.js";

// Keep the exported artifacts byte-identical in git. Only the served copies
// use the shared persistence adapter.
const dir = "published";
cpSync("deploy/uo-onboarding", dir, { recursive: true });
cpSync("scripts/pack.js", dir + "/pack.js");
for (const entry of readdirSync(dir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  if (!isPageSlug(entry.name)) throw new Error("Unsupported onboarding page name: " + entry.name);
  const path = dir + "/" + entry.name + "/index.html";
  const html = readFileSync(path, "utf8");
  const match = html.match(/<script type="__bundler\/template">([\s\S]*?)<\/script>/);
  if (!match) throw new Error("Unknown export format: " + path);
  const source = JSON.parse(match[1]);
  const credentialControl = /<(?:input|textarea)\b[^>]*fields\.capi\b/gi;
  const credentialCount = [...source.matchAll(credentialControl)].length;
  const credentialLabel = /<span\b[^>]*>Paste your CAPI token<\/span>/i.test(source);
  if (!source.includes("/api/state/")) {
    if (credentialLabel || /fields\.capi|api\/state/.test(source)) throw new Error("Check local form: " + path);
    continue;
  }
  if (credentialLabel && credentialCount === 0) throw new Error("Unknown credential field: " + path);
  const credentialField = /<label\b[^>]*>\s*<span\b[^>]*>Paste your CAPI token<\/span>\s*<textarea\b[^>]*fields\.capi[^>]*>\s*<\/textarea>\s*<span\b[^>]*>A correctly copied token[^<]*<\/span>\s*<\/label>/g;
  const template = source
    .replace("<head>", '<head><script src="/pack.js"></script>')
    .replaceAll(/fetch\(this\.([dl]?StateUrl|stateUrl)\(\),/g, "window.packFetch(this.$1(),")
    .replaceAll(/localStorage\.getItem\(this\.storeKey\(\)\)/g, "localStorage.removeItem(this.storeKey())")
    .replaceAll(/localStorage\.setItem\(this\.storeKey\(\), JSON\.stringify\(\{ (?:done: done, )?fields: fields \}\)\)/g, "localStorage.removeItem(this.storeKey())")
    .replaceAll(/localStorage\.getItem\(this\.dStoreKey\(\)\)/g, "localStorage.removeItem(this.dStoreKey())")
    .replaceAll(/localStorage\.setItem\(this\.dStoreKey\(\), JSON\.stringify\(\{ done: done, fields: fields \}\)\)/g, "localStorage.removeItem(this.dStoreKey())")
    .replaceAll(credentialField, '<div data-pack-credential="true"></div>');
  if (!template.includes("/pack.js") || !template.includes("window.packFetch") ||
      /\bfetch\(|localStorage\.(get|set)Item\(this\.storeKey/.test(template) ||
      credentialControl.test(template) ||
      [...template.matchAll(/data-pack-credential="true"/g)].length !== credentialCount) {
    throw new Error("Check progress adapter: " + path);
  }
  const encoded = JSON.stringify(template).replaceAll("</", "<\\/");
  writeFileSync(path, html.replace(match[1], () => "\n" + encoded + "\n"));
}
