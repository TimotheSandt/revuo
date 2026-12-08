import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

const base = { PUBLIC_URL: "https://revue.example.com", MASTER_KEY: randomBytes(32).toString("base64") };

describe("loadEnv", () => {
  it("applique les défauts et normalise les auteurs", () => {
    const env = loadEnv({ ...base, ALLOWED_AUTHORS: " Alice, bob ,," });
    expect(env.PORT).toBe(3000);
    expect(env.ALLOWED_AUTHORS).toEqual(["alice", "bob"]);
  });
  it("refuse une clé maître de mauvaise taille", () => {
    expect(() => loadEnv({ ...base, MASTER_KEY: "abc" })).toThrow(/MASTER_KEY/);
  });
  it("refuse une URL publique absente", () => {
    expect(() => loadEnv({ MASTER_KEY: base.MASTER_KEY })).toThrow(/PUBLIC_URL/);
  });
  it("refuse un identifiant de fournisseur inconnu dans PROVIDER_ORDER", () => {
    expect(() => loadEnv({ ...base, PROVIDER_ORDER: "claude-api,mistrall" })).toThrow(/PROVIDER_ORDER.*identifiant inconnu/);
    expect(loadEnv({ ...base, PROVIDER_ORDER: " gemini , ollama " }).PROVIDER_ORDER).toEqual(["gemini", "ollama"]);
  });
  it("refuse une URL de fournisseur local invalide", () => {
    expect(() => loadEnv({ ...base, OLLAMA_BASE_URL: "pas une url" })).toThrow(/OLLAMA_BASE_URL/);
    expect(() => loadEnv({ ...base, OLLAMA_BASE_URL: "ftp://h/v1" })).toThrow(/OLLAMA_BASE_URL.*http ou https/);
    expect(() => loadEnv({ ...base, OPENAI_COMPAT_BASE_URL: "http://u:motdepasse@vllm/v1" })).toThrow(/OPENAI_COMPAT_BASE_URL.*pas d'identifiant/);
  });
  it("lit les en-têtes supplémentaires en JSON et refuse les valeurs dangereuses", () => {
    const h = '{"CF-Access-Client-Id":"id.access","CF-Access-Client-Secret":"s"}';
    expect(loadEnv({ ...base, OLLAMA_EXTRA_HEADERS: h }).OLLAMA_EXTRA_HEADERS).toEqual({ "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "s" });
    expect(loadEnv({ ...base, OLLAMA_EXTRA_HEADERS: " " }).OLLAMA_EXTRA_HEADERS).toBeUndefined();
    expect(() => loadEnv({ ...base, OLLAMA_EXTRA_HEADERS: "CF-Access-Client-Id: x" })).toThrow(/OLLAMA_EXTRA_HEADERS.*JSON attendu/);
    expect(() => loadEnv({ ...base, OPENAI_COMPAT_EXTRA_HEADERS: '{"X-A":"1\\r\\nX-B: 2"}' })).toThrow(/OPENAI_COMPAT_EXTRA_HEADERS/);
    expect(() => loadEnv({ ...base, OPENAI_COMPAT_EXTRA_HEADERS: '{"bad name":"v"}' })).toThrow(/OPENAI_COMPAT_EXTRA_HEADERS/);
    expect(() => loadEnv({ ...base, OPENAI_COMPAT_EXTRA_HEADERS: '["a"]' })).toThrow(/OPENAI_COMPAT_EXTRA_HEADERS/);
    expect(() => loadEnv({ ...base, OLLAMA_EXTRA_HEADERS: '{"X-Test":"secret-\\u0000"}' })).toThrow(/OLLAMA_EXTRA_HEADERS.*refusée par fetch/);
    expect(() => loadEnv({ ...base, OLLAMA_EXTRA_HEADERS: '{"X-Test":"secret-\\u0000"}' })).not.toThrow(/secret-/);
  });
});
