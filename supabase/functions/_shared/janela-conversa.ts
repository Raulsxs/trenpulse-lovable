/**
 * Janela da conversa do assistente: só o trecho recente vai para o modelo.
 *
 * POR QUE EXISTE: o navegador guarda a conversa inteira e a reenviava a cada mensagem, para sempre.
 * Medido de setembro a dezembro/2026: a conversa do Maikon foi de 111 mil para 167 mil tokens por
 * chamada, e cada mensagem com o cache frio passou a custar US$ 0,22. Uma conversa nova custa US$ 0,006.
 * O cache não resolve: ele expira em minutos e o usuário volta horas depois.
 *
 * COMO CORTA: só no começo de uma fala do USUÁRIO (nunca entre tool_use e tool_result, que a API
 * rejeita com 400). Passou do TETO, cai até o ALVO. A folga entre os dois é de propósito: cortar um
 * pouco a cada mensagem mudaria o começo do prompt toda vez e anularia o cache.
 *
 * O servidor devolve a conversa já cortada no evento `done`, e o navegador passa a guardar essa versão.
 * As mensagens na tela são outra lista e continuam todas lá.
 */
export const TETO_CONVERSA = 60_000; // caracteres, cerca de 18 mil tokens
export const ALVO_CONVERSA = 24_000; // caracteres, cerca de 7 mil tokens

/** Imagem por URL ocupa poucas letras no JSON, mas custa por volta de 1.500 tokens no modelo. */
const PESO_IMAGEM = 5_000;

function peso(msg: any): number {
  const c = msg?.content;
  if (typeof c === "string") return c.length;
  if (!Array.isArray(c)) return 0;
  return c.reduce((n: number, b: any) => {
    if (b?.type === "image") return n + PESO_IMAGEM;
    if (b?.type === "text") return n + String(b.text ?? "").length;
    return n + JSON.stringify(b ?? "").length;
  }, 0);
}

/** Fala do usuário de verdade. tool_result também viaja com role "user", e ali não se pode cortar. */
function ehFalaDoUsuario(msg: any): boolean {
  if (msg?.role !== "user") return false;
  return !Array.isArray(msg.content) || !msg.content.some((b: any) => b?.type === "tool_result");
}

export function podarConversa(messages: any[], teto = TETO_CONVERSA, alvo = ALVO_CONVERSA): any[] {
  if (!Array.isArray(messages)) return [];
  const pesos = messages.map(peso);
  if (pesos.reduce((a, b) => a + b, 0) <= teto) return messages;

  // De trás para a frente: guarda o corte mais antigo que ainda cabe no alvo. A última fala do usuário
  // entra sempre, mesmo sozinha acima do alvo: é o pedido atual (pode ser um documento colado).
  let soma = 0;
  let corte = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    soma += pesos[i];
    if (corte !== -1 && soma > alvo) break;
    if (ehFalaDoUsuario(messages[i])) corte = i;
  }
  return corte <= 0 ? messages : messages.slice(corte);
}
