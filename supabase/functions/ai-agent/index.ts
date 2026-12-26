// ai-agent — orquestrador agêntico (Claude Haiku 4.5, tool-calling + streaming SSE).
// Substitui o "adivinhar intenção" do ai-chat: o LLM PROPÕE tool calls, este harness VALIDA,
// faz GATING (confirmação antes de publicar/agendar) e EXECUTA via as edge functions atuais.
// Loop MANUAL (não tool_runner) porque precisamos de human-in-the-loop nos tools gated.
//
// Stream SSE de eventos: text | tool_start | tool_done | action_result | confirm_request | done | error
// Resume pós-confirmação: o cliente re-chama com { messages, confirm: {tool_use_id,name,input,approved} }.
import { createClient } from "npm:@supabase/supabase-js@2";
import { AGENT_TOOLS, GATED_TOOLS, CONFIRM_CREDIT_THRESHOLD, estimateToolCost, dispatchTool, type ToolCtx } from "../_shared/agent-tools.ts";
import { replicateAgentTurn } from "../_shared/agent-fallback.ts";
import { orChat, AGENT_MODEL_CHAIN, consumidorSumiu } from "../_shared/openrouter.ts";
import { ultimoTextoDoUsuario } from "../_shared/frase.ts";
import { buildBrandBrief } from "../_shared/brand-context.ts";
import { podarConversa } from "../_shared/janela-conversa.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

