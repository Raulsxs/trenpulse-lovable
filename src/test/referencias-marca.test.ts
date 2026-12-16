import { describe, it, expect } from "vitest";
import { referenciasParaGerar, exemplosParaAnalisar } from "../../supabase/functions/_shared/referencias-marca";
import { buildBrandContext } from "../../supabase/functions/_shared/brand-context";
import { isVideoUrl, slidesDaArtePronta, nomeDoFormato } from "@/lib/slideUtils";

const ex = (image_url: string, type: string, created_at: string) => ({ image_url, type, created_at });
const acervo = [
  ...Array.from({ length: 12 }, (_, i) => ex(`post${i}`, "post", `2026-07-${String(i + 1).padStart(2, "0")}`)),
  ex("story-velho", "story", "2026-06-01"), ex("story-novo", "story", "2026-06-02"),
];

describe("referências da marca", () => {
  it("story copia os stories primeiro, do mais novo para o mais velho", () => {
    const r = referenciasParaGerar(acervo, "story");
    expect(r.slice(0, 3)).toEqual(["story-novo", "story-velho", "post11"]);
    expect(r).toHaveLength(6);
  });
  it("formato sem exemplo próprio usa os outros, sem ficar vazio", () => {
    expect(referenciasParaGerar(acervo, "carousel")[0]).toBe("post11");
    expect(referenciasParaGerar(null, "post")).toEqual([]);
  });
  it("a análise enxerga todos os formatos", () => {
    const r = exemplosParaAnalisar(acervo, 10).map((e) => e.image_url);
    expect(r).toHaveLength(10);
    expect(r).toContain("story-velho");
  });
});

describe("contexto da marca: fixo x assunto", () => {
  const guia = { elementos_fixos: ["Rodapé azul com logo"], elementos_do_assunto: ["Foto da ponte"] };
  it("manda repetir o fixo e proíbe copiar o assunto", () => {
    const c = buildBrandContext({ name: "X", style_guide: guia });
    expect(c).toMatch(/repita em toda peça[^]*Rodapé azul com logo/);
    expect(c).toMatch(/NÃO copie[^]*Foto da ponte/);
  });
  it("guia antigo, sem os campos novos, sai como antes", () => {
    const c = buildBrandContext({ name: "X", style_guide: { visual_patterns: ["fundo branco"] } });
    expect(c).not.toMatch(/ASSINATURA|NÃO copie/);
  });
});

describe("arte pronta", () => {
  it("reconhece vídeo com parâmetro na URL e não confunde imagem", () => {
    expect(isVideoUrl("https://x/a.mp4?v=1")).toBe(true);
    expect(isVideoUrl("https://x/a.MP4")).toBe(true);
    expect(isVideoUrl("https://x/mp4-capa.png")).toBe(false);
    expect(isVideoUrl(null)).toBe(false);
  });
  it("monta slides só quando o banco não tem slides", () => {
    expect(slidesDaArtePronta([], ["a.png", "b.png"])).toHaveLength(2);
    expect(slidesDaArtePronta([{ headline: "x" }], ["a.png"])).toEqual([]);
    expect(slidesDaArtePronta(null, null)).toEqual([]);
  });
  it("dá nome a vídeo", () => expect(nomeDoFormato("video")).toBe("Vídeo"));
});
