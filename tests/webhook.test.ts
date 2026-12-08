import { createHmac, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadEnv } from "../src/config/env.js";
import { openDb, SecretStore } from "../src/db/index.js";
import { buildServer, type WebhookEvent } from "../src/server.js";

const masterKey = randomBytes(32).toString("base64");
const secret = "whsec_test";
const sign = (body: string, s = secret) => "sha256=" + createHmac("sha256", s).update(body).digest("hex");

function setup(withSecret = true) {
  const db = openDb(":memory:");
  const secrets = new SecretStore(db, masterKey);
  if (withSecret) secrets.set("github_webhook_secret", secret);
  const onWebhook = vi.fn<(e: WebhookEvent) => void>();
  const app = buildServer({ env: loadEnv({ PUBLIC_URL: "https://x.example", MASTER_KEY: masterKey }), secrets, onWebhook });
  return { app, onWebhook, db };
}

describe("POST /webhooks/github", () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => { ctx = setup(); });

  it("healthz répond ok", async () => {
    const r = await ctx.app.inject({ method: "GET", url: "/healthz" });
    expect(r.statusCode).toBe(200);
  });

  it("accepte une signature valide et transmet l'événement", async () => {
    const body = JSON.stringify({ action: "opened" });
    const r = await ctx.app.inject({
      method: "POST", url: "/webhooks/github", payload: body,
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body), "x-github-event": "pull_request", "x-github-delivery": "d1" },
    });
    expect(r.statusCode).toBe(202);
    expect(ctx.onWebhook).toHaveBeenCalledWith({ event: "pull_request", deliveryId: "d1", payload: { action: "opened" } });
  });

  it("rejette une mauvaise signature sans traiter", async () => {
    const body = JSON.stringify({ a: 1 });
    const r = await ctx.app.inject({
      method: "POST", url: "/webhooks/github", payload: body,
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(body, "autre") },
    });
    expect(r.statusCode).toBe(401);
    expect(ctx.onWebhook).not.toHaveBeenCalled();
  });

  it("rejette l'absence de signature", async () => {
    const r = await ctx.app.inject({ method: "POST", url: "/webhooks/github", payload: "{}", headers: { "content-type": "application/json" } });
    expect(r.statusCode).toBe(401);
  });

  it("renvoie 503 tant que l'app GitHub n'est pas configurée", async () => {
    const c = setup(false);
    const r = await c.app.inject({ method: "POST", url: "/webhooks/github", payload: "{}", headers: { "content-type": "application/json" } });
    expect(r.statusCode).toBe(503);
  });
});

describe("SecretStore", () => {
  it("stocke chiffré en base et relit en clair", () => {
    const c = setup(false);
    const store = new SecretStore(c.db, masterKey);
    store.set("k", "valeur-secrète");
    const raw = c.db.prepare("SELECT value_encrypted FROM secrets WHERE name='k'").get() as { value_encrypted: string };
    expect(raw.value_encrypted).not.toContain("valeur-secrète");
    expect(store.get("k")).toBe("valeur-secrète");
    expect(store.get("absent")).toBeUndefined();
  });

  it("setMany écrit tout ou rien", () => {
    const c = setup(false);
    const store = new SecretStore(c.db, masterKey);
    store.setMany({ a: "1", b: "2" });
    expect([store.get("a"), store.get("b")]).toEqual(["1", "2"]);
    // Une valeur qui fait échouer le chiffrement au milieu annule toute l'écriture.
    expect(() => store.setMany({ c: "3", d: undefined as unknown as string })).toThrow();
    expect(store.get("c")).toBeUndefined();
  });
});
