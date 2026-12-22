import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export function key() {
  const value = process.env.PACK_ENCRYPTION_KEY;
  if (!value || !/^[a-fA-F0-9]{64}$/.test(value)) throw new Error("Missing pack key");
  return Buffer.from(value, "hex");
}

/** @param {string} value @param {string} path */
export function seal(value, path) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  cipher.setAAD(Buffer.from(path));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(part => part.toString("base64url")).join(".");
}

/** @param {string} value @param {string} path */
export function open(value, path) {
  const parts = value.split(".").map(part => Buffer.from(part, "base64url"));
  if (parts.length !== 3 || parts[0].length !== 12 || parts[1].length !== 16) {
    throw new Error("Invalid record");
  }
  const cipher = createDecipheriv("aes-256-gcm", key(), parts[0], { authTagLength: 16 });
  cipher.setAAD(Buffer.from(path));
  cipher.setAuthTag(parts[1]);
  return Buffer.concat([cipher.update(parts[2]), cipher.final()]).toString("utf8");
}

// Only trusted storage records reach this function. Never accept an envelope from a form.
/** @param {{fields: Record<string, string>, credentialV1?: string}} record @param {string} path */
export function protect(record, path) {
  if (record.fields.capi) {
    if (record.credentialV1 || typeof record.fields.capi !== "string") throw new Error("Ambiguous record");
    record.credentialV1 = seal(record.fields.capi, path);
    if (open(record.credentialV1, path) !== record.fields.capi) throw new Error("Verification failed");
  }
  delete record.fields.capi;
}
