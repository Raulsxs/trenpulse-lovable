/**
 * Falha do NOSSO provedor de texto nunca pode virar "saldo insuficiente" para o cliente.
 *
 * Caso (2026-12-26): o Maikon mandou uma arte pronta com a legenda exata. A ferramenta ignorou o texto,
 * pediu legenda nova à Anthropic direta, a chamada falhou e o agente disse a quem tinha 389 créditos
 * que o saldo era insuficiente.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { dispatchTool, estimateToolCost, type ToolCtx } from "../../supabase/functions/_shared/agent-tools";

const IMG = "https://x.supabase.co/arte.png";
const LEGENDA = "O cuidado não para no Natal.\n\nNosso agradecimento a quem cumpre cada escala.\n\n#DrEscala #EquipeDeSaude";

beforeEach(() => { (globalThis as any).Deno = { env: { get: (k: string) => (k === "OPENROUTER_API_KEY" ? "or" : undefined) } }; });
afterEach(() => { vi.unstubAllGlobals(); delete (globalThis as any).Deno; });

function contexto() {
  const gravados: any[] = [], cobrancas: any[] = [];
  const from = (tabela: string) => {
    const q: any = {
      select: () => q, eq: () => q, order: () => q, limit: () => q,
      insert: (linha: any) => { gravados.push(linha); return q; },
      maybeSingle: async () => ({ data: tabela === "user_credits" ? { balance: 389 } : tabela === "generated_contents" ? { id: "c1" } : null, error: null }),
    };
    return q;
  };
  const ctx: ToolCtx = {
    supabaseUrl: "https://x.supabase.co", anonKey: "anon", userAuthHeader: "Bearer jwt", anthropicKey: "k", userId: "u1",
    defaultBrandId: "marca-1", pendingImageUrls: [IMG],
    userClient: { from, rpc: async (...a: any[]) => { cobrancas.push(a); return { error: null }; } },
  };
  return { ctx, gravados, cobrancas };
}

const semCredito = () => new Response('{"error":{"message":"Your credit balance is too low to access the Anthropic API"}}', { status: 400 });

describe("postar_imagem_com_legenda", () => {
  it("legenda pronta é gravada palavra por palavra, sem IA e sem cobrar", async () => {
    const rede = vi.fn();
    vi.stubGlobal("fetch", rede);
    const { ctx, gravados, cobrancas } = contexto();
    const input = { contexto: "Natal", plataforma: "instagram", legenda: LEGENDA };
    const r = await dispatchTool(ctx, "postar_imagem_com_legenda", input);
    expect(r.ok).toBe(true);
    expect(gravados[0]).toMatchObject({ caption: LEGENDA, hashtags: null, image_urls: [IMG] });
    expect(rede).not.toHaveBeenCalled();
    expect(cobrancas).toEqual([]);
    expect(estimateToolCost("postar_imagem_com_legenda", input)).toBe(0);
    expect(estimateToolCost("postar_imagem_com_legenda", { contexto: "Natal" })).toBe(4);
  });

  it("sem legenda, escreve pela cascata do agente e cobra 4", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!String(url).includes("openrouter")) return semCredito();
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"title":"T","caption":"Legenda da IA","hashtags":["#a"]}' }, finish_reason: "stop" }] }));
    }));
    const { ctx, gravados, cobrancas } = contexto();
    const r = await dispatchTool(ctx, "postar_imagem_com_legenda", { contexto: "Natal", plataforma: "instagram" });
    expect(r.ok).toBe(true);
    expect(gravados[0]).toMatchObject({ title: "T", caption: "Legenda da IA", hashtags: ["#a"] });
    expect(cobrancas[0][1]).toMatchObject({ p_amount: 4 });
  });

  it("todos os provedores sem crédito → diz que a falha é nossa, sem repassar o erro nem cobrar", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => semCredito()));
    const { ctx, gravados, cobrancas } = contexto();
    const r = await dispatchTool(ctx, "postar_imagem_com_legenda", { contexto: "Natal", plataforma: "instagram" });
    expect(r.ok).toBe(false);
    expect(r.content).not.toMatch(/credit balance|Anthropic/i);
    expect(r.content).toContain("NÃO é falta de créditos do usuário");
    expect(gravados).toEqual([]);
    expect(cobrancas).toEqual([]);
  });
});
