import { temaDeFrase } from "./frase.ts";
import { avisoDeValidade, instanteSP, legendaAcimaDoLimite, legendaQueSai, linhaDaConexao, linhaDoRecorrente, motivoDaFalha, patchDeLegenda, precisaReconectar, recusaPorContaVencida, redesDaPeca } from "./publicacao.ts";
import { acharMarca, linhaDaMarca, recusaDeMarca } from "./marca-pedida.ts";
import { destinoDaPeca, destinoDoAgendamento, pecaEmColisao, recusaPorColisao, type Destino, type PecaAgendada } from "./colisao-agenda.ts";
import { limparImagem } from "./sem-metadado.ts";
import { referenciasParaGerar } from "./referencias-marca.ts";
// agent-tools.ts — catálogo de ferramentas do orquestrador agêntico (ai-agent).
// Cada tool é um WRAPPER sobre uma edge function que JÁ existe (ai-chat via intent_hint,
// publish-postforme, connect-social, scrape-trends) — o agente COMPÕE, não reimplementa.
// Padrão: o LLM PROPÕE a tool call → o ai-agent VALIDA/gate → dispatchTool() EXECUTA.
//
// Auth: repassamos o JWT do usuário (não service_role) pro ai-chat resolver getUser() igual
// ao fluxo normal do front. apikey = anonKey (casa com o Authorization do usuário; o conflito
// de keys de 2026-06-11 só ocorre com service-role no Authorization + anon no apikey).

export interface ToolCtx {
  supabaseUrl: string;
  anonKey: string;
  userAuthHeader: string;        // "Bearer <jwt do usuário>"
  userClient: any;               // supabase client com auth do usuário (RLS)
  anthropicKey: string;          // p/ tools que usam modelo (planejar_calendario → Sonnet)
  userId: string;                // p/ chamar generate-slide-images (que recebe userId no body)
  defaultBrandId?: string | null;
  defaultModel?: string | null;  // modelo de imagem selecionado no chat (estante)
  pendingImageUrls?: string[];   // fotos anexadas na mensagem atual
  userText?: string;             // fala CRUA do usuário no turno atual (rede de segurança p/ detectar formato/rede)
}

export interface ToolResult {
  ok: boolean;
  content: string;               // texto que vira o tool_result pro Claude
  action_result?: any;           // p/ o front renderizar ActionCard (via SSE)
}

// Ações irreversíveis/externas: SEMPRE pedem confirmação antes de executar.
export const GATED_TOOLS = new Set(["publicar", "agendar_conteudo"]);
// Acima deste custo (créditos) qualquer geração também pede confirmação (ex.: carrossel grande).
export const CONFIRM_CREDIT_THRESHOLD = 50;

// Multiplicador de custo por modelo de imagem — aproxima credit_pricing (modelos premium custam
// mais por chamada). Base (×1) = gpt-image-2/seedream/imagen-fast/ideogram/qwen; premium (Nano
// Banana Pro, Flux Pro, Reve, Recraft) ≈ 2×. Mantém o gate de custo ciente do modelo escolhido.
function modelCostMultiplier(model?: string | null): number {
  if (!model) return 1;
  switch (model) {
    case "nano-banana":
    case "flux-pro":
    case "reve":
    case "recraft": return 2;
    default: return 1; // gpt-image-2, seedream, imagen-fast, ideogram, qwen
  }
}

// Estimativa de custo (créditos) por tool — usada só pra decidir gating. Aproxima credit_pricing.
export function estimateToolCost(name: string, input: any): number {
  const slides = Math.min(10, Math.max(3, input?.slides || 5));
  const mult = modelCostMultiplier(input?.modelo);
  switch (name) {
    // Estimativa do GATE de confirmação — deve espelhar credit_pricing (pricing 3x, 2026-07-08).
    case "gerar_post":
    case "imagem_livre":
    case "editar_imagem":
    case "editar_conteudo":
    case "editar_slide":      // debita 10 no dispatch (era 8) — alinhado ao post 3x
    case "replicar_post":
    case "link_para_post": return 10 * mult;
    case "gerar_story": return 25 * mult;
    case "gerar_carrossel": return 10 * slides * mult;
    case "gerar_carrossel_editorial": return 5 * 5 * mult;
    case "gerar_tweet_card": return 6;
    case "postar_imagem_com_legenda": return 4; // só legenda (Haiku), usa a imagem do usuário as-is
    case "adaptar_para_rede": return 4; // só legenda (Haiku), reaproveita imagem já gerada
    case "editar_legenda": return 2; // só texto, não regenera imagem
    case "gerar_video": return Math.min(15, Math.max(3, input?.duracao || 5)) * 9; // ~$0.05/s × margem 3x
    default: return 0;
  }
}

