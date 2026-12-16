import { useState } from "react";
import { ImageOff, Play } from "lucide-react";
import { isVideoUrl } from "@/lib/slideUtils";
import { cn } from "@/lib/utils";

interface MediaThumbProps {
  src?: string | null;
  alt?: string;
  className?: string;
  /** "cover" preenche a moldura; "contain" mostra a arte inteira, sem cortar. */
  fit?: "cover" | "contain";
  /** Liga os controles de tocar (prévia grande). Sem isso, o vídeo vira miniatura com ícone. */
  controls?: boolean;
}

/**
 * Mostra a mídia de um conteúdo, imagem OU vídeo. `image_urls` guarda os dois (Reel é .mp4), e um
 * <img> apontando para .mp4 aparece como ícone de imagem quebrada. Arquivo que não carrega também
 * vira um ícone neutro, nunca o ícone quebrado do navegador.
 */
export default function MediaThumb({ src, alt = "", className, fit = "cover", controls = false }: MediaThumbProps) {
  // Guarda QUAL url falhou: se a arte for trocada, a nova tenta carregar de novo.
  const [falhou, setFalhou] = useState<string | null>(null);
  const encaixe = fit === "cover" ? "object-cover" : "object-contain";

  if (!src || falhou === src) {
    return (
      <div className={cn("w-full h-full bg-muted flex items-center justify-center", className)} role="img" aria-label={alt || "Prévia indisponível"}>
        <ImageOff className="w-1/3 h-1/3 max-w-6 max-h-6 text-muted-foreground/60" />
      </div>
    );
  }

  if (isVideoUrl(src)) {
    return (
      <div className={cn("relative w-full h-full bg-black", className)}>
        {/* #t=0.1: sem um instante definido o Safari e o Chrome do celular mostram quadro preto. */}
        <video
          src={controls ? src : `${src}#t=0.1`}
          className={cn("w-full h-full", encaixe)}
          controls={controls}
          muted={!controls}
          playsInline
          preload="metadata"
          aria-label={alt || "Vídeo"}
          onError={() => setFalhou(src)}
        />
        {!controls && (
          <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <span className="rounded-full bg-black/60 p-1"><Play className="w-3 h-3 text-white fill-white" /></span>
          </span>
        )}
      </div>
    );
  }

  // draggable={false} é o que faz o arrastar do calendário funcionar de primeira: sem isso o navegador
  // inicia o drag NATIVO da imagem (payload = URL do arquivo) e o drop chega sem o id do conteúdo.
  return (
    <img
      src={src}
      alt={alt}
      draggable={false}
      loading="lazy"
      className={cn("w-full h-full", encaixe, className)}
      onError={() => setFalhou(src)}
    />
  );
}
