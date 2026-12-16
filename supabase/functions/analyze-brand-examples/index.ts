import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { fetchVisionJson } from "../_shared/ai-gateway.ts";
import { parseLlmJson } from "../_shared/llm-json.ts";
import { exemplosParaAnalisar } from "../_shared/referencias-marca.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    );

    // getUser, nunca getClaims: regra do projeto (getClaims já devolveu o usuário errado).
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) {
      return new Response(JSON.stringify({ error: "Invalid token" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { brandId } = await req.json();
    if (!brandId) {
      return new Response(JSON.stringify({ error: "brandId is required" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`[analyze-brand-examples] Starting analysis for brand: ${brandId}`);

    // Fetch brand
    const { data: brand, error: brandError } = await supabase
      .from("brands")
      .select("*")
      .eq("id", brandId)
      .single();

    if (brandError || !brand) {
      return new Response(JSON.stringify({ error: "Brand not found" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Foto pessoal (purpose "background") é fundo, não estilo: só entra se a marca não tiver mais nada.
    const { data: todos } = await supabase
      .from("brand_examples")
      .select("image_url, description, content_type, type, subtype, purpose, created_at")
      .eq("brand_id", brandId)
      .order("created_at", { ascending: false })
      .limit(60);
    const deEstilo = (todos || []).filter((e: any) => e.purpose !== "background");
    // 10 é o teto de imagens do fetchVisionJson.
    const examples = exemplosParaAnalisar<any>(deEstilo.length ? deEstilo : todos, 10);

    if (!examples || examples.length === 0) {
      return new Response(JSON.stringify({ error: "No brand examples found. Upload at least 1 example image." }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const exampleCount = examples.length;
    const confidence = exampleCount >= 8 ? "high" : exampleCount >= 4 ? "medium" : "low";

    console.log(`[analyze-brand-examples] Found ${exampleCount} examples (confidence: ${confidence}), palette: ${JSON.stringify(brand.palette)}`);

    // (removido o check morto de LOVABLE_API_KEY — Lovable não existe mais; a visão roda no
    //  Replicate Gemini via fetchVisionJson. O throw aqui quebrava a criação de marca com 500.)

    // Build examples metadata summary
    const examplesSummary = examples.map((ex: any, i: number) => 
      `Image ${i + 1}: type=${ex.type || ex.content_type || "post"}, subtype=${ex.subtype || "none"}, description="${ex.description || "none"}"`
    ).join("\n");

    // Build multimodal message with images
    const contentParts: any[] = [
      {
        type: "text",
        text: `You are a senior brand identity analyst specializing in social media visual systems. Analyze the provided brand example images and metadata below. Return ONLY valid JSON (no markdown, no code fences).

BRAND METADATA:
- Name: ${brand.name}
- Current palette: ${JSON.stringify(brand.palette)}
- Visual tone: ${brand.visual_tone || "not set"}
- Fonts: ${JSON.stringify(brand.fonts)}
- Do rules: ${brand.do_rules || "none"}
- Don't rules: ${brand.dont_rules || "none"}
- Logo URL: ${brand.logo_url || "none"}

EXAMPLES METADATA:
${examplesSummary}

GOAL: another model will receive your analysis plus these images and must create NEW posts that look like
they came from the same designer. Describe this brand, not a generic template.

ANALYSIS INSTRUCTIONS:
1. Look ONLY at what appears in the actual images. Do NOT invent or hallucinate elements.
2. COMPARE the images with each other. What repeats in most of them is the brand signature
   ("elementos_fixos"): background, header or page marker, footer, logo position, recurring shapes, card
   and icon style, title highlight. Give position and approximate size ("faixa azul-escura de borda a
   borda no rodapé, cerca de 4% da altura").
3. What changes from post to post is the SUBJECT, not the style ("elementos_do_assunto"): photos, specific
   illustrations, page numbers, texts. List what is visible so that nobody copies it by mistake.
   With a single image you cannot compare: then put photos, people, numbers and texts here.
4. Extract exact colors from the images. If they disagree with the palette in the metadata, trust the images.
5. "text_limits": measure how much text these posts really carry, by format. Do not repeat the sample numbers.
6. "background_style" and margins: what you see, by format. Format without examples: infer from the others.
7. TIPOGRAFIA (detected_fonts): o campo "Fonts" do metadata acima é o DEFAULT DO FORMULÁRIO na
   maioria das marcas (Inter/Inter), não uma escolha do usuário — trate-o como palpite, não como
   verdade. Olhe os desenhos das letras nas imagens e diga qual fonte você reconhece. Se não der pra
   cravar, devolva a família mais próxima com confidence "low" em vez de repetir o que veio no
   metadata. Nunca ecoe "Inter" só porque estava no input.

Return this EXACT JSON structure:
{
  "style_preset": "<short_unique_id that describes THIS brand, e.g. 'navy_editorial'>",
  "confidence": "${confidence}",
  "brand_tokens": {
    "palette_roles": {
      "primary": "#hex",
      "secondary": "#hex",
      "accent": "#hex",
      "background": "#hex",
      "text_primary": "#hex",
      "text_secondary": "#hex"
    },
    "typography": {
      "headline_weight": 700,
      "body_weight": 400,
      "uppercase_headlines": false,
      "headline_alignment": "left|center",
      "body_alignment": "left|center"
    },
    "detected_fonts": {
      "headings": "<nome da fonte OU família mais próxima que você reconhece nas imagens>",
      "body": "<idem, para o texto corrido>",
      "confidence": "high|medium|low",
      "evidence": "<em pt-BR, o que te fez concluir isso: 'sem serifa geométrica, 'a' de bojo único, terminais retos'>"
    },
    "logo": {
      "preferred_position": "top-right|top-left|bottom-center|bottom-right",
      "watermark_opacity": 0.35,
      "size_hint": "small|medium"
    }
  },
  "formats": {
    "post": {
      "layout_rules": {
        "footer_height_px": 140,
        "safe_margin_px": 96,
        "background_style": "solid|gradient|image"
      },
      "text_limits": {
        "headline_chars": [35, 60],
        "body_chars": [140, 260]
      }
    },
    "story": {
      "layout_rules": {
        "safe_top_px": 220,
        "safe_bottom_px": 260,
        "safe_side_px": 90,
        "background_style": "solid|gradient|image"
      },
      "text_limits": {
        "headline_chars": [25, 45],
        "body_chars": [90, 160]
      }
    },
    "carousel": {
      "slide_roles": ["cover", "context", "insight", "insight", "closing"],
      "text_limits": {
        "headline_chars": [35, 60],
        "body_chars": [160, 260],
        "bullets_max": 5
      }
    }
  },
  "visual_patterns": [
    "describe each distinct visual pattern you observe, one per line"
  ],
  "elementos_fixos": ["<pt-BR: what repeats in every post, with position and size>"],
  "elementos_do_assunto": ["<pt-BR: what belongs to the subject of those posts and must not be copied>"],
  "do_summary": ["summarize positive rules based on examples + brand rules"],
  "dont_summary": ["summarize negative rules based on examples + brand rules"]
}

IMPORTANTE — idioma: os campos "visual_patterns", "elementos_fixos", "elementos_do_assunto", "do_summary" e
"dont_summary" são EXIBIDOS AO USUÁRIO ("O que a IA entendeu da sua marca"). Escreva esses campos em
PORTUGUÊS DO BRASIL, em frases curtas e concretas que um leigo entenda ("fundo branco com bastante
respiro", não "minimalist aesthetic with ample white space"). Os demais campos são internos e
seguem em inglês.`
      }
    ];

    const imagesToSend = examples;
    for (const example of imagesToSend) {
      contentParts.push({
        type: "image_url",
        image_url: { url: example.image_url }
      });
    }

    // VISÃO REAL: as imagens precisam CHEGAR ao modelo. fetchAI/fetchClaude descartavam imagens
    // (tratam tudo como texto) → style_guide saía sem ver a marca. fetchVisionJson usa Claude
    // multimodal via ANTHROPIC_API_KEY (key nossa, dedicada).
    const textPrompt = contentParts.find((p: any) => p.type === "text")?.text || "";
    const imageUrls = imagesToSend.map((e: any) => e.image_url).filter(Boolean);
    const vision = await fetchVisionJson(textPrompt, imageUrls, { maxTokens: 8192 }); // JSON do style_guide é grande

    if (!vision.ok) {
      console.error(`[analyze-brand-examples] vision error: ${vision.status}`);
      if (vision.status === 429) {
        return new Response(JSON.stringify({ error: "Rate limit, tente novamente em alguns minutos." }), {
          status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      throw new Error(`Vision gateway error: ${vision.status}`);
    }

    const rawContent = vision.text;
    console.log(`[analyze-brand-examples] vision response length: ${rawContent.length}`);

    const styleGuide = parseLlmJson<any>(rawContent);
    if (!styleGuide) {
      console.error("[analyze-brand-examples] Could not parse JSON from:", rawContent.substring(0, 500));
      throw new Error("Failed to parse style guide from AI response");
    }
    // O gerador antigo (generate-content) escolhe template por esta lista e, sem ela, cai nos templates de
    // onda, que não são da marca. "generic_free" é o neutro dele.
    for (const f of Object.values(styleGuide.formats || {}) as any[]) {
      if (f && typeof f === "object") f.recommended_templates = ["generic_free"];
    }
    console.log(`[analyze-brand-examples] Style preset: ${styleGuide.style_preset}, confidence: ${styleGuide.confidence}`);

    // Save to brands with version tracking
    const currentVersion = brand.style_guide_version || 0;
    const patch: Record<string, unknown> = {
      style_guide: styleGuide,
      style_guide_version: currentVersion + 1,
      style_guide_updated_at: new Date().toISOString(),
    };

    // ── Semear FAÇA / NÃO FAÇA quando o usuário nunca escreveu nada ──
    // O style_guide sempre carregou essas regras, mas elas ficavam invisíveis: a aba "Regras para
    // IA" aparecia VAZIA mesmo com a análise pronta, e a conclusão natural era "o sistema não
    // entendeu minha marca". Escrever no campo torna visível o que já estava valendo.
    //
    // SÓ preenche o que está vazio. Sobrescrever regra escrita à mão seria apagar uma decisão do
    // usuário com um palpite de modelo — e agora que a regra dele tem precedência no prompt
    // (brand-context), apagá-la mudaria o resultado da geração de verdade.
    const asText = (arr: unknown): string =>
      Array.isArray(arr) ? arr.filter((s) => typeof s === "string" && s.trim()).join("\n") : "";
    if (!String(brand.do_rules || "").trim()) {
      const t = asText(styleGuide.do_summary);
      if (t) patch.do_rules = t;
    }
    if (!String(brand.dont_rules || "").trim()) {
      const t = asText(styleGuide.dont_summary);
      if (t) patch.dont_rules = t;
    }

    const { error: updateError } = await supabase
      .from("brands")
      .update(patch)
      .eq("id", brandId);

    if (updateError) {
      console.error("[analyze-brand-examples] DB update error:", updateError);
      throw new Error("Failed to save style guide");
    }

    console.log(`[analyze-brand-examples] Style guide v${currentVersion + 1} saved for brand ${brand.name}`);

    return new Response(JSON.stringify({
      success: true,
      styleGuide,
      version: currentVersion + 1,
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (error) {
    console.error("[analyze-brand-examples] error:", error);
    return new Response(JSON.stringify({
      error: error instanceof Error ? error.message : "Unknown error"
    }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
