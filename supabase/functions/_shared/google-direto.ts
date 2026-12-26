// Google direto (AI Studio): última reserva de TEXTO e de VISÃO, com a GOOGLE_AI_API_KEY.
//
// Existe porque OpenRouter, Replicate e inference.sh ficaram sem crédito no mesmo dia (16/12/2026) e os
// três dependem do mesmo meio de pagamento. A cobrança do Google é separada, então ele cai sozinho.

declare const Deno: { env: { get(k: string): string | undefined } };

export const GOOGLE_CHAT_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
export const GOOGLE_TEXT_MODEL = "gemini-3.8-flash";

// O Gemini 3 responde 400 se a primeira chamada de ferramenta de um passo voltar sem assinatura.
// Histórico feito por outro modelo (Haiku) não tem nenhuma; este é o valor que o Google documenta para esse caso.
const SEM_ASSINATURA = "skip_thought_signature_validator";

export const assinaturaDe = (toolCall: any): string | undefined =>
  toolCall?.extra_content?.google?.thought_signature || undefined;

/** Põe a assinatura (a real, quando existe) na primeira chamada de ferramenta de cada mensagem do assistente. */
export function comAssinaturas(mensagens: any[], assinaturas: Record<string, string> = {}): any[] {
  return mensagens.map((m) => {
    if (m.role !== "assistant" || !m.tool_calls?.length) return m;
    const [primeira, ...resto] = m.tool_calls;
    const assinatura = assinaturas[primeira.id] || SEM_ASSINATURA;
    return { ...m, tool_calls: [{ ...primeira, extra_content: { google: { thought_signature: assinatura } } }, ...resto] };
  });
}

/** Baixa a imagem e devolve em base64. Devolve null se não der: a peça segue sem ela. */
export async function baixarBase64(url: string): Promise<{ mime: string; dados: string } | null> {
  const pronta = /^data:([^;]+);base64,(.+)$/s.exec(url);
  if (pronta) return { mime: pronta[1], dados: pronta[2] };
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const mime = (r.headers.get("content-type") || "image/png").split(";")[0].trim();
    if (!mime.startsWith("image/")) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = "";
    // Em blocos: passar a imagem inteira de uma vez estoura o limite de argumentos.
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { mime, dados: btoa(bin) };
  } catch {
    return null;
  }
}

/** O endpoint compatível só documenta imagem em base64, então as URLs viram conteúdo embutido. */
export async function comImagensEmbutidas(mensagens: any[], baixar = baixarBase64): Promise<any[]> {
  return await Promise.all(mensagens.map(async (m) => {
    if (!Array.isArray(m.content)) return m;
    const content = await Promise.all(m.content.map(async (p: any) => {
      if (p.type !== "image_url") return p;
      const img = await baixar(p.image_url?.url || "");
      return img
        ? { type: "image_url", image_url: { url: `data:${img.mime};base64,${img.dados}` } }
        : { type: "text", text: "[imagem indisponível]" };
    }));
    return { ...m, content };
  }));
}

/** Corpo do pedido. O raciocínio conta no limite de saída, por isso a folga: sem ela a resposta vem cortada. */
export async function corpoGoogle(base: any, assinaturas: Record<string, string> = {}): Promise<any> {
  const { usage: _soDoOpenRouter, ...resto } = base;
  return {
    ...resto,
    max_tokens: (base.max_tokens || 2048) + 2048,
    reasoning_effort: "low",
    messages: await comImagensEmbutidas(comAssinaturas(base.messages || [], assinaturas)),
  };
}

/** Custo em dólar. O Google não devolve o valor; a tabela dobra em 01/01/2027. */
export function custoGoogle(uso: any, quando = new Date()): number | null {
  if (!uso) return null;
  const dobro = quando.getTime() >= Date.UTC(2027, 0, 1) ? 2 : 1;
  const cache = uso.prompt_tokens_details?.cached_tokens ?? 0;
  const entrada = (uso.prompt_tokens ?? 0) - cache;
  // total - entrada inclui o raciocínio, que é cobrado como saída e pode não vir em completion_tokens.
  const saida = Math.max(uso.completion_tokens ?? 0, (uso.total_tokens ?? 0) - (uso.prompt_tokens ?? 0));
  return dobro * (entrada * 0.75 + cache * 0.075 + saida * 3.75) / 1e6;
}

/** Análise de imagens (guia de estilo da marca). */
export async function visaoGoogle(
  texto: string, urls: string[], maxTokens = 8192,
): Promise<{ ok: boolean; text: string; status: number }> {
  const key = Deno.env.get("GOOGLE_AI_API_KEY");
  if (!key) return { ok: false, text: "sem chave", status: 500 };
  const imagens = (await Promise.all(urls.filter(Boolean).slice(0, 10).map((u) => baixarBase64(u)))).filter(Boolean);
  if (!imagens.length) return { ok: false, text: "nenhuma imagem carregada", status: 400 };
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GOOGLE_TEXT_MODEL}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: texto }, ...imagens.map((i) => ({ inlineData: { mimeType: i!.mime, data: i!.dados } }))] }],
        generationConfig: { maxOutputTokens: maxTokens + 2048, thinkingConfig: { thinkingLevel: "low" } },
      }),
    });
    const bruto = await res.text();
    if (!res.ok) {
      console.error(`[google-direto] visão HTTP ${res.status}: ${bruto.slice(0, 500)}`);
      return { ok: false, text: bruto.slice(0, 200), status: res.status };
    }
    const partes = JSON.parse(bruto)?.candidates?.[0]?.content?.parts || [];
    const saida = partes.filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join("");
    return saida.trim() ? { ok: true, text: saida, status: 200 } : { ok: false, text: "resposta vazia", status: 200 };
  } catch (e: any) {
    console.error(`[google-direto] visão exceção: ${e?.message}`);
    return { ok: false, text: e?.message || "erro", status: 500 };
  }
}
