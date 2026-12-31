import { beforeEach, describe, expect, it, vi } from "vitest";

const ocupada = vi.hoisted(() => ({ valor: false }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/channels/connect-waha", () => ({
  assertWahaConnectionIdle: async () => {
    if (ocupada.valor) throw new Error("connection_in_progress");
  },
}));

import { religarSeForAVez } from "@/lib/channels/religar";

/** Banco de uma linha só: guarda o que a função grava, como a tabela faria entre as rodadas. */
function banco() {
  const linha = { id: "s1", organization_id: "o1", consecutive_health_fails: 0, status: "FAILED" };
  const filtros: string[] = [];
  let recusa = false;
  const admin = {
    from: () => ({
      update: (patch: object) => {
        const cadeia = {
          eq: (coluna: string) => {
            filtros.push(coluna);
            return cadeia;
          },
          then: (ok: (r: { error: unknown }) => unknown) => {
            if (recusa) return Promise.resolve({ error: { message: "negado" } }).then(ok);
            Object.assign(linha, patch);
            return Promise.resolve({ error: null }).then(ok);
          },
        };
        return cadeia;
      },
    }),
  };
  return { linha, filtros, admin: admin as never, recusar: () => (recusa = true) };
}

const reiniciar = vi.fn(async () => "STARTING");
const adapter = { restartSession: reiniciar };

beforeEach(() => {
  reiniciar.mockClear();
  ocupada.valor = false;
});

describe("religar sem QR", () => {
  it("tenta nas rodadas 1, 3 e 9 e depois para, por mais que continue caída", async () => {
    const b = banco();
    const tentou: number[] = [];
    for (let rodada = 1; rodada <= 60; rodada++) {
      const antes = reiniciar.mock.calls.length;
      await religarSeForAVez(b.admin, b.linha, "FAILED", "org_x", adapter);
      if (reiniciar.mock.calls.length > antes) tentou.push(rodada);
    }
    expect(tentou).toEqual([1, 3, 9]);
  });

  it("voltou: zera a conta, e a próxima queda tem as 3 tentativas de novo", async () => {
    const b = banco();
    b.linha.consecutive_health_fails = 10;
    await religarSeForAVez(b.admin, b.linha, "WORKING", "org_x", adapter);
    expect(b.linha.consecutive_health_fails).toBe(0);
    expect(await religarSeForAVez(b.admin, b.linha, "FAILED", "org_x", adapter)).toBe("religando");
  });

  it.each(["SCAN_QR_CODE", "STARTING", "STOPPED", "WORKING", null])("não mexe em %s", async (status) => {
    const b = banco();
    await religarSeForAVez(b.admin, b.linha, status, "org_x", adapter);
    expect(reiniciar).not.toHaveBeenCalled();
  });

  it("não derruba quem está pareando o número agora", async () => {
    ocupada.valor = true;
    const b = banco();
    expect(await religarSeForAVez(b.admin, b.linha, "FAILED", "org_x", adapter)).toBe("religar_falhou");
    expect(reiniciar).not.toHaveBeenCalled();
  });

  it("sem conseguir contar, não tenta: o teto depende do registro", async () => {
    const b = banco();
    b.recusar();
    await religarSeForAVez(b.admin, b.linha, "FAILED", "org_x", adapter);
    expect(reiniciar).not.toHaveBeenCalled();
  });

  it("canal sem sessão para reiniciar fica de fora, e toda escrita é da própria organização", async () => {
    const b = banco();
    expect(await religarSeForAVez(b.admin, b.linha, "FAILED", "org_x", {})).toBeNull();
    await religarSeForAVez(b.admin, b.linha, "FAILED", "org_x", adapter);
    expect(b.filtros.filter((c) => c === "organization_id").length).toBe(b.filtros.filter((c) => c === "id").length);
    expect(b.filtros).toContain("organization_id");
  });
});
