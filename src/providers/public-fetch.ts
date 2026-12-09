import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * Appels vers une URL saisie sur le site (Ollama ou API compatible d'un compte) : protection contre la SSRF.
 * Seules des adresses publiques sont jointes, en HTTPS, sans suivre de redirection. L'adresse est vérifiée au moment
 * même de la connexion (fonction `lookup` de la socket), ce qui bloque un DNS qui change de réponse entre deux résolutions.
 * Seule l'URL fixée par l'administrateur dans `.env` peut viser une adresse interne (fetch ordinaire).
 */

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // « ce réseau »
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT, adresses Tailscale
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // lien local, métadonnées des hébergeurs (169.254.169.254)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // réservé et diffusion
] as const)
  blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96], // NAT64 : traduite vers une IPv4 quelconque
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4 : encapsule une IPv4 quelconque
  ["fc00::", 7], // adresses uniques locales
  ["fe80::", 10], // lien local
  ["fec0::", 10],
  ["ff00::", 8], // multicast
] as const)
  blocked.addSubnet(net, prefix, "ipv6");

/** L'adresse IP est-elle publique (joignable depuis Internet, hors réseaux privés, locaux et réservés) ? */
export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, "ipv4");
  if (v !== 6) return false;
  // IPv4 mappée : vérifiée sur sa partie IPv4 ; écrite en hexadécimal, refusée par prudence.
  // (Une IPv4 n'est pas comparée aux plages IPv6 : BlockList la ferait correspondre à ::ffff:0:0/96.)
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPublicAddress(mapped[1]!);
  if (/^::ffff:/i.test(ip)) return false;
  return !blocked.check(ip, "ipv6");
}

/** Raison du refus d'une URL saisie sur le site, ou undefined si elle est acceptable (contrôle statique, sans DNS). */
export function publicUrlProblem(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "URL invalide";
  }
  if (u.protocol !== "https:") return "HTTPS obligatoire";
  if (u.username || u.password) return "pas d'identifiant dans l'URL : utilisez le champ jeton";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return isPublicAddress(host) ? undefined : "adresse privée, locale ou réservée refusée";
  if (!host.includes(".") || /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/i.test(host)) return "nom d'hôte local refusé";
  return undefined;
}

/** Résolution DNS qui refuse toute adresse non publique (appelée par la socket au moment de la connexion). */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as LookupAddress[];
    if (!list.length || list.some((a) => !isPublicAddress(a.address))) {
      const e = Object.assign(new Error("adresse non publique refusée"), { code: "EADDRNOTPUBLIC" });
      return callback(e, "", 0);
    }
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    return callback(null, list[0]!.address, list[0]!.family);
  });
};

/** Taille maximale d'une réponse lue (protection mémoire). */
const MAX_BODY = 20 * 1024 * 1024;

/**
 * `fetch` restreint aux adresses publiques en HTTPS. Une redirection n'est jamais suivie (la réponse 3xx est rendue telle quelle,
 * donc traitée comme une erreur HTTP). En cas de refus, l'erreur porte `cause.code = "EADDRNOTPUBLIC"`, comme une erreur réseau.
 */
export const publicFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const fail = (code: string) => reject(Object.assign(new TypeError("fetch failed"), { cause: { code } }));
    const problem = publicUrlProblem(url.href);
    if (problem) return fail("EADDRNOTPUBLIC");
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : undefined;
    if (init?.body !== undefined && init.body !== null && body === undefined) return fail("EBODYTYPE");
    const req = request(
      url,
      {
        method: init?.method ?? "GET",
        headers: Object.fromEntries(headers.entries()),
        lookup: publicLookup,
        signal: init?.signal ?? undefined,
        timeout: 600_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY) {
            res.destroy();
            fail("ERESPONSETOOLARGE");
          } else chunks.push(c);
        });
        res.on("end", () => {
          // Une erreur ici (statut ou en-tête refusés par Response) rejette la promesse au lieu d'arrêter le processus.
          try {
            const h = new Headers();
            for (const [k, v] of Object.entries(res.headers)) if (typeof v === "string") h.set(k, v);
            const status = res.statusCode ?? 502;
            resolve(new Response(status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks), { status, headers: h }));
          } catch (e) {
            reject(e);
          }
        });
        res.on("error", (e) => reject(e));
      },
    );
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (e: NodeJS.ErrnoException) => {
      if (init?.signal?.aborted) return reject(init.signal.reason);
      fail(typeof e.code === "string" ? e.code : "erreur réseau");
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
