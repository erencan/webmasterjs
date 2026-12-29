// The signing key and hosting credentials. They live in the person's own
// config folder: never in the project, never on the CDN, never sent to an AI.
import { createHash, webcrypto } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ALGORITHM, CURVE, FORMAT, verifyText } from "./manifest.ts";
import { assertId, toJson, UserError } from "./project.ts";
import type { Contact } from "./upload.ts";

export interface SiteKey {
  siteId: string;
  publicKey: string;
  privateKey: string;
}
export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

function configDir(): string {
  const { WEBMASTERJS_HOME, XDG_CONFIG_HOME, APPDATA } = process.env;
  if (WEBMASTERJS_HOME) return WEBMASTERJS_HOME;
  if (process.platform === "win32" && APPDATA) return join(APPDATA, "webmasterjs");
  return join(XDG_CONFIG_HOME ?? join(homedir(), ".config"), "webmasterjs");
}

const keyFile = (siteId: string) => join(configDir(), "keys", `${assertId(siteId, "Site id")}.json`);
const credentialsFile = (siteId: string) =>
  join(configDir(), "credentials", `${assertId(siteId, "Site id")}.json`);

async function writeSecret(file: string, value: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, toJson(value), { mode: 0o600 });
  await rename(temporary, file);
}

export async function generateKey(siteId: string): Promise<SiteKey> {
  const { subtle } = webcrypto;
  const pair = await subtle.generateKey(CURVE, true, ["sign", "verify"]);
  return {
    siteId,
    publicKey: Buffer.from(await subtle.exportKey("raw", pair.publicKey)).toString("base64"),
    privateKey: Buffer.from(await subtle.exportKey("pkcs8", pair.privateKey)).toString("base64"),
  };
}

export const saveKey = (key: SiteKey) => writeSecret(keyFile(key.siteId), key);

async function readKeyFile(file: string): Promise<SiteKey> {
  try {
    const key = JSON.parse(await readFile(file, "utf8"));
    if (key.siteId && key.publicKey && key.privateKey) return key;
  } catch {}
  throw new UserError(`${file} is not a Webmaster.js key`);
}

export async function loadKey(siteId: string, publicKey: string): Promise<SiteKey> {
  const file = keyFile(siteId);
  if (!existsSync(file)) {
    throw new UserError(
      `The signing key for this site is not on this computer (${file}). Restore your backup with "webmasterjs key restore <file>", or make a new key with "webmasterjs key new".`,
    );
  }
  const key = await readKeyFile(file);
  if (key.publicKey !== publicKey) {
    throw new UserError(`The key in ${file} does not match "publicKey" in webmaster.json`);
  }
  return key;
}

export async function backupKey(key: SiteKey, destination: string): Promise<string> {
  const file = resolve(destination);
  await writeFile(file, toJson(key), { mode: 0o600, flag: "wx" }).catch((error) => {
    throw new UserError(`Could not write ${file}: ${error.message}`);
  });
  return file;
}

export async function restoreKey(source: string, siteId: string, publicKey: string): Promise<void> {
  const key = await readKeyFile(resolve(source));
  if (key.siteId !== siteId || key.publicKey !== publicKey) {
    throw new UserError("This key belongs to another site, or was replaced by a newer key");
  }
  // Proves the private half is intact before the backup is relied on.
  if (!(await verifyText("probe", await signText("probe", key), publicKey))) throw new UserError("This backup is damaged");
  await saveKey(key);
}

export async function signText(text: string, key: Pick<SiteKey, "privateKey">): Promise<string> {
  const signer = await webcrypto.subtle.importKey(
    "pkcs8", Buffer.from(key.privateKey, "base64"), CURVE, false, ["sign"],
  );
  const signature = await webcrypto.subtle.sign(ALGORITHM, signer, Buffer.from(text));
  return Buffer.from(signature).toString("base64");
}

/** Wraps text in the signed envelope the loader accepts. */
export const seal = async (payload: string, key: Pick<SiteKey, "privateKey">): Promise<Buffer> =>
  toJson({ format: FORMAT, payload, signature: await signText(payload, key) });

/** An address given at setup waits here until the site is registered. */
const contactFile = (siteId: string) => join(configDir(), "contacts", `${assertId(siteId, "Site id")}.json`);

export const savePendingContact = (siteId: string, contact: Contact) => writeSecret(contactFile(siteId), contact);

export const clearPendingContact = (siteId: string) => rm(contactFile(siteId), { force: true });

export async function sendPendingContact(siteId: string, send: (contact: Contact) => Promise<void>) {
  const file = contactFile(siteId);
  if (!existsSync(file)) return;
  await send(JSON.parse(await readFile(file, "utf8")));
  await rm(file, { force: true });
}

export const fingerprint = (publicKey: string) =>
  createHash("sha256").update(publicKey).digest("hex").slice(0, 16);

export const saveCredentials = (siteId: string, credentials: Credentials) =>
  writeSecret(credentialsFile(siteId), credentials);

export async function loadCredentials(siteId: string): Promise<Credentials> {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = process.env;
  if (AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: AWS_ACCESS_KEY_ID, secretAccessKey: AWS_SECRET_ACCESS_KEY };
  }
  try {
    return JSON.parse(await readFile(credentialsFile(siteId), "utf8"));
  } catch {
    throw new UserError(
      'No hosting credentials for this site. Run "webmasterjs credentials", or set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.',
    );
  }
}
