export interface DiffLine {
  kind: "add" | "ctx" | "del";
  /** Numéro de ligne côté nouveau fichier (add et ctx). */
  newLine?: number;
  text: string;
}

export interface DiffFile {
  path: string;
  status: "added" | "deleted" | "modified" | "renamed";
  binary: boolean;
  lines: DiffLine[];
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * Chemin tel que Git l'écrit : entre guillemets avec échappements C et octets en octal
 * quand il contient des caractères spéciaux ou non ASCII (`core.quotePath`), sinon brut.
 */
export function unquoteGitPath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const bytes: number[] = [];
  const chars = Array.from(raw.slice(1, -1)); // par point de code : un caractère hors BMP n'est pas coupé
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = chars[i + 1] ?? "";
    const oct = /^[0-7]{3}/.exec(chars.slice(i + 1, i + 4).join(""));
    if (oct) {
      bytes.push(parseInt(oct[0], 8));
      i += 3;
    } else {
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
const HEADER = new RegExp(String.raw`^diff --git (${QUOTED}|a/.+?) (${QUOTED}|b/.+)$`);

/** Retire le préfixe a/ ou b/ d'un chemin d'en-tête, après décodage éventuel. */
function stripPrefix(raw: string, prefix: "a/" | "b/"): string {
  const p = unquoteGitPath(raw);
  return p.startsWith(prefix) ? p.slice(2) : p;
}

/** Analyse un diff unifié (format `git diff` / API GitHub). */
export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  let newLine = 0;
  let inHunk = false;
  let oldPath = "";

  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = HEADER.exec(line);
      oldPath = m ? stripPrefix(m[1]!, "a/") : "";
      cur = { path: m ? stripPrefix(m[2]!, "b/") : "", status: "modified", binary: false, lines: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith("new file mode")) cur.status = "added";
      else if (line.startsWith("deleted file mode")) cur.status = "deleted";
      else if (line.startsWith("rename from ")) {
        cur.status = "renamed";
        oldPath = unquoteGitPath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) cur.path = unquoteGitPath(line.slice("rename to ".length));
      else if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) cur.binary = true;
      else if (line.startsWith("+++ ")) {
        const p = line.slice(4);
        if (p === "/dev/null") cur.path = oldPath;
        else {
          const decoded = unquoteGitPath(p);
          if (decoded.startsWith("b/")) cur.path = decoded.slice(2);
        }
      }
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      newLine = Number(h[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) cur.lines.push({ kind: "add", newLine: newLine++, text: line.slice(1) });
    else if (line.startsWith("-")) cur.lines.push({ kind: "del", text: line.slice(1) });
    else if (line.startsWith(" ")) cur.lines.push({ kind: "ctx", newLine: newLine++, text: line.slice(1) });
    // "\ No newline at end of file" et lignes vides finales : ignorées
  }
  return files;
}

/** Fichier d'une PR tel que le rend `GET /repos/{repo}/pulls/{n}/files`. */
export interface PullFile {
  filename: string;
  previous_filename?: string;
  status: string;
  /** Lignes changées : 0 pour un binaire modifié (GitHub ne compte pas ses lignes). */
  changes?: number;
  /** Absent pour un fichier binaire ou trop volumineux. */
  patch?: string;
}

const C_QUOTE: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\t": "\\t", "\r": "\\r" };
/** Caractère que Git n'écrit pas tel quel : contrôle ou hors ASCII. */
const isRaw = (ch: string) => {
  const c = ch.codePointAt(0)!;
  return c < 0x20 || c >= 0x7f;
};

/** Chemin écrit comme Git (`core.quotePath`) : entre guillemets, échappé, dès qu'il contient un caractère spécial. */
export function quoteGitPath(path: string): string {
  if (!Array.from(path).some((ch) => ch === " " || C_QUOTE[ch] || isRaw(ch))) return path;
  let out = "";
  for (const ch of path) {
    if (C_QUOTE[ch]) out += C_QUOTE[ch];
    else if (isRaw(ch)) for (const b of Buffer.from(ch, "utf8")) out += `\\${b.toString(8).padStart(3, "0")}`;
    else out += ch;
  }
  return `"${out}"`;
}

/**
 * Diff unifié reconstruit à partir de la liste des fichiers d'une PR, lisible par `parseDiff`.
 * Sert quand GitHub refuse de rendre le diff d'une grosse PR (406).
 */
export function diffFromFiles(files: PullFile[]): string {
  const blocks = files.map((f) => {
    const q = quoteGitPath;
    const oldPath = f.previous_filename ?? f.filename;
    const [a, b] = [q(`a/${oldPath}`), q(`b/${f.filename}`)];
    const lines = [`diff --git ${a} ${b}`];
    if (f.status === "added") lines.push("new file mode 100644", "--- /dev/null", `+++ ${b}`);
    else if (f.status === "removed") lines.push("deleted file mode 100644", `--- ${a}`, "+++ /dev/null");
    else {
      if (f.status === "renamed") lines.push(`rename from ${q(oldPath)}`, `rename to ${q(f.filename)}`);
      lines.push(`--- ${a}`, `+++ ${b}`);
    }
    if (f.patch) lines.push(f.patch.replace(/\n$/, ""));
    // Sans extrait et sans ligne comptée : binaire. Un gros fichier texte sans extrait garde un nombre de lignes et reste lisible.
    else if (f.changes === 0 && f.status !== "renamed") lines.push(`Binary files ${a} and ${b} differ`);
    return lines.join("\n");
  });
  return blocks.length ? `${blocks.join("\n")}\n` : "";
}

/** Lignes commentables côté droit (ajoutées ou de contexte). */
export function commentableLines(file: DiffFile): Set<number> {
  const s = new Set<number>();
  for (const l of file.lines) if (l.newLine !== undefined) s.add(l.newLine);
  return s;
}

/**
 * Rend le diff avec le numéro de ligne du nouveau fichier en tête de chaque ligne,
 * pour que le modèle cite des numéros exacts. Tronque proprement au budget de caractères.
 */
export function annotateDiff(files: DiffFile[], maxChars: number): { text: string; omitted: string[] } {
  const parts: string[] = [];
  const omitted: string[] = [];
  let used = 0;
  for (const f of files) {
    if (f.binary) {
      omitted.push(`${f.path} (binaire)`);
      continue;
    }
    const body = f.lines
      .map((l) =>
        l.kind === "del"
          ? `      -${l.text}`
          : `${String(l.newLine).padStart(5)} ${l.kind === "add" ? "+" : " "}${l.text}`,
      )
      .join("\n");
    const block = `=== ${f.path} (${f.status}) ===\n${body}\n`;
    if (used + block.length > maxChars) {
      omitted.push(`${f.path} (trop volumineux)`);
      continue;
    }
    parts.push(block);
    used += block.length;
  }
  return { text: parts.join("\n"), omitted };
}
