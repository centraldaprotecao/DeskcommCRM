/**
 * Religa sozinho, sem QR, a sessão que o transporte derrubou.
 *
 * O vigia (`cron/channel-health`) só avisava. Muitas quedas voltam com um reinício SUAVE
 * (parar + subir, sem logout): a credencial continua no disco. Quando ela não vale mais, a
 * sessão pede QR ou cai de novo, e aí só uma pessoa com o celular resolve.
 *
 * O teto existe porque `FAILED` também pode ser bloqueio da plataforma, e insistir piora:
 * são 3 tentativas por queda, espaçadas, e depois silêncio até alguém agir ou a sessão voltar.
 *
 * `STOPPED` fica com o watchdog do worker (`session-reconciler.ts`), que já o retoma.
 * `SCAN_QR_CODE` e `STARTING` não entram: um espera o celular, o outro já está subindo.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { assertWahaConnectionIdle } from "./connect-waha";
import type { ChannelAdapter } from "./types";

/** Rodadas seguidas em FAILED em que se tenta. O cron roda a cada 5 min: na hora, +10 min e +40 min. */
export const RODADAS_DE_RELIGAR: readonly number[] = [1, 3, 9];
const TETO_DE_CONTAGEM = 10;

export interface SessaoCaida {
  id: string;
  organization_id: string;
  consecutive_health_fails?: number | null;
}

export type DesfechoReligar = "religando" | "religar_falhou" | "aguardando" | null;

/** Conta a rodada em `consecutive_health_fails` (zerada por WORKING e por toda reconexão manual) e tenta se for a vez. */
export async function religarSeForAVez(
  admin: SupabaseClient,
  sessao: SessaoCaida,
  status: string | null,
  sessionRef: string,
  adapter: Pick<ChannelAdapter, "restartSession">,
): Promise<DesfechoReligar> {
  const falhas = sessao.consecutive_health_fails ?? 0;
  const gravar = (patch: Record<string, unknown>) =>
    admin.from("channel_sessions").update(patch).eq("id", sessao.id).eq("organization_id", sessao.organization_id);

  if (status === "WORKING" && falhas > 0) await gravar({ consecutive_health_fails: 0 });
  if (status !== "FAILED" || !adapter.restartSession) return null;

  const rodada = Math.min(falhas + 1, TETO_DE_CONTAGEM);
  // Conta ANTES de tentar, e só tenta se contou: sem o registro, o teto não existiria.
  const { error } = await gravar({ consecutive_health_fails: rodada });
  if (error || rodada === falhas || !RODADAS_DE_RELIGAR.includes(rodada)) return "aguardando";

  try {
    // Alguém está pareando este número agora: não derruba o que está na tela dele.
    await assertWahaConnectionIdle(admin, sessao.organization_id, sessao.id);
    const novo = await adapter.restartSession({ sessionRef });
    await gravar({ status: novo, last_status_change_at: new Date().toISOString() });
    logger.info("[channel-health] religando sem QR", { sessionId: sessao.id, rodada, status: novo });
    return "religando";
  } catch (err) {
    logger.warn("[channel-health] não consegui religar", {
      sessionId: sessao.id,
      rodada,
      detail: err instanceof Error ? err.message : "erro",
    });
    return "religar_falhou";
  }
}