// ─────────────────────────── Schemas (formato Anthropic tools) ───────────────────────────
// Descrições PRESCRITIVAS ("chame quando…") — Haiku é conservador; isso melhora o should-call.
export const AGENT_TOOLS = [
  {
    name: "gerar_post",
    description: "Cria UM post (imagem 1:1) no estilo da marca do usuário. Chame quando o usuário pede um post único sobre um tema (ex.: '5 sinais de burnout'). NÃO use para editar uma foto existente.",
    input_schema: {
      type: "object",
      properties: {
        tema: { type: "string", description: "O ASSUNTO do post (não uma instrução). Ex.: 'hábitos para mais energia'." },
        plataforma: { type: "string", enum: ["instagram", "linkedin", "facebook", "tiktok", "x"], description: "Preencha quando o usuário nomear a rede (ex.: 'post pro LinkedIn'). Define formato/legenda da plataforma. Omitir = instagram." },
        brandId: { type: "string", description: "ID da marca a aplicar (opcional; usa a marca padrão se omitido)." },
        sem_logo: { type: "boolean", description: "true = a peça sai SEM o logo da marca dentro da imagem. Use só quando o usuário pedir arte sem logo. Omitir = segue a configuração da marca." },
        modelo: { type: "string", enum: ["gpt-image-2", "reve", "ideogram", "seedream", "imagen-fast", "nano-banana", "qwen", "recraft", "flux-pro"], description: "Só preencha se o usuário pedir um modelo específico. Senão o app usa o selecionado no chat." },
      },
      required: ["tema"],
    },
  },
  {
    name: "gerar_carrossel",
    description: "Cria um carrossel de N slides (educacional, listas, dicas). Chame quando o usuário pede carrossel/sequência de slides sobre um tema.",
    input_schema: {
      type: "object",
      properties: {
        tema: { type: "string" },
        slides: { type: "integer", minimum: 3, maximum: 10, description: "Nº de slides (padrão 5)." },
        plataforma: { type: "string", enum: ["instagram", "linkedin", "facebook", "tiktok", "x"], description: "Preencha quando o usuário nomear a rede (ex.: 'carrossel pro LinkedIn'). Define formato/legenda da plataforma. Omitir = instagram." },
        brandId: { type: "string" },
        sem_logo: { type: "boolean", description: "true = a peça sai SEM o logo da marca dentro da imagem. Use só quando o usuário pedir arte sem logo. Omitir = segue a configuração da marca." },
        modelo: { type: "string", enum: ["gpt-image-2", "reve", "ideogram", "seedream", "imagen-fast", "nano-banana", "qwen", "recraft", "flux-pro"], description: "Só preencha se o usuário pedir um modelo específico." },
      },
      required: ["tema"],
    },
  },
  {
    name: "gerar_story",
    description: "Cria um Story 9:16 vertical sobre um tema. Chame quando o usuário pede story. Se ele pedir story DO POST/CARROSSEL que você acabou de gerar ('faz um story desse post', 'story do post acima'), passe TAMBÉM o contentId da geração anterior — sem ele o story sai genérico, porque o tema vira a frase do pedido em vez do assunto real.",
    input_schema: {
      type: "object",
      properties: {
        tema: { type: "string", description: "O ASSUNTO do story (NÃO uma instrução e NÃO uma referência). Errado: 'do post acima', 'faz um story disso'. Certo: 'sinais de síndrome cardiometabólica em jovens'. Se o usuário se referir a um post anterior, escreva aqui o assunto DAQUELE post." },
        contentId: { type: "string", description: "ID da geração de origem quando o story vem de um post/carrossel já criado (aparece como content_id=... nos resultados anteriores). Use o mais recente. OPCIONAL: se o usuário se referiu ao post anterior mas você não tem o id, OMITA — a ferramenta pega a última geração automaticamente." },
        plataforma: { type: "string", enum: ["instagram", "linkedin", "facebook", "tiktok"], description: "Preencha quando o usuário nomear a rede. Omitir = instagram." },
        brandId: { type: "string" },
      },
      required: ["tema"],
    },
  },
  {
    name: "gerar_tweet_card",
    description: "Cria um carrossel de 'tweet cards' (estilo print de X/Twitter) a partir de um tema. Chame quando o usuário pede tweet card / thread em cards. MÍDIA no card (sem gerar imagem): se ele ANEXAR fotos (📎), elas viram a mídia; se ele quiser usar uma imagem que VOCÊ JÁ GEROU nesta conversa ('usa essa imagem no tweet card', 'faz um tweet card com a imagem que geramos'), passe usar_imagem_gerada=true — NUNCA peça pra re-anexar.",
    input_schema: {
      type: "object",
      properties: {
        tema: { type: "string" },
        usar_imagem_gerada: { type: "boolean", description: "true quando o usuário quer usar como mídia do card uma IMAGEM QUE VOCÊ JÁ GEROU nesta conversa. Reaproveita a última geração com imagem." },
        source_content_id: { type: "string", description: "OPCIONAL: content_id (do histórico) de uma geração anterior cuja imagem deve virar a mídia do tweet card." },
        brandId: { type: "string" },
      },
      required: ["tema"],
    },
  },
  {
    name: "postar_imagem_com_legenda",
    description: "Publica a IMAGEM QUE O USUÁRIO ANEXOU (📎) NESTA MENSAGEM, como está (sem redesenhar/gerar nova imagem), e escreve só uma legenda. Chame quando o usuário anexa a PRÓPRIA imagem original — ex.: um CERTIFICADO/diploma (post de conquista no LinkedIn), foto de evento, print, arte já pronta. NÃO use quando ele quer que a IA CRIE/desenhe uma imagem nova (aí é gerar_post). NÃO use para uma imagem que VOCÊ gerou antes nesta conversa — para reaproveitar o que você já gerou, use adaptar_para_rede. Barato: só gera texto. A imagem é a anexada nesta mensagem (não precisa de URL).",
    input_schema: {
      type: "object",
      properties: {
        contexto: { type: "string", description: "O que a imagem representa / detalhes pra legenda. Ex.: 'certificado do CS50 de Harvard, curso de IA com Python, 12 projetos' ou 'foto do congresso de cardiologia 2026'." },
        plataforma: { type: "string", enum: ["linkedin", "instagram", "facebook", "x"], description: "Rede alvo. Certificado/conquista costuma ser LinkedIn. Omitir = linkedin." },
        brandId: { type: "string" },
      },
      required: ["contexto"],
    },
  },
  {
    name: "adaptar_para_rede",
    description: "Reaproveita um conteúdo que VOCÊ JÁ GEROU nesta conversa e cria uma versão para OUTRA rede. Chame quando o usuário diz 'transforme esse post em LinkedIn', 'faz uma versão da última imagem pro LinkedIn/Instagram/X', 'poste o que a gente gerou no LinkedIn'. REUSA a MESMA imagem já gerada (NÃO regenera nem redesenha) e escreve uma legenda otimizada para a rede alvo, salvando um novo rascunho. Você JÁ TEM o content_id — ele aparece como 'content_id=...' nos resultados das ferramentas anteriores desta conversa; use o mais recente. NUNCA peça para o usuário anexar a imagem: ela já existe. Barato: só gera texto.",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string", description: "ID do conteúdo já gerado (aparece como content_id=... nos resultados anteriores desta conversa). Use o mais recente quando o usuário diz 'esse'/'a última'. OPCIONAL: se não houver id no histórico (ex.: conversa nova), OMITA — a ferramenta usa a última geração do usuário automaticamente." },
        plataforma: { type: "string", enum: ["linkedin", "instagram", "facebook", "tiktok", "x"], description: "Rede alvo da nova versão." },
        ajuste: { type: "string", description: "Observação opcional sobre ângulo/tom da nova legenda." },
      },
      required: ["plataforma"],
    },
  },
  {
    name: "gerar_video",
    description: "Cria um VÍDEO animado curto (motion graphics) que EXPLICA um tema — animação ilustrativa sobre um assunto (ex.: como o coração bombeia sangue, um conceito, uma notícia). Chame quando o usuário pede vídeo/reel/animação sobre um ASSUNTO. NÃO é avatar nem pessoa falando — é animação do tema. Segue a marca se houver, ou estilo livre.",
    input_schema: {
      type: "object",
      properties: {
        tema: { type: "string", description: "O ASSUNTO que o vídeo explica (ex.: 'como funciona uma ponte de safena')." },
        duracao: { type: "integer", minimum: 5, maximum: 15, description: "Segundos do vídeo (padrão 10; 15 é o máximo. Mais longo custa mais — ~7cr/s. Se o usuário quiser, ofereça estender pra 15s)." },
        formato: { type: "string", enum: ["9:16", "1:1", "16:9"], description: "9:16 reel/story (padrão), 1:1 feed, 16:9 horizontal." },
        brandId: { type: "string", description: "Marca a seguir (opcional; sem marca = estilo livre)." },
      },
      required: ["tema"],
    },
  },
  {
    name: "gerar_carrossel_editorial",
    description: "Cria um carrossel editorial cinematográfico (foto + manchete de impacto). Chame quando o usuário ENVIOU 2+ FOTOS suas (ex.: de um evento/congresso) e quer um carrossel com elas, OU pede explicitamente estilo 'editorial/revista/viral'. Usa as fotos anexadas como fundo (1 slide por foto) com as cores da marca.",
    input_schema: {
      type: "object",
      properties: {
        tema: { type: "string", description: "O que o carrossel narra (ex.: 'aprendizados do congresso de cardiologia')." },
        brandId: { type: "string" },
      },
      required: ["tema"],
    },
  },
  {
    name: "imagem_livre",
    description: "Gera uma imagem CRUA (sem moldura de post/marca). Chame quando o usuário pede só 'uma imagem/ilustração/foto de X' sem falar em post/story/carrossel.",
    input_schema: {
      type: "object",
      properties: { descricao: { type: "string" } },
      required: ["descricao"],
    },
  },
  {
    name: "editar_imagem",
    description: "Edita uma FOTO que o usuário ANEXOU (image-to-image): ex.: 'melhore a nitidez', 'troque o fundo'. Chame quando há foto anexada nesta mensagem (a foto anexada é usada automaticamente — não precisa da URL). Se o usuário descreve uma edição mas NÃO anexou foto, NÃO chame — peça a foto.",
    input_schema: {
      type: "object",
      properties: {
        instrucao: { type: "string", description: "O que fazer com a foto." },
        foto_url: { type: "string", description: "Opcional — deixe vazio; a foto anexada é usada automaticamente." },
        brandId: { type: "string" },
      },
      required: ["instrucao"],
    },
  },
  {
    name: "editar_conteudo",
    description: "Regenera a IMAGEM PRINCIPAL de um conteúdo já gerado com um ajuste (texto maior, outras cores, refazer). IMPORTANTE: NÃO edita nem remove slides individuais de um carrossel — regenera a peça principal. Se o usuário quer trocar UM slide específico de um carrossel, diga que a edição por-slide ainda não está disponível por aqui (em breve), e ofereça refazer o conteúdo. Precisa do content_id de uma geração anterior.",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string" },
        instrucao: { type: "string", description: "Ex.: 'deixe o texto maior', 'cores mais vibrantes'." },
      },
      required: ["contentId", "instrucao"],
    },
  },
  {
    name: "editar_legenda",
    description: "Reescreve APENAS a legenda/texto de um conteúdo já gerado, SEM tocar na imagem (barato, NÃO regenera imagem — o Haiku VÊ a imagem e reescreve o texto ancorado nela). Chame quando o usuário quer mudar só o TEXTO/legenda: 'muda a legenda', 'reescreve o texto', 'a legenda deveria falar de X', 'muda o ângulo do texto', 'legenda mais curta'. NÃO use para mudar a imagem/fonte/cores/layout (aí é editar_conteudo, que REGENERA a imagem). Usa o content_id do histórico; se não houver, usa a última geração do usuário.",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string", description: "ID do conteúdo (aparece nos resultados anteriores). OPCIONAL: omita para usar a última geração do usuário." },
        instrucao: { type: "string", description: "O que a nova legenda deve dizer/mudar. Ex.: 'foca nos 20% finais e usabilidade, tom realista'." },
      },
      required: ["instrucao"],
    },
  },
  {
    name: "definir_legenda",
    description: "Grava EXATAMENTE o texto que você passar como legenda de uma peça já gerada ou agendada — sem IA, sem reescrever, sem custo. A imagem, o status, a data e a conta do agendamento NÃO mudam. Chame quando o usuário dá o texto pronto ('usa esta legenda', 'a legenda é: ...', 'volta a legenda original') e quando a imagem de uma peça agendada foi trocada e a legenda antiga tem que continuar. O texto vale para TODAS as redes da peça (substitui as versões por rede): inclua as hashtags no próprio texto. Para a IA REESCREVER a legenda, use editar_legenda. Não funciona em peça já publicada. Confira a resposta: só gravou se ela disser 'Legenda gravada'.",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string", description: "content_id da peça (de listar_agenda, acompanhar_geracao ou dos resultados anteriores)." },
        legenda: { type: "string", description: "O texto final, exatamente como deve ir ao ar, com quebras de linha e hashtags. Não resuma nem ajuste." },
      },
      required: ["contentId", "legenda"],
    },
  },
  {
    name: "editar_slide",
    description: "Refaz UM slide específico de um carrossel (ex.: 'o slide 2 saiu com erro / fora do estilo'). Mantém os outros slides e ancora no estilo deles. Chame quando o usuário aponta um slide errado de um carrossel já gerado. Índice começa em 1 (slide 1 = capa).",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string", description: "ID do carrossel." },
        slide: { type: "integer", minimum: 1, description: "Número do slide a refazer (1 = capa)." },
        instrucao: { type: "string", description: "O que corrigir nele (ex.: 'corrige o português', 'deixa no estilo da capa', 'fundo mais escuro')." },
      },
      required: ["contentId", "slide", "instrucao"],
    },
  },
  {
    name: "detalhes_conteudo",
    description: "Mostra a MARCA aplicada na peça (marca=... marca_id=..., ou marca=NENHUMA). Para corrigir uma peça com a marca errada ou sem marca: gere de novo com o brandId certo (ids em listar_marcas), tire a antiga com desagendar_conteudo e agende a nova no mesmo horário com agendar_conteudo (nessa ordem: duas peças no mesmo instante e na mesma conta são recusadas). Retorna detalhes de um conteúdo gerado: qual MODELO de imagem foi usado, prompt, formato, o estado da publicação (com o motivo, se falhou) e a legenda que vai ao ar. Chame quando o usuário pergunta 'qual modelo foi usado', detalhes da geração ou por que uma peça não foi publicada.",
    input_schema: {
      type: "object",
      properties: { contentId: { type: "string" } },
      required: ["contentId"],
    },
  },
  {
    name: "mostrar_conteudo",
    description: "Reexibe o CARD de preview de um conteúdo já gerado (SEM gerar nada, SEM custo). Chame quando o usuário pede pra VER/receber de novo um conteúdo: 'me envia o conteúdo', 'me manda o card', 'mostra o post', 'cadê a imagem', 'reexibe o último'. Usa o content_id do histórico; se não houver, mostra a última geração do usuário.",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string", description: "ID do conteúdo (do histórico). OPCIONAL: omita para mostrar a última geração." },
      },
    },
  },
  {
    name: "replicar_post",
    description: "Recria um post parecido com um POST DE REFERÊNCIA anexado, no estilo da marca (o print anexado é usado automaticamente — não precisa da URL). Chame quando o usuário anexa um print/post e diz 'faça parecido com este'.",
    input_schema: {
      type: "object",
      properties: {
        tema: { type: "string", description: "Tema/ajuste do novo post." },
        post_referencia_url: { type: "string", description: "Opcional — deixe vazio; o print anexado é usado automaticamente." },
        brandId: { type: "string" },
      },
      required: [],
    },
  },
  {
    name: "link_para_post",
    description: "Transforma um LINK de notícia/artigo em conteúdo do TEMA — post, CARROSSEL ou story. Chame quando o usuário cola uma URL e quer conteúdo a partir dela. Passe 'formato' e 'plataforma' conforme o pedido: se ele pedir carrossel, formato='carrossel'; se nomear a rede (instagram/linkedin/...), passe plataforma.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        formato: { type: "string", description: "post | carrossel | story. Default post. Use carrossel se o usuário pedir carrossel." },
        plataforma: { type: "string", description: "instagram | linkedin | tiktok | facebook | x — a rede que o usuário pediu." },
        slides: { type: "number", description: "Nº de slides quando formato=carrossel (default do sistema se omitido)." },
        brandId: { type: "string" },
      },
      required: ["url"],
    },
  },
  {
    name: "listar_agenda",
    description: "Cada peça vem com a marca aplicada (marca=... ou marca=NENHUMA). Lista o calendário: o que está agendado num período, com dia, hora de Brasília, rede e o content_id de cada peça. Chame quando o usuário pergunta o que está agendado, antes de agendar algo novo (para não colidir), e antes de reagendar ou desagendar — o content_id vem daqui. Peça que falhou vem com o motivo (FALHOU: ...). Sem datas, mostra os próximos 30 dias.",
    input_schema: {
      type: "object",
      properties: {
        de: { type: "string", description: "Início do período, ISO 8601 com fuso. Omitir = agora." },
        ate: { type: "string", description: "Fim do período, ISO 8601 com fuso. Omitir = 30 dias depois do início." },
      },
    },
  },
  {
    name: "listar_conexoes",
    description: "Lista as redes sociais conectadas do usuário, com a validade de cada conexão: 'renova sozinha' não precisa de nada; conta VENCIDA não publica até o usuário reconectar. Chame antes de publicar/agendar para saber onde dá pra postar.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "consultar_saldo",
    description: "Consulta o saldo de créditos do usuário. Chame quando ele pergunta de saldo/custos.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "buscar_tendencias",
    description: "Busca tendências/notícias recentes do nicho. Chame quando o usuário quer ideias do que postar baseado em tendências.",
    input_schema: {
      type: "object",
      properties: { tema: { type: "string", description: "Filtro opcional de tema." } },
    },
  },
  {
    name: "agendar_arte",
    description: "Coloca no calendario do TrendPulse uma IMAGEM OU UM VIDEO MP4 QUE VOCE JA TEM PRONTO - arte criada fora da plataforma, foto, print, video editado. Chame quando o usuario diz 'joga essa arte no TrendPulse', 'agenda essas imagens', 'agenda esse video', 'sobe isso pro calendario'. Video MP4 vira conteudo de video e sai como Reel no Instagram (no LinkedIn, video nativo). CARROSSEL PRONTO: passe `imagens` com 2 a 10 URLs na ordem dos slides, no lugar de `imagem` - vira um carrossel so (no Instagram sai como carrossel). NAO gera nada e NAO cobra credito: so guarda o que voce passar e agenda. Para CRIAR arte nova com a identidade da marca, use gerar_post ou gerar_carrossel. Uma chamada por post; para varios posts, chame varias vezes. Recusa se ja houver peca agendada no MESMO instante em alguma das MESMAS contas de destino; contas diferentes no mesmo horario podem.",
    input_schema: {
      type: "object",
      properties: {
        imagem: { type: "string", description: "URL http(s) PUBLICA da imagem ou do video MP4 (H.264/AAC). Arquivo que esta no computador: chame ANTES preparar_envio_imagem (aceita .mp4), rode o comando de upload e passe aqui a URL publica que ela devolve. Video por URL externa: ate 50 MB. Base64 so para imagens minusculas - uma arte real vira centenas de milhares de caracteres e nao cabe numa chamada." },
        imagens: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 10, description: "CARROSSEL: 2 a 10 URLs http(s) PUBLICAS de imagens, NA ORDEM dos slides (a primeira e a capa). Use no lugar de `imagem`, nunca junto. So imagens (nada de video). Arquivo no computador: um preparar_envio_imagem + upload por imagem, e passe aqui as URLs publicas." },
        legenda: { type: "string", description: "Legenda do post, pronta para publicar. Inclua hashtags aqui se quiser." },
        data_hora_iso: { type: "string", description: "Quando publicar, ISO 8601 COM FUSO - ex.: 2026-09-15T09:00:00-03:00. O fuso importa: sem ele o horario vira UTC e o post sai 3h fora. Omitir salva como rascunho, sem agendar." },
        marca: { type: "string", description: "Nome ou id da marca dona do post. Omitir usa a marca padrao. Quando o usuario tem varias empresas, SEMPRE preencha." },
        plataformas: { type: "array", items: { type: "string" }, description: "Ex.: ['instagram','linkedin']. Omitir com data = instagram (recusa se houver mais de um perfil)." },
        contas: { type: "array", items: { type: "string" }, description: "IDs das contas de destino, vindos de listar_conexoes (campo conta=...). OBRIGATORIO quando o usuario tem mais de uma conta na mesma rede — sem isso o post pode sair no perfil errado. Se ele nao disse em qual perfil, PERGUNTE antes de agendar." },
        titulo: { type: "string", description: "Titulo curto para achar no calendario. Omitir usa o comeco da legenda." },
      },
      // imagem OU imagens: a escolha e conferida no dispatch (JSON Schema simples nao expressa "um dos dois" em todo cliente)
      required: ["legenda"],
    },
  },
  {
    name: "agendar_conteudo",
    // A frase "sempre será confirmada pelo usuário" saiu daqui: só é verdade DENTRO do app, que tem tela de
    // confirmação. Pelo MCP a ação é imediata, e o agente externo lia a promessa e agendava sem perguntar.
    // O app avisa o agente dele no system prompt; o MCP acrescenta o aviso próprio (FERRAMENTAS_IMEDIATAS).
    description: "AGENDA um conteúdo já gerado para publicar numa data/hora. AÇÃO QUE PUBLICA NO FUTURO. Chame com o content_id e a data/hora. Para MUDAR a data de algo já agendado, chame de novo com a nova data. Confira a resposta: só está agendado se ela disser 'Agendado para'.",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string" },
        data_hora_iso: { type: "string", description: "ISO 8601 COM FUSO, ex.: 2026-06-23T09:00:00-03:00. Sem o fuso o horario vira UTC e o post sai 3h fora." },
        plataformas: { type: "array", items: { type: "string" }, description: "Ex.: ['instagram','linkedin']. Omitir = a plataforma de criacao do conteudo." },
        contas: { type: "array", items: { type: "string" }, description: "IDs das contas de destino, vindos de listar_conexoes (campo conta=...). OBRIGATORIO quando o usuario tem mais de uma conta na mesma rede — sem isso o post pode sair no perfil errado. Se ele nao disse qual perfil, PERGUNTE antes de agendar." },
      },
      required: ["contentId", "data_hora_iso"],
    },
  },
  {
    name: "desagendar_conteudo",
    description: "TIRA do calendário um conteúdo agendado, SEM apagar a peça: ela volta para aprovada e pode ser reagendada depois com agendar_conteudo. Chame quando o usuário pede para cancelar um agendamento, remover do calendário ou segurar um post sem nova data. Para MUDAR a data, use agendar_conteudo direto (ele já reagenda). O content_id vem de listar_agenda. Não funciona em conteúdo já publicado.",
    input_schema: {
      type: "object",
      properties: { contentId: { type: "string", description: "content_id da peça, vindo de listar_agenda." } },
      required: ["contentId"],
    },
  },
  {
    name: "planejar_calendario",
    description: "Monta um PLANO de calendário de conteúdo (vários dias/temas). Chame quando o usuário pede um planejamento/cronograma (ex.: 'plano semanal de medicina: segunda sobre prevenção, terça sobre…'). Retorna o plano dia a dia para o usuário aprovar — NÃO gera nem agenda nada sozinho; depois o usuário decide.",
    input_schema: {
      type: "object",
      properties: {
        objetivo: { type: "string", description: "O que o usuário quer planejar." },
        dias: { type: "integer", minimum: 1, maximum: 14, description: "Quantos dias (padrão 7)." },
        temas: { type: "string", description: "Temas/observações específicas do usuário, se houver." },
      },
      required: ["objetivo"],
    },
  },
  {
    name: "publicar",
    description: "PUBLICA AGORA um conteúdo já gerado nas redes. AÇÃO IRREVERSÍVEL. Chame com o content_id. Se o usuário tem mais de um perfil na mesma rede, passe `contas` — sem isso a ferramenta recusa e lista os perfis.",
    input_schema: {
      type: "object",
      properties: {
        contentId: { type: "string" },
        plataformas: { type: "array", items: { type: "string" } },
        contas: { type: "array", items: { type: "string" }, description: "IDs das contas de destino, vindos de listar_conexoes (campo conta=...). OBRIGATORIO quando o usuario tem mais de uma conta na mesma rede. Se ele nao disse em qual perfil, PERGUNTE antes de publicar." },
      },
      required: ["contentId"],
    },
  },
];

