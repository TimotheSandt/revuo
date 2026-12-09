import { describe, expect, it } from "vitest";
import { makeApp } from "./web-helpers.js";

describe("style du site (direction « Éditorial doux »)", () => {
  it("sert les polices depuis le serveur, sans service tiers", async () => {
    const { app } = makeApp();
    for (const name of ["newsreader.woff2", "jakarta.woff2"]) {
      const r = await app.inject({ method: "GET", url: `/static/fonts/${name}` });
      expect(r.statusCode).toBe(200);
      expect(r.headers["content-type"]).toBe("font/woff2");
      expect(r.rawPayload.subarray(0, 4).toString("latin1")).toBe("wOF2");
    }
    expect((await app.inject({ method: "GET", url: "/static/fonts/autre.woff2" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/static/fonts/..%2Fpackage.json" })).statusCode).toBe(404);
  });

  it("la feuille de style déclare les polices locales et aucune adresse externe", async () => {
    const { app } = makeApp();
    const css = (await app.inject({ method: "GET", url: "/static/app.css" })).body;
    expect(css).toContain("url(/static/fonts/newsreader.woff2)");
    expect(css).toContain("url(/static/fonts/jakarta.woff2)");
    expect(css).not.toMatch(/https?:\/\//);
  });

  it("les pages lient la feuille de style par une adresse versionnée, mise en cache seulement sous ce nom", async () => {
    const { app } = makeApp();
    const page = (await app.inject({ method: "GET", url: "/login" })).body;
    const href = /href="(\/static\/app\.css\?v=[0-9a-f]{12})"/.exec(page)?.[1];
    expect(href).toBeDefined();
    expect((await app.inject({ method: "GET", url: href! })).headers["cache-control"]).toContain("immutable");
    expect((await app.inject({ method: "GET", url: "/static/app.css" })).headers["cache-control"]).toBe("no-cache");
  });
});
