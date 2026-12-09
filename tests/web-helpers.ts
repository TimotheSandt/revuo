import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, type KeyObject } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { loadEnv } from "../src/config/env.js";
import { openDb, SecretStore } from "../src/db/index.js";
import { buildServer } from "../src/server.js";
import { hotp, totpStep } from "../src/web/totp.js";

export const masterKey = randomBytes(32).toString("base64");
export const PUBLIC_URL = "https://revuo.example.com";

/** Navigateur minimal : garde les cookies entre les requêtes. */
export class Browser {
  cookies = new Map<string, string>();
  constructor(readonly app: FastifyInstance) {}

  async req(method: "GET" | "POST", url: string, opts: { form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...opts.headers };
    if (this.cookies.size) headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    let payload: string | undefined;
    if (opts.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      payload = new URLSearchParams(opts.form).toString();
    } else if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(opts.json);
    }
    const r = await this.app.inject({ method, url, headers, payload });
    this.absorb(r);
    return r;
  }

  private absorb(r: LightMyRequestResponse) {
    for (const c of r.cookies as { name: string; value: string; maxAge?: number; expires?: Date }[]) {
      // Comme un navigateur (RFC 6265) : Max-Age prime sur Expires ; la valeur seule ne fait pas expirer.
      const expired = c.maxAge !== undefined ? c.maxAge <= 0 : c.expires !== undefined && c.expires.getTime() <= Date.now();
      if (expired) this.cookies.delete(c.name);
      else this.cookies.set(c.name, c.value);
    }
  }

  get = (url: string, headers?: Record<string, string>) => this.req("GET", url, { headers });
  post = (url: string, form: Record<string, string>, headers?: Record<string, string>) => this.req("POST", url, { form, headers });
}

export const csrfOf = (html: string) => /name="_csrf" value="([^"]+)"/.exec(html)?.[1] ?? /data-csrf="([^"]+)"/.exec(html)?.[1] ?? "";

export function makeApp(
  over: Record<string, string> = {},
  clock = { t: Date.parse("2026-12-02T10:00:00Z") },
  extra: { listRepos?: () => Promise<{ fullName: string; private: boolean }[]>; rerunReview?: (repo: string, pr: number, by: string) => "queued" | "disabled" | "no-installation" } = {},
) {
  const db = openDb(":memory:");
  const secrets = new SecretStore(db, masterKey);
  secrets.set("github_client_id", "Iv1.client");
  secrets.set("github_client_secret", "client-secret");
  let ghUser = { login: "Timothe", id: 42 };
  const fetchMock = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u === "https://github.com/login/oauth/access_token") {
      const body = JSON.parse(String(init?.body)) as { code: string; client_secret: string };
      if (body.code === "network-down") throw new TypeError("fetch failed");
      if (body.code !== "good-code" || body.client_secret !== "client-secret") return new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 });
      return new Response(JSON.stringify({ access_token: "gho_user" }), { status: 200 });
    }
    if (u === "https://api.github.com/user") return new Response(JSON.stringify(ghUser), { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const env = loadEnv({ PUBLIC_URL, MASTER_KEY: masterKey, WEB_ALLOWED_LOGINS: "timothe", ...over });
  const app = buildServer({ env, secrets, db, onWebhook: () => {}, fetch: fetchMock as typeof fetch, now: () => clock.t, ...extra });
  return { app, db, secrets, clock, env, setUser: (u: { login: string; id: number }) => (ghUser = u) };
}

/** Connexion GitHub (premier facteur) ; retourne la réponse du callback. */
export async function oauthLogin(b: Browser, code = "good-code") {
  const start = await b.get("/auth/github");
  const state = new URL(String(start.headers.location)).searchParams.get("state")!;
  return b.get(`/auth/github/callback?code=${code}&state=${state}`);
}

export const totpNow = (secret: string, t: number) => hotp(secret, totpStep(t));

/** Code à 6 chiffres bien formé mais refusé à coup sûr : absent de la fenêtre de tolérance (±1 pas). */
export function wrongCode(secret: string, t: number): string {
  const s = totpStep(t);
  const valid = new Set([hotp(secret, s - 1), hotp(secret, s), hotp(secret, s + 1)]);
  for (let i = 0; ; i++) {
    const c = String(i).padStart(6, "0");
    if (!valid.has(c)) return c;
  }
}

export const secretOf = (html: string) => /Saisie manuelle : <code>([A-Z2-7 ]+)<\/code>/.exec(html)![1]!.replace(/ /g, "");

/** Première connexion complète : OAuth + inscription TOTP. Retourne le secret et les codes de secours. */
export async function enroll(b: Browser, clock: { t: number }, opts: { login?: boolean } = {}) {
  if (opts.login !== false) await oauthLogin(b);
  const page = await b.get("/login/2fa/setup");
  const secret = secretOf(page.body);
  const r = await b.post("/login/2fa/setup", { _csrf: csrfOf(page.body), code: totpNow(secret, clock.t) });
  const codes = [...new Set([...r.body.matchAll(/\b([a-z2-7]{4}(?:-[a-z2-7]{4}){3})\b/g)].map((m) => m[1]!))];
  return { secret, codes, response: r };
}

// ---------- Authentificateur WebAuthn logiciel (pour tester les passkeys de bout en bout) ----------

function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}

export function cbor(v: unknown): Buffer {
  if (typeof v === "number") return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([cborHead(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("type CBOR non géré");
}

const b64u = (b: Buffer) => b.toString("base64url");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

export class SoftAuthenticator {
  readonly credId = randomBytes(16);
  private readonly key: KeyObject;
  private readonly pub: KeyObject;
  counter = 0;
  constructor(readonly rpID: string, readonly origin: string) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = privateKey;
    this.pub = publicKey;
  }

  register(challenge: string) {
    const jwk = this.pub.export({ format: "jwk" }) as { x: string; y: string };
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credId.length);
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), len, this.credId, cose]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin: this.origin }));
    const att = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return {
      id: b64u(this.credId), rawId: b64u(this.credId), type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ["internal"] },
    };
  }

  assert(challenge: string, origin = this.origin) {
    this.counter += 1;
    const c = Buffer.alloc(4);
    c.writeUInt32BE(this.counter);
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([0x05]), c]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin }));
    const signature = cryptoSign("sha256", Buffer.concat([authData, sha256(clientData)]), this.key);
    return {
      id: b64u(this.credId), rawId: b64u(this.credId), type: "public-key", clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature) },
    };
  }
}