// ─────────────────────────── Dispatch ───────────────────────────
async function callAiChat(ctx: ToolCtx, body: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${ctx.supabaseUrl}/functions/v1/ai-chat`, {
    method: "POST",
    headers: { Authorization: ctx.userAuthHeader, apikey: ctx.anonKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `ai-chat ${res.status}`);
  return data;
}

function genResult(data: any, kind: string): ToolResult {
  const ar = data?.action_result;
  if (ar?.content_id) {
    return {
      ok: true,
      content: `${kind} gerado com sucesso (content_id=${ar.content_id}). Pré-visualização pronta para o usuário. Não repita o conteúdo no texto; só confirme em 1 frase e ofereça publicar/agendar.`,
      action_result: ar,
    };
  }
  return { ok: false, content: data?.reply || `Não consegui gerar o ${kind}. Peça para o usuário reformular.` };
}

// ─────────────────────────── Vídeo pronto (agendar_arte) ───────────────────────────
/**
 * Teto do vídeo que já está na pasta do usuário no bucket (subido por preparar_envio_imagem): não é
 * baixado, então não pesa no isolate. O teto real de upload é o limite global do Storage do projeto
 * (o bucket content-images não tem limite próprio); este número só barra antes um arquivo absurdo.
 */
export const LIMITE_VIDEO_NOSSO = 100 * 1024 * 1024;
/**
 * Teto do vídeo por URL externa: esse É baixado para a memória e subido de novo (a URL de fora pode
 * expirar antes da hora de publicar). 50 MB cabe no isolate com folga e no limite padrão do Storage.
 */
export const LIMITE_VIDEO_EXTERNO = 50 * 1024 * 1024;

/**
 * Mime do arquivo baixado. Servidor que manda MP4 como application/octet-stream (comum em CDN e em
 * bucket S3 mal configurado) conta como video/mp4 quando a URL termina em .mp4 — senão o vídeo certo
 * seria recusado por um cabeçalho errado. Imagem continua decidida só pelo cabeçalho, como antes.
 */
/**
 * Tipo pelos primeiros bytes, para quando o cabeçalho não diz (download_url do ChatGPT, CDN que manda
 * octet-stream). MP4: caixa "ftyp" no byte 4. Só reconhece o que o agendar_arte aceita.
 */
export function mimePelosBytes(b: Uint8Array | null): string | null {
  if (!b || b.length < 12) return null;
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "video/mp4";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

const ehMimeAceito = (m: string | null | undefined) => !!m && (m === "video/mp4" || m.startsWith("image/"));

export function mimeDoArquivo(contentType: string | null | undefined, url: string): string | null {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  let caminho = "";
  try { caminho = new URL(url).pathname.toLowerCase(); } catch (_e) { caminho = ""; }
  const terminaEmMp4 = caminho.endsWith(".mp4");
  if (ct === "video/mp4") return "video/mp4";
  if (terminaEmMp4 && (!ct || ct === "application/octet-stream" || ct === "binary/octet-stream")) return "video/mp4";
  return ct || null;
}

/**
 * A URL é pública do NOSSO bucket content-images, dentro da pasta do PRÓPRIO usuário (`mcp/<userId>/`,
 * onde o preparar_envio_imagem grava)? Só aí o vídeo é reaproveitado sem cópia. Arquivo de outra pasta
 * é tratado como externo e copiado: se o dono apagar o dele, o post deste usuário não pode quebrar.
 */
export function urlDoNossoEnvio(url: string, supabaseUrl: string, userId: string): boolean {
  try {
    const u = new URL(url);
    const base = new URL(supabaseUrl);
    if (u.origin !== base.origin || !userId) return false;
    const prefixo = `/storage/v1/object/public/content-images/mcp/${userId}/`;
    return u.pathname.startsWith(prefixo) && !u.pathname.includes("..") && u.pathname.length > prefixo.length;
  } catch (_e) {
    return false;
  }
}

/**
 * O connect-social devolve lista VAZIA com `error: "pfm_unavailable"` quando o Post for Me não responde.
 * Ler isso como "sem conta conectada" faria o agente mandar o usuário reconectar tudo à toa.
 */
const semLeituraDasContas = (d: any): string | null =>
  d?.error === "pfm_unavailable"
    ? (d.message || "Não consegui verificar as contas conectadas agora. Tente de novo em instantes.")
    : null;

/**
 * Resolve em QUAIS CONTAS publicar, a partir da plataforma e/ou de ids escolhidos.
 *
 * POR QUE ISTO EXISTE: o publish-postforme, sem `accountIds`, resolve por
 * `connections.find(c => c.platform === tp)` — a PRIMEIRA conta daquela rede. Quem tem tres
 * Instagram (caso real) publicaria num perfil sorteado pela ordem da lista. Um post de cardiologia
 * saindo no perfil da consultoria e estrago de reputacao, nao bug cosmetico.
 *
 * Regra: rede com UMA conta resolve sozinha; com mais de uma, RECUSA e devolve a lista pra o agente
 * perguntar. Recusar e mais confiavel que torcer pro modelo lembrar de perguntar.
 *
 * Compartilhado por agendar_arte e agendar_conteudo — duas copias divergiriam na primeira mudanca.
 *
 * `redeDaConta` (conta → rede, de todas as contas conectadas) serve a trava de colisão de agenda, que
 * precisa saber a rede das contas para comparar com agendamentos legados (ver colisao-agenda.ts).
 * Vazio quando não houve consulta (nem rede nem conta pedida).
 */
export async function resolverContas(
  ctx: ToolCtx,
  plataformas: string[],
  contasPedidas: string[],
): Promise<{ ok: true; accountIds: string[]; redeDaConta: Record<string, string> } | { ok: false; erro: string }> {
  if (!plataformas.length && !contasPedidas.length) return { ok: true, accountIds: [], redeDaConta: {} };

  const res = await fetch(`${ctx.supabaseUrl}/functions/v1/connect-social`, {
    method: "POST",
    headers: { Authorization: ctx.userAuthHeader, apikey: ctx.anonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "list" }),
  });
  const d = await res.json().catch(() => ({}));
  const fora = semLeituraDasContas(d);
  if (fora) return { ok: false, erro: fora };
  const conectadas = (d?.connections || []).filter((c: any) => c.pfm_account_id);
  const redeDaConta: Record<string, string> = Object.fromEntries(conectadas.map((c: any) => [c.pfm_account_id, c.platform]));
  const descreve = (arr: any[]) =>
    arr.map((c: any) => `${c.platform}: ${c.account_name || "(sem nome)"} → conta=${c.pfm_account_id}`).join("; ");
  // Conta que precisa reconectar (acesso vencido e sem como renovar): o publicador recusa na hora de
  // publicar, então aceitar o agendamento só esconde a falha até lá. Acesso vencido em conta RENOVÁVEL
  // passa: o Post for Me renova ao publicar (ver _shared/publicacao.ts).
  const recusaVencidas = (ids: string[]) => {
    const vencidas = conectadas.filter((c: any) => ids.includes(c.pfm_account_id) && precisaReconectar(c));
    return vencidas.length ? recusaPorContaVencida(vencidas) : null;
  };

  if (contasPedidas.length) {
    const validas = new Set(conectadas.map((c: any) => c.pfm_account_id));
    const invalidas = contasPedidas.filter((id) => !validas.has(id));
    if (invalidas.length) {
      return { ok: false, erro: `Conta desconhecida: ${invalidas.join(", ")}. Disponíveis — ${descreve(conectadas)}` };
    }
    const recusa = recusaVencidas(contasPedidas);
    if (recusa) return { ok: false, erro: recusa };
    return { ok: true, accountIds: contasPedidas, redeDaConta };
  }

  const escolhidas: string[] = [];
  const ambiguas: string[] = [];
  for (const plat of plataformas) {
    const daRede = conectadas.filter((c: any) => c.platform === plat);
    if (daRede.length === 0) {
      return { ok: false, erro: `Você não tem conta de ${plat} conectada. Conecte em Perfil → Conexões, ou escolha outra rede.` };
    }
    if (daRede.length > 1) ambiguas.push(plat);
    else escolhidas.push(daRede[0].pfm_account_id);
  }
  if (ambiguas.length) {
    const opcoes = descreve(conectadas.filter((c: any) => ambiguas.includes(c.platform)));
    return {
      ok: false,
      erro: `Você tem mais de uma conta em ${ambiguas.join(" e ")} — PERGUNTE ao usuário em qual perfil publicar e chame de novo passando \`contas\`. Opções: ${opcoes}`,
    };
  }
  const recusa = recusaVencidas(escolhidas);
  if (recusa) return { ok: false, erro: recusa };
  return { ok: true, accountIds: escolhidas, redeDaConta };
}

/**
 * A peça agendada no MESMO instante que divide conta de destino com o novo agendamento, ou null.
 * A regra (e a escolha conservadora para agendamento legado) está em colisao-agenda.ts.
 * `ignorarId`: a própria peça, ao reagendar, não colide consigo mesma.
 */
async function colisaoDeAgenda(ctx: ToolCtx, quando: string, novo: Destino, redeDaConta: Record<string, string>, ignorarId?: string) {
  const { data } = await ctx.userClient.from("generated_contents")
    .select("id, title, platform, scheduled_accounts").eq("scheduled_at", quando).eq("status", "scheduled");
  return pecaEmColisao(novo, (data || []) as PecaAgendada[], redeDaConta, ignorarId);
}

// ─────────────────────────── Arquivo pronto (agendar_arte) ───────────────────────────
/** Teto de cada imagem: a geracao ja estourou memoria de isolate antes. Erro claro vence timeout. */
export const LIMITE_IMAGEM = 8 * 1024 * 1024;
/** Carrossel do Instagram: de 2 a 10 itens (limite da plataforma, repassado pelo Post for Me). */
export const CARROSSEL_MIN = 2;
export const CARROSSEL_MAX = 10;

export type ArquivoDaArte =
  | { ok: true; bytes: Uint8Array | null; mime: string; urlPronta: string | null }
  | { ok: false; erro: string };

/**
 * Le UM arquivo do agendar_arte (URL http(s) ou base64) e confere tipo e tamanho. Devolve os bytes para
 * subir ao bucket ou, quando o arquivo ja esta na pasta do usuario no nosso bucket (veio do
 * preparar_envio_imagem), a URL pronta, sem baixar nem copiar: baixar 2 MB para subir os mesmos 2 MB de
 * novo so gastaria memoria do isolate e tempo. Vale para video MP4 e, desde o carrossel (2026-10-26), para
 * imagem. `soImagem`: o carrossel aceita so imagens, e a recusa diz qual item falhou (`rotulo`).
 */
