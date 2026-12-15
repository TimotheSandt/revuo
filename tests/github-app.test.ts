import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createAppJwt, GitHubClient, GitHubError } from "../src/github/app.js";
import { parseDiff } from "../src/review/diff.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("createAppJwt", () => {
  it("produit un JWT RS256 vérifiable avec iss et exp", () => {
    const jwt = createAppJwt("123", privateKey, 1_700_000_000_000);
    const [h, p, s] = jwt.split(".") as [string, string, string];
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s, "base64url"))).toBe(true);
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(payload).toMatchObject({ iss: "123", iat: 1_699_999_940, exp: 1_700_000_540 });
  });
});

describe("GitHubClient", () => {
  it("met en cache le jeton d'installation jusqu'à son expiration", async () => {
    let t = 1_700_000_000_000;
    const f = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/access_tokens"))
        return json({ token: "ghs_x", expires_at: new Date(t + 3_600_000).toISOString() }, 201);
      return json({ ok: true });
    });
    const c = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch, now: () => t });
    await c.request(5, "GET", "/a");
    await c.request(5, "GET", "/b");
    expect(f.mock.calls.filter(([u]) => String(u).endsWith("/access_tokens"))).toHaveLength(1);
    t += 3_560_000; // à moins d'une minute de l'expiration : renouvelé
    await c.request(5, "GET", "/c");
    expect(f.mock.calls.filter(([u]) => String(u).endsWith("/access_tokens"))).toHaveLength(2);
  });

  it("envoie le jeton d'installation et lève GitHubError sur erreur", async () => {
    const f = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/access_tokens")) return json({ token: "ghs_x", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer ghs_x");
      return json({ message: "nope" }, 422);
    });
    const c = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch });
    await expect(c.request(1, "POST", "/x", { body: {} })).rejects.toBeInstanceOf(GitHubError);
  });

  it("abandonne un appel sans réponse après le délai", async () => {
    const f = vi.fn(
      (_u: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
    );
    const c = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch, timeoutMs: 50 });
    const t0 = Date.now();
    await expect(c.appRequest("/app")).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(f.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("le message d'erreur reprend celui de GitHub", async () => {
    const f = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      return json({ message: "Resource not accessible by integration" }, 403);
    });
    const c = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch });
    await expect(c.request(1, "GET", "/x")).rejects.toThrow("GET /x : 403 (GitHub : Resource not accessible by integration)");
  });

  it("getDiff reconstruit le diff d'une PR trop grosse (406) depuis la liste paginée des fichiers", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.ts`, status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }));
    const f = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      if (u.endsWith("/pulls/185")) {
        expect((init?.headers as Record<string, string>).accept).toBe("application/vnd.github.diff");
        return json({ message: "Sorry, the diff exceeded the maximum number of files (300).", errors: [{ code: "too_large" }] }, 406);
      }
      if (u.includes("/pulls/185/files?per_page=100&page=1")) return json(page1);
      if (u.includes("/pulls/185/files?per_page=100&page=2")) return json([{ filename: "last.ts", status: "added", patch: "@@ -0,0 +1 @@\n+z" }]);
      throw new Error(`inattendu : ${u}`);
    });
    const api = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch }).forInstallation(1);
    const files = parseDiff(await api.getDiff("o/r", 185));
    expect(files).toHaveLength(101);
    expect(files[100]).toMatchObject({ path: "last.ts", status: "added" });
  });

  it("getDiff ne masque pas les autres erreurs", async () => {
    const f = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      return json({ message: "Not Found" }, 404);
    });
    const api = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch }).forInstallation(1);
    await expect(api.getDiff("o/r", 1)).rejects.toMatchObject({ status: 404 });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("getFile renvoie undefined sur 404", async () => {
    const f = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      return json({ message: "Not Found" }, 404);
    });
    const api = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch }).forInstallation(1);
    expect(await api.getFile("o/r", "a b/c.md", "main")).toBeUndefined();
    expect(String(f.mock.calls[1]![0])).toContain("/contents/a%20b/c.md?ref=main");
  });

  it("liste les dépôts de toutes les installations, page par page", async () => {
    const f = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
      const page = Number(new URL(u).searchParams.get("page"));
      // 101 installations : la 101e n'arrive qu'en page 2.
      if (u.includes("/app/installations?")) return json(page === 1 ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) : [{ id: 101 }]);
      // Une installation de 1 001 dépôts : 11 pages, la dernière incomplète.
      if (page <= 10) return json({ repositories: Array.from({ length: 100 }, (_, i) => ({ full_name: `o/r${page}-${i}`, private: i === 0 })) });
      return json({ repositories: [{ full_name: "o/last", private: false }] });
    });
    const client = new GitHubClient({ appId: "1", privateKey, fetch: f as unknown as typeof fetch });
    const repos = await client.listInstallationRepos();
    expect(new Set(repos.map((r) => r.installationId)).size).toBe(101);
    expect(repos).toHaveLength(101 * 1001);
    expect(repos[0]).toEqual({ fullName: "o/r1-0", installationId: 1, private: true });
    expect(repos.at(-1)).toEqual({ fullName: "o/last", installationId: 101, private: false });
  });

  it("ignore une installation suspendue ou supprimée, mais pas une panne ni un quota", async () => {
    const make = (status: number, body = "This installation has been suspended") =>
      vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes("/app/installations?")) return json([{ id: 1 }, { id: 2 }]);
        if (u.includes("/installations/1/access_tokens")) return new Response(JSON.stringify({ message: body }), { status });
        if (u.endsWith("/access_tokens")) return json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
        return json({ repositories: [{ full_name: "o/ok", private: false }] });
      });
    for (const status of [403, 404]) {
      const ok = new GitHubClient({ appId: "1", privateKey, fetch: make(status) as unknown as typeof fetch });
      expect(await ok.listInstallationRepos()).toEqual([{ fullName: "o/ok", installationId: 2, private: false }]);
    }
    const quota = new GitHubClient({ appId: "1", privateKey, fetch: make(403, "API rate limit exceeded") as unknown as typeof fetch });
    await expect(quota.listInstallationRepos()).rejects.toBeInstanceOf(GitHubError);
    const ko = new GitHubClient({ appId: "1", privateKey, fetch: make(502) as unknown as typeof fetch });
    await expect(ko.listInstallationRepos()).rejects.toBeInstanceOf(GitHubError);
  });
});
