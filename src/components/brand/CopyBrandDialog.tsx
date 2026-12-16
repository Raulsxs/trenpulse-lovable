import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useCreateBrand } from "@/hooks/useStudio";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Check, ImagePlus, Loader2, X } from "lucide-react";
import { toast } from "sonner";

const MAX_POSTS = 10; // teto de imagens da análise (exemplosParaAnalisar)
const MAX_MB = 10;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Chamado quando o usuário quer já criar algo com a marca copiada. */
  onUse: (brandId: string) => void;
}

interface Post { file: File; url: string }
interface Resultado { cores: string[]; elementos: string[] }

/** A proporção diz o formato: story é 9:16 (1,78). O resto entra como post. */
function formatoDaImagem(url: string): Promise<"story" | "post"> {
  return new Promise((ok) => {
    const img = new Image();
    img.onload = () => ok(img.naturalHeight / img.naturalWidth > 1.6 ? "story" : "post");
    img.onerror = () => ok("post");
    img.src = url;
  });
}

/**
 * Copiar marca em um passo: o usuário sobe posts que já fez e a marca sai pronta e selecionada no chat.
 * O assistente de marca completo (/brands/new) continua existindo para quem quer ajustar tudo à mão.
 */
export default function CopyBrandDialog({ open, onOpenChange, onUse }: Props) {
  // Silencioso: a cópia só termina depois da análise, e esta janela mostra o próprio sucesso e o próprio erro.
  const createBrand = useCreateBrand({ silencioso: true });
  const inputRef = useRef<HTMLInputElement>(null);
  const [nome, setNome] = useState("");
  const [posts, setPosts] = useState<Post[]>([]);
  const [etapa, setEtapa] = useState<"" | "enviando" | "analisando">("");
  const [erro, setErro] = useState("");
  const [resultado, setResultado] = useState<Resultado | null>(null);
  // Guarda a marca já criada: se a análise falhar, tentar de novo não cria outra nem reenvia os posts.
  const [brandId, setBrandId] = useState<string | null>(null);
  const enviados = useRef<Set<string>>(new Set());
  const ocupado = etapa !== "";

  useEffect(() => {
    if (open) return;
    setPosts((atual) => { atual.forEach((p) => URL.revokeObjectURL(p.url)); return []; });
    setNome(""); setErro(""); setResultado(null); setBrandId(null);
    enviados.current.clear();
  }, [open]);

  function adicionar(lista: FileList | null) {
    const arquivos = Array.from(lista || []);
    const validos = arquivos.filter((f) => f.type.startsWith("image/") && f.size <= MAX_MB * 1024 * 1024);
    if (validos.length < arquivos.length) toast.error(`Só entram imagens de até ${MAX_MB} MB.`);
    const cabem = validos.slice(0, MAX_POSTS - posts.length);
    if (cabem.length < validos.length) toast.error(`O limite é de ${MAX_POSTS} posts.`);
    setPosts([...posts, ...cabem.map((file) => ({ file, url: URL.createObjectURL(file) }))]);
    if (inputRef.current) inputRef.current.value = "";
  }

  async function copiar() {
    setErro("");
    try {
      setEtapa("enviando");
      let id = brandId;
      if (!id) {
        const marca = await createBrand.mutateAsync({
          name: nome.trim() || "Minha marca",
          visual_tone: "clean",
          palette: [], fonts: { headings: "Inter", body: "Inter" },
          creation_mode: "style_copy", default_visual_style: "ai_background",
        } as any);
        id = marca.id;
        setBrandId(id);
      }
      for (const p of posts) {
        if (enviados.current.has(p.url)) continue;
        const ext = (p.file.name.split(".").pop() || "png").toLowerCase().replace(/[^a-z0-9]/g, "");
        const caminho = `${id}/${crypto.randomUUID()}.${ext}`;
        const { error: upErr } = await supabase.storage.from("content-images").upload(caminho, p.file, { contentType: p.file.type });
        if (upErr) throw upErr;
        const tipo = await formatoDaImagem(p.url);
        const { error: exErr } = await supabase.from("brand_examples").insert({
          brand_id: id, purpose: "reference", type: tipo, content_type: tipo, category_mode: "auto",
          image_url: supabase.storage.from("content-images").getPublicUrl(caminho).data.publicUrl,
        } as any);
        if (exErr) throw exErr;
        enviados.current.add(p.url);
      }

      setEtapa("analisando");
      const { data, error } = await supabase.functions.invoke("analyze-brand-examples", { body: { brandId: id } });
      if (error || !data?.styleGuide) throw error || new Error("sem análise");

      const guia = data.styleGuide;
      const cores = [...new Set(Object.values(guia.brand_tokens?.palette_roles || {}))]
        .filter((c): c is string => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c));
      const fontes = guia.brand_tokens?.detected_fonts;
      // A marca nasce com valores de formulário; o que foi visto nas imagens passa a valer na tela dela.
      await supabase.from("brands").update({
        ...(cores.length ? { palette: cores } : {}),
        ...(fontes?.headings ? { fonts: { headings: fontes.headings, body: fontes.body || fontes.headings } } : {}),
      } as any).eq("id", id);

      const fixos = Array.isArray(guia.elementos_fixos) && guia.elementos_fixos.length ? guia.elementos_fixos : guia.visual_patterns;
      setResultado({ cores, elementos: (Array.isArray(fixos) ? fixos : []).filter((s: any) => typeof s === "string").slice(0, 4) });
      // O seletor do chat escuta este evento: recarrega as marcas e já seleciona a nova.
      window.dispatchEvent(new CustomEvent("tp-brand-created", { detail: { brandId: id } }));
    } catch (e: any) {
      console.error("[CopyBrandDialog]", e);
      setErro("Não consegui copiar o estilo agora. Seus posts continuam aqui: tente de novo.");
    } finally {
      setEtapa("");
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!ocupado) onOpenChange(v); }}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-md max-h-[90vh] overflow-y-auto rounded-xl">
        {resultado ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <span className="w-6 h-6 rounded-full bg-success/15 text-success grid place-items-center shrink-0"><Check className="w-4 h-4" /></span>
                Estilo copiado
              </DialogTitle>
              <DialogDescription>A marca já está selecionada. Os próximos posts seguem este padrão.</DialogDescription>
            </DialogHeader>
            {resultado.cores.length > 0 && (
              <div className="flex gap-2" aria-label="Cores da marca">
                {resultado.cores.map((c) => <span key={c} title={c} className="w-9 h-9 rounded-lg border border-border" style={{ backgroundColor: c }} />)}
              </div>
            )}
            {resultado.elementos.length > 0 && (
              <ul className="space-y-1.5 text-sm">
                {resultado.elementos.map((e) => (
                  <li key={e} className="flex gap-2"><Check className="w-4 h-4 mt-0.5 text-primary shrink-0" /><span className="min-w-0 break-words">{e}</span></li>
                ))}
              </ul>
            )}
            <Button className="w-full h-11" onClick={() => { if (brandId) onUse(brandId); onOpenChange(false); }}>
              Criar um post com esta marca
            </Button>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Copiar marca</DialogTitle>
              <DialogDescription>Suba posts que você já publicou. Eu crio os próximos no mesmo padrão.</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="copiar-marca-nome">Nome da marca</Label>
              <Input id="copiar-marca-nome" value={nome} onChange={(e) => setNome(e.target.value)} placeholder="Minha marca" maxLength={60} disabled={ocupado || !!brandId} />
            </div>
            <div className="grid grid-cols-4 gap-2">
              {posts.map((p, i) => (
                <div key={p.url} className="relative aspect-square">
                  <img src={p.url} alt={`Post ${i + 1}`} className="w-full h-full rounded-lg object-cover border border-border" />
                  {!ocupado && !enviados.current.has(p.url) && (
                    <button
                      type="button"
                      aria-label={`Remover post ${i + 1}`}
                      onClick={() => { URL.revokeObjectURL(p.url); setPosts(posts.filter((_, j) => j !== i)); }}
                      className="absolute top-1 right-1 w-8 h-8 grid place-items-center rounded-full bg-background/90 border border-border shadow-sm hover:text-destructive"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
              {posts.length < MAX_POSTS && !ocupado && (
                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed border-border text-sm text-muted-foreground hover:border-primary/50 hover:text-foreground transition-colors ${posts.length ? "aspect-square" : "col-span-4 h-32"}`}
                >
                  <ImagePlus className="w-5 h-5" />
                  {posts.length ? "Mais" : "Escolher posts"}
                </button>
              )}
            </div>
            <input ref={inputRef} type="file" accept="image/*" multiple className="hidden" aria-label="Escolher posts" onChange={(e) => adicionar(e.target.files)} />
            {posts.length > 0 && posts.length < 3 && !ocupado && (
              <p className="text-xs text-muted-foreground">Com 3 ou mais posts a cópia fica mais fiel.</p>
            )}
            {erro && <p role="alert" className="text-sm text-destructive">{erro}</p>}
            <Button className="w-full h-11 gap-2" disabled={!posts.length || ocupado} onClick={copiar}>
              {ocupado && <Loader2 className="w-4 h-4 animate-spin" />}
              {etapa === "enviando" ? "Enviando os posts…" : etapa === "analisando" ? "Lendo o seu estilo…" : erro ? "Tentar de novo" : "Copiar estilo"}
            </Button>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
