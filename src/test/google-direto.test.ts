/** Reserva de texto no Google direto: só entra quando a chain inteira do OpenRouter falha. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { comAssinaturas, corpoGoogle, custoGoogle } from "../../supabase/functions/_shared/google-direto";
import { orChat } from "../../supabase/functions/_shared/openrouter";

const env: Record<string, string> = {};
beforeEach(() => {
  Object.keys(env).forEach((k) => delete env[k]);
  Object.assign(env, { OPENROUTER_API_KEY: "or", GOOGLE_AI_API_KEY: "g" });
  (globalThis as any).Deno = { env: { get: (k: string) => env[k] } };
});
afterEach(() => { vi.unstubAllGlobals(); delete (globalThis as any).Deno; });

const semCredito = () => new Response('{"error":"Insufficient credits"}', { status: 402 });
const pedido = { system: "s", messages: [{ role: "user" as const, content: "oi" }], modelChain: ["a/b", "c/d"] };

function rede(google: (body: any) => Response, openrouter = semCredito) {
  const chamadas: { url: string; body: any }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
    const body = JSON.parse(init?.body || "{}");
    chamadas.push({ url, body });
    return url.includes("googleapis") ? google(body) : openrouter();
  }));
  return chamadas;
}

describe("orChat com reserva do Google", () => {
  it("chain sem crédito → responde pelo Google", async () => {
    const chamadas = rede(() => new Response(JSON.stringify({ choices: [{ message: { content: "olá" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } })));
    const r = await orChat(pedido);
    expect(r.content).toEqual([{ type: "text", text: "olá" }]);
    expect(r.model).toBe("google-direct/gemini-3.8-flash");
    expect(r.usage.cost).toBeGreaterThan(0);
    expect(chamadas.filter((c) => c.url.includes("openrouter")).length).toBe(2);
    const g = chamadas.find((c) => c.url.includes("googleapis"))!;
    expect(g.body.usage).toBeUndefined();
  });

  it("OpenRouter ok → nem chama o Google", async () => {
    const chamadas = rede(() => { throw new Error("não devia"); }, () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] })));
    await orChat(pedido);
    expect(chamadas.some((c) => c.url.includes("googleapis"))).toBe(false);
  });

  it("Google também falha → o erro que sobe é o do OpenRouter", async () => {
    rede(() => new Response("negado", { status: 403 }));
    await expect(orChat(pedido)).rejects.toThrow(/OpenRouter.*402/);
  });

  it("sem chave do Google → comportamento de antes", async () => {
    delete env.GOOGLE_AI_API_KEY;
    const chamadas = rede(() => new Response("{}"));
    await expect(orChat(pedido)).rejects.toThrow(/402/);
    expect(chamadas.some((c) => c.url.includes("googleapis"))).toBe(false);
  });

  it("stream: duas ferramentas com o mesmo índice não se misturam e a assinatura fica", async () => {
    const ev = (o: any) => `data: ${JSON.stringify(o)}\n\n`;
    const tc = (id: string, name: string, extra = {}) => ({ index: 0, id, type: "function", function: { name, arguments: '{"x":1}' }, ...extra });
    rede(() => new Response(
      ev({ choices: [{ delta: { content: "Vou " } }] }) +
      ev({ choices: [{ delta: { tool_calls: [tc("1", "a", { extra_content: { google: { thought_signature: "SIG" } } })] } }] }) +
      ev({ choices: [{ delta: { tool_calls: [tc("2", "b")] }, finish_reason: "tool_calls" }] }) + "data: [DONE]\n\n"));
    let texto = "";
    const r = await orChat({ ...pedido, stream: true, onText: (t) => { texto += t; } });
    expect(texto).toBe("Vou ");
    expect(r.stop_reason).toBe("tool_use");
    expect(r.content.slice(1)).toEqual([
      { type: "tool_use", id: "1", name: "a", input: { x: 1 }, assinatura: "SIG" },
      { type: "tool_use", id: "2", name: "b", input: { x: 1 } },
    ]);
  });
});

describe("corpo do Google", () => {
  const msg = { role: "assistant", content: null, tool_calls: [{ id: "1" }, { id: "2" }] };
  it("assinatura real quando existe, valor neutro quando veio de outro modelo, só na primeira", () => {
    expect(comAssinaturas([msg], { "1": "S" })[0].tool_calls).toEqual([{ id: "1", extra_content: { google: { thought_signature: "S" } } }, { id: "2" }]);
    expect(comAssinaturas([msg])[0].tool_calls[0].extra_content.google.thought_signature).toBe("skip_thought_signature_validator");
  });
  it("imagem que não baixa vira texto, em vez de derrubar o turno", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    const c = await corpoGoogle({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }] });
    expect(c.messages[0].content).toEqual([{ type: "text", text: "[imagem indisponível]" }]);
  });
  it("custo: tabela dobra em 2027", () => {
    const uso = { prompt_tokens: 1e6, completion_tokens: 0, total_tokens: 1e6 };
    expect(custoGoogle(uso, new Date("2026-12-20"))).toBeCloseTo(0.75);
    expect(custoGoogle(uso, new Date("2027-01-02"))).toBeCloseTo(1.5);
  });
});