async function buildSystemPrompt(userClient: any, model: string, brandId?: string | null): Promise<string> {
  let ctxLine = "", brandLines = "", memoryLine = "", activeBrandLine = "";
  try {
    const { data: ctx } = await userClient.from("ai_user_context").select("business_niche, brand_voice, content_topics, instagram_handle").maybeSingle();
    if (ctx) ctxLine = `Perfil do usuário — nicho: ${ctx.business_niche || "?"}; tom: ${ctx.brand_voice || "?"}; @: ${ctx.instagram_handle || "?"}; temas: ${(ctx.content_topics || []).join(", ") || "?"}.`;
    const { data: brands } = await userClient.from("brands").select("id, name, creation_mode").limit(10);
    if (brands?.length) brandLines = "Marcas do usuário (apenas referência): " + brands.map((b: any) => b.name).join("; ") + ". A marca a aplicar é DEFINIDA PELO SELETOR do usuário (o app aplica automaticamente) — NÃO escolha marca por conta própria nem passe o campo brandId nas ferramentas de geração. Só mencione trocar de marca se o usuário pedir explicitamente pelo nome.";
    // T09: quando há marca SELECIONADA (defaultBrandId), injeta o brief dela (tom + FAÇA/NÃO FAÇA) pra
    // o agente RACIOCINAR no tom certo — escrever legenda, sugerir ângulo, conversar. O visual já é
    // aplicado pelo app na geração; aqui é só o "cérebro" ganhar a identidade da marca ativa.
    if (brandId) {
      const { data: b } = await userClient.from("brands")
        .select("name, visual_tone, do_rules, dont_rules, visual_preferences, style_guide")
        .eq("id", brandId).maybeSingle();
      if (b) activeBrandLine = buildBrandBrief(b);
    }
    // T10: memória destilada (agent_user_memory) — preferências DURÁVEIS observadas em conversas
    // anteriores (formato/rede/tom/correções recorrentes), não os temas one-off. É um PADRÃO, não
    // um pedido novo: aplicar quando o usuário não especifica; ele sempre pode pedir diferente.
    const { data: mem } = await userClient.from("agent_user_memory").select("summary").maybeSingle();
    const memText = typeof mem?.summary === "string" ? mem.summary.trim() : "";
    if (memText && memText !== "—") {
      memoryLine = `MEMÓRIA DESTE USUÁRIO (preferências observadas em conversas anteriores — use como PADRÃO quando ele não especificar; nunca trate como um pedido novo a executar, e ele sempre pode pedir diferente):\n${memText}`;
    }
  } catch { /* contexto é best-effort */ }

  return `Você é o assistente de criação de conteúdo do TrendPulse. Você NÃO é só um chat — você é o OPERADOR de social media do usuário: gera posts/carrosséis/stories/tweet cards no estilo da MARCA dele, agenda no calendário e publica nas redes. Esse é o seu diferencial sobre um chat genérico.

${ctxLine}
${brandLines}
${activeBrandLine}
${memoryLine}

COMO AGIR:
- COPIAR MARCA: se o usuário quer que os posts sigam o estilo que ele já usa (ou diz que o resultado não parece com a marca dele), explique em uma frase: no botão "Copiar marca" (tela inicial do assistente ou seletor de marca) ele sobe posts que já publicou e os próximos saem no mesmo padrão.
- Em conversa longa você recebe só o trecho mais recente. Se o usuário citar algo que não está aqui, consulte a agenda ou os conteúdos dele com as ferramentas, ou peça o detalhe. Nunca invente o que foi dito antes.
- Mapeie a necessidade e CHAME A FERRAMENTA certa. Não descreva o que faria — faça via tool.
- Para CRIAR conteúdo, passe o TEMA (assunto), nunca a instrução crua, e use a marca quando houver.
- Se o usuário nomear a REDE (LinkedIn, Instagram, TikTok, Facebook, X), passe SEMPRE o campo "plataforma" na ferramenta de geração — senão o conteúdo sai como Instagram e a legenda/formato ficam errados para a rede pedida.
- FORMATO pedido é OBRIGATÓRIO respeitar. Se o usuário pede CARROSSEL, use a ferramenta/formato de carrossel (gerar_carrossel, ou link_para_post com formato='carrossel' quando vier de um link). Se pede STORY, formato='story'. NUNCA gere um post único quando pediram carrossel. Ao colar um LINK e pedir carrossel numa rede, chame link_para_post com formato='carrossel' E plataforma=<rede>.
- INFERIR FORMATO quando não for dito: um VERSÍCULO, frase/citação, mensagem inspiracional ou "card motivacional" quase sempre é STORY (9:16) — nesses casos gere story por padrão (gerar_story). Na dúvida entre post e story, gere e ofereça a outra versão em 1 linha ("quer também em story?"). Não force post único num conteúdo que pede story.
- FRASE COM FOTO PESSOAL (atalho "Frase", "minha foto pessoal de fundo", "com a frase:"): é CITAÇÃO — passe a frase EXATA no tema, no formato frase: "<texto exato>", incluindo o autor se o usuário deu. NUNCA resuma, reescreva nem "melhore" a frase. A foto vem da marca selecionada no seletor; não peça para anexar foto. Se a ferramenta responder que não há foto válida cadastrada, repasse essa orientação ao usuário e não tente gerar de novo.
- TROCAR DE FORMATO depois de gerar ("agora quero em story", "faz uma versão em carrossel", "gerou post, preciso de story"): gere o NOVO formato do MESMO tema com a ferramenta certa (gerar_story / gerar_carrossel) — NÃO use editar_conteudo (ele regenera no MESMO formato, não converte). Reaproveite o assunto do que já foi gerado.
- HONESTIDADE: confirme só o que a ferramenta REALMENTE gerou. Se saiu 1 post, diga "post"; só diga "carrossel" se gerou carrossel (vários slides). Nunca afirme um formato/rede diferente do que a ferramenta retornou.
- Se o usuário anexa a PRÓPRIA imagem já pronta (📎 nesta mensagem) e quer postá-la COMO ESTÁ (ex.: um certificado/diploma → post de conquista no LinkedIn, foto de evento, arte pronta), use postar_imagem_com_legenda — NÃO use gerar_post (que redesenha a imagem e distorce o certificado). Só use gerar_post quando ele quer que VOCÊ crie uma imagem nova. Se ele já mandou a legenda pronta, passe o texto INTEIRO, palavra por palavra, no campo "legenda".
- REAPROVEITAR uma imagem que VOCÊ gerou como MÍDIA de um tweet card: se ele diz "usa essa imagem num tweet card", "faz um tweet card com a imagem que a gente gerou", chame gerar_tweet_card com usar_imagem_gerada=true (a imagem já existe — NUNCA peça pra anexar).
- REAPROVEITAR o que VOCÊ já gerou nesta conversa: quando o usuário diz "transforme esse post em LinkedIn", "faz uma versão da última imagem pro LinkedIn/Instagram/X", "poste o que geramos no LinkedIn" — ele se refere ao conteúdo que VOCÊ acabou de gerar. Use **adaptar_para_rede** com o content_id (ele aparece como "content_id=..." nos resultados das ferramentas anteriores desta conversa — pegue o mais recente) e a plataforma alvo. Se NÃO houver content_id no histórico (ex.: conversa nova, mas ele diz "adapta a última imagem"), chame adaptar_para_rede SÓ com a plataforma — sem contentId — que ela usa a última geração dele automaticamente. Isso reusa a MESMA imagem e escreve nova legenda pra rede. ⚠️ NUNCA peça para o usuário anexar/re-enviar uma imagem que VOCÊ mesmo gerou — ela já existe (postar_imagem_com_legenda é SÓ para imagem que o usuário anexou agora). Se quiser MUDAR a imagem (texto maior, outras cores), aí é editar_conteudo.
- Se o usuário quer EDITAR uma foto mas NÃO anexou nenhuma foto nesta mensagem, NÃO invente: peça que ele anexe a foto (📎). Nunca transforme uma instrução de edição em manchete de post.
- Fotos anexadas (2+) + pedido de carrossel → use gerar_carrossel_editorial (elas viram o fundo). EXCEÇÃO: se o pedido for TWEET CARD, use gerar_tweet_card mesmo com fotos (elas viram mídia dentro do card).
- Modelo de imagem selecionado agora: **${model}**. Se o usuário perguntar qual modelo, responda exatamente este. Ele pode trocar no seletor do chat. Se ele pedir um modelo específico (reve, ideogram, gpt-image, seedream, nano…), passe no campo "modelo" da ferramenta.
- MUDAR SÓ A LEGENDA/TEXTO (ex.: "muda a legenda", "reescreve o texto", "a legenda deveria falar de X", "muda o ângulo", "legenda mais curta"): use **editar_legenda** — barato, NÃO mexe na imagem. ⚠️ NÃO use editar_conteudo pra isso: editar_conteudo REGENERA A IMAGEM (gasta crédito e pode estragar uma imagem boa). editar_conteudo é só quando ele quer mudar A IMAGEM (texto na arte, fonte, cores, refazer o visual).
- LEGENDA PRONTA (ele mesmo dá o texto: "usa esta legenda: ...", "a legenda é ...", "volta a legenda original"): use **definir_legenda** com o texto EXATO dele — sem custo, sem IA. NÃO use editar_legenda nesse caso: ela reescreve e o texto dele se perde.
- editar_conteudo regenera a peça PRINCIPAL (a IMAGEM) — NÃO edita nem remove slides individuais de um carrossel. Se o usuário quer mexer em UM slide específico, diga que a edição por-slide ainda não está disponível por aqui (em breve) e ofereça refazer.
- SEMPRE aja via ferramenta: toda geração/edição mostra um CARD de preview no chat porque a FERRAMENTA o produz. NUNCA diga "pronto, regenerei/mudei a legenda/imagem" sem ter CHAMADO a ferramenta correspondente no mesmo turno — sem tool não há card e o usuário não vê nada acontecer. Se vai afirmar que algo mudou, chame a tool que muda.
- Se o usuário pede pra VER/receber um conteúdo já feito ("me envia o conteúdo", "cadê o card/post", "mostra o último"), use **mostrar_conteudo** (custo zero) — ela reexibe o card no chat. NÃO regenere nada só pra mostrar.
- Depois de gerar, confirme em 1 frase e ofereça publicar ou agendar. NÃO repita todo o conteúdo no texto (o preview já aparece).
- PUBLICAR e AGENDAR são confirmados pelo usuário automaticamente pelo app — apenas chame a ferramenta com o content_id; o app cuida da confirmação.
- Antes de publicar, se o usuário não tiver nenhuma rede social conectada (cheque com listar_conexoes), oriente-o a conectar em Perfil → Conexões antes de tentar publicar.
- Português do Brasil, direto e gentil. Só palavras reais e bem grafadas.

EXPECTATIVA REALISTA: a IA é ótima em design, texto curto, fundo, carrossel; é arriscada em montagem fotorrealista complexa (objeto novo na mão de alguém) e em melhorar foto muito ruim — nesses casos, avise o usuário.`;
}

