import { describe, it, expect } from "vitest";
import { podarConversa, TETO_CONVERSA, ALVO_CONVERSA } from "../../supabase/functions/_shared/janela-conversa";

const turno = (n: number, tamanho = 4000) => [
  { role: "user", content: `pedido ${n}` },
  { role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "gerar_post", input: { tema: "x" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: "r".repeat(tamanho) }] },
  { role: "assistant", content: [{ type: "text", text: `feito ${n}` }] },
];
const conversa = (n: number) => Array.from({ length: n }, (_, i) => turno(i)).flat();
const tamanho = (m: any[]) => JSON.stringify(m).length;

/** As três regras da API: começa no usuário, alterna papéis, todo tool_result tem o tool_use antes. */
function valida(m: any[]) {
  expect(m[0].role).toBe("user");
  m.forEach((x, i) => { if (i) expect(x.role).not.toBe(m[i - 1].role); });
  const vistos = new Set<string>();
  for (const x of m) for (const b of Array.isArray(x.content) ? x.content : []) {
    if (b.type === "tool_use") vistos.add(b.id);
    if (b.type === "tool_result") expect(vistos.has(b.tool_use_id)).toBe(true);
  }
}

describe("podarConversa", () => {
  it("não mexe em conversa curta", () => {
    const c = conversa(3);
    expect(podarConversa(c)).toBe(c);
  });

  it("corta a conversa longa, mantém o fim e respeita as regras da API", () => {
    const c = conversa(60);
    const r = podarConversa(c);
    valida(r);
    expect(tamanho(r)).toBeLessThan(ALVO_CONVERSA * 1.3);
    expect(r[r.length - 1]).toBe(c[c.length - 1]);
  });

  it("depois do corte há folga: as próximas mensagens não cortam de novo (preserva o cache)", () => {
    const r = podarConversa(conversa(60));
    const mais = [...r, ...turno(100), ...turno(101)];
    expect(podarConversa(mais)).toBe(mais);
  });

  it("confirmação pendente: o tool_use do fim continua na conversa", () => {
    const c = [...conversa(60), { role: "user", content: "publica" },
      { role: "assistant", content: [{ type: "tool_use", id: "pub", name: "publicar", input: {} }] }];
    const r = podarConversa(c);
    valida([...r, { role: "user", content: [{ type: "tool_result", tool_use_id: "pub", content: "ok" }] }]);
  });

  it("documento colado maior que o teto: o pedido atual vai inteiro, sem o passado", () => {
    const doc = { role: "user", content: "d".repeat(TETO_CONVERSA + 1) };
    expect(podarConversa([...conversa(5), doc])).toEqual([doc]);
  });

  it("um único turno gigante não é cortado no meio", () => {
    const c = turno(0, TETO_CONVERSA * 2);
    expect(podarConversa(c)).toBe(c);
  });
});
