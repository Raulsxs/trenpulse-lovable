/**
 * AgentChat (/agent) — chat agêntico isolado (Fase 2 do pivot).
 * Consome o SSE do edge function `ai-agent` (Claude Haiku 4.5 + tool-calling).
 * Mantém os `messages` no formato Anthropic (devolvidos no done/confirm_request) p/ continuidade,
 * persistidos em localStorage por usuário. Reusa o ActionCard; confirma publicar/agendar/gasto-alto
 * via ConfirmAction. NÃO toca no /chat atual.
 */
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";
import { Sparkles, Send, Loader2, Paperclip, X, Bot, Wand2, Coins, Square, Plus, Check, AlertTriangle, Image as ImageIcon, LayoutGrid, CalendarClock, ListChecks, FileText, Upload, ChevronDown, Palette, Newspaper, Smartphone, MessageSquareQuote, Linkedin, HelpCircle, PlayCircle, Film, Copy } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import ActionCard from "@/components/chat/ActionCard";
import ConfirmAction from "@/components/chat/ConfirmAction";
import QueuePanel from "@/components/chat/QueuePanel";
import FirstSteps from "@/components/onboarding/FirstSteps";
import HelpCenterModal from "@/components/onboarding/HelpCenterModal";
import CopyBrandDialog from "@/components/brand/CopyBrandDialog";
import { CONTENT_FORMATS } from "@/lib/formats";
import { escolherMarcaDeFotos } from "@/lib/fotosPessoais";
import { useCredits } from "@/hooks/useCredits";
import { useGenerationQueue } from "@/hooks/useGenerationQueue";
import { isSupportedDocument, extractDocumentText, truncateForPrompt } from "@/lib/documentExtract";

const SUPABASE_URL = "https://qdmhqxpazffmaxleyzxs.supabase.co";
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFkbWhxeHBhemZmbWF4bGV5enhzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzMxNTI0OTQsImV4cCI6MjA4ODcyODQ5NH0.HlS0S8B1iqfO0MeUIKl8xu5unlK5jx6kvtPkcRklxuo";

const TOOL_LABEL: Record<string, string> = {
  gerar_post: "Gerando post…", gerar_carrossel: "Gerando carrossel…", gerar_story: "Gerando story…",
  gerar_tweet_card: "Gerando tweet card…", gerar_carrossel_editorial: "Montando carrossel editorial…",
  imagem_livre: "Gerando imagem…", editar_imagem: "Editando a imagem…", editar_conteudo: "Ajustando o conteúdo…",
  replicar_post: "Replicando o post…", link_para_post: "Lendo o link…", listar_agenda: "Consultando a agenda…",
  editar_slide: "Refazendo o slide…", detalhes_conteudo: "Vendo os detalhes…",
  listar_conexoes: "Vendo suas conexões…", consultar_saldo: "Conferindo seu saldo…",
  buscar_tendencias: "Buscando tendências…", planejar_calendario: "Planejando o calendário…",
  agendar_conteudo: "Agendando…", publicar: "Publicando…",
};

// 3 níveis amigáveis (o leigo escolhe por benefício, não por nome de modelo). O id continua sendo
// o modelo real que o backend entende. Econômico=seedream, Padrão=gpt-image-2, Premium=nano-banana.
// 3 níveis amigáveis + o MODELO real descrito (o cliente vê que é GPT, Seedream, etc.).
// dot = cor do nível; engine = nome técnico pra transparência. id = modelo real que o backend usa.
const MODELS = [
  { id: "seedream", tier: "Econômico", engine: "Seedream 4.0", desc: "Mais posts pelo mesmo valor", dot: "bg-emerald-500" },
  { id: "gpt-image-2", tier: "Padrão", engine: "GPT-Image 2", desc: "Melhor texto e fidelidade à marca", dot: "bg-primary", recommended: true },
  { id: "nano-banana", tier: "Premium", engine: "Nano Banana Pro", desc: "Máxima qualidade — ideal 9:16", dot: "bg-fuchsia-500" },
];

interface Tool { name: string; ok?: boolean; cancelled?: boolean }
interface Action { contentId: string; contentType: any; platform?: string; refreshKey?: number }
interface Msg { id: string; role: "user" | "assistant"; text: string; tools: Tool[]; action?: Action }

// Sanea o histórico Anthropic (convo) p/ nunca mandar uma sequência que a API rejeita com 400.
// A Anthropic exige: 1º turno = user, alternância estrita user/assistant, e todo tool_use com um
// tool_result. Um turno que MORRE no meio (erro/abort/queda de conexão) deixa lixo — turno de user
// órfão (sem resposta) ou assistant com tool_use pendente. Sem isto, a PRÓXIMA mensagem empilha
// outro user → 400 em TUDO dali pra frente (foi o que travou o /agent do Maikon: 4x "Tive um
// problema" seguidos porque a conversa estava envenenada no localStorage). Cura no load + blinda o send.
export function sanitizeConvo(msgs: any[]): any[] {
  const toBlocks = (c: any) => Array.isArray(c) ? c : (typeof c === "string" && c ? [{ type: "text", text: c }] : []);
  const hasToolUse = (m: any) => Array.isArray(m?.content) && m.content.some((b: any) => b?.type === "tool_use");
  const out: any[] = [];
  for (const m of msgs) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      // Dois turnos do mesmo papel seguidos (órfão) → mescla num só (mantém alternância).
      last.content = [...toBlocks(last.content), ...toBlocks(m.content)];
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  while (out.length && out[0].role !== "user") out.shift(); // 1º turno TEM que ser user
  // Em repouso, a conversa saudável termina num assistant "completo". Remove do fim os turnos
  // incompletos: user órfão (esperando resposta que nunca veio) e assistant com tool_use pendente.
  while (out.length) {
    const last = out[out.length - 1];
    if (last.role === "user" || (last.role === "assistant" && hasToolUse(last))) out.pop();
    else break;
  }
  return out;
}

