import { describe, expect, it } from "vitest";
import { estimateCarbon, formatCo2e, formatWh, GRID_G_PER_KWH, modelProfile, PUE, SERVER_OVERHEAD, SIZE_CLASSES, WH_PER_OUTPUT_TOKEN_PER_B } from "../src/review/carbon.js";

describe("Estimation carbone (WEB-16)", () => {
  it("profil du modèle : taille publiée, lue dans le nom, ou classe", () => {
    expect(modelProfile("gpt-oss:20b").activeB).toBe(3.6);
    expect(modelProfile("qwen3-coder").activeB).toBe(35);
    expect(modelProfile("qwen3-coder:30b").activeB).toBe(3.3);
    expect(modelProfile("mistralai/mistral-large").activeB).toBe(41);
    expect(modelProfile("qwen2.5-coder:32b").activeB).toBe(32);
    expect(modelProfile("Qwen3-235B-A22B").activeB).toBe(22);
    expect(modelProfile("llama3.1:70b").activeB).toBe(70);
    expect(modelProfile("claude-haiku-5-5").activeB).toBe(SIZE_CLASSES.petit);
    expect(modelProfile("gpt-5.4-mini").activeB).toBe(SIZE_CLASSES.petit);
    expect(modelProfile("gemini-2.5-flash-lite").activeB).toBe(SIZE_CLASSES.petit);
    expect(modelProfile("anthropic/claude-sonnet-5.5").activeB).toBe(SIZE_CLASSES.moyen);
    expect(modelProfile("gemini-3-flash-preview").activeB).toBe(SIZE_CLASSES.moyen);
    expect(modelProfile("claude-opus-5-5").activeB).toBe(SIZE_CLASSES.grand);
    expect(modelProfile("gpt-5.3-codex").activeB).toBe(SIZE_CLASSES.grand);
    expect(modelProfile("gemini-3.1-pro-preview").activeB).toBe(SIZE_CLASSES.grand);
    expect(modelProfile("m")).toMatchObject({ activeB: SIZE_CLASSES.moyen, basis: expect.stringContaining("inconnu") });
    expect(modelProfile(null).activeB).toBe(SIZE_CLASSES.moyen);
  });

  it("décodage cohérent avec EcoLogits : 100 Md de paramètres denses sur 4 H100 ≈ 3,9e-4 Wh par jeton", () => {
    const eco = 4 * (1.17e-6 * Math.exp(-1.12e-2 * 64) * 100 + 4.05e-5);
    // Écart relatif : 3,93e-4 contre 3,905e-4, soit 0,6 %.
    expect(Math.abs((WH_PER_OUTPUT_TOKEN_PER_B * 100) / eco - 1)).toBeLessThan(0.01);
  });

  it("énergie et émissions : formule, linéarité, rien sans jeton", () => {
    expect(estimateCarbon("claude-opus-5-5", null, null)).toBeNull();
    expect(estimateCarbon("claude-opus-5-5", 0, 0)).toBeNull();
    const a = estimateCarbon("claude-opus-5-5", 100_000, 2_000)!;
    // Grosse revue d'un grand modèle : une dizaine de Wh, quelques grammes.
    expect(a.energyWh).toBeGreaterThan(5);
    expect(a.energyWh).toBeLessThan(30);
    expect(a.co2eG).toBeCloseTo((a.energyWh / 1000) * GRID_G_PER_KWH, 10);
    const b = estimateCarbon("claude-opus-5-5", 200_000, 4_000)!;
    expect(b.co2eG).toBeCloseTo(2 * a.co2eG, 10);
    // Un petit modèle émet dix fois moins qu'un grand pour les mêmes jetons.
    expect(estimateCarbon("claude-haiku-5-5", 100_000, 2_000)!.co2eG).toBeCloseTo(a.co2eG / 10, 10);
    expect(PUE * SERVER_OVERHEAD).toBeCloseTo(1.457, 3);
  });

  it("formats lisibles", () => {
    expect(formatCo2e(5.94)).toBe("5,94 g CO₂e");
    expect(formatCo2e(0.0421)).toBe("0,042 g CO₂e");
    expect(formatCo2e(1240)).toBe("1,24 kg CO₂e");
    expect(formatWh(12.53)).toBe("12,5 Wh");
    expect(formatWh(1320)).toBe("1,32 kWh");
  });
});