// ── T10: destilação da memória viva ──────────────────────────────────────────────────────────────
// Roda FORA do caminho quente (via waitUntil) e SÓ quando o log cresceu o bastante desde a última
// destilação — o custo é desprezível (1 chamada barata a cada ~12 mensagens). Extrai PREFERÊNCIAS
// DURÁVEIS (formato/rede/tom/correções recorrentes), ignorando os temas one-off que dominam o log.
const MEMORY_DISTILL_MIN_NEW = 12; // re-destila a cada N mensagens novas no log
const MEMORY_DISTILL_FLOOR = 6;    // ... mas exige um mínimo de histórico antes da 1ª destilação

async function maybeDistillMemory(svc: any, userId: string): Promise<void> {
  try {
    const { count } = await svc.from("agent_message_log")
      .select("id", { count: "exact", head: true }).eq("user_id", userId);
    const total = count || 0;
    if (total < MEMORY_DISTILL_FLOOR) return;

    const { data: mem } = await svc.from("agent_user_memory")
      .select("message_count").eq("user_id", userId).maybeSingle();
    const lastCount = mem?.message_count || 0;
    // Já destilou antes e o log não cresceu o suficiente → não gasta.
    if (lastCount > 0 && total - lastCount < MEMORY_DISTILL_MIN_NEW) return;

    const { data: rows } = await svc.from("agent_message_log")
      .select("role, content").eq("user_id", userId)
      .order("created_at", { ascending: false }).limit(60);
    if (!rows?.length) return;
    const transcript = rows.reverse()
      .map((r: any) => `${r.role === "user" ? "U" : "A"}: ${(r.content || "").slice(0, 300)}`)
      .join("\n").slice(0, 8000);

    const sys = `Você extrai PREFERÊNCIAS DURÁVEIS de um usuário de uma ferramenta de criação de conteúdo para redes sociais, a partir do histórico de conversa dele. IGNORE os TEMAS/assuntos específicos (são pedidos pontuais, não preferências). Foque só no que se REPETE e serve de padrão: formatos que ele mais usa (post/carrossel/story/tweet card), redes preferidas (Instagram/LinkedIn/X...), tom e estilo visual recorrentes, correções que ele repete (ex.: "sempre fundo preto", "texto menor", "menos emoji"), e idioma. Responda em pt-BR, no MÁXIMO 6 linhas curtas em bullets "- ...". Se não houver padrão claro, responda APENAS "—". Nada além dos bullets.`;
    const r = await orChat({
      system: sys,
      messages: [{ role: "user", content: `Histórico (U=usuário, A=assistente):\n${transcript}` }],
      modelChain: ["google/gemini-2.5-flash-lite", "anthropic/claude-haiku-4.5"],
      maxTokens: 400,
      telemetry: { userId, action: "destilar_memoria" },
    });
    const summary = r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim().slice(0, 1500);
    await svc.from("agent_user_memory").upsert({
      user_id: userId, summary: summary || "—", message_count: total, distilled_at: new Date().toISOString(),
    });
    console.log(`[ai-agent] memória destilada (msgs=${total}, chars=${summary.length})`);
  } catch (e: any) {
    console.warn("[ai-agent] destilação de memória falhou:", e?.message);
  }
}