const SUGGESTIONS = [
  { icon: ImageIcon, text: "Crie um post sobre 5 sinais de burnout" },
  { icon: LayoutGrid, text: "Monte um carrossel com dicas de produtividade" },
  { icon: CalendarClock, text: "Monte um plano de conteúdo pra essa semana" },
  { icon: ListChecks, text: "O que tenho agendado essa semana?" },
];

// Atalhos sempre visíveis acima do input — os formatos mais pedidos, com custo antes do clique
// (assinatura do design: preço visível). O template termina em ": " → o usuário só completa o tema.
// Custos espelham credit_pricing (caso típico: carrossel 5 slides, editorial 4). Clicar preenche o
// input e foca; NÃO envia sozinho (o usuário escreve o tema e decide quando disparar).
// Atalhos vêm de src/lib/formats.ts (fonte única): a Central de Ajuda lê a MESMA lista, então
// mexer num formato aqui atualiza o tutorial junto. Antes eram duas listas que divergiram calado.
const QUICK_ACTIONS = CONTENT_FORMATS;

export default function AgentChat() {
  const [uiMessages, setUiMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [copyBrandOpen, setCopyBrandOpen] = useState(false);
  const [brands, setBrands] = useState<{ id: string; name: string; creation_mode?: string | null }[]>([]);
  // Modo e marca PERSISTEM entre sessões (quem prefere Econômico / uma marca fixa não re-seleciona toda vez).
  const [brandId, setBrandId] = useState<string>(() => { try { return localStorage.getItem("tp_agent_brand") || ""; } catch { return ""; } });
  const [model, setModel] = useState<string>(() => { try { return localStorage.getItem("tp_agent_model") || "gpt-image-2"; } catch { return "gpt-image-2"; } });
  const [photos, setPhotos] = useState<string[]>([]);
  // Vídeo MP4 pronto anexado (2026-11-20): não vai como imagem para o modelo (ele não enxerga vídeo),
  // vai como URL no texto, para o assistente agendar/publicar com agendar_arte. Antes o anexo só aceitava
  // imagem e documento, e o agente do Maikon que operava a tela concluiu que vídeo não dava.
  const [videos, setVideos] = useState<{ name: string; url: string }[]>([]);
  const [uploading, setUploading] = useState(false);
  // Documento (PDF/DOCX/TXT/MD) anexado como briefing — injeta o texto na próxima mensagem.
  const [doc, setDoc] = useState<{ name: string; text: string } | null>(null);
  const [extractingDoc, setExtractingDoc] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [brandOpen, setBrandOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [brandHelpOpen, setBrandHelpOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<any>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const { jobs, enqueue, cancelJob, removeJob, clearFinished, activeCount } = useGenerationQueue();
  const { balance } = useCredits();
  const location = useLocation();
  const navigate = useNavigate();
  // Prefill vindo do FeatureSpotlight ("Criar vídeo" → cai com o pedido pronto no input).
  useEffect(() => {
    const pf = (location.state as any)?.prefill;
    if (typeof pf === "string" && pf) setInput(pf);
  }, [location.state]);

  // Persiste a escolha de modo/marca pra próxima sessão.
  useEffect(() => { try { localStorage.setItem("tp_agent_model", model); } catch { /* ignore */ } }, [model]);
  useEffect(() => { try { localStorage.setItem("tp_agent_brand", brandId); } catch { /* ignore */ } }, [brandId]);

  // Atalho "Frase": a frase só sai COM a foto se a marca selecionada for de fotos pessoais e tiver foto
  // válida. As tentativas do Maikon em julho saíram "sem marca" — ninguém lembra de trocar o seletor
  // antes. Então o atalho troca sozinho, e avisa quando não há foto utilizável.
  const prepararFrase = async () => {
    const candidatas = brands.filter((b) => b.creation_mode === "photo_backgrounds");
    if (candidatas.length === 0) {
      toast("Para frase com a sua foto, crie uma marca de fotos pessoais.", {
        action: { label: "Criar marca", onClick: () => navigate("/brands/new") },
      });
      return;
    }
    const { data } = await supabase.from("brand_examples")
      .select("brand_id, image_url").eq("purpose", "background").in("brand_id", candidatas.map((b) => b.id));
    const escolha = escolherMarcaDeFotos(candidatas, (data as any[]) || [], brandId);
    if (!escolha) return;
    if (escolha.marca.id !== brandId) setBrandId(escolha.marca.id);
    if (escolha.fotos === 0) {
      toast.warning(`"${escolha.marca.name}" ainda não tem uma foto sua que funcione.`, {
        description: "Adicione suas fotos para a frase sair com você de fundo.",
        action: { label: "Adicionar fotos", onClick: () => navigate(`/brands/${escolha.marca.id}/edit`) },
      });
    } else if (escolha.marca.id !== brandId) {
      toast.success(`Usando "${escolha.marca.name}" — ${escolha.fotos} foto${escolha.fotos > 1 ? "s" : ""} sua${escolha.fotos > 1 ? "s" : ""}.`);
    }
  };

  const convo = useRef<any[]>([]);        // messages Anthropic (continuidade)
  const curId = useRef<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const storeKey = useRef<string>("");
  const toolBreak = useRef(false);   // separa texto pré/pós tool no mesmo balão
  const shownContent = useRef<Set<string>>(new Set()); // dedup ActionCard por content_id (1 card/conteúdo) — evita 2 canais realtime no mesmo content (crash)

  // "Salvar visual" cria uma marca e dispara este evento — recarrega as marcas e seleciona a nova
  // NA HORA no seletor (antes só aparecia depois de recarregar / ir em Marcas).
  useEffect(() => {
    const onBrandCreated = async (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      const { data } = await supabase.from("brands").select("id, name, creation_mode").limit(20);
      if (data) setBrands(data as any);
      if (detail.brandId) setBrandId(detail.brandId);
    };
    window.addEventListener("tp-brand-created", onBrandCreated as EventListener);
    return () => window.removeEventListener("tp-brand-created", onBrandCreated as EventListener);
  }, []);

  useEffect(() => {
    (async () => {
      const { data } = await supabase.from("brands").select("id, name, creation_mode").limit(20);
      if (data) {
        setBrands(data as any);
        // Marca persistida foi deletada? volta pra "Sem marca" (evita id fantasma no seletor).
        setBrandId((prev) => (prev && !data.some((b: any) => b.id === prev) ? "" : prev));
      }
      const { data: { user } } = await supabase.auth.getUser();
      if (user) {
        storeKey.current = `tp_agent_${user.id}`;
        try {
          const raw = localStorage.getItem(storeKey.current);
          if (raw) {
            const saved = JSON.parse(raw);
            if (Array.isArray(saved.ui)) {
              // Sanitiza estados antigos: remove ActionCards duplicados (mesmo content_id) — senão
              // a conversa salva quando havia o bug recria 2+ canais realtime e crasha na carga.
              const seen = new Set<string>();
              const cleaned = saved.ui.map((m: Msg) => {
                let action = m.action;
                if (action?.contentId) {
                  if (seen.has(action.contentId)) action = undefined;
                  else seen.add(action.contentId);
                }
                // Tool "rodando" (ok indefinido) só sobrevive se a sessão anterior foi interrompida
                // no meio. Geração NÃO retoma ao recarregar → marca como concluída pra não ficar
                // girando "Gerando imagem…" pra sempre (o bug do spinner fantasma ao voltar pra página).
                const tools = m.tools?.some((t) => t.ok === undefined)
                  ? m.tools.map((t) => (t.ok === undefined ? { ...t, ok: true } : t))
                  : m.tools;
                return { ...m, action, tools };
              });
              setUiMessages(cleaned);
              shownContent.current = seen;
            }
            // Sanea ao carregar: conversas salvas de sessões que morreram no meio ficam envenenadas
            // (turno órfão) → sem isto, a 1ª mensagem já daria 400. Cura o estado do localStorage.
            if (Array.isArray(saved.convo)) convo.current = sanitizeConvo(saved.convo);
          }
        } catch { /* ignore */ }
      }
    })();
  }, []);
  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight }); }, [uiMessages, pendingConfirm]);

  // Persiste só QUANDO o streaming termina (sending=false), via efeito — assim grava o estado JÁ
  // commitado (tool concluída + ActionCard). O persist() antigo lia uiRef.current no finally, antes
  // do React commitar os últimos eventos, salvando o frame "Gerando imagem…" → spinner fantasma.
  useEffect(() => {
    if (!storeKey.current || sending) return;
    try { localStorage.setItem(storeKey.current, JSON.stringify({ ui: uiMessages, convo: convo.current })); } catch { /* ignore */ }
  }, [uiMessages, sending]);

  const newId = () => (crypto?.randomUUID ? crypto.randomUUID() : String(Math.random()));
  const patchCur = (fn: (m: Msg) => Msg) =>
    setUiMessages((ms) => ms.map((m) => (m.id === curId.current ? fn(m) : m)));

  function handleEvent(evt: any) {
    switch (evt.type) {
      case "text": {
        const delta = evt.delta || "";
        if (toolBreak.current) {
          toolBreak.current = false;
          patchCur((m) => ({ ...m, text: m.text + (m.text && !m.text.endsWith("\n") ? "\n\n" : "") + delta }));
        } else {
          patchCur((m) => ({ ...m, text: m.text + delta }));
        }
        break;
      }
      case "tool_start":
        patchCur((m) => ({ ...m, tools: [...m.tools, { name: evt.name }] }));
        break;
      case "tool_done":
        toolBreak.current = true;
        patchCur((m) => {
          const tools = [...m.tools];
          for (let i = tools.length - 1; i >= 0; i--) if (tools[i].name === evt.name && tools[i].ok === undefined) { tools[i] = { ...tools[i], ok: evt.ok, cancelled: evt.cancelled }; break; }
          return { ...m, tools };
        });
        break;
      case "action_result":
        if (evt.action_result?.content_id) {
          const cid = evt.action_result.content_id;
          // Dedup: só 1 ActionCard por content_id (2 cards no mesmo content = 2 canais realtime = crash).
          if (!shownContent.current.has(cid)) {
            shownContent.current.add(cid);
            patchCur((m) => ({ ...m, action: { contentId: cid, contentType: evt.action_result.content_type || "post", platform: evt.action_result.platform } }));
          } else {
            // Edição reusa o mesmo content_id. NÃO cria um 2º card (2 canais realtime no mesmo content =
            // crash): MOVE o card pra a mensagem ATUAL (embaixo, à vista) e remove do lugar antigo. Antes
            // só dava refreshKey++ no card lá em cima (fora da tela) → "editou mas não mostrou o card, nem
            // soube que regenerou". Mover mantém 1 card só, refetcha o conteúdo atualizado e mostra no
            // ponto da edição.
            setUiMessages((prev) => {
              let prevKey = 0;
              const stripped = prev.map((m) => {
                if (m.action?.contentId === cid) { prevKey = m.action.refreshKey || 0; return { ...m, action: undefined }; }
                return m;
              });
              return stripped.map((m) => m.id === curId.current
                ? { ...m, action: { contentId: cid, contentType: evt.action_result.content_type || "post", platform: evt.action_result.platform, refreshKey: prevKey + 1 } }
                : m);
            });
          }
        }
        break;
      case "confirm_request":
        convo.current = evt.messages || convo.current;
        setPendingConfirm({ tool_use_id: evt.tool_use_id, name: evt.name, input: evt.input, cost: evt.cost, messages: evt.messages });
        break;
      case "done":
        if (Array.isArray(evt.messages)) convo.current = evt.messages;
        break;
      case "error":
        toast.error(evt.error || "Erro no agente");
        patchCur((m) => ({ ...m, text: m.text || "Tive um problema aqui. Tenta de novo?" }));
        break;
    }
  }

  async function streamAgent(body: any, rollbackConvo?: any[]) {
    setSending(true);
    // Referência do histórico no início. done/confirm_request TROCAM convo.current pela versão
    // canônica do servidor (nova referência). Se no fim ela continuar sendo ESTA (stream morreu
    // antes de done/confirm), o turno do usuário ficou órfão → restauramos o estado pré-envio p/
    // não envenenar a conversa. É o que garante que uma falha nunca trava as mensagens seguintes.
    const convoAtStart = convo.current;
    const ac = new AbortController();
    abortRef.current = ac;
    const aId = newId();
    curId.current = aId;
    toolBreak.current = false;
    setUiMessages((ms) => [...ms, { id: aId, role: "assistant", text: "", tools: [] }]);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) { toast.error("Faça login novamente."); return; }
      const res = await fetch(`${SUPABASE_URL}/functions/v1/ai-agent`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, apikey: ANON, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) { toast.error(`Agente indisponível (${res.status})`); return; }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = chunk.split("\n").find((l) => l.startsWith("data:"));
          if (!line) continue;
          try { handleEvent(JSON.parse(line.slice(5).trim())); } catch { /* ignore parse */ }
        }
      }
    } catch (e: any) {
      if (e?.name !== "AbortError") toast.error(e?.message || "Falha na conexão com o agente");
    } finally {
      // Rollback: stream terminou sem done/confirm_request (erro, abort, queda) → convo.current ainda
      // é a referência de início, com o turno órfão. Restaura pro estado pré-envio (histórico válido).
      if (rollbackConvo !== undefined && convo.current === convoAtStart) convo.current = rollbackConvo;
      setSending(false); // dispara o efeito de persistência com o estado final já commitado
    }
  }

  async function handleSend() {
    const text = input.trim();
    // Permite enviar só com documento anexado (sem digitar) — o briefing carrega o pedido.
    if ((!text && !doc && !videos.length) || sending) return;
    setInput("");
    const photosNow = [...photos];
    setPhotos([]);
    const docNow = doc;
    setDoc(null);
    const videosNow = [...videos];
    setVideos([]);
    // Texto que a IA vê: o digitado + o conteúdo do documento no padrão """...""" (o agente já lê isso).
    let sendText = docNow
      ? `${text || `Use o documento "${docNow.name}" como base para criar o conteúdo.`}\n\nDOCUMENTO "${docNow.name}":\n"""\n${docNow.text}\n"""`
      : text;
    // Vídeo: o assistente recebe a URL e o caminho certo. Sem data o agendar_arte grava rascunho, e
    // publicar/agendar_conteudo passam pela confirmação do app (agendar_arte com data não passaria).
    if (videosNow.length) {
      const lista = videosNow.map((v) => `- "${v.name}": ${v.url}`).join("\n");
      sendText = `${sendText || "Quero publicar este vídeo."}\n\nVÍDEO MP4 PRONTO ANEXADO (não gere nada novo):\n${lista}\n[SISTEMA: um vídeo por post. Chame agendar_arte com imagem = a URL do vídeo, a legenda e a marca, SEM data_hora_iso (vira rascunho). Depois use publicar (agora) ou agendar_conteudo (data) com o content_id devolvido. Se faltar legenda, data ou qual conta, pergunte antes. No Instagram o vídeo sai como Reel.]`;
    }
    // No balão do usuário mostramos o texto digitado + um marcador do anexo (não o texto cru gigante).
    const marcas = [...(docNow ? [`📎 ${docNow.name}`] : []), ...videosNow.map((v) => `🎬 ${v.name}`)];
    const bubble = marcas.length ? `${text}${text ? "\n\n" : ""}${marcas.join("\n")}`.trim() : text;
    setUiMessages((ms) => [...ms, { id: newId(), role: "user", text: bubble, tools: [] }]);
    const prevConvo = convo.current; // estado canônico ANTES do turno otimista — alvo do rollback se falhar
    convo.current = [...convo.current, { role: "user", content: sendText }];
    await streamAgent({ messages: convo.current, brandId: brandId || undefined, model, imageUrls: photosNow }, prevConvo);
  }

  // Enfileira o pedido atual (não espera gerar) — o worker processa um por vez no servidor.
  // Anexos (foto/doc) não vão pra fila (o job carrega só o texto do pedido); avisa e ignora.
  async function handleEnqueue() {
    const text = input.trim();
    if (!text || sending) return;
    setInput("");
    const res = await enqueue(text, { brandId: brandId || undefined, model });
    if (res.error) { toast.error("Não consegui enfileirar: " + res.error); setInput(text); return; }
    toast.success("Adicionado à fila — gerando em segundo plano.");
    setQueueOpen(true);
  }

  // "Ver" um job pronto: mostra o card do conteúdo no chat (sem regerar).
  function openContent(contentId: string) {
    setQueueOpen(false);
    shownContent.current.add(contentId); // evita dedup bloquear e não duplica canal realtime
    setUiMessages((ms) => {
      const stripped = ms.map((m) => m.action?.contentId === contentId ? { ...m, action: undefined } : m);
      return [...stripped, { id: newId(), role: "assistant", text: "Aqui está 👇", tools: [], action: { contentId, contentType: "post" as any } }];
    });
  }

  async function handleConfirm(approved: boolean) {
    const pc = pendingConfirm;
    setPendingConfirm(null);
    if (!pc) return;
    await streamAgent({ messages: pc.messages, confirm: { tool_use_id: pc.tool_use_id, name: pc.name, input: pc.input, approved } });
  }

  function handleStop() { abortRef.current?.abort(); setSending(false); }
  function handleNew() {
    abortRef.current?.abort();
    convo.current = [];
    curId.current = null;
    shownContent.current.clear();
    toolBreak.current = false;
    setUiMessages([]);
    setPendingConfirm(null); // o efeito de persistência grava o estado limpo (sending=false)
  }

  async function uploadImages(files: File[]) {
    if (!files.length) return;
    setUploading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("Não autenticado");
      const urls: string[] = [];
      for (const f of files) {
        const ext = f.name.split(".").pop() || "png";
        const path = `${user.id}/agent/${Date.now()}-${Math.round(Math.random() * 1e6)}.${ext}`;
        const { error } = await supabase.storage.from("content-images").upload(path, f, { contentType: f.type, upsert: true });
        if (error) throw error;
        urls.push(supabase.storage.from("content-images").getPublicUrl(path).data.publicUrl);
      }
      setPhotos((p) => [...p, ...urls].slice(0, 10));
    } catch (err: any) {
      toast.error("Erro no upload: " + (err.message || "tente de novo"));
    } finally {
      setUploading(false);
    }
  }

  // MP4 vai para o mesmo bucket das imagens; o Content-Type video/mp4 gravado no Storage é o que faz o
  // agendar_arte tratar o arquivo como vídeo (Reel). Teto de 50 MB: o mesmo do agendar_arte por URL.
  async function uploadVideos(files: File[]) {
    const grandes = files.filter((f) => f.size > 50 * 1024 * 1024);
    if (grandes.length) toast.error(`Vídeo acima de 50 MB não vai: ${grandes.map((f) => f.name).join(", ")}`);
    const ok = files.filter((f) => f.size <= 50 * 1024 * 1024);
    if (!ok.length) return;
    setUploading(true);
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) throw new Error("Não autenticado");
      const novos: { name: string; url: string }[] = [];
      for (const f of ok) {
        const path = `${user.id}/agent/${Date.now()}-${Math.round(Math.random() * 1e6)}.mp4`;
        const { error } = await supabase.storage.from("content-images").upload(path, f, { contentType: "video/mp4", upsert: true });
        if (error) throw error;
        novos.push({ name: f.name, url: supabase.storage.from("content-images").getPublicUrl(path).data.publicUrl });
      }
      setVideos((v) => [...v, ...novos].slice(0, 5));
      toast.success(novos.length === 1 ? "Vídeo anexado. Diga quando e onde publicar." : `${novos.length} vídeos anexados.`);
    } catch (err: any) {
      toast.error("Erro no upload do vídeo: " + (err.message || "tente de novo"));
    } finally {
      setUploading(false);
    }
  }

  async function extractDoc(file: File) {
    setExtractingDoc(true);
    try {
      const text = await extractDocumentText(file);
      if (!text) { toast.error("Não consegui extrair texto desse documento."); return; }
      setDoc({ name: file.name, text: truncateForPrompt(text) });
      toast.success(`"${file.name}" carregado como briefing`);
    } catch (err: any) {
      toast.error(err?.message || "Erro ao ler o documento");
    } finally {
      setExtractingDoc(false);
    }
  }

  // Roteia arquivos: imagens → upload (referência); documento (PDF/DOCX/TXT/MD) → briefing de texto.
  async function handleFiles(files: File[]) {
    if (!files.length) return;
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    const mp4s = files.filter((f) => f.type === "video/mp4" || /\.mp4$/i.test(f.name));
    const outrosVideos = files.filter((f) => f.type.startsWith("video/") && !mp4s.includes(f));
    const docFile = files.find(isSupportedDocument);
    if (imgs.length) await uploadImages(imgs);
    if (mp4s.length) await uploadVideos(mp4s);
    if (docFile) await extractDoc(docFile);
    if (outrosVideos.length) toast.error("Vídeo precisa ser MP4.");
    else if (!imgs.length && !mp4s.length && !docFile) toast.error("Formato não suportado. Use imagem, vídeo MP4, PDF, DOCX, TXT ou MD.");
  }

  function handleUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    if (e.target) e.target.value = "";
    handleFiles(files);
  }

  function onDragEnter(e: React.DragEvent) {
    if (!Array.from(e.dataTransfer?.types || []).includes("Files")) return;
    e.preventDefault(); dragDepth.current += 1; setDragging(true);
  }
  function onDragOver(e: React.DragEvent) {
    if (Array.from(e.dataTransfer?.types || []).includes("Files")) e.preventDefault();
  }
  function onDragLeave() { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false); }
  function onDrop(e: React.DragEvent) {
    e.preventDefault(); dragDepth.current = 0; setDragging(false);
    if (sending) return;
    handleFiles(Array.from(e.dataTransfer.files || []));
  }

  const lastId = uiMessages[uiMessages.length - 1]?.id;

  return (
    <div
      className="relative flex flex-col h-[calc(100dvh-0px)] max-w-3xl mx-auto w-full"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {dragging && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-primary/5 backdrop-blur-sm border-2 border-dashed border-primary/50 rounded-xl pointer-events-none">
          <div className="flex flex-col items-center gap-2 text-primary">
            <Upload className="w-8 h-8" />
            <p className="text-sm font-semibold">Solte aqui — imagem, vídeo MP4, PDF ou documento</p>
          </div>
        </div>
      )}
      <header className="flex items-center gap-2.5 px-3 sm:px-4 py-2.5 border-b border-border">
        <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
          <Bot className="w-[18px] h-[18px] text-primary" />
        </div>
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-1.5 text-sm font-bold leading-tight truncate">
            Assistente
            <span className="rounded-full bg-primary/10 text-primary text-[10px] font-semibold px-1.5 py-px leading-4">beta</span>
          </h1>
          <p className="text-[11px] text-muted-foreground leading-tight truncate">Eu crio no estilo da sua marca, agendo e publico.</p>
        </div>
        {balance !== null && (
          <span
            title={`${balance} créditos disponíveis`}
            className="inline-flex items-center gap-1 rounded-full border border-[hsl(var(--credit))]/25 bg-[hsl(var(--credit-bg))] px-2 py-0.5 text-[11px] font-bold leading-4 tabular-nums text-[hsl(var(--credit))] shrink-0"
          >
            <Coins className="w-3 h-3" />{balance}
          </span>
        )}
        <Button variant="ghost" size="sm" className="relative h-8 px-2 gap-1 shrink-0" onClick={() => setQueueOpen(true)} title="Fila de gerações">
          <ListChecks className="w-4 h-4" /><span className="hidden sm:inline">Fila</span>
          {activeCount > 0 && (
            <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-primary text-primary-foreground text-[10px] font-bold leading-4 text-center tabular-nums">{activeCount}</span>
          )}
        </Button>
        {uiMessages.length > 0 && (
          <Button variant="ghost" size="sm" className="h-8 px-2 gap-1 shrink-0" onClick={handleNew} title="Nova conversa"><Plus className="w-4 h-4" /><span className="hidden sm:inline">Nova</span></Button>
        )}
      </header>

      <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 sm:px-4 py-5 space-y-4">
        {uiMessages.length === 0 && (
          <div className="max-w-md mx-auto pt-8 sm:pt-12 animate-in fade-in duration-500">
            <div className="w-11 h-11 rounded-xl bg-accent/10 flex items-center justify-center mb-4 animate-in zoom-in-50 duration-500">
              <Sparkles className="w-5 h-5 text-accent" />
            </div>
            {/* "Do prompt ao feed" saiu: "prompt" é jargão e era a PRIMEIRA palavra que o usuário
                novo lia. Quem não sabe o que é prompt já começa se sentindo fora do lugar. */}
            <h2 className="text-lg font-bold leading-snug">Me diz o que postar. Eu faço o resto.</h2>
            <p className="text-sm text-muted-foreground mt-1 mb-5">Escreva o assunto em português normal. Eu crio a arte, aplico a sua marca, e publico ou agendo pra você.</p>
            <button
              type="button"
              onClick={() => setCopyBrandOpen(true)}
              className="group w-full flex items-center gap-3 rounded-xl border border-primary/40 bg-primary/[0.05] px-3.5 py-3 mb-4 text-left hover:border-primary hover:bg-primary/[0.08] transition-colors"
            >
              <span className="w-9 h-9 rounded-lg bg-primary text-primary-foreground grid place-items-center shrink-0"><Copy className="w-4 h-4" /></span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold">Copiar marca</span>
                <span className="block text-[13px] text-muted-foreground leading-snug">Suba posts que você já usa e eu sigo o mesmo padrão.</span>
              </span>
            </button>
            <FirstSteps onPickPrompt={(t) => { setInput(t); inputRef.current?.focus(); }} onCopyBrand={() => setCopyBrandOpen(true)} />
            <div className="grid sm:grid-cols-2 gap-2">
              {SUGGESTIONS.map((s, i) => {
                const Icon = s.icon;
                return (
                  <button
                    key={s.text}
                    onClick={() => setInput(s.text)}
                    style={{ animationDelay: `${100 + i * 60}ms` }}
                    className="group flex items-start gap-2.5 text-left text-[13px] leading-snug rounded-lg border border-border bg-card px-3 py-2.5 shadow-sm hover:border-primary/50 hover:bg-primary/[0.03] hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 transition-all duration-200 animate-in fade-in slide-in-from-bottom-2 fill-mode-backwards"
                  >
                    <Icon className="w-4 h-4 mt-px text-muted-foreground group-hover:text-primary group-hover:scale-110 transition-all shrink-0" />
                    <span>{s.text}</span>
                  </button>
                );
              })}
            </div>
            {/* A Central de Ajuda existia só na sidebar — passivo demais: quem é leigo não vai
                procurar ajuda, vai desistir. Puxando a porta pra dentro do fluxo, onde a dúvida nasce. */}
            <button
              onClick={() => setHelpOpen(true)}
              className="mt-3 w-full inline-flex items-center justify-center gap-1.5 text-[12px] text-muted-foreground hover:text-foreground transition-colors"
            >
              <PlayCircle className="w-3.5 h-3.5" />
              Nunca usou? Veja em 30 segundos como funciona
            </button>
          </div>
        )}
        {uiMessages.map((m) => (
          <div key={m.id} className={`animate-in fade-in slide-in-from-bottom-2 duration-300 ${m.role === "user" ? "flex justify-end" : "flex justify-start"}`}>
            <div className={m.role === "user" ? "max-w-[85%] rounded-2xl rounded-br-sm bg-primary text-primary-foreground px-3.5 py-2 text-sm whitespace-pre-wrap shadow-sm" : "max-w-[90%] sm:max-w-[88%] space-y-2"}>
              {m.role === "assistant" && m.tools.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {m.tools.map((t, i) => {
                    // Só gira se há stream ativo. Sem isso, uma tool persistida com ok indefinido
                    // (sessão interrompida) renderizaria o spinner "Gerando imagem…" pra sempre.
                    const running = sending && t.ok === undefined;
                    const failed = t.ok === false && !t.cancelled;
                    return (
                      <span
                        key={i}
                        className={
                          "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium " +
                          (running
                            ? "bg-accent/10 text-accent"
                            : failed
                            ? "bg-destructive/10 text-destructive"
                            : "bg-muted text-muted-foreground")
                        }
                      >
                        {running ? <Loader2 className="w-3 h-3 animate-spin" /> : failed ? <AlertTriangle className="w-3 h-3" /> : t.cancelled ? <X className="w-3 h-3" /> : <Check className="w-3 h-3" />}
                        {TOOL_LABEL[t.name] || t.name}{t.cancelled ? " (cancelado)" : ""}
                      </span>
                    );
                  })}
                </div>
              )}
              {m.text && (
                <div className={m.role === "assistant" ? "rounded-2xl rounded-bl-sm bg-card border border-border px-3.5 py-2 text-sm whitespace-pre-wrap" : ""}>{m.text}</div>
              )}
              {m.role === "assistant" && sending && m.id === lastId && !m.text && !m.action && m.tools.length === 0 && (
                <div className="flex items-center gap-1 rounded-2xl rounded-bl-sm bg-card border border-border px-3.5 py-3 w-fit" aria-label="Pensando">
                  <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground/60 animate-pulse" style={{ animationDelay: "0ms" }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground/60 animate-pulse" style={{ animationDelay: "150ms" }} />
                  <span className="w-1.5 h-1.5 rounded-full bg-muted-foreground/60 animate-pulse" style={{ animationDelay: "300ms" }} />
                </div>
              )}
              {m.action && (
                <ActionCard contentId={m.action.contentId} contentType={m.action.contentType} platform={m.action.platform} refreshKey={m.action.refreshKey} />
              )}
            </div>
          </div>
        ))}
        {pendingConfirm && (
          <div className="flex justify-start"><div className="max-w-[90%] sm:max-w-[88%] w-full">
            <ConfirmAction name={pendingConfirm.name} input={pendingConfirm.input} cost={pendingConfirm.cost} busy={sending} onConfirm={() => handleConfirm(true)} onCancel={() => handleConfirm(false)} />
          </div></div>
        )}
      </div>

      <div className="border-t border-border p-2.5 sm:p-3 space-y-2">
        {/* Atalhos rápidos: formatos mais pedidos, custo antes do clique. Preenche o input e foca. */}
        <div className="flex gap-1.5 overflow-x-auto pb-0.5 -mx-0.5 px-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {QUICK_ACTIONS.map((qa) => {
            const Icon = qa.icon;
            return (
              <button
                key={qa.label}
                type="button"
                disabled={sending}
                onClick={() => { setInput(qa.template); inputRef.current?.focus(); if (qa.id === "frase") prepararFrase(); }}
                title={`${qa.hint}\n\nCusta ~${qa.cost} créditos.`}
                className="group inline-flex items-center gap-1.5 h-7 shrink-0 rounded-full border border-border bg-background px-2.5 text-[12px] font-medium text-muted-foreground hover:border-primary/50 hover:text-foreground hover:bg-primary/[0.03] disabled:opacity-40 disabled:pointer-events-none transition-all"
              >
                <Icon className="w-3.5 h-3.5 shrink-0 group-hover:text-primary transition-colors" />
                <span>{qa.label}</span>
                <span className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground/70 tabular-nums"><Coins className="w-2.5 h-2.5" />{qa.cost}</span>
              </button>
            );
          })}
        </div>
        {(photos.length > 0 || videos.length > 0 || doc || extractingDoc) && (
          <div className="flex gap-2 flex-wrap items-center">
            {photos.map((u, i) => (
              <div key={i} className="relative">
                <img src={u} alt="" className="w-12 h-12 rounded-md object-cover border border-border" />
                <button onClick={() => setPhotos(photos.filter((_, j) => j !== i))} className="absolute -top-1.5 -right-1.5 bg-background border border-border rounded-full p-0.5 shadow-sm hover:text-destructive transition-colors"><X className="w-3 h-3" /></button>
              </div>
            ))}
            {videos.map((v, i) => (
              <div key={v.url} className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-border bg-card text-xs">
                <Film className="w-3.5 h-3.5 text-primary shrink-0" />
                <span className="max-w-[160px] truncate" title={v.name}>{v.name}</span>
                <button type="button" aria-label={`Remover ${v.name}`} onClick={() => setVideos(videos.filter((_, j) => j !== i))} className="hover:text-destructive transition-colors"><X className="w-3 h-3" /></button>
              </div>
            ))}
            {extractingDoc && (
              <div className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-border bg-muted/40 text-xs text-muted-foreground">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Lendo documento…
              </div>
            )}
            {doc && (
              <div className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border border-border bg-card text-xs">
                <FileText className="w-3.5 h-3.5 text-primary shrink-0" />
                <span className="max-w-[160px] truncate">{doc.name}</span>
                <button onClick={() => setDoc(null)} className="hover:text-destructive transition-colors"><X className="w-3 h-3" /></button>
              </div>
            )}
          </div>
        )}
        <div className="rounded-xl border border-border bg-card overflow-hidden focus-within:border-primary/50 transition-colors">
          <Textarea
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
            placeholder="Ex.: crie um carrossel sobre liderança e agenda pra segunda 9h"
            className="border-0 resize-none min-h-[56px] focus-visible:ring-0 rounded-none text-sm"
            disabled={sending}
          />
          <div className="flex flex-wrap items-center gap-2 px-2.5 py-2 border-t border-border/60 bg-muted/20">
            {/* Seletor de marca — SEMPRE visível (mesmo sem marca ainda), pra dar acesso a "Criar marca". */}
            <Popover open={brandOpen} onOpenChange={setBrandOpen}>
              <PopoverTrigger asChild>
                <button type="button" className="group inline-flex items-center gap-1.5 h-8 rounded-lg border border-border bg-background px-2.5 text-xs font-medium hover:border-primary/50 hover:bg-muted/40 transition-all max-w-[130px] sm:max-w-[160px]">
                  <Palette className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span className="truncate">{brands.find((b) => b.id === brandId)?.name || "Sem marca"}</span>
                  <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0 ml-auto transition-transform group-data-[state=open]:rotate-180" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" side="top" sideOffset={8} className="w-60 p-1.5 rounded-xl shadow-lg">
                <p className="px-2 py-1 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Marca aplicada</p>
                {[{ id: "", name: "Sem marca" }, ...brands].map((b) => {
                  const active = (brandId || "") === b.id;
                  return (
                    <button key={b.id || "none"} type="button" onClick={() => { setBrandId(b.id); setBrandOpen(false); }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-left transition-colors ${active ? "bg-primary/10 text-primary font-semibold" : "hover:bg-muted"}`}>
                      <span className="flex-1 truncate">{b.name}</span>
                      {active && <Check className="w-3.5 h-3.5 shrink-0" />}
                    </button>
                  );
                })}
                <div className="mt-1 pt-1 border-t border-border">
                  <button type="button" onClick={() => { setBrandOpen(false); setCopyBrandOpen(true); }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-left text-primary font-semibold hover:bg-primary/5 transition-colors">
                    <Copy className="w-3.5 h-3.5 shrink-0" /> Copiar marca dos meus posts
                  </button>
                  <button type="button" onClick={() => { setBrandOpen(false); navigate("/brands/new"); }}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-left text-primary font-semibold hover:bg-primary/5 transition-colors">
                    <Plus className="w-3.5 h-3.5 shrink-0" /> Criar marca do zero
                  </button>
                </div>
              </PopoverContent>
            </Popover>
            {/* Ajuda: o que é uma marca? (click — mobile-friendly) */}
            <Popover open={brandHelpOpen} onOpenChange={setBrandHelpOpen}>
              <PopoverTrigger asChild>
                <button type="button" aria-label="O que é uma marca?" className="inline-flex items-center justify-center h-8 w-8 rounded-lg text-muted-foreground hover:text-primary hover:bg-muted/40 transition-colors">
                  <HelpCircle className="w-4 h-4" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" side="top" sideOffset={8} className="w-72 p-3 rounded-xl shadow-lg text-xs leading-relaxed">
                <p className="font-semibold text-foreground mb-1 flex items-center gap-1.5"><Palette className="w-3.5 h-3.5 text-primary" /> O que é uma marca?</p>
                <p className="text-muted-foreground">É a <strong>identidade visual</strong> do seu conteúdo — cores, fontes, tom de voz e regras do que pode ou não aparecer. Quando você seleciona uma marca, a IA aplica tudo isso automaticamente nas gerações, pra sair no seu estilo e consistente.</p>
                <p className="text-muted-foreground mt-2">Sem marca, a IA cria com liberdade total. Com marca, fica a sua cara.</p>
                <button type="button" onClick={() => { setBrandHelpOpen(false); navigate("/brands/new"); }}
                  className="mt-2.5 inline-flex items-center gap-1.5 text-primary font-semibold hover:underline">
                  <Plus className="w-3.5 h-3.5" /> Criar minha marca
                </button>
              </PopoverContent>
            </Popover>
            {(() => {
              const sel = MODELS.find((m) => m.id === model) || MODELS[1];
              return (
                <Popover open={modelOpen} onOpenChange={setModelOpen}>
                  <PopoverTrigger asChild>
                    <button type="button" className="group inline-flex items-center gap-1.5 h-8 rounded-lg border border-border bg-background px-2.5 text-xs font-medium hover:border-primary/50 hover:bg-muted/40 transition-all">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${sel.dot}`} />
                      <span className="truncate">{sel.tier}</span>
                      <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0 transition-transform group-data-[state=open]:rotate-180" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent align="start" side="top" sideOffset={8} className="w-72 p-1.5 rounded-xl shadow-lg">
                    <p className="px-2 py-1 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Modo de geração</p>
                    {MODELS.map((m) => {
                      const active = m.id === model;
                      return (
                        <button key={m.id} type="button" onClick={() => { setModel(m.id); setModelOpen(false); }}
                          className={`flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors ${active ? "bg-primary/5 ring-1 ring-primary/20" : "hover:bg-muted"}`}>
                          <span className={`w-2.5 h-2.5 rounded-full shrink-0 mt-1 ${m.dot}`} />
                          <span className="flex-1 min-w-0">
                            <span className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-xs font-semibold text-foreground">{m.tier}</span>
                              <span className="text-[10px] text-muted-foreground">· {m.engine}</span>
                              {m.recommended && <span className="text-[9px] font-bold uppercase tracking-wide text-primary bg-primary/10 rounded px-1 py-px">rec</span>}
                            </span>
                            <span className="block text-[11px] text-muted-foreground leading-snug mt-0.5">{m.desc}</span>
                          </span>
                          {active && <Check className="w-4 h-4 text-primary shrink-0 mt-0.5" />}
                        </button>
                      );
                    })}
                    <p className="text-[11px] text-muted-foreground mt-1 mx-1 pt-2 border-t border-border">Story e vídeo usam o melhor modelo automaticamente, seja qual for o modo.</p>
                  </PopoverContent>
                </Popover>
              );
            })()}
            <label className="inline-flex items-center gap-1 h-8 text-xs text-muted-foreground border border-border rounded-md px-2 cursor-pointer hover:border-primary/40 hover:text-foreground transition-colors">
              {uploading || extractingDoc ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Paperclip className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">Anexar</span>
              <input type="file" accept="image/*,video/mp4,.mp4,.pdf,.docx,.txt,.md" multiple className="hidden" onChange={handleUpload} disabled={uploading || extractingDoc} />
            </label>
            {sending ? (
              <Button onClick={handleStop} variant="outline" size="sm" className="ml-auto h-8 gap-1.5"><Square className="w-3.5 h-3.5" /> Parar</Button>
            ) : (
              <div className="ml-auto flex items-center gap-1.5">
                <Button onClick={handleEnqueue} disabled={!input.trim()} variant="outline" size="sm" className="h-8 gap-1.5" title="Adicionar à fila — gera em segundo plano, um por vez"><ListChecks className="w-4 h-4" /><span className="hidden sm:inline">Fila</span></Button>
                <Button onClick={handleSend} disabled={!input.trim() && !doc && !videos.length} size="sm" className="h-8 gap-1.5 transition-all hover:shadow-md active:scale-95"><Send className="w-4 h-4" /> Enviar</Button>
              </div>
            )}
          </div>
        </div>
      </div>

      <QueuePanel
        open={queueOpen}
        onClose={() => setQueueOpen(false)}
        jobs={jobs}
        onCancel={cancelJob}
        onRemove={removeJob}
        onClearFinished={clearFinished}
        onView={openContent}
        onResume={(prompt) => { setQueueOpen(false); setInput(prompt); inputRef.current?.focus(); }}
      />

      <HelpCenterModal open={helpOpen} onOpenChange={setHelpOpen} />
      <CopyBrandDialog
        open={copyBrandOpen}
        onOpenChange={setCopyBrandOpen}
        onUse={(id) => { setBrandId(id); setInput("Crie um post sobre: "); setTimeout(() => inputRef.current?.focus(), 0); }}
      />
    </div>
  );
}