export async function lerArquivoDaArte(
  ctx: ToolCtx, bruta: string, opcoes: { soImagem?: boolean; rotulo?: string; mimeDica?: string | null } = {},
): Promise<ArquivoDaArte> {
  const rotulo = opcoes.rotulo ? `${opcoes.rotulo}: ` : "";
  let bytes: Uint8Array | null = null;
  let mime = "image/jpeg";
  let urlPronta: string | null = null;
  // Cabeçalho sem tipo útil (vazio ou octet-stream): o tipo sai da dica e, depois de baixar, dos bytes.
  // Cabeçalho que declara um tipo manda sempre: dica nenhuma transforma PDF em vídeo.
  let generico = false;
  try {
    if (/^https?:\/\//i.test(bruta)) {
      const r = await fetch(bruta);
      if (!r.ok) return { ok: false, erro: `${rotulo}Nao consegui baixar o arquivo (HTTP ${r.status}). Confira se a URL e publica.` };
      mime = mimeDoArquivo(r.headers.get("content-type"), bruta) || mime;
      const ctBruto = String(r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      generico = !ctBruto || ctBruto === "application/octet-stream" || ctBruto === "binary/octet-stream";
      // Arquivo da conversa do ChatGPT: o link é temporário, não termina em .mp4 e pode vir sem tipo.
      if (generico && mime !== "video/mp4" && ehMimeAceito(opcoes.mimeDica)) mime = opcoes.mimeDica!;
      const tamanho = Number(r.headers.get("content-length") || 0);
      const cancela = async () => { try { await r.body?.cancel(); } catch (_e) { /* ignora */ } };
      const nosso = urlDoNossoEnvio(bruta, ctx.supabaseUrl, ctx.userId);
      if (mime === "video/mp4" && nosso) {
        await cancela();
        if (tamanho > LIMITE_VIDEO_NOSSO) {
          return { ok: false, erro: `${rotulo}Video grande demais (${(tamanho / 1048576).toFixed(1)} MB). O limite e ${LIMITE_VIDEO_NOSSO / 1048576} MB.` };
        }
        urlPronta = bruta;
      } else if (mime.startsWith("image/") && nosso) {
        await cancela();
        if (tamanho > LIMITE_IMAGEM) {
          return { ok: false, erro: `${rotulo}Imagem grande demais (${(tamanho / 1048576).toFixed(1)} MB). O limite e 8 MB - reduza antes de mandar.` };
        }
        urlPronta = bruta;
      } else if (mime === "video/mp4" && tamanho > LIMITE_VIDEO_EXTERNO) {
        // Checa ANTES de baixar: o arrayBuffer de um video enorme derrubaria o isolate.
        await cancela();
        return { ok: false, erro: `${rotulo}Video grande demais (${(tamanho / 1048576).toFixed(1)} MB). Por URL externa o limite e ${LIMITE_VIDEO_EXTERNO / 1048576} MB; acima disso, suba com preparar_envio_imagem.` };
      } else {
        bytes = new Uint8Array(await r.arrayBuffer());
      }
    } else {
      const m = /^data:([^;]+);base64,(.*)$/s.exec(bruta);
      const b64 = (m ? m[2] : bruta).replace(/\s/g, "");
      if (m) mime = m[1];
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    }
  } catch (e: any) {
    return { ok: false, erro: `${rotulo}Nao consegui ler o arquivo: ${e?.message}. Mande uma URL publica ou base64 valido.` };
  }

  // Com cabeçalho genérico, o conteúdo baixado diz o que é (ganha da dica e do palpite padrão "jpeg").
  if (generico) mime = mimePelosBytes(bytes) || mime;
  const ehVideo = mime === "video/mp4";
  if (opcoes.soImagem && !mime.startsWith("image/")) {
    return { ok: false, erro: `${rotulo}Carrossel aceita so imagens (veio ${mime}). Video vai sozinho, em imagem.` };
  }
  if (!ehVideo && mime.startsWith("video/")) {
    return { ok: false, erro: `${rotulo}Formato de video nao aceito (${mime}). Mande MP4 (H.264/AAC).` };
  }
  if (!ehVideo && !mime.startsWith("image/")) {
    return { ok: false, erro: `${rotulo}Isso nao e uma imagem nem um video MP4 (${mime}).` };
  }
  if (bytes && !ehVideo && bytes.length > LIMITE_IMAGEM) {
    return { ok: false, erro: `${rotulo}Imagem grande demais (${(bytes.length / 1048576).toFixed(1)} MB). O limite e 8 MB - reduza antes de mandar.` };
  }
  // content-length pode faltar (resposta em chunks): o tamanho real so se sabe depois de baixar.
  if (bytes && ehVideo && bytes.length > LIMITE_VIDEO_EXTERNO) {
    return { ok: false, erro: `${rotulo}Video grande demais (${(bytes.length / 1048576).toFixed(1)} MB). Por URL externa o limite e ${LIMITE_VIDEO_EXTERNO / 1048576} MB; acima disso, suba com preparar_envio_imagem.` };
  }
  return { ok: true, bytes, mime, urlPronta };
}

/**
 * Guarda o arquivo lido no bucket (na pasta do usuario) e devolve a URL publica. O que ja estava na pasta
 * do usuario (urlPronta) nao sobe de novo e volta com caminho nulo: nao e desta chamada, nao se apaga.
 */
async function guardarArquivoDaArte(
  ctx: ToolCtx, a: { bytes: Uint8Array | null; mime: string; urlPronta: string | null },
): Promise<{ ok: true; url: string; caminho: string | null } | { ok: false; erro: string }> {
  if (a.urlPronta) return { ok: true, url: a.urlPronta, caminho: null };
  // Imagem sem o metadado C2PA/XMP/EXIF (30/10, decisão do Raul): o selo "gerado por IA" das redes vem
  // dele. Pixels intactos; vídeo passa direto (ver sem-metadado.ts). A urlPronta acima é limpa na hora
  // de publicar, no publish-postforme.
  const bytes = a.mime === "video/mp4" ? a.bytes! : limparImagem(a.bytes!).bytes;
  const ext = a.mime === "video/mp4" ? "mp4" : a.mime.includes("png") ? "png" : a.mime.includes("webp") ? "webp" : "jpg";
  const caminho = `mcp/${ctx.userId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const { error: upErr } = await ctx.userClient.storage
    .from("content-images").upload(caminho, bytes, { contentType: a.mime, upsert: false });
  if (upErr) return { ok: false, erro: `Falha ao guardar o arquivo: ${upErr.message}` };
  const { data: pub } = ctx.userClient.storage.from("content-images").getPublicUrl(caminho);
  if (!pub?.publicUrl) return { ok: false, erro: "Arquivo subiu mas nao consegui a URL publica." };
  return { ok: true, url: pub.publicUrl, caminho };
}

/**
 * Os slides do carrossel pronto, no formato que o gerar_carrossel grava (ai-chat, GENERATE_CAROUSEL):
 * a imagem em image_url e background_image_url, render_mode "ai_full_design". O texto ja esta DENTRO da
 * imagem, entao headline/body ficam vazios. A ordem e a das URLs: e ela que vai ao Post for Me.
 */
export const slidesDoCarrosselPronto = (urls: string[]) =>
  urls.map((url) => ({ headline: "", body: "", bullets: [], image_url: url, background_image_url: url, render_mode: "ai_full_design" }));

export async function dispatchTool(ctx: ToolCtx, name: string, input: any): Promise<ToolResult> {
  // A marca SELECIONADA no seletor (ctx.defaultBrandId) é a escolha EXPLÍCITA do usuário e MANDA.
  // Antes era input?.brandId || defaultBrandId: o LLM recebe a lista de marcas no system prompt e
  // escolhia uma pelo tema (não sabe qual está selecionada!), atropelando o seletor. Caso Maikon:
  // selecionou "Heart surgery" (clean) e saiu "Inovações em Saúde" (dark/tech) porque o artigo era
  // de cirurgia cardíaca. O palpite do LLM NUNCA deve vencer a seleção do usuário.
  let brandId: string | undefined = ctx.defaultBrandId || undefined;
  if (!brandId && typeof input?.brandId === "string" && input.brandId.trim()) {
    // Valida ANTES de gerar: valor que não é marca do usuário saía como peça SEM marca, em silêncio.
    // RLS do userClient garante que só as marcas dele entram na lista.
    const { data: marcas } = await ctx.userClient.from("brands").select("id, name");
    const achada = acharMarca(marcas || [], input.brandId);
    if (!achada) return { ok: false, content: recusaDeMarca(input.brandId, marcas || []) };
    brandId = achada.id;
  }
  // Modelo: o SELETOR (ctx.defaultModel) MANDA — mesma regra da marca acima. Antes era
  // `input?.modelo || ctx.defaultModel`: o LLM chutava `modelo` (ex.: nano-banana) na tool call e
  // atropelava o seletor — carrossel ia pro Gemini mesmo com "gpt-image-2" selecionado. Agora só
  // honramos input.modelo quando o usuário NOMEOU um modelo explicitamente na fala (ex.: "gera com
  // nano banana"); senão o palpite do LLM nunca vence a escolha do usuário.
  const userNamedModel = /\b(gpt[- ]?image|nano[- ]?banana|nano|seedream|reve|ideogram|flux|qwen|recraft|imagen)\b/i
    .test(ctx.userText || "");
  const model = (userNamedModel && input?.modelo) ? input.modelo : (ctx.defaultModel || input?.modelo || undefined);
  switch (name) {
    case "gerar_post": {
      // Imagem anexada vira referência de estilo (image-to-image), igual gerar_carrossel.
      const refs = (ctx.pendingImageUrls || []).filter((u) => typeof u === "string" && u.startsWith("http"));
      return genResult(await // temaDeFrase: se o usuário escreveu "frase:", o texto DELE vira "frase: <texto>" — ver _shared/frase.ts.
      callAiChat(ctx, { message: temaDeFrase(ctx.userText, input.tema), intent_hint: "GENERATE", format: "post", platform: input.plataforma, brandId, model, imageUrls: refs.length ? refs : undefined, replicateRef: refs.length ? true : undefined, generationParams: input.sem_logo === true ? { semLogo: true } : undefined }), "Post");
    }
    case "gerar_carrossel": {
      // Imagens anexadas viram REFERÊNCIA DE ESTILO (recriar carrossel mantendo a identidade visual —
      // caso Felipe). O LLM não conhece as URLs; puxamos de ctx.pendingImageUrls.
      const refFotos = (ctx.pendingImageUrls || []).filter((u) => typeof u === "string" && u.startsWith("http"));
      return genResult(await callAiChat(ctx, { message: input.tema, intent_hint: "GENERATE_CAROUSEL", format: "carousel", platform: input.plataforma, brandId, model, imageUrls: refFotos.length ? refFotos : undefined, replicateRef: refFotos.length ? true : undefined, generationParams: (input.slides || input.sem_logo === true) ? { ...(input.slides ? { slideCount: input.slides } : {}), ...(input.sem_logo === true ? { semLogo: true } : {}) } : undefined }), "Carrossel");
    }
    case "gerar_story": {
      const refs = (ctx.pendingImageUrls || []).filter((u) => typeof u === "string" && u.startsWith("http"));

      // BUG QUE ISTO CORRIGE (Maikon, 2026-09-01): "pode criar um storie agora do post acima" fazia
      // o story sair com "CONFIRA O POST COMPLETO NOS DESTAQUES / Não perca essa oportunidade
      // especial" — texto genérico que não tinha nada a ver com o post de cardiologia.
      //
      // Por quê: o `tema` ia cru pro ai-chat, que sem artigo passa o texto por um brief (o "A2") pra
      // virar manchete. O brief recebia a FRASE DO PEDIDO, não um assunto — e um modelo obrigado a
      // produzir manchete a partir de "do post acima" inventa chamada de marketing.
      //
      // Agora a referência é resolvida ANTES: pega a peça de origem e monta um tema de verdade com o
      // título e a legenda dela. Só entra quando o tema É uma referência — tema real passa direto.
      let temaStory = String(input.tema || "").trim();
      const soReferencia = temaStory.length < 60 &&
        /(post|carrossel|conte[úu]do|imagem|pe[çc]a)\s+(acima|anterior|de cima|que (voc[êe]|vc) (fez|gerou|criou))/i.test(temaStory)
        || /^(desse|deste|dess[ae] post|do post|disso|do mesmo|igual ao de cima)/i.test(temaStory);

      if (input.contentId || soReferencia) {
        const SELS = "id, title, caption, slides, created_at";
        let origem: any = null;
        if (input.contentId) {
          const { data } = await ctx.userClient.from("generated_contents").select(SELS).eq("id", input.contentId).maybeSingle();
          origem = data || null;
        }
        if (!origem) {
          // RLS garante que só enxerga o próprio conteúdo.
          const { data: recentes } = await ctx.userClient.from("generated_contents").select(SELS)
            .order("created_at", { ascending: false }).limit(5);
          origem = (recentes || []).find((r: any) => r?.title || r?.caption) || null;
        }
        if (origem) {
          // Legenda cortada: o brief só precisa do assunto, e legenda inteira com hashtag empurra o
          // modelo a copiar hashtag pra dentro da arte.
          const legenda = String(origem.caption || "").split(/#/)[0].trim().slice(0, 400);
          const partes = [origem.title, legenda].filter(Boolean);
          if (partes.length) {
            temaStory = partes.join(". ");
            console.log(`[agent-tools] gerar_story: referência resolvida -> conteúdo ${origem.id}`);
          }
        } else if (soReferencia) {
          return { ok: false, content: "Não achei o post anterior pra transformar em story. Me diz o assunto do story que eu faço." };
        }
      }

      return genResult(await callAiChat(ctx, { message: temaDeFrase(ctx.userText, temaStory), intent_hint: "GENERATE", format: "story", platform: input.plataforma, brandId, model, imageUrls: refs.length ? refs : undefined, replicateRef: refs.length ? true : undefined }), "Story");
    }
    case "gerar_tweet_card": {
      // Fotos anexadas viram MÍDIA dentro dos cards (não gera imagem). O LLM não conhece as URLs.
      let tweetImgs = (ctx.pendingImageUrls || []).filter((u) => typeof u === "string" && u.startsWith("http"));
      // Continuidade de assets: sem anexo, mas quer usar uma imagem JÁ GERADA ("usa essa imagem no
      // tweet card") → reaproveita a última geração com imagem (ou o source_content_id). Sem upload.
      if (!tweetImgs.length && (input.usar_imagem_gerada || input.source_content_id)) {
        const pickImg = (row: any): string | null => {
          const arr = Array.isArray(row?.image_urls) ? row.image_urls.filter((u: any) => typeof u === "string" && u) : [];
          return arr[0] || (Array.isArray(row?.slides) && (row.slides[0]?.image_url || row.slides[0]?.background_image_url)) || null;
        };
        let img: string | null = null;
        if (input.source_content_id) {
          const { data } = await ctx.userClient.from("generated_contents").select("image_urls, slides").eq("id", input.source_content_id).maybeSingle();
          img = pickImg(data);
        }
        if (!img) {
          const { data: recents } = await ctx.userClient.from("generated_contents").select("image_urls, slides").order("created_at", { ascending: false }).limit(8);
          const src = (recents || []).find((r: any) => pickImg(r));
          img = src ? pickImg(src) : null;
        }
        if (img) tweetImgs = [img];
      }
      return genResult(await callAiChat(ctx, { message: input.tema, intent_hint: "GENERATE_TWEET_CARD", brandId, imageUrls: tweetImgs.length ? tweetImgs : undefined }), "Tweet card");
    }
    case "postar_imagem_com_legenda": {
      const COST = 4; // pricing 3x (2026-07-08): só legenda, usa a imagem do usuário
      // Imagem anexada as-is (não regenera). O LLM não conhece a URL — pega de pendingImageUrls.
      const img = (ctx.pendingImageUrls || []).find((u) => typeof u === "string" && u.startsWith("http"));
      if (!img) return { ok: false, content: "Nenhuma imagem anexada nesta mensagem. Peça ao usuário para anexar a imagem (📎) que ele quer postar." };

      const { data: creds } = await ctx.userClient.from("user_credits").select("balance").maybeSingle();
      const balance = Number(creds?.balance ?? 0);
      if (balance < COST) return { ok: false, content: `Saldo insuficiente (precisa de ${COST} créditos, você tem ${balance}). Recarregue em Perfil → Créditos.` };

      const plataforma = input.plataforma || "linkedin";
      // Tom de voz da marca (best-effort) pra a legenda sair na voz do usuário.
      let voice = "";
      try {
        const { data: uc } = await ctx.userClient.from("ai_user_context").select("business_niche, brand_voice").maybeSingle();
        if (uc) voice = `Nicho: ${uc.business_niche || "?"}. Tom de voz: ${uc.brand_voice || "profissional e acessível"}.`;
      } catch { /* opcional */ }

      const capPrompt = `Você é copywriter de redes sociais. Escreva a legenda de um post para ${plataforma === "linkedin" ? "LinkedIn" : plataforma} sobre a imagem que o usuário está postando. A imagem vai ANEXADA nesta mensagem: LEIA o que ela mostra e ancore a legenda no assunto REAL dela (não a descreva literalmente, contextualize; não invente um tema diferente do que a imagem mostra).
CONTEXTO DO USUÁRIO: ${input.contexto}
${voice}
Se for um CERTIFICADO/conquista: tom de celebração autêntica (1ª pessoa), o que aprendeu, por que importa, gratidão — sem soar arrogante. Gancho forte na 1ª linha, parágrafos curtos, CTA leve (pergunta pra engajar). ${plataforma === "linkedin" ? "Máx 3000 chars, 3-5 hashtags." : "Máx 2200 chars, 8-12 hashtags."}
Responda SOMENTE JSON: {"title":"título curto interno","caption":"a legenda completa","hashtags":["#..."]}`;
      let title = "Post com imagem", caption = "", hashtags: string[] = [];
      try {
        const r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": ctx.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          // Multimodal: o Haiku VÊ a imagem anexada pra ancorar a legenda no que ela mostra.
          body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 1200, messages: [{ role: "user", content: [{ type: "text", text: capPrompt }, { type: "image", source: { type: "url", url: img } }] }] }),
        });
        const d = await r.json();
        if (!r.ok) return { ok: false, content: `Não consegui gerar a legenda agora (${d?.error?.message || r.status}). Tente de novo.` };
        const raw = (d.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) { const p = JSON.parse(m[0]); title = p.title || title; caption = p.caption || ""; hashtags = Array.isArray(p.hashtags) ? p.hashtags : []; }
        if (!caption) caption = raw.trim();
      } catch (e: any) { return { ok: false, content: `Erro ao gerar a legenda: ${e?.message || e}` }; }

      // Salva usando a imagem ORIGINAL do usuário (image_urls + slides[0] p/ o preview do card).
      const { data: inserted, error: insErr } = await ctx.userClient.from("generated_contents").insert({
        user_id: ctx.userId,
        title,
        content_type: "post",
        caption,
        hashtags: hashtags.length ? hashtags : null,
        image_urls: [img],
        slides: [{ role: "cover", headline: "", body: "", bullets: [], image_url: img, background_image_url: img, render_mode: "user_image" }],
        slide_count: 1,
        status: "draft",
        platform: plataforma,
        visual_mode: "user_image",
        brand_id: brandId || null,
        generation_metadata: { action: "post_user_image", contexto: String(input.contexto || "").slice(0, 500) },
      }).select("id").maybeSingle();
      if (insErr || !inserted?.id) return { ok: false, content: `Não consegui salvar o post: ${insErr?.message || "erro"}.` };

      try {
        const { error: spendErr } = await ctx.userClient.rpc("spend_credits", { p_user: ctx.userId, p_amount: COST, p_generation_id: inserted.id, p_metadata: { action: "post_user_image" } });
        if (spendErr) console.error(`[agent-tools] postar_imagem_com_legenda: spend_credits FALHOU (post entregue sem cobrança) user=${ctx.userId} content=${inserted.id}:`, spendErr.message || spendErr);
      } catch (e: any) {
        console.error(`[agent-tools] postar_imagem_com_legenda: spend_credits LANÇOU user=${ctx.userId} content=${inserted.id}:`, e?.message || e);
      }

      return {
        ok: true,
        content: `Post pronto com a imagem original + legenda (content_id=${inserted.id}). Pré-visualização pronta. Confirme em 1 frase e ofereça publicar/agendar; não repita a legenda.`,
        action_result: { content_id: inserted.id, content_type: "post", platform: plataforma },
      };
    }
    case "adaptar_para_rede": {
      const COST = 4; // só legenda; reaproveita a imagem já gerada (não regenera)
      // Carrega o conteúdo que o agente já gerou nesta conversa. A imagem existe no banco — não
      // depende de anexo (era o furo: "transforme esse post em LinkedIn" caía em postar_imagem_com_legenda,
      // que exige upload, e o agente pedia pra re-anexar a imagem que ele mesmo tinha acabado de gerar).
      const SEL = "id, title, caption, hashtags, image_urls, slides, slide_count, brand_id, content_type";
      const pickImg = (row: any): string | null => {
        const arr = Array.isArray(row?.image_urls) ? row.image_urls.filter((u: any) => typeof u === "string" && u) : [];
        return arr[0] || (Array.isArray(row?.slides) && (row.slides[0]?.image_url || row.slides[0]?.background_image_url)) || null;
      };
      let src: any = null;
      if (input.contentId) {
        const { data } = await ctx.userClient.from("generated_contents").select(SEL).eq("id", input.contentId).maybeSingle();
        if (data && pickImg(data)) src = data;
      }
      // Fallback: sem id no contexto (ou id sem imagem) → pega a última geração COM imagem do usuário.
      // Resolve "adapta a última imagem" quando o content_id não circulou (ex.: conversa nova). RLS
      // garante que só vê o próprio conteúdo.
      if (!src) {
        const { data: recents } = await ctx.userClient.from("generated_contents").select(SEL)
          .order("created_at", { ascending: false }).limit(8);
        src = (recents || []).find((r: any) => pickImg(r)) || null;
      }
      if (!src) return { ok: false, content: "Você ainda não gerou nenhum conteúdo com imagem pra adaptar. Crie um post/carrossel primeiro." };
      const imgs = Array.isArray(src.image_urls) ? src.image_urls.filter((u: any) => typeof u === "string" && u) : [];
      const firstImg = pickImg(src)!;

      const { data: creds } = await ctx.userClient.from("user_credits").select("balance").maybeSingle();
      const balance = Number(creds?.balance ?? 0);
      if (balance < COST) return { ok: false, content: `Saldo insuficiente (precisa de ${COST} créditos, você tem ${balance}). Recarregue em Perfil → Créditos.` };

      const plataforma = input.plataforma || "linkedin";
      let voice = "";
      try {
        const { data: uc } = await ctx.userClient.from("ai_user_context").select("business_niche, brand_voice").maybeSingle();
        if (uc) voice = `Nicho: ${uc.business_niche || "?"}. Tom de voz: ${uc.brand_voice || "profissional e acessível"}.`;
      } catch { /* opcional */ }

      const capPrompt = `Você é copywriter de redes sociais. Adapte um conteúdo já criado para ${plataforma === "linkedin" ? "LinkedIn" : plataforma}. A imagem vai ANEXADA nesta mensagem: LEIA o texto/elementos dela e escreva a legenda sobre o que ela REALMENTE mostra. Se a imagem trata de um assunto específico, escreva sobre ESSE assunto — NUNCA troque por copy genérica do nicho. Reescreva no tom e formato da rede alvo, sem copiar a legenda original literalmente.
CONTEÚDO ORIGINAL (referência do assunto): título "${src.title || ""}"; legenda: "${String(src.caption || "").slice(0, 1500)}".
${input.ajuste ? `AJUSTE PEDIDO: ${input.ajuste}` : ""}
${voice}
Gancho forte na 1ª linha, parágrafos curtos, CTA leve. ${plataforma === "linkedin" ? "Tom profissional/educativo. Máx 3000 chars, 3-5 hashtags." : plataforma === "x" ? "Bem curto e direto. Máx 280 chars, 1-2 hashtags." : "Máx 2200 chars, 8-12 hashtags."}
Responda SOMENTE JSON: {"title":"título curto interno","caption":"a legenda completa","hashtags":["#..."]}`;
      let title = src.title || "Versão adaptada", caption = "", hashtags: string[] = [];
      try {
        const r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": ctx.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          // Multimodal: o Haiku VÊ a imagem pra a legenda falar do que ela mostra (senão vira filler do nicho — bug: infográfico "softwares travam 80%" virou legenda genérica de "consultoria").
          body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 1200, messages: [{ role: "user", content: [{ type: "text", text: capPrompt }, { type: "image", source: { type: "url", url: firstImg } }] }] }),
        });
        const d = await r.json();
        if (!r.ok) return { ok: false, content: `Não consegui gerar a legenda agora (${d?.error?.message || r.status}). Tente de novo.` };
        const raw = (d.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) { const p = JSON.parse(m[0]); title = p.title || title; caption = p.caption || ""; hashtags = Array.isArray(p.hashtags) ? p.hashtags : []; }
        if (!caption) caption = raw.trim();
      } catch (e: any) { return { ok: false, content: `Erro ao gerar a legenda: ${e?.message || e}` }; }

      // Novo rascunho reaproveitando a MESMA imagem/slides — só muda plataforma + legenda.
      const { data: inserted, error: insErr } = await ctx.userClient.from("generated_contents").insert({
        user_id: ctx.userId,
        title,
        content_type: src.content_type || "post",
        caption,
        hashtags: hashtags.length ? hashtags : null,
        image_urls: imgs.length ? imgs : [firstImg],
        slides: src.slides ?? [{ role: "cover", headline: "", body: "", bullets: [], image_url: firstImg, background_image_url: firstImg, render_mode: "user_image" }],
        slide_count: src.slide_count || (Array.isArray(src.slides) ? src.slides.length : 1) || 1,
        status: "draft",
        platform: plataforma,
        visual_mode: "user_image",
        brand_id: src.brand_id || ctx.defaultBrandId || null,
        generation_metadata: { action: "adapt_platform", source_content_id: src.id, plataforma },
      }).select("id").maybeSingle();
      if (insErr || !inserted?.id) return { ok: false, content: `Não consegui salvar a versão adaptada: ${insErr?.message || "erro"}.` };

      try {
        const { error: spendErr } = await ctx.userClient.rpc("spend_credits", { p_user: ctx.userId, p_amount: COST, p_generation_id: inserted.id, p_metadata: { action: "adapt_platform", source: src.id } });
        if (spendErr) console.error(`[agent-tools] adaptar_para_rede: spend_credits FALHOU (versão entregue sem cobrança) user=${ctx.userId} content=${inserted.id}:`, spendErr.message || spendErr);
      } catch (e: any) {
        console.error(`[agent-tools] adaptar_para_rede: spend_credits LANÇOU user=${ctx.userId} content=${inserted.id}:`, e?.message || e);
      }

      return {
        ok: true,
        content: `Versão para ${plataforma} pronta reaproveitando a mesma imagem (content_id=${inserted.id}). Pré-visualização pronta. Confirme em 1 frase e ofereça publicar/agendar; não repita a legenda.`,
        action_result: { content_id: inserted.id, content_type: src.content_type || "post", platform: plataforma },
      };
    }
    case "gerar_video": {
      const res = await fetch(`${ctx.supabaseUrl}/functions/v1/generate-video`, {
        method: "POST",
        headers: { Authorization: ctx.userAuthHeader, apikey: ctx.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ userId: ctx.userId, tema: input.tema, duration: input.duracao || 5, aspectRatio: input.formato || "9:16", brandId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.contentId) return { ok: false, content: data?.error || "Não consegui gerar o vídeo agora. Tente de novo." };
      return {
        ok: true,
        content: `Vídeo gerado (content_id=${data.contentId}). Pré-visualização pronta para o usuário. Confirme em 1 frase e ofereça publicar/agendar; não repita o conteúdo.`,
        action_result: { content_id: data.contentId, content_type: "video" },
      };
    }
    case "gerar_carrossel_editorial": {
      const fotos = (ctx.pendingImageUrls || []).filter((u) => typeof u === "string" && u.startsWith("http"));
      return genResult(await callAiChat(ctx, { message: input.tema, intent_hint: "GENERATE_EDITORIAL_CAROUSEL", format: "carousel", brandId, imageUrls: fotos, generationParams: { slideCount: fotos.length || 5 } }), "Carrossel editorial");
    }
    case "imagem_livre":
      return genResult(await callAiChat(ctx, { message: input.descricao, intent_hint: "FREE_IMAGE", model }), "Imagem");
    case "editar_imagem": {
      // O LLM não conhece a URL da foto anexada — cai pra ctx.pendingImageUrls (queixa do Felipe:
      // "não identifica imagem anexada"). Antes exigia input.foto_url, que o modelo não tinha como preencher.
      let foto = input.foto_url || (ctx.pendingImageUrls || []).find((u) => typeof u === "string" && u.startsWith("http"));
      // Gap 2: sem anexo NOVO nesta mensagem → é edição EM SEQUÊNCIA ("agora tira o texto", "deixa limpa").
      // Antes isso errava "anexe a foto de novo" mesmo a imagem tendo acabado de ser gerada. Agora cai
      // pra ÚLTIMA imagem gerada do usuário, encadeando as edições.
      if (!foto) {
        const { data: recent } = await ctx.userClient
          .from("generated_contents")
          .select("image_urls, slides")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        const arr = Array.isArray(recent?.image_urls) ? recent.image_urls.filter((u: any) => typeof u === "string" && u) : [];
        foto = arr[0] || (Array.isArray(recent?.slides) && (recent.slides[0]?.image_url || recent.slides[0]?.background_image_url)) || undefined;
      }
      if (!foto) return { ok: false, content: "Nenhuma foto anexada nesta mensagem. Peça ao usuário para anexar a foto (📎) e tente de novo." };
      return genResult(await callAiChat(ctx, { message: input.instrucao, intent_hint: "GENERATE", format: "post", brandId, model, imageUrls: [foto], replicateRef: true }), "Imagem editada");
    }
    case "editar_conteudo":
      // model: a edição usa o mesmo modelo selecionado (senão cai no default e perde qualidade vs a original).
      return genResult(await callAiChat(ctx, { message: input.instrucao, intent_hint: "EDIT_CONTENT", contentId: input.contentId, editInstruction: input.instrucao, model, generationParams: { contentId: input.contentId } }), "Conteúdo ajustado");
    case "editar_legenda": {
      const COST = 2; // só reescreve texto; NÃO regenera imagem (barato)
      const SEL = "id, title, caption, hashtags, image_urls, slides, brand_id, content_type, platform";
      const pickImg = (row: any): string | null => {
        const arr = Array.isArray(row?.image_urls) ? row.image_urls.filter((u: any) => typeof u === "string" && u) : [];
        return arr[0] || (Array.isArray(row?.slides) && (row.slides[0]?.image_url || row.slides[0]?.background_image_url)) || null;
      };
      let src: any = null;
      if (input.contentId) {
        const { data } = await ctx.userClient.from("generated_contents").select(SEL).eq("id", input.contentId).maybeSingle();
        if (data) src = data;
      }
      if (!src) {
        const { data: recents } = await ctx.userClient.from("generated_contents").select(SEL)
          .order("created_at", { ascending: false }).limit(8);
        src = (recents || [])[0] || null;
      }
      if (!src) return { ok: false, content: "Não achei um conteúdo pra reescrever a legenda. Gere algo primeiro." };

      const { data: creds } = await ctx.userClient.from("user_credits").select("balance").maybeSingle();
      const balance = Number(creds?.balance ?? 0);
      if (balance < COST) return { ok: false, content: `Saldo insuficiente (precisa de ${COST} créditos, você tem ${balance}). Recarregue em Perfil → Créditos.` };

      const plataforma = src.platform || "instagram";
      let voice = "";
      try {
        const { data: uc } = await ctx.userClient.from("ai_user_context").select("business_niche, brand_voice").maybeSingle();
        if (uc) voice = `Nicho: ${uc.business_niche || "?"}. Tom de voz: ${uc.brand_voice || "profissional e acessível"}.`;
      } catch { /* opcional */ }

      const img = pickImg(src);
      const capPrompt = `Você é copywriter de redes sociais. Reescreva SÓ a legenda de um post para ${plataforma === "linkedin" ? "LinkedIn" : plataforma}${img ? " (a imagem vai ANEXADA — leia o que ela mostra e ancore a legenda no assunto REAL dela; não invente tema diferente do que a imagem mostra)" : ""}.
LEGENDA ATUAL: "${String(src.caption || "").slice(0, 1500)}"
O QUE MUDAR (siga à risca): ${input.instrucao}
${voice}
Gancho forte na 1ª linha, parágrafos curtos, CTA leve. ${plataforma === "linkedin" ? "Máx 3000 chars, 3-5 hashtags." : plataforma === "x" ? "Bem curto. Máx 280 chars, 1-2 hashtags." : "Máx 2200 chars, 8-12 hashtags."}
Responda SOMENTE JSON: {"caption":"a legenda completa","hashtags":["#..."]}`;
      const userContent: any[] = [{ type: "text", text: capPrompt }];
      if (img) userContent.push({ type: "image", source: { type: "url", url: img } });
      let caption = "", hashtags: string[] = [];
      try {
        const r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": ctx.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 1200, messages: [{ role: "user", content: userContent }] }),
        });
        const d = await r.json();
        if (!r.ok) return { ok: false, content: `Não consegui reescrever a legenda agora (${d?.error?.message || r.status}). Tente de novo.` };
        const raw = (d.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) { const p = JSON.parse(m[0]); caption = p.caption || ""; hashtags = Array.isArray(p.hashtags) ? p.hashtags : []; }
        if (!caption) caption = raw.trim();
      } catch (e: any) { return { ok: false, content: `Erro ao reescrever a legenda: ${e?.message || e}` }; }
      if (!caption) return { ok: false, content: "A legenda voltou vazia. Tenta de novo com mais detalhe do que mudar." };

      // Atualiza NO LUGAR (mesma peça, mesma imagem) — só o texto muda. patchDeLegenda apaga as variantes
      // por rede: sem isso o publicador mandaria a variante antiga e a legenda reescrita nunca sairia.
      const { error: updErr } = await ctx.userClient.from("generated_contents")
        .update(patchDeLegenda(caption, hashtags)).eq("id", src.id);
      if (updErr) return { ok: false, content: `Não consegui salvar a nova legenda: ${updErr.message}.` };

      try {
        const { error: spendErr } = await ctx.userClient.rpc("spend_credits", { p_user: ctx.userId, p_amount: COST, p_generation_id: src.id, p_metadata: { action: "edit_caption" } });
        if (spendErr) console.error(`[agent-tools] editar_legenda: spend_credits FALHOU (legenda entregue sem cobrança) user=${ctx.userId} content=${src.id}:`, spendErr.message || spendErr);
      } catch (e: any) {
        console.error(`[agent-tools] editar_legenda: spend_credits LANÇOU user=${ctx.userId} content=${src.id}:`, e?.message || e);
      }

      return {
        ok: true,
        content: `Legenda reescrita (content_id=${src.id}) — a IMAGEM não mudou. O preview atualiza sozinho. Confirme em 1 frase; não repita a legenda inteira.`,
        action_result: { content_id: src.id, content_type: src.content_type || "post", platform: plataforma },
      };
    }
    case "definir_legenda": {
      // POR QUE EXISTE (2026-10-13): o CMO da Pulse trocou a imagem da peça #14 (agendada) e precisava da
      // MESMA legenda. Não havia como: gerar_post escreve legenda nova, editar_legenda pede à IA para
      // reescrever. A peça ficou agendada com um texto que ninguém aprovou. Aqui o texto é gravado como
      // veio: sem IA, sem crédito, sem tocar em imagem, status, data ou conta.
      if (!input?.contentId) return { ok: false, content: "Faltou o content_id. Nada foi gravado." };
      const texto = typeof input.legenda === "string" ? input.legenda : "";
      if (!texto.trim()) return { ok: false, content: "A legenda veio vazia. Nada foi gravado." };

      const { data: peca } = await ctx.userClient
        .from("generated_contents")
        .select("id, title, status, published_at, platform, scheduled_accounts, scheduled_at, caption, hashtags, platform_captions, generation_metadata")
        .eq("id", input.contentId)
        .maybeSingle();
      if (!peca) return { ok: false, content: `Conteúdo não encontrado (content_id=${input.contentId}). Nada foi gravado. Confira o id em listar_agenda.` };
      if (peca.published_at || peca.status === "published") {
        return { ok: false, content: `"${peca.title}" já foi publicado. Nada foi gravado: a legenda que está na rede só muda editando o post lá.` };
      }
      // O agendador trava a peça em "publishing" enquanto manda para a rede; mudar agora não chegaria.
      if (peca.status === "publishing") {
        return { ok: false, content: `"${peca.title}" está sendo publicado neste momento. Nada foi gravado.` };
      }

      const redes = redesDaPeca(peca);
      const acima = legendaAcimaDoLimite(texto, redes);
      if (acima) return { ok: false, content: `${acima} Nada foi gravado.` };

      // Registro do que havia antes: a legenda que IRIA AO AR (variante da rede), não só a padrão.
      const gm = peca.generation_metadata && typeof peca.generation_metadata === "object" ? peca.generation_metadata : {};
      const patch = {
        ...patchDeLegenda(texto, null),
        generation_metadata: { ...gm, legenda_anterior: { texto: legendaQueSai(peca, redes[0]), trocada_em: new Date().toISOString(), por: "definir_legenda" } },
      };
      // Os filtros de status repetem a checagem no próprio update: se o agendador pegou a peça entre a
      // leitura e a gravação, nenhuma linha muda. `.select("id")` diz o que foi gravado de fato (com RLS,
      // id de outra conta também volta vazio, sem erro).
      const { data: gravadas, error } = await ctx.userClient
        .from("generated_contents")
        .update(patch)
        .eq("id", peca.id)
        .neq("status", "publishing")
        .neq("status", "published")
        .select("id");
      if (error) return { ok: false, content: `Falha ao gravar a legenda: ${error.message}. Nada foi gravado.` };
      if (!Array.isArray(gravadas) || gravadas.length === 0) {
        return { ok: false, content: "A legenda não foi gravada (a peça pode ter entrado em publicação agora). Confira com detalhes_conteudo." };
      }

      const agendada = instanteSP(peca.status === "scheduled" ? peca.scheduled_at : null);
      return {
        ok: true,
        content: `Legenda gravada (content_id=${peca.id}). Vai ao ar exatamente como enviada em ${redes.join(" e ")}` +
          `${agendada ? `, no horário já agendado (${agendada})` : ""}. Imagem, status, data e conta não mudaram.`,
        action_result: { content_id: peca.id, platform: redes[0] },
      };
    }
    case "editar_slide": {
      const SLIDE_EDIT_COST = 10; // pricing 3x (2026-07-08): alinhado ao post (10cr)
      const idx = Math.max(0, (Number(input.slide) || 1) - 1); // usuário conta de 1
      // Checa saldo ANTES de gastar a geração (mesma fonte que spend_credits afeta: user_credits.balance).
      // Evita o furo de "gera o slide e depois descobre que não dá pra debitar".
      const { data: creds } = await ctx.userClient.from("user_credits").select("balance").maybeSingle();
      const balance = Number(creds?.balance ?? 0);
      if (balance < SLIDE_EDIT_COST) {
        return { ok: false, content: `Saldo insuficiente para refazer o slide (precisa de ${SLIDE_EDIT_COST} créditos, você tem ${balance}). Recarregue em Perfil → Créditos.` };
      }
      const { data: content } = await ctx.userClient.from("generated_contents")
        .select("id, slides, image_urls, brand_id, platform, content_type").eq("id", input.contentId).maybeSingle();
      if (!content) return { ok: false, content: "Conteúdo não encontrado." };
      const slides = Array.isArray(content.slides) ? content.slides : [];
      if (idx < 0 || idx >= slides.length) return { ok: false, content: `Esse carrossel tem ${slides.length} slide(s) — não existe o slide ${idx + 1}.` };
      const slide = slides[idx];
      // Âncora: usa a imagem de OUTRO slide como referência de estilo (consistência).
      const anchorUrl = (slides.find((s: any, j: number) => j !== idx && (s.image_url || s.background_image_url)) || {}).image_url
        || (slides.find((s: any, j: number) => j !== idx && s.background_image_url) || {}).background_image_url || null;
      let brandRefs: string[] = [];
      if (content.brand_id) {
        const { data: refs } = await ctx.userClient.from("brand_examples").select("image_url, type, content_type, created_at").eq("brand_id", content.brand_id).eq("purpose", "reference").order("created_at", { ascending: false }).limit(40);
        brandRefs = referenciasParaGerar(refs as any, "carousel", 4);
      }
      const refImgs = [anchorUrl, ...brandRefs].filter(Boolean).slice(0, 6);
      const prompt = `Você refaz UM slide de um carrossel fazendo uma EDIÇÃO PONTUAL — mexa SÓ no que o ajuste pede, preserve o resto.

>>> AJUSTE PEDIDO (é isto, exatamente, que deve mudar): "${input.instrucao}"

Conteúdo do slide (mantenha estes textos, salvo se o ajuste mandar trocá-los):
Headline: ${slide.headline || ""}${slide.body ? `\nBody: ${slide.body}` : ""}${slide.bullets?.length ? `\nBullets: ${slide.bullets.join("; ")}` : ""}
${anchorUrl ? "A 1ª imagem anexada é OUTRO slide do MESMO carrossel — replique FIELMENTE o estilo dela (paleta, tipografia, layout, fundo, clima) para ficar consistente." : ""}
REGRAS: faça EXATAMENTE o ajuste pedido, nem mais nem menos; se ele cita um elemento (cor, título, palavra, fundo), mexa só nele e preserve todo o resto. Se ambíguo, interprete de forma conservadora (a que menos altera). Texto em pt-BR impecável e legível. Responda APENAS com a imagem.`;
      const res = await fetch(`${ctx.supabaseUrl}/functions/v1/generate-slide-images`, {
        method: "POST",
        // Chave de serviço: customPrompt/model/referências são só para chamada interna, e este
        // ajuste já cobra SLIDE_EDIT_COST aqui embaixo (com o JWT do usuário, cobraria duas vezes).
        headers: { Authorization: `Bearer ${(globalThis as any).Deno?.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""}`, apikey: ctx.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: ctx.userId, model, slide, slideIndex: idx, totalSlides: slides.length,
          contentFormat: content.content_type || "carousel", platform: content.platform || "instagram",
          backgroundOnly: false, customPrompt: prompt, brandId: content.brand_id || null,
          referenceImageUrls: refImgs.length ? refImgs : undefined,
        }),
      });
      const d = await res.json().catch(() => ({}));
      const imageUrl = d.imageUrl || d.bgImageUrl;
      if (!imageUrl) return { ok: false, content: "Não consegui refazer o slide agora. Tenta de novo." };
      const newSlides = slides.map((s: any, j: number) => j === idx ? { ...s, image_url: imageUrl, background_image_url: imageUrl, render_mode: "ai_full_design" } : s);
      const imgs = Array.isArray(content.image_urls) ? [...content.image_urls] : [];
      imgs[idx] = imageUrl;
      await ctx.userClient.from("generated_contents").update({ slides: newSlides, image_urls: imgs }).eq("id", content.id);
      // Débito relevante: se spend_credits falhar, o usuário recebeu o slide e ninguém pagou — loga
      // VISÍVEL (não engole) pra rastrear o furo de gasto. A pré-checagem de saldo acima reduz, mas
      // não elimina (race), o risco de o débito falhar aqui.
      try {
        const { error: spendErr } = await ctx.userClient.rpc("spend_credits", { p_user: ctx.userId, p_amount: SLIDE_EDIT_COST, p_generation_id: content.id, p_metadata: { action: "edit_slide", slide: idx + 1 } });
        if (spendErr) console.error(`[agent-tools] editar_slide: spend_credits FALHOU (slide entregue sem cobrança) user=${ctx.userId} content=${content.id} slide=${idx + 1}:`, spendErr.message || spendErr);
      } catch (e: any) {
        console.error(`[agent-tools] editar_slide: spend_credits LANÇOU (slide entregue sem cobrança) user=${ctx.userId} content=${content.id} slide=${idx + 1}:`, e?.message || e);
      }
      return { ok: true, content: `Slide ${idx + 1} refeito no estilo dos demais — o preview atualiza sozinho.`, action_result: { content_id: content.id, content_type: content.content_type || "carousel", platform: content.platform } };
    }
    case "detalhes_conteudo": {
      const { data: c } = await ctx.userClient.from("generated_contents")
        .select("title, content_type, platform, slide_count, generation_metadata, caption, hashtags, platform_captions, image_urls, rendered_image_urls, slides, status, publish_error, scheduled_accounts, scheduled_at, published_at, brand_id").eq("id", input.contentId).maybeSingle();
      if (!c) return { ok: false, content: "Conteúdo não encontrado." };
      // Marca aplicada (2026-10-14): o agente não tinha como conferir a identidade de uma peça pronta.
      const { data: marcaDaPeca } = (c as any).brand_id
        ? await ctx.userClient.from("brands").select("id, name").eq("id", (c as any).brand_id).maybeSingle()
        : { data: null };
      const gm: any = c.generation_metadata || {};
      // A PRIMEIRA entrada (asc) é a geração original; ignora edições posteriores (edit_slide).
      const { data: led } = await ctx.userClient.from("credit_ledger")
        .select("metadata, created_at").eq("generation_id", input.contentId).eq("reason", "generation").order("created_at", { ascending: true }).limit(5);
      const genEntry = (led || []).find((e: any) => (e.metadata as any)?.action !== "edit_slide") || (led || [])[0];
      const action = (genEntry?.metadata as any)?.action as string | undefined;
      const MODEL_BY_ACTION: Record<string, string> = {
        img_gpt: "GPT-Image 2", post: "GPT-Image 2 (padrão)", carousel_slide: "GPT-Image 2 (padrão)", free_image: "GPT-Image 2",
        img_seedream: "Seedream", img_reve: "Reve", img_ideogram: "Ideogram", img_nano: "Nano Banana Pro", story: "Nano Banana Pro",
        img_qwen: "Qwen", img_imagen: "Imagen 4 Fast", img_recraft: "Recraft", img_flux: "Flux 1.1 Pro",
        tweet_card: "Satori (tweet card)", editorial_slide: "Satori + foto (editorial)", edit_slide: "edição de slide",
      };
      const modelo = action ? (MODEL_BY_ACTION[action] || action) : "padrão (GPT-Image 2)";
      // Imagem e legenda (2026-10-02): agente de fora (MCP) nao tinha como ver a arte nem o texto da peca que
      // ele mesmo gerou — o painel de conteudo da Pulse ficava sem miniatura. Linhas com prefixo fixo
      // (imagem_url= / legenda=) para quem le por programa; a legenda vem por ultimo, inteira.
      const urls = (arr: unknown) => (Array.isArray(arr) ? arr.filter((u: any) => typeof u === "string" && u.startsWith("http")) : []);
      const slideUrls = Array.isArray(c.slides) ? c.slides.map((s: any) => s?.image_url || s?.background_image_url).filter((u: any) => typeof u === "string" && u) : [];
      const imagens = [...new Set([...urls(c.rendered_image_urls), ...urls(c.image_urls), ...slideUrls])];
      // Estado e motivo da falha (2026-10-05): a peça falhava, o motivo ficava em publish_error e o agente
      // respondia "não dá para saber". A legenda é a que VAI AO AR na rede da peça (variante da rede, não a
      // padrão): o painel da Pulse mostrava um texto e o LinkedIn recebia outro.
      // Quem publica pelo agendador perde o scheduled_at (o publicador zera): a peça some de listar_agenda
      // e é por aqui, com status e publicado_em, que dá para saber que ela saiu.
      const rede = (c.scheduled_accounts as any)?.platforms?.[0] || c.platform || "instagram";
      const legenda = legendaQueSai(c, rede);
      const erroPub = motivoDaFalha(c.status, c.publish_error).replace(" · FALHOU: ", "");
      const agendadoPara = instanteSP(c.scheduled_at), publicadoEm = instanteSP(c.published_at);
      const extra = [
        linhaDaMarca(marcaDaPeca as any),
        c.status ? `status=${c.status}` : null,
        agendadoPara ? `agendado_para=${agendadoPara}` : null,
        publicadoEm ? `publicado_em=${publicadoEm}` : null,
        erroPub ? `erro_publicacao=${erroPub}` : null,
        imagens.length ? `imagem_url=${imagens[0]}` : null,
        imagens.length > 1 ? `imagens=${imagens.length}` : null,
        legenda ? `legenda=${legenda}` : null,
      ].filter(Boolean).join("\n");
      return { ok: true, content: `"${c.title || c.content_type}" — ${c.content_type}${c.slide_count ? ` (${c.slide_count} slides)` : ""}, ${c.platform || "instagram"}. Modelo de imagem: **${modelo}**.${gm.prompt ? ` Prompt: "${String(gm.prompt).slice(0, 160)}".` : ""}${extra ? `\n${extra}` : ""}` };
    }
    case "mostrar_conteudo": {
      const SEL = "id, content_type, platform, image_urls, slides";
      const hasImg = (r: any): boolean => {
        const arr = Array.isArray(r?.image_urls) ? r.image_urls.filter((u: any) => typeof u === "string" && u) : [];
        return !!(arr[0] || (Array.isArray(r?.slides) && (r.slides[0]?.image_url || r.slides[0]?.background_image_url)));
      };
      let row: any = null;
      if (input.contentId) {
        const { data } = await ctx.userClient.from("generated_contents").select(SEL).eq("id", input.contentId).maybeSingle();
        if (data) row = data;
      }
      if (!row) {
        const { data: recents } = await ctx.userClient.from("generated_contents").select(SEL)
          .order("created_at", { ascending: false }).limit(8);
        row = (recents || []).find(hasImg) || (recents || [])[0] || null;
      }
      if (!row) return { ok: false, content: "Você ainda não tem nenhum conteúdo gerado pra mostrar. Crie um post/carrossel primeiro." };
      return {
        ok: true,
        content: `Mostrando o card do conteúdo (content_id=${row.id}). O preview aparece no chat; confirme em 1 frase e ofereça publicar/agendar.`,
        action_result: { content_id: row.id, content_type: row.content_type || "post", platform: row.platform },
      };
    }
    case "replicar_post": {
      const ref = input.post_referencia_url || (ctx.pendingImageUrls || []).find((u) => typeof u === "string" && u.startsWith("http"));
      if (!ref) return { ok: false, content: "Nenhum post de referência anexado. Peça ao usuário para anexar o print (📎) e tente de novo." };
      return genResult(await callAiChat(ctx, { message: input.tema || "Recrie um post parecido com este, no estilo da marca.", intent_hint: "GENERATE", format: "post", brandId, model, imageUrls: [ref], replicateRef: true }), "Post replicado");
    }
    case "link_para_post": {
      // Antes ignorava formato/plataforma → link + "carrossel pro instagram" saía post único no
      // LinkedIn (detectado da URL). Agora honra o pedido: formato=carrossel vira GENERATE_CAROUSEL
      // via re-route de formato no ai-chat; story/post via GENERATE.
      // Rede de segurança: se o LLM esquecer 'formato', detecta na fala CRUA do usuário. "carrossel"
      // e "story" não aparecem em URLs, então é seguro (ao contrário de rede, que colide com a URL).
      const fmtSrc = `${input.formato || ""} ${ctx.userText || ""}`;
      const fmt = /carross|carrocel/i.test(fmtSrc) ? "carousel"
        : /\bstor(y|ies)\b/i.test(fmtSrc) ? "story" : "post";
      return genResult(await callAiChat(ctx, {
        message: input.url,
        intent_hint: "LINK_PARA_POST",
        format: fmt,
        platform: input.plataforma,
        brandId,
        generationParams: (fmt === "carousel" && input.slides) ? { slideCount: input.slides } : undefined,
      }), fmt === "carousel" ? "Carrossel do link" : fmt === "story" ? "Story do link" : "Post do link");
    }

    case "listar_agenda": {
      // TRÊS DEFEITOS que isto corrige, todos achados operando o calendário pelo MCP (2026-09-13):
      //  1. Não devolvia o content_id — o agente via a peça e não tinha como reagendá-la nem tirá-la.
      //  2. toLocaleString SEM timeZone: a edge roda em UTC, então "09:17" aparecia como "12:17". Quem
      //     confere a semana pelo agente via todos os horários 3 h fora e "corrigia" o que estava certo.
      //  3. Sem período: listava os 20 primeiros agendamentos de sempre, inclusive os já passados.
      const deData = input?.de ? new Date(input.de) : new Date();
      const ateData = input?.ate ? new Date(input.ate) : new Date(deData.getTime() + 30 * 86400000);
      if (isNaN(deData.getTime()) || isNaN(ateData.getTime())) {
        return { ok: false, content: "Datas inválidas. Use ISO 8601 com fuso, ex.: 2026-09-15T00:00:00-03:00." };
      }
      const { data } = await ctx.userClient
        .from("generated_contents")
        .select("id, title, content_type, scheduled_at, platform, status, publish_error, brand_id")
        .not("scheduled_at", "is", null)
        .gte("scheduled_at", deData.toISOString())
        .lte("scheduled_at", ateData.toISOString())
        .order("scheduled_at", { ascending: true })
        .limit(60);
      const noFuso = (d: Date, o: Intl.DateTimeFormatOptions) => d.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", ...o });
      const dia = (d: Date) => noFuso(d, { day: "2-digit", month: "2-digit", year: "numeric" });
      const idsMarca = [...new Set((data || []).map((c: any) => c.brand_id).filter(Boolean))];
      const { data: marcasDaAgenda } = idsMarca.length
        ? await ctx.userClient.from("brands").select("id, name").in("id", idsMarca)
        : { data: [] as any[] };
      const nomeDaMarca = new Map((marcasDaAgenda || []).map((b: any) => [b.id, b]));
      const items = (data || []).map((c: any) => {
        const quando = noFuso(new Date(c.scheduled_at), { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
        // O motivo da falha vai DEPOIS do content_id: o começo da linha é lido por programa. A marca vai
        // por último, para não separar "content_id=... · FALHOU:" (também lido por programa).
        return `• ${quando} — ${c.title || c.content_type} (${c.platform || "?"}, ${c.status}) → content_id=${c.id}${motivoDaFalha(c.status, c.publish_error)} · ${linhaDaMarca(nomeDaMarca.get(c.brand_id) as any)}`;
      }).join("\n");
      // RECORRENTES. Vivem em outra tabela e só viram peça no dia em que disparam, então esta ferramenta
      // não os mostrava: o agente via a semana "vazia" e agendava por cima de um post diário, ou dizia ao
      // usuário que não havia nada programado. Bloco à parte, DEPOIS das peças, para não mexer nas linhas
      // que são lidas por programa.
      const { data: recs } = await ctx.userClient
        .from("recurring_schedules")
        .select("id, name, platforms, days_of_week, hour_utc, active, last_error")
        .order("created_at", { ascending: false })
        .limit(20);
      const recorrentes = (recs || []).map((r: any) => linhaDoRecorrente(r)).join("\n");
      const blocoRecorrentes = recorrentes
        ? `\n\nRecorrentes (publicam sozinhos nos dias marcados; só viram peça, com content_id, no dia em que disparam):\n${recorrentes}`
        : "";
      return {
        ok: true,
        content: (items
          ? `Agenda de ${dia(deData)} a ${dia(ateData)} (horário de Brasília):\n${items}`
          : `Nada agendado entre ${dia(deData)} e ${dia(ateData)}.`) + blocoRecorrentes,
      };
    }
    case "desagendar_conteudo": {
      // Espelha EXATAMENTE o "Remover agendamento" do Calendar.tsx (handleRemoveSchedule): a peça volta
      // para approved e zera as tentativas. Dois caminhos que tiram do calendário de jeitos diferentes
      // deixariam o scheduler vendo estados que a UI nunca produz.
      if (!input?.contentId) return { ok: false, content: "Faltou o content_id. Pegue em listar_agenda." };
      const { data: peca } = await ctx.userClient
        .from("generated_contents")
        .select("id, title, status, scheduled_at, published_at")
        .eq("id", input.contentId)
        .maybeSingle();
      if (!peca) return { ok: false, content: "Conteúdo não encontrado. Confira o content_id em listar_agenda." };
      if (peca.published_at || peca.status === "published") {
        return { ok: false, content: `"${peca.title}" já foi publicado — não dá para desagendar. Para tirar do ar, apague o post direto na rede.` };
      }
      if (!peca.scheduled_at) return { ok: true, content: `"${peca.title}" já não estava no calendário.` };
      const { error } = await ctx.userClient
        .from("generated_contents")
        .update({ scheduled_at: null, status: "approved", publish_attempts: 0, publish_error: null })
        .eq("id", peca.id);
      if (error) return { ok: false, content: `Falha ao desagendar: ${error.message}` };
      const era = new Date(peca.scheduled_at).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      return { ok: true, content: `"${peca.title}" saiu do calendário (estava para ${era}, horário de Brasília). A peça continua salva; para voltar a agendar, use agendar_conteudo com content_id=${peca.id}.` };
    }
    case "listar_conexoes": {
      const res = await fetch(`${ctx.supabaseUrl}/functions/v1/connect-social`, {
        method: "POST", headers: { Authorization: ctx.userAuthHeader, apikey: ctx.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "list" }),
      });
      const d = await res.json().catch(() => ({}));
      const fora = semLeituraDasContas(d);
      if (fora) return { ok: false, content: fora };
      // O ID VAI JUNTO de propósito. Sem ele o agente ve "instagram (agessaude)" e nao tem como
      // ESCOLHER essa conta: o publicador, recebendo so a plataforma, faz
      // `connections.find(c => c.platform === tp)` e pega a PRIMEIRA da lista. Com tres Instagram,
      // um post de cardiologia cai no perfil errado.
      const lista = (d?.connections || []).filter((c: any) => c.pfm_account_id);
      if (lista.length === 0) {
        return { ok: true, content: "Nenhuma rede conectada. O usuário precisa conectar em Perfil → Conexões antes de publicar." };
      }
      // A VALIDADE VAI JUNTO (2026-10-05): até quando a conexão se sustenta sem o usuário, e VENCIDA
      // quando só reconectando. Sem isso o agente agenda numa conta morta e só descobre na falha.
      const linhas = lista.map((c: any) => linhaDaConexao(c)).join("\n");
      const porPlataforma: Record<string, number> = {};
      for (const c of lista) porPlataforma[c.platform] = (porPlataforma[c.platform] || 0) + 1;
      const duplicadas = Object.entries(porPlataforma).filter(([, n]) => n > 1).map(([p]) => p);
      const aviso = duplicadas.length
        ? `\n\nATENÇÃO: há mais de uma conta em ${duplicadas.join(" e ")}. Ao agendar, passe SEMPRE o campo \`contas\` com o id certo — e, se o usuário não disse qual perfil, PERGUNTE antes de agendar.`
        : "";
      const validade = avisoDeValidade(lista);
      return { ok: true, content: `Contas conectadas:\n${linhas}${aviso}${validade ? `\n\n${validade}` : ""}` };
    }
    case "consultar_saldo": {
      const { data } = await ctx.userClient.from("user_credits").select("balance").maybeSingle();
      return { ok: true, content: `Saldo: ${data?.balance ?? 0} créditos.` };
    }
    case "buscar_tendencias": {
      const res = await fetch(`${ctx.supabaseUrl}/functions/v1/scrape-trends`, {
        method: "POST", headers: { Authorization: ctx.userAuthHeader, apikey: ctx.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ tema: input?.tema }),
      }).catch(() => null);
      const d = res && res.ok ? await res.json().catch(() => ({})) : {};
      const list = (d?.trends || d?.data || []).slice(0, 6).map((t: any) => `• ${t.title || t.headline || t}`).join("\n");
      return { ok: true, content: list ? `Tendências:\n${list}` : "Não encontrei tendências agora." };
    }

    case "planejar_calendario": {
      // Planejamento multi-passo usa Sonnet 4.6 (mais inteligente) — isolado neste tool;
      // o resto do agente roda em Haiku. Retorna o plano pro usuário aprovar.
      const dias = Math.min(14, Math.max(1, input.dias || 7));
      const amanha = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const prompt = `Você é estrategista de conteúdo para redes sociais. Monte um plano de ${dias} dias começando em ${amanha}.
OBJETIVO: ${input.objetivo}
${input.temas ? `TEMAS/OBSERVAÇÕES: ${input.temas}` : ""}
Para cada dia dê: data (YYYY-MM-DD), tema (específico, não genérico), formato (post | carrossel | story), e um gancho curto.
Responda em português, como uma lista dia a dia clara e enxuta pro usuário aprovar. No fim, pergunte se ele quer que você gere e agende.`;
      try {
        const res = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": ctx.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1500, messages: [{ role: "user", content: prompt }] }),
        });
        const d = await res.json();
        if (!res.ok) return { ok: false, content: `Não consegui montar o plano agora (${d?.error?.message || res.status}).` };
        const text = (d.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
        return { ok: true, content: text || "Plano vazio — peça ao usuário pra detalhar o objetivo." };
      } catch (e: any) {
        return { ok: false, content: `Erro ao planejar: ${e?.message || e}` };
      }
    }

    // ── Gated (só chegam aqui DEPOIS de confirmadas pelo usuário) ──
    case "agendar_arte": {
      // A ferramenta que fecha o caso "criei 16 artes no Claude, joga tudo no calendario".
      // NAO cobra credito: nada foi gerado aqui, so guardado e agendado. Cobrar seria vender
      // armazenamento como se fosse geracao. Vale igual para video MP4 pronto e para carrossel
      // pronto (`imagens`, 2026-10-26: a Pulse gera os slides fora e agenda aqui).
      const bruta = String(input.imagem || "").trim();
      const listaImagens: string[] = Array.isArray(input.imagens)
        ? input.imagens.map((u: unknown) => String(u ?? "").trim()).filter(Boolean)
        : [];
      if (bruta && listaImagens.length) {
        return { ok: false, content: "Passe `imagem` (um arquivo) OU `imagens` (carrossel), nao os dois." };
      }
      const ehCarrossel = listaImagens.length > 0;
      if (!bruta && !ehCarrossel) return { ok: false, content: "Faltou a imagem (ou o video MP4), ou a lista `imagens` do carrossel." };
      if (ehCarrossel && listaImagens.length < CARROSSEL_MIN) {
        return { ok: false, content: `Carrossel precisa de ${CARROSSEL_MIN} a ${CARROSSEL_MAX} imagens (veio ${listaImagens.length}). Para uma imagem so, use \`imagem\`.` };
      }
      if (listaImagens.length > CARROSSEL_MAX) {
        return { ok: false, content: `Carrossel aceita no maximo ${CARROSSEL_MAX} imagens (veio ${listaImagens.length}).` };
      }

      // 1. Quando (antes de baixar ou subir qualquer coisa: data errada nao deixa arquivo orfao)
      let quando: string | null = null;
      if (input.data_hora_iso) {
        const d = new Date(input.data_hora_iso);
        if (isNaN(d.getTime())) return { ok: false, content: `Data invalida: "${input.data_hora_iso}". Use ISO 8601 com fuso, ex.: 2026-09-15T09:00:00-03:00.` };
        if (d.getTime() < Date.now()) {
          return { ok: false, content: `Essa data ja passou (${d.toLocaleString("pt-BR")}). Agende no futuro.` };
        }
        quando = d.toISOString();
      }

      // 2. Marca (por id ou por nome)
      let brandIdArte: string | null = null;
      if (input.marca) {
        const alvo = String(input.marca).trim();
        const { data: marcas } = await ctx.userClient.from("brands").select("id, name");
        const lista = marcas || [];
        const achou = lista.find((b: any) => b.id === alvo)
          || lista.find((b: any) => (b.name || "").toLowerCase() === alvo.toLowerCase())
          || lista.find((b: any) => (b.name || "").toLowerCase().includes(alvo.toLowerCase()));
        if (!achou) {
          const nomes = lista.map((b: any) => b.name).filter(Boolean).join(", ");
          return { ok: false, content: `Nao achei a marca "${alvo}". Suas marcas: ${nomes || "(nenhuma)"}.` };
        }
        brandIdArte = achou.id;
      } else {
        brandIdArte = ctx.defaultBrandId ?? null;
      }

      // 3. Conta de destino. Sem isto o publicador escolheria a primeira conta da rede. Ver resolverContas().
      const legendaArte = String(input.legenda || "").trim();
      const plataformasArte: string[] = Array.isArray(input.plataformas) ? input.plataformas.filter(Boolean) : [];
      const contasArte: string[] = Array.isArray(input.contas) ? input.contas.filter(Boolean).map(String) : [];
      // Agendado SEMPRE nasce com o perfil (2026-11-22): sem rede nem conta, vale o Instagram, e o
      // resolverContas recusa se houver mais de um perfil. Rascunho (sem data) não publica: fica sem conta.
      if (quando && !plataformasArte.length && !contasArte.length) plataformasArte.push("instagram");
      const resContas = await resolverContas(ctx, plataformasArte, contasArte);
      if (!resContas.ok) return { ok: false, content: resContas.erro };
      const contasAlvo = resContas.accountIds;

      // 3b. Colisão: dois posts no MESMO instante na MESMA conta quase sempre e o agente repetindo a
      // chamada, nao intencao. Fica DEPOIS de resolver as contas (a trava e por conta de destino: o
      // Instagram do Raul e o da Pulse podem sair juntos) e ANTES dos arquivos (recusa nao deixa orfao).
      if (quando) {
        // Sem plataforma, a linha fica com a rede padrao da coluna (instagram), que e onde o legado sai.
        const novo = destinoDoAgendamento(contasAlvo, plataformasArte, plataformasArte[0], resContas.redeDaConta);
        const colisao = await colisaoDeAgenda(ctx, quando, novo, resContas.redeDaConta);
        if (colisao) return { ok: false, content: recusaPorColisao(colisao) };
      }

      // 4. Cada arquivo vira URL publica no nosso bucket, NA ORDEM recebida (e a ordem dos slides).
      // Um por vez: baixar 10 imagens de uma vez no isolate pesaria a memoria sem ganho. O que ja esta
      // na pasta do usuario (veio do preparar_envio_imagem) fica onde esta, sem copia.
      const entradas = ehCarrossel ? listaImagens : [bruta];
      const urls: string[] = [];
      const copiados: string[] = [];
      // Falha no meio do carrossel: as copias feitas por ESTA chamada saem do bucket (arquivo do usuario fica).
      const desfaz = async () => {
        if (!copiados.length) return;
        try { await ctx.userClient.storage.from("content-images").remove(copiados); } catch (_e) { /* ignora */ }
      };
      let ehVideo = false;
      for (let i = 0; i < entradas.length; i++) {
        const rotulo = ehCarrossel ? `Imagem ${i + 1} de ${entradas.length}` : undefined;
        // Dica de tipo: vem do arquivo da conversa do ChatGPT (normalizarArquivosDaConversa, no MCP).
        const mimeDica = ehCarrossel
          ? (Array.isArray(input._mimes_imagens) ? input._mimes_imagens[i] : null)
          : (typeof input._mime_imagem === "string" ? input._mime_imagem : null);
        const lido = await lerArquivoDaArte(ctx, entradas[i], { soImagem: ehCarrossel, rotulo, mimeDica });
        if (!lido.ok) { await desfaz(); return { ok: false, content: lido.erro }; }
        ehVideo = lido.mime === "video/mp4";
        const guardado = await guardarArquivoDaArte(ctx, lido);
        if (!guardado.ok) { await desfaz(); return { ok: false, content: rotulo ? `${rotulo}: ${guardado.erro}` : guardado.erro }; }
        urls.push(guardado.url);
        if (guardado.caminho) copiados.push(guardado.caminho);
      }
      const urlPublica = urls[0];

      // 5. Cria o conteudo
      const tituloArte = String(input.titulo || "").trim()
        || legendaArte.split("\n")[0].slice(0, 70)
        || (ehCarrossel ? "Carrossel enviado pelo agente" : "Arte enviada pelo agente");
      const tipo = ehCarrossel ? "carousel" : ehVideo ? "video" : "post";

      const linha: Record<string, unknown> = {
        user_id: ctx.userId,
        title: tituloArte,
        caption: legendaArte,
        image_urls: urls,
        // Video segue o formato do generate-video: content_type "video", URL do MP4 em image_urls e em
        // generation_metadata.video_url. E o content_type que faz o publish-postforme mandar como Reel.
        // Carrossel segue o do gerar_carrossel: content_type "carousel", as imagens em ordem em image_urls
        // e em slides[] (o editor e a pre-visualizacao navegam por slides). O publish-postforme manda
        // image_urls inteiro como media do Post for Me, e o Instagram publica como carrossel.
        content_type: tipo,
        status: quando ? "scheduled" : "draft",
        scheduled_at: quando,
        brand_id: brandIdArte,
      };
      if (ehVideo) linha.generation_metadata = { video_url: urlPublica, origem: "agendar_arte" };
      if (ehCarrossel) {
        linha.slides = slidesDoCarrosselPronto(urls);
        linha.slide_count = urls.length;
        linha.visual_mode = "ai_full_design";
        linha.generation_metadata = { origem: "agendar_arte" };
      }
      if (plataformasArte.length || contasAlvo.length) {
        if (plataformasArte.length) linha.platform = plataformasArte[0];
        // accountIds PREENCHIDO: o scheduler publica exatamente nessas contas. Deixar vazio faria o
        // publicador cair no legado e escolher a primeira conta da rede — o bug que este bloco existe
        // pra evitar.
        linha.scheduled_accounts = { platforms: plataformasArte, accountIds: contasAlvo };
      }

      const { data: criado, error: insErr } = await ctx.userClient
        .from("generated_contents").insert(linha).select("id").single();
      if (insErr) {
        // Imagem orfa no bucket e lixo barato; conteudo sem imagem seria pior.
        // O arquivo reaproveitado (urlPronta) nao e apagado: e do usuario, nao desta chamada.
        await desfaz();
        return { ok: false, content: `Falha ao criar o conteudo: ${insErr.message}` };
      }

      const onde = plataformasArte.length ? ` em ${plataformasArte.join(" e ")}` : "";
      const oQue = ehCarrossel ? ` Carrossel de ${urls.length} imagens, nesta ordem.` : "";
      return {
        ok: true,
        content: quando
          ? `Agendado para ${new Date(quando).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}${onde} (horario de Brasilia).${oQue} Publica sozinho nessa hora - da pra revisar ou remover no calendario ate la. content_id=${criado.id}`
          : `Salvo como rascunho${onde}, sem data.${oQue} Agende depois com agendar_conteudo. content_id=${criado.id}`,
        action_result: {
          contentId: criado.id, imageUrl: urlPublica, scheduledAt: quando, contentType: tipo,
          ...(ehCarrossel ? { imageUrls: urls } : {}),
        },
      };
    }

    case "agendar_conteudo": {
      const dAgd = new Date(input.data_hora_iso);
      if (isNaN(dAgd.getTime())) {
        return { ok: false, content: `Data invalida: "${input.data_hora_iso}". Use ISO 8601 com fuso, ex.: 2026-06-23T09:00:00-03:00.` };
      }
      if (dAgd.getTime() < Date.now()) {
        return { ok: false, content: `Essa data ja passou (${dAgd.toLocaleString("pt-BR")}). Agende no futuro.` };
      }

      // A peça existe e é desta conta? Com RLS, um content_id errado (ou de outra conta) NÃO dá erro no
      // update: atualiza zero linhas. A ferramenta respondia "Agendado para terça às 9h" com o calendário
      // vazio — achado com o CRM de um cliente operando pelo MCP (2026-10-04).
      if (!input?.contentId) return { ok: false, content: "Faltou o content_id. NADA foi agendado." };
      const { data: pecaAgd } = await ctx.userClient
        .from("generated_contents")
        .select("id, title, status, published_at, platform, scheduled_accounts")
        .eq("id", input.contentId)
        .maybeSingle();
      if (!pecaAgd) {
        return { ok: false, content: `Conteúdo não encontrado (content_id=${input.contentId}). NADA foi agendado. Confira o id em listar_agenda ou em acompanhar_geracao.` };
      }
      // Reagendar o que já saiu publicaria a mesma peça de novo.
      if (pecaAgd.published_at || pecaAgd.status === "published") {
        return { ok: false, content: `"${pecaAgd.title}" já foi publicado. NADA foi agendado: agendar de novo publicaria a mesma peça duas vezes. Para repetir o conteúdo, gere ou adapte uma peça nova.` };
      }

      const platsAgd: string[] = Array.isArray(input.plataformas) ? input.plataformas.filter(Boolean) : [];
      const contasAgd = Array.isArray(input.contas) ? input.contas.filter(Boolean).map(String) : [];
      // Sem rede nem conta: mantém o perfil já gravado; se não houver, resolve a rede de criação
      // (recusa com a lista quando há mais de um perfil). Agendado nunca fica sem perfil (2026-11-22).
      const jaGravadas: string[] = Array.isArray((pecaAgd as any).scheduled_accounts?.accountIds)
        ? (pecaAgd as any).scheduled_accounts.accountIds.filter(Boolean) : [];
      if (!platsAgd.length && !contasAgd.length) {
        if (jaGravadas.length) contasAgd.push(...jaGravadas);
        else platsAgd.push((pecaAgd as any).platform || "instagram");
      }
      const rc = await resolverContas(ctx, platsAgd, contasAgd);
      if (!rc.ok) return { ok: false, content: rc.erro };

      // Mesma trava do agendar_arte, por conta de destino. Sem contas novas, o patch abaixo mantem as
      // que a peca ja tinha, entao o destino e o dela. A propria peca nao conta (reagendar no mesmo horario).
      const destinoAgd = rc.accountIds.length
        ? destinoDoAgendamento(rc.accountIds, platsAgd, platsAgd[0] || pecaAgd.platform, rc.redeDaConta)
        : destinoDaPeca(pecaAgd as PecaAgendada, rc.redeDaConta);
      const colisaoAgd = await colisaoDeAgenda(ctx, dAgd.toISOString(), destinoAgd, rc.redeDaConta, pecaAgd.id);
      if (colisaoAgd) return { ok: false, content: `${recusaPorColisao(colisaoAgd)} NADA foi agendado.` };

      const patch: Record<string, unknown> = {
        scheduled_at: dAgd.toISOString(),
        status: "scheduled",
        // Zera a contagem: reagendar depois de uma falha tem que poder tentar de novo, senao o
        // conteudo fica preso no filtro `publish_attempts < 3` do scheduler.
        publish_attempts: 0,
        publish_error: null,
      };
      // Mesmo formato que o Calendar do app grava, pra os dois caminhos serem indistinguiveis.
      if (rc.accountIds.length) {
        const platsGravadas = (pecaAgd as any).scheduled_accounts?.platforms;
        patch.scheduled_accounts = { platforms: platsAgd.length ? platsAgd : (Array.isArray(platsGravadas) ? platsGravadas : []), accountIds: rc.accountIds };
        if (platsAgd.length) patch.platform = platsAgd[0];
      }

      // `.select("id")` devolve as linhas GRAVADAS: sem linha, não agendou — mesmo sem erro.
      const { data: gravadas, error } = await ctx.userClient.from("generated_contents").update(patch).eq("id", input.contentId).select("id");
      if (error) return { ok: false, content: `Falha ao agendar: ${error.message}. NADA foi agendado.` };
      if (!Array.isArray(gravadas) || gravadas.length === 0) {
        return { ok: false, content: "O agendamento não foi gravado. NADA foi agendado; tente de novo." };
      }
      return { ok: true, content: `Agendado para ${dAgd.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })} (horario de Brasilia).` };
    }
    case "publicar": {
      if (!input?.contentId) return { ok: false, content: "Faltou o content_id. Nada foi publicado." };
      const { data: pecaPub } = await ctx.userClient
        .from("generated_contents")
        .select("id, title, platform, scheduled_accounts")
        .eq("id", input.contentId)
        .maybeSingle();
      if (!pecaPub) return { ok: false, content: `Conteúdo não encontrado (content_id=${input.contentId}). Nada foi publicado.` };

      // CONTA DE DESTINO. Esta ferramenta mandava só a rede, e o publicador, sem `accountIds`, usa
      // `connections.find(c => c.platform === tp)`: a PRIMEIRA conta daquela rede. Com três LinkedIn, o
      // post saía num perfil sorteado. É a mesma falha corrigida em agendar_arte e agendar_conteudo em
      // setembro; publicar tinha ficado de fora. Ordem: o que o agente passou → os perfis que o usuário
      // já tinha escolhido ao agendar esta peça → a rede de criação (que recusa se for ambígua).
      let contasPub: string[] = Array.isArray(input.contas) ? input.contas.filter(Boolean).map(String) : [];
      let platsPub: string[] = Array.isArray(input.plataformas) ? input.plataformas.filter(Boolean) : [];
      const jaEscolhidas = (pecaPub as any).scheduled_accounts?.accountIds;
      if (!contasPub.length && !platsPub.length && Array.isArray(jaEscolhidas) && jaEscolhidas.length) contasPub = jaEscolhidas.map(String);
      if (!contasPub.length && !platsPub.length) platsPub = [pecaPub.platform || "instagram"];

      // resolverContas já cobre: Post for Me fora do ar, rede sem conta, perfil ambíguo e conta vencida.
      const rcPub = await resolverContas(ctx, platsPub, contasPub);
      if (!rcPub.ok) return { ok: false, content: `${rcPub.erro} Nada foi publicado.` };

      const res = await fetch(`${ctx.supabaseUrl}/functions/v1/publish-postforme`, {
        method: "POST", headers: { Authorization: ctx.userAuthHeader, apikey: ctx.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ contentId: input.contentId, platforms: platsPub.length ? platsPub : undefined, accountIds: rcPub.accountIds }),
      });
      const d = await res.json().catch(() => ({}));
      if (d?.error) return { ok: false, content: `Falha ao publicar: ${d.error}` };
      const oks = (d?.results || []).filter((r: any) => r.success).map((r: any) => r.platform).join(", ");
      const errs = (d?.results || []).filter((r: any) => !r.success).map((r: any) => `${r.platform}: ${r.error}`).join("; ");
      return { ok: true, content: `Publicado em: ${oks || "—"}${errs ? `. Falhas: ${errs}` : ""}` };
    }

    default:
      return { ok: false, content: `Tool desconhecida: ${name}` };
  }
}
