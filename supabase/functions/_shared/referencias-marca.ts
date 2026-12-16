/**
 * Escolhe quais exemplos da marca vão para o modelo.
 *
 * Antes era `.limit(6)` sem ordem: com mais de 6 exemplos o banco devolvia qualquer 6, e um story podia
 * sair copiando 6 posts quadrados. Aqui o mesmo formato vem primeiro, e o mais novo antes do mais velho
 * (o estilo atual da marca é o que o dono subiu por último).
 */
export interface ExemploDeMarca {
  image_url: string;
  type?: string | null;
  content_type?: string | null;
  created_at?: string | null;
}

const formatoDo = (e: ExemploDeMarca) => String(e.type || e.content_type || "post");
const maisNovo = (a: ExemploDeMarca, b: ExemploDeMarca) =>
  String(b.created_at || "").localeCompare(String(a.created_at || ""));

/** Referências para GERAR uma peça em `formato`. */
export function referenciasParaGerar(exemplos: ExemploDeMarca[] | null | undefined, formato: string, max = 6): string[] {
  // Documento do LinkedIn é um carrossel em PDF: a referência útil é a de carrossel.
  const alvo = formato === "document" ? "carousel" : formato;
  const lista = (exemplos || []).filter((e) => !!e?.image_url);
  const iguais = lista.filter((e) => formatoDo(e) === alvo).sort(maisNovo);
  const outros = lista.filter((e) => formatoDo(e) !== alvo).sort(maisNovo);
  return [...iguais, ...outros].slice(0, max).map((e) => e.image_url);
}

/** Exemplos para ANALISAR a marca: alterna os formatos, para 10 posts não esconderem os 2 stories. */
export function exemplosParaAnalisar<T extends ExemploDeMarca>(exemplos: T[] | null | undefined, max = 10): T[] {
  const grupos = new Map<string, T[]>();
  for (const e of [...(exemplos || [])].filter((x) => !!x?.image_url).sort(maisNovo)) {
    const f = formatoDo(e);
    grupos.set(f, [...(grupos.get(f) || []), e]);
  }
  const filas = [...grupos.values()];
  const saida: T[] = [];
  for (let i = 0; saida.length < max && filas.some((f) => f.length > i); i++) {
    for (const f of filas) if (f[i] && saida.length < max) saida.push(f[i]);
  }
  return saida;
}