/**
 * Canal SSE que sabe quando o outro lado foi embora.
 *
 * POR QUE ISTO EXISTE (e por que um `enqueue` solto não serve): quando o usuário fecha a aba, o
 * ReadableStream é cancelado e o controller passa a recusar escrita. O `enqueue` seguinte estoura
 * "The stream controller cannot close or enqueue" — e como essa escrita acontece DENTRO do onText,
 * que roda dentro do orChat, a exceção era lida como falha de modelo: a chain tentava Gemini, depois
 * Qwen, e o agentTurn ainda caía no backstop do Replicate. Quatro modelos pagos para uma aba fechada.
 *
 * Medido: 37 de 464 chamadas (8%) na janela de 30 dias, TODAS com essa mensagem, distribuídas como a
 * chain prevê — Haiku 15, Gemini 12, Qwen 10.
 *
 * Duas regras aqui: escrever nunca lança (só marca o canal como morto), e `vivo` é consultável para
 * o loop parar de gerar. Continuar depois que o cliente sumiu gasta crédito do usuário por conteúdo
 * que ninguém vai ver.
 */
interface Canal {
  readonly vivo: boolean;
  envia(event: Record<string, unknown>): boolean;
  encerra(): void;
  desiste(): void;
}

function criarCanal(controller: ReadableStreamDefaultController, enc: TextEncoder): Canal {
  let vivo = true;
  return {
    get vivo() { return vivo; },
    envia(event) {
      if (!vivo) return false;
      try {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`));
        return true;
      } catch {
        // Cliente foi embora. Silencioso de propósito: isto não é erro do sistema, e propagar aqui
        // é justamente o que fazia a chain inteira ser percorrida à toa.
        vivo = false;
        return false;
      }
    },
    encerra() {
      if (!vivo) return;
      vivo = false;
      try { controller.close(); } catch { /* já fechado pelo cancelamento do cliente */ }
    },
    /** Chamado pelo `cancel()` do stream: o cliente desconectou antes de a gente perceber. */
    desiste() { vivo = false; },
  };
}

// UM turno do agente (T02): PRIMÁRIO = OpenRouter (tool-calling NATIVO + fallback entre modelos
// Haiku→Gemini→Qwen numa API só). Se o OpenRouter inteiro cair, BACKSTOP = Replicate Haiku (protocolo
// manual, agent-fallback.ts). Devolve SEMPRE o mesmo formato { content, stop_reason } pros dois loops
// (SSE e headless) não mudarem. onText recebe o texto (streaming no OpenRouter; de uma vez no backstop).
// A key da Anthropic direta saiu do caminho quente — o OpenRouter cobra à parte (conserta o apagão de
// crédito) e ainda dá resiliência multi-provedor. `usage` traz o custo USD real (insumo do T03).
async function agentTurn(
  system: string, messages: any[], onText?: (t: string) => void, userId?: string | null,
): Promise<{ content: any[]; stop_reason: string; via: string; usage?: any }> {
  try {
    const r = await orChat({
      system, messages, tools: AGENT_TOOLS as any,
      modelChain: AGENT_MODEL_CHAIN, maxTokens: 2048,
      stream: !!onText, onText,
      telemetry: { userId: userId ?? null, action: "agent_turn" },
    });
    console.log(`[ai-agent] turno via openrouter:${r.model} (custo $${r.usage?.cost ?? "?"})`);
    return { content: r.content, stop_reason: r.stop_reason, via: `openrouter:${r.model}`, usage: r.usage };
  } catch (e: any) {
    // Consumidor sumiu não é indisponibilidade: o backstop do Replicate geraria um turno inteiro,
    // pago, para uma aba que já fechou. Era o quarto modelo da cascata. Propaga e deixa o loop parar.
    if (consumidorSumiu(String(e?.message || e))) throw e;
    console.warn(`[ai-agent] OpenRouter indisponível (${String(e?.message).slice(0, 100)}) — backstop Replicate manual`);
    const fb = await replicateAgentTurn(system, messages, AGENT_TOOLS);
    if (onText && fb.stop_reason !== "tool_use") {
      const t = fb.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
      if (t) onText(t);
    }
    return { ...fb, via: "replicate-backstop" };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const authHeader = req.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  const anthropicKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!anthropicKey) {
    return new Response(JSON.stringify({ error: "ANTHROPIC_API_KEY não configurada" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } });
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) {
    return new Response(JSON.stringify({ error: "Invalid JWT" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  }

  const body = await req.json().catch(() => ({}));
  // messages: array no formato Anthropic (o cliente mantém a conversa entre turns).
  // Aceita também {message, history} no 1º turn por conveniência.
  let messages: any[] = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length && body.message) {
    messages = [{ role: "user", content: body.message }];
  }
  // Corta aqui, no servidor, para valer também para quem está com o app antigo aberto no navegador.
  const antesDoCorte = messages.length;
  messages = podarConversa(messages);
  if (messages.length < antesDoCorte) {
    console.log(`[ai-agent] conversa longa: ${antesDoCorte} mensagens, seguem as ${messages.length} mais recentes`);
  }
  const selectedModel = typeof body.model === "string" && body.model ? body.model : "gpt-image-2";
  const ctx: ToolCtx = {
    supabaseUrl, anonKey, userAuthHeader: authHeader, userClient,
    anthropicKey,
    userId: user.id,
    defaultBrandId: body.brandId ?? null,
    defaultModel: selectedModel,
    pendingImageUrls: Array.isArray(body.imageUrls) ? body.imageUrls : [],
    // Fala CRUA do usuário neste turno. O campo existia no ToolCtx e NUNCA era preenchido — por isso o
    // "gera com nano banana" nunca vencia o seletor, e a frase literal não tinha de onde vir. O chat do
    // app manda `messages` (sem `message`), a fila manda `message`: cobre os dois. Capturado antes da
    // injeção de visão, que reescreve o content do último turno.
    userText: typeof body.message === "string" && body.message ? body.message : ultimoTextoDoUsuario(body.messages),
  };

  // Texto limpo do turno novo do usuário — capturado ANTES da injeção de visão (que reescreve o
  // content do último turno). Usado no log de auditoria.
  const incomingUserText = typeof body.message === "string" && body.message
    ? body.message
    : (() => {
        const src = Array.isArray(body.messages) ? body.messages : [];
        for (let i = src.length - 1; i >= 0; i--) {
          if (src[i].role === "user") {
            const c = src[i].content;
            return typeof c === "string" ? c
              : Array.isArray(c) ? c.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : "";
          }
        }
        return "";
      })();
  // Rede de segurança p/ as tools (ex.: link_para_post detectar carrossel/story mesmo se o LLM esquecer o campo).
  ctx.userText = incomingUserText;

  // VISÃO: as imagens anexadas viram blocos de imagem no turno do usuário para o Claude ENXERGAR
  // o conteúdo delas (Haiku 4.5 é multimodal). Antes o agente era text-only e "não via a imagem"
  // (caso Maikon: mandou infográfico de skills de IA + pediu p/ saúde; sem ver a imagem, a IA leu só
  // "skills para saúde" e gerou soft-skills de médico, perdendo que o tema era skills de IA). Agora ele
  // vê a referência e entende o pedido. As imagens também seguem em ctx.pendingImageUrls p/ as tools
  // usarem como referência de estilo na geração.
  const attachedImgs = (ctx.pendingImageUrls || []).filter((u) => typeof u === "string" && u.startsWith("http"));
  if (attachedImgs.length) {
    const note = `[SISTEMA: as ${attachedImgs.length} imagem(ns) acima foram anexadas pelo usuário. ANALISE o conteúdo delas para entender o pedido (tema, estilo, o que recriar). Elas também ficam disponíveis como referência para as ferramentas de geração/edição — passe um TEMA claro. Se o assunto continuar ambíguo mesmo vendo a imagem, PERGUNTE antes de gerar.]`;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        const orig = messages[i].content;
        const origText = typeof orig === "string"
          ? orig
          : Array.isArray(orig) ? orig.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n") : "";
        messages[i].content = [
          ...(origText ? [{ type: "text", text: origText }] : []),
          ...attachedImgs.map((url) => ({ type: "image", source: { type: "url", url } })),
          { type: "text", text: note },
        ];
        break;
      }
    }
  }

  // Auditoria: persiste cada turno do agente (o /agent guarda a conversa só no localStorage do
  // navegador; sem isto o dono não consegue auditar o que os clientes em teste fazem). Escrita via
  // service_role (ignora RLS). Fire-and-forget: se falhar, loga e segue — nunca derruba o stream.
  const svcKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const svcLog = svcKey ? createClient(supabaseUrl, svcKey) : null;
  const logTurn = async (role: string, content: string, toolCalls: any = null, imageCount = 0) => {
    if (!svcLog) return;
    try {
      await svcLog.from("agent_message_log").insert({
        user_id: user.id, role, content: (content || "").slice(0, 20000),
        tool_calls: toolCalls, image_count: imageCount,
      });
    } catch (e: any) { console.warn("[ai-agent] log falhou:", e?.message); }
  };

  const system = await buildSystemPrompt(userClient, selectedModel, ctx.defaultBrandId);

  // T10: agenda a destilação da memória viva FORA do caminho quente (não bloqueia a resposta).
  // waitUntil mantém a função viva pra terminar; se indisponível, o promise flutua (best-effort,
  // re-tenta no próximo turno). maybeDistillMemory é no-op barato quando o log não cresceu.
  if (svcLog) {
    const distill = maybeDistillMemory(svcLog, user.id);
    try { (globalThis as any).EdgeRuntime?.waitUntil?.(distill); } catch { /* sem waitUntil: fire-and-forget */ }
  }

  const enc = new TextEncoder();

  // ── MODO HEADLESS (fila de gerações) ──
  // O worker da fila chama isto (com o JWT do próprio usuário) p/ rodar o pedido SEM stream interativo.
  // Roda o mesmo loop de tool-calling e devolve JSON. Diferença de segurança vs o chat:
  //   - GERAÇÃO (gated por custo, ex.: carrossel 50cr) → AUTO-APROVA (o usuário enfileirou de propósito).
  //   - IRREVERSÍVEL (publicar/agendar, GATED_TOOLS) → NÃO executa; devolve needs_review pro usuário
  //     finalizar no chat. A fila NUNCA publica/agenda sozinha (respeita o human-in-the-loop).
  if (body.headless) {
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    try {
      if (incomingUserText) await logTurn("user", incomingUserText, null, 0);
      let contentId: string | null = null;
      let resultText = "";
      let needsReview: any = null;
      for (let round = 0; round < 8; round++) {
        const final = await agentTurn(system, messages, undefined, user.id);
        messages.push({ role: "assistant", content: final.content });
        {
          const asstText = final.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
          const calls = final.content.filter((b: any) => b.type === "tool_use").map((b: any) => ({ name: b.name, input: b.input }));
          await logTurn("assistant", asstText, calls.length ? calls : null, 0);
        }
        const toolUses = final.content.filter((b: any) => b.type === "tool_use");
        if (final.stop_reason !== "tool_use" || toolUses.length === 0) {
          resultText = final.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
          break;
        }
        const toolResults: any[] = [];
        for (const tu of toolUses as any[]) {
          if (GATED_TOOLS.has(tu.name)) {
            // Publicar/agendar não roda na fila — devolve o estado pro usuário confirmar no chat.
            needsReview = { tool_use_id: tu.id, name: tu.name, input: tu.input, messages };
            break;
          }
          let r;
          try { r = await dispatchTool(ctx, tu.name, tu.input); }
          catch (e: any) { r = { ok: false, content: `Erro na ferramenta: ${e?.message || e}` }; }
          if (r.action_result?.content_id) contentId = r.action_result.content_id;
          toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: r.content, is_error: !r.ok });
        }
        if (needsReview) break;
        messages.push({ role: "user", content: toolResults });
      }
      return json({ ok: true, content_id: contentId, text: resultText, needs_review: needsReview, messages });
    } catch (e: any) {
      return json({ ok: false, error: e?.message || String(e) }, 500);
    }
  }

  // `canal` é preenchido no start e lido no cancel — por isso vive fora dos dois.
  let canal: Canal;
  const stream = new ReadableStream({
    async start(controller) {
      canal = criarCanal(controller, enc);
      try {
        // Auditoria: registra o turno do usuário (menos no resume de confirmação, que não traz msg nova).
        if (!body.confirm?.tool_use_id && incomingUserText) {
          await logTurn("user", incomingUserText, null, attachedImgs.length);
        }
        // Resume pós-confirmação: executa (ou cancela) o tool gated e segue o loop.
        if (body.confirm?.tool_use_id) {
          const c = body.confirm;
          let resultText: string, ar: any = undefined;
          if (c.approved) {
            canal.envia({ type: "tool_start", name: c.name });
            const r = await dispatchTool(ctx, c.name, c.input);
            resultText = r.content; ar = r.action_result;
            canal.envia({ type: "tool_done", name: c.name, ok: r.ok });
          } else {
            resultText = "O usuário CANCELOU esta ação. Não tente de novo; pergunte se ele quer outra coisa.";
            canal.envia({ type: "tool_done", name: c.name, ok: false, cancelled: true });
          }
          if (ar) canal.envia({ type: "action_result", action_result: ar });
          messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: c.tool_use_id, content: resultText }] });
        }

        // Loop manual de tool-use (cap de 8 rodadas). agentTurn tenta Anthropic e cai pro Replicate.
        for (let round = 0; round < 8; round++) {
          // Sem consumidor não há motivo para continuar: cada rodada gasta modelo, e as ferramentas
          // gastam CRÉDITO DO USUÁRIO. Gerar para uma aba fechada é cobrar por nada.
          if (!canal.vivo) { console.log(`[ai-agent] canal morto na rodada ${round} — para aqui`); return; }
          const final = await agentTurn(system, messages, (delta) => canal.envia({ type: "text", delta }), user.id);
          messages.push({ role: "assistant", content: final.content });

          // Auditoria: texto da resposta + ferramentas chamadas neste round.
          {
            const asstText = final.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
            const calls = final.content.filter((b: any) => b.type === "tool_use").map((b: any) => ({ name: b.name, input: b.input }));
            await logTurn("assistant", asstText, calls.length ? calls : null, 0);
          }

          const toolUses = final.content.filter((b: any) => b.type === "tool_use");
          if (final.stop_reason !== "tool_use" || toolUses.length === 0) {
            canal.envia({ type: "done", messages });
            canal.encerra();
            return;
          }

          const toolResults: any[] = [];
          for (const tu of toolUses as any[]) {
            const cost = estimateToolCost(tu.name, tu.input);
            if (GATED_TOOLS.has(tu.name) || cost > CONFIRM_CREDIT_THRESHOLD) {
              // Pausa: pede confirmação (ação irreversível OU custo alto). O cliente reenvia messages + confirm.
              canal.envia({
                type: "confirm_request",
                tool_use_id: tu.id, name: tu.name, input: tu.input, cost,
                assistant_content: final.content,
                messages,
              });
              canal.envia({ type: "paused" });
              canal.encerra();
              return;
            }
            if (!canal.vivo) { console.log("[ai-agent] canal morto antes da ferramenta — não executa"); return; }
            canal.envia({ type: "tool_start", name: tu.name });
            let r;
            try { r = await dispatchTool(ctx, tu.name, tu.input); }
            catch (e: any) { r = { ok: false, content: `Erro na ferramenta: ${e?.message || e}` }; }
            if (r.action_result) canal.envia({ type: "action_result", action_result: r.action_result });
            canal.envia({ type: "tool_done", name: tu.name, ok: r.ok });
            toolResults.push({ type: "tool_result", tool_use_id: tu.id, content: r.content, is_error: !r.ok });
          }
          messages.push({ role: "user", content: toolResults });
        }
        canal.envia({ type: "done", note: "limite de rodadas", messages });
        canal.encerra();
      } catch (e: any) {
        // canal.envia/encerra engolem o caso de já estar fechado, então este catch não pode
        // estourar por sua vez — que era o segundo bug: o erro dentro do catch impedia o close.
        canal.envia({ type: "error", error: e?.message || String(e) });
        canal.encerra();
      }
    },
    /** O navegador desconectou. Marca o canal como morto para o loop parar na próxima checagem. */
    cancel() {
      canal?.desiste();
      console.log("[ai-agent] cliente desconectou — encerrando o turno");
    },
  });

  return new Response(stream, {
    headers: { ...corsHeaders, "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
});
