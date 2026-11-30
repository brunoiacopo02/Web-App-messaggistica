// Festivi e mezze giornate in cui Mario non fissa (titolare 30/11/2026).
//
// - `chiusi`: niente appuntamenti in tutto il giorno. Si saltano come le domeniche nel
//   calcolo dei due giorni (`computeBookingDays`): l'agenda conta solo i giorni aperti,
//   quindi il 31/12 si fissa il 4 o il 5 gennaio (1/1 festa, 2/1 chiuso, 3/1 domenica).
// - `solo_mattina`: si fissa solo la mattina, cioè fino all'ultimo slot della fascia
//   «la mattina» che Mario già usa (`FASCE` in ore-occupate.ts: 10, 11, 12, 13).
//
// È un dato, non codice: sta in `app_settings` sotto `giorni_chiusi` e il titolare lo
// aggiorna senza deploy. Diverso da `BOOKING_BLACKOUT` (booking-blackout.ts): quella è la
// chiusura lunga di ferragosto, con le sue frasi nel prompt («siamo chiusi per la
// settimana di ferragosto»); un festivo si salta e basta, come la domenica.
import type { getSupabaseAdmin } from './supabase/admin';
import { FASCE } from './ore-occupate';

type Supa = ReturnType<typeof getSupabaseAdmin>;

export const KEY_GIORNI_CHIUSI = 'giorni_chiusi';

export type GiorniChiusi = { chiusi: readonly string[]; solo_mattina: readonly string[] };

/** Vale se in `app_settings` la chiave manca o è scritta male. */
export const GIORNI_CHIUSI_DEFAULT: GiorniChiusi = {
  chiusi: ['2026-12-08', '2026-12-25', '2026-12-26', '2027-01-01', '2027-01-02', '2027-01-06'],
  solo_mattina: ['2026-12-24', '2026-12-31'],
};

/** Ultima ora (Roma) in cui parte una call nei giorni solo mattina: l'ultimo slot della
 *  fascia «la mattina» di Mario. */
export const ULTIMA_ORA_MATTINA = Math.max(...(FASCE.find((f) => f.nome === 'la mattina')?.ore ?? [13]));

function isRealIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function listaDate(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  return v.every(isRealIsoDate) ? [...v] : null;
}

/**
 * Il valore di `app_settings.giorni_chiusi`. `null` = scritto male (anche una sola data):
 * il chiamante tiene il default, perché un errore di battitura non deve riaprire il 25/12.
 * Liste vuote valgono: è il modo di spegnere la regola senza toccare il codice.
 */
export function parseGiorniChiusi(raw: unknown): GiorniChiusi | null {
  const v = typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown; } catch { return null; } })() : raw;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!('chiusi' in o) && !('solo_mattina' in o)) return null;
  const chiusi = listaDate(o.chiusi);
  const soloMattina = listaDate(o.solo_mattina);
  if (!chiusi || !soloMattina) return null;
  return { chiusi, solo_mattina: soloMattina };
}

export const isGiornoChiuso = (iso: string, gc: GiorniChiusi): boolean => gc.chiusi.includes(iso);
/** Un giorno chiuso non è anche «solo mattina»: chiuso vince. */
export const isSoloMattina = (iso: string, gc: GiorniChiusi): boolean =>
  !isGiornoChiuso(iso, gc) && gc.solo_mattina.includes(iso);

// Copia in memoria, così i calcoli sincroni (prompt, guardie) la leggono senza await.
// La rinfresca `aggiornaGiorniChiusi` all'inizio del turno; senza lettura vale il default.
const CACHE_MS = 60_000;
let correnti: GiorniChiusi = GIORNI_CHIUSI_DEFAULT;
let lettiAt = 0;

/** I giorni chiusi in vigore adesso (l'ultima lettura, o il default). */
export function giorniChiusiCorrenti(): GiorniChiusi {
  return correnti;
}

/** Rilegge `app_settings.giorni_chiusi` (al massimo una volta al minuto). Non lancia mai:
 *  se la lettura fallisce resta l'ultimo valore buono. */
export async function aggiornaGiorniChiusi(supabase: Supa, nowMs: number = Date.now()): Promise<GiorniChiusi> {
  if (lettiAt > 0 && nowMs - lettiAt < CACHE_MS) return correnti;
  try {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', KEY_GIORNI_CHIUSI).maybeSingle();
    if (error) return correnti;
    const value = (data as { value?: unknown } | null)?.value;
    correnti = value === undefined || value === null ? GIORNI_CHIUSI_DEFAULT : parseGiorniChiusi(value) ?? GIORNI_CHIUSI_DEFAULT;
    lettiAt = nowMs;
  } catch {
    // resta quello che c'era
  }
  return correnti;
}

/** Solo per i test. */
export function _resetGiorniChiusi(): void {
  correnti = GIORNI_CHIUSI_DEFAULT;
  lettiAt = 0;
}
