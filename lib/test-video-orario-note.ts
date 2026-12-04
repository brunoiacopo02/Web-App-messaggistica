/**
 * Note alle Conferme del test «video all'orario scelto» (titolare 03/12/2026).
 *
 * Le Conferme devono sapere A CHE ORA il lead riceve il video, per chiamarlo dopo e
 * accertarsi che l'abbia visto, e vedere lo stato del video sempre aggiornato. Si usa il
 * canale di sempre delle note bot → CRM (`inviaNotaAlCrm`, esito NOTA): nel CRM diventa un
 * evento BOT_NOTE in timeline e, sui lead in APPOINTMENT, la campanella «📋 Nota dal
 * Fissatore» alle Conferme.
 *
 * Ogni nota ha la sua etichetta in maiuscolo prima di « — » (🎬 VIDEO PROGRAMMATO,
 * 🎬 VIDEO INVIATO, ✅ VIDEO SÌ, ❌ VIDEO NO): per il bot sono quattro TIPI diversi
 * (`tipoNota`), quindi la regola «una nota per tipo ogni 2 ore» non ne mangia una con
 * l'altra; per il CRM hanno prime frasi diverse, quindi notifiche distinte.
 * Solo braccio test. Mai bloccante: un errore resta in event_log.
 */
import { inviaNotaAlCrm } from './bot-outcome';
import { alertUnaVolta } from './alert-una-volta';
import { oraRoma, romeDayKey } from './rome-time';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Supa = { from: (t: string) => any };

/** Minuti dopo l'invio da cui ha senso chiamare: il video dura 20 minuti. */
export const MINUTI_DOPO_INVIO = 20;

const GIORNI = ['dom', 'lun', 'mar', 'mer', 'gio', 'ven', 'sab'];

/** «gio 4/12 alle 21:00» (Roma). */
export function quandoBreve(ms: number): string {
  const [, m, d] = romeDayKey(new Date(ms)).split('-').map(Number);
  const wd = new Date(`${romeDayKey(new Date(ms))}T12:00:00Z`).getUTCDay();
  return `${GIORNI[wd]} ${d}/${m} alle ${oraRoma(new Date(ms))}`;
}

const chiamaDopo = (invioMs: number) => oraRoma(new Date(invioMs + MINUTI_DOPO_INVIO * 60_000));

export function notaProgrammato(invioMs: number, origine: 'lead' | 'lead_aggiustato' | 'ripiego'): string {
  const come = origine === 'lead' ? "all'orario scelto da lui"
    : origine === 'lead_aggiustato' ? "all'orario utile più vicino a quello che ha chiesto"
      : 'non ha risposto su quando guardarlo';
  return `🎬 VIDEO PROGRAMMATO — lo riceve ${quandoBreve(invioMs)} (${come}), chiamare dopo le ${chiamaDopo(invioMs)} per verificare che l'abbia visto`;
}

export function notaInviato(invioMs: number, scadeMs: number, ripiego: boolean): string {
  const perche = ripiego ? ', non aveva risposto su quando guardarlo' : '';
  return `🎬 VIDEO INVIATO — ${quandoBreve(invioMs)} (link attivo fino alle ${oraRoma(new Date(scadeMs))}${perche}), chiamare dopo le ${chiamaDopo(invioMs)} per verificare che l'abbia visto`;
}

export function notaVisto(alMs: number, come: 'link' | 'chat', parole?: string | null): string {
  const fonte = come === 'link' ? 'ha aperto il link del video' : `ha scritto in chat${parole ? ` «${parole.slice(0, 120)}»` : ' che l\'ha visto'}`;
  return `✅ VIDEO SÌ — visto alle ${oraRoma(new Date(alMs))} di ${quandoBreve(alMs).split(' alle ')[0]} (${fonte})`;
}

export function notaNonAperto(scadeMs: number): string {
  return `❌ VIDEO NO — non aperto: il link è scaduto ${quandoBreve(scadeMs)} senza essere aperto e non ha scritto FATTO`;
}

export function notaNonVisto(parole: string): string {
  return `❌ VIDEO NO — ha scritto in chat: «${parole.slice(0, 200)}»`;
}

export function notaNonInviato(motivo: string): string {
  const m = motivo === 'finestra_chiusa' || motivo === 'nessun_orario'
    ? 'non si è potuto mandare (WhatsApp non lo permetteva più, il lead non scrive da troppo)'
    : motivo === 'call_passata' ? 'non è partito prima della call' : 'non è partito';
  return `❌ VIDEO NO — il link del video ${m}`;
}

/**
 * Manda la nota. `unaVolta` = chiave per mandarla una sola volta per chat (VIDEO SÌ,
 * VIDEO NO): il lucchetto e' un evento `video_test_nota_<chiave>` in event_log.
 */
export async function notaVideoAlleConferme(
  supabase: Supa,
  args: { conversationId: number; crmLeadId: string | null; testo: string; unaVolta?: string },
): Promise<boolean> {
  const { conversationId, crmLeadId, testo } = args;
  const secret = process.env.BOT_WEBHOOK_SECRET;
  if (!crmLeadId || !secret) return false;
  try {
    if (args.unaVolta) {
      const prima = await alertUnaVolta(supabase, {
        type: `video_test_nota_${args.unaVolta}`,
        conversationId,
        level: 'info',
        payload: { crmLeadId, nota: testo },
        message: `[test-video] conv ${conversationId}: nota alle Conferme «${testo.slice(0, 60)}»`,
      });
      if (!prima) return false;
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await inviaNotaAlCrm(supabase as any, conversationId, crmLeadId, testo, undefined, secret);
    if (!r.sent) {
      await supabase.from('event_log').insert({
        type: 'video_test_nota_non_inviata',
        payload: { conversationId, crmLeadId, nota: testo, errore: r.error ?? null, status: r.status ?? null } as never,
        message: `[test-video] conv ${conversationId}: nota video non arrivata al CRM (${r.error ?? r.status ?? '?'})`,
        level: 'warn',
      });
    }
    return r.sent;
  } catch {
    return false;
  }
}
