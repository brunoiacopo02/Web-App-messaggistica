/**
 * Freno delle aperture database sulla qualita' dei numeri (titolare 30/11/2026).
 *
 * Regola: se 4 o piu' numeri WhatsApp sono a qualita' LOW, si fermano TUTTE le aperture
 * database su TUTTI i numeri: i database del marketing (coda marketing, `database: true`)
 * e quelli dei pool del CRM (`pool`, contratto v1.19). Il fermo resta finche' TUTTI i
 * numeri non sono HIGH per 4 giorni di fila, poi riparte da solo. Isteresi: una volta
 * scattato, il fermo resta anche se i LOW scendono sotto la soglia.
 * Chat gia' aperte, risposte, agende, lead evergreen e Black Friday NON si fermano: il
 * freno sta solo in `enrollDatabaseLead`.
 *
 * Numeri che contano (per lo scatto e per i giorni tutti HIGH): quelli che il cron della
 * qualita' legge (primario + secondari) e che sono nel giro, cioe' con tetto > 0 in
 * `tetti_numeri`, PIU' quelli fermati dal cron stesso (in pausa, o il primario uscito):
 * un numero che va LOW viene messo a tetto 0 proprio dal cron, e se smettesse di contare
 * il freno non arriverebbe mai a 4. Restano fuori solo i numeri messi a tetto 0 da una
 * persona (dismessi). Lo 0042 conta anche se e' fuori dai database: e' attivo e la sua
 * qualita' pesa sull'account come quella degli altri.
 *
 * "LOW" = l'ultima lettura valida del numero (`qualita_numeri_stato.ultime`) e' LOW e
 * chiude una fila di almeno `letture_low` letture cattive (`cattiveDiFila`, la stessa
 * regola della pausa del cron: due letture fra 1 e 24 ore l'una dall'altra; titolare
 * 30/11/2026: una lettura isolata e' un falso allarme che costerebbe 4 giorni). "Giorni
 * tutti HIGH" = giorni consecutivi, oggi compreso, in cui la lettura peggiore del giorno
 * (`storico`) e' HIGH per ognuno di quei numeri: la stessa base di `rientro_primario`
 * (GIORNI_HIGH_PER_RIENTRO). Un giorno senza lettura o con un MEDIUM/LOW spezza la serie.
 *
 * Impostazioni in `app_settings.database_bot.freno`:
 * - `soglia_low` (default 4): quanti numeri LOW fanno scattare il fermo;
 * - `giorni_high` (default 4): giorni di fila tutti HIGH per il rientro;
 * - `letture_low` (default 2): letture cattive di fila perche' un LOW conti;
 * - `disattivato: true`: interruttore d'emergenza, l'arruolamento ignora il fermo (il
 *   cron continua a calcolarlo e a scriverlo, cosi' riaccendendo la rete lo stato e' giusto).
 *
 * Stato in `app_settings.database_freno` = `{ attivo, dal, motivo, ... }`, scritto dal
 * cron qualita-numeri solo al cambio, con gli eventi `database_freno_scattato` e
 * `database_freno_rientrato`. `valutaFreno` e' pura (test in freno-database.test.ts).
 */
import type { getSupabaseAdmin } from './supabase/admin';
import { piuGiorni, soloNumero, type Qualita, type StatoQualita } from './qualita-numeri';

type Supa = ReturnType<typeof getSupabaseAdmin>;

export const KEY_FRENO = 'database_freno';
export const SOGLIA_LOW_DEFAULT = 4;
export const GIORNI_HIGH_DEFAULT = 4;
export const LETTURE_LOW_DEFAULT = 2;
/** Lo storico della qualita' tiene 21 giorni: oltre non si conta. */
const GIORNI_MAX_SERIE = 21;

export type SettingsFreno = { disattivato: boolean; sogliaLow: number; giorniHigh: number; lettureLow: number };

export type StatoFreno = {
  attivo: boolean;
  /** Giorno (YYYY-MM-DD, Roma) dello scatto; null se mai scattato o rientrato. */
  dal: string | null;
  motivo: string | null;
  /** I numeri LOW allo scatto. */
  numeriLow?: string[];
  /** Giorno dell'ultimo rientro. */
  rientratoIl?: string | null;
};

export const FRENO_SPENTO: StatoFreno = { attivo: false, dal: null, motivo: null };

function intero(raw: unknown, def: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

/** `database_bot.freno` (il valore intero di `database_bot`). Valori sporchi = default. */
export function parseSettingsFreno(databaseBot: unknown): SettingsFreno {
  const o = databaseBot && typeof databaseBot === 'object' && !Array.isArray(databaseBot)
    ? (databaseBot as Record<string, unknown>).freno : null;
  const f = o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
  return {
    disattivato: f.disattivato === true,
    sogliaLow: intero(f.soglia_low, SOGLIA_LOW_DEFAULT, 1, 100),
    giorniHigh: intero(f.giorni_high, GIORNI_HIGH_DEFAULT, 1, GIORNI_MAX_SERIE),
    lettureLow: intero(f.letture_low, LETTURE_LOW_DEFAULT, 1, 10),
  };
}

/** `app_settings.database_freno`. Riga assente o sporca = fermo spento. */
export function parseStatoFreno(raw: unknown): StatoFreno {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...FRENO_SPENTO };
  const o = raw as Record<string, unknown>;
  return {
    attivo: o.attivo === true,
    dal: typeof o.dal === 'string' ? o.dal : null,
    motivo: typeof o.motivo === 'string' ? o.motivo : null,
    ...(Array.isArray(o.numeriLow) ? { numeriLow: o.numeriLow.filter((x): x is string => typeof x === 'string') } : {}),
    ...(typeof o.rientratoIl === 'string' ? { rientratoIl: o.rientratoIl } : {}),
  };
}

/**
 * I numeri che contano per il freno (senza `whatsapp:`, senza doppioni): quelli letti dal
 * cron con tetto > 0, quelli in pausa del cron, e il primario (se manca dai tetti e' perche'
 * il cron l'ha fatto uscire). Fuori solo i numeri a tetto 0 messi da una persona.
 */
export function numeriDelFreno(a: {
  primario: string | null;
  secondari: string[];
  tetti: Record<string, number>;
  pause: Record<string, unknown>;
}): string[] {
  const tettoDi = (n: string) => {
    const k = Object.keys(a.tetti).find((x) => soloNumero(x) === n);
    const v = k ? a.tetti[k] : undefined;
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  };
  const primario = a.primario ? soloNumero(a.primario) : null;
  const pause = new Set(Object.keys(a.pause ?? {}).map(soloNumero));
  const out: string[] = [];
  for (const raw of [...(primario ? [primario] : []), ...a.secondari]) {
    const n = soloNumero(raw);
    if (out.includes(n)) continue;
    if (n === primario || pause.has(n) || tettoDi(n) > 0) out.push(n);
  }
  return out;
}

/** Giorni consecutivi, da `oggi` all'indietro, in cui OGNI numero ha la lettura peggiore HIGH. */
export function giorniTuttiHigh(storico: Record<string, Record<string, Qualita>>, numeri: string[], oggi: string): number {
  if (numeri.length === 0) return 0;
  let k = 0;
  for (; k < GIORNI_MAX_SERIE; k++) {
    const g = piuGiorni(oggi, -k);
    if (!numeri.every((n) => storico[n]?.[g] === 'HIGH')) break;
  }
  return k;
}

export type EsitoFreno = {
  fermo: boolean;
  motivo: string;
  numeriLow: string[];
  giorniTuttiHigh: number;
  /** Cambio rispetto allo stato salvato: va scritto (e loggato) da chi lo rileva. */
  cambio: 'scattato' | 'rientrato' | null;
};

/** La decisione del freno. Pura. */
export function valutaFreno(a: {
  oggi: string;
  numeri: string[];
  stato: Pick<StatoQualita, 'storico' | 'ultime'>;
  precedente: StatoFreno;
  sogliaLow?: number;
  giorniHigh?: number;
  lettureLow?: number;
}): EsitoFreno {
  const soglia = a.sogliaLow ?? SOGLIA_LOW_DEFAULT;
  const giorniRientro = a.giorniHigh ?? GIORNI_HIGH_DEFAULT;
  const numeri = a.numeri.map(soloNumero);
  const ultime = a.stato.ultime ?? {};
  const letture = a.lettureLow ?? LETTURE_LOW_DEFAULT;
  const numeriLow = numeri.filter((n) => ultime[n]?.qualita === 'LOW' && (ultime[n]?.cattiveDiFila ?? 0) >= letture);
  const serie = giorniTuttiHigh(a.stato.storico ?? {}, numeri, a.oggi);
  const low = `${numeriLow.length} numeri LOW su ${numeri.length} (soglia ${soglia})`;

  if (a.precedente.attivo) {
    if (serie >= giorniRientro) {
      return { fermo: false, motivo: `tutti i ${numeri.length} numeri HIGH da ${serie} giorni di fila (servono ${giorniRientro})`, numeriLow, giorniTuttiHigh: serie, cambio: 'rientrato' };
    }
    return {
      fermo: true,
      motivo: `fermo dal ${a.precedente.dal ?? '?'}: tutti HIGH da ${serie} giorni su ${giorniRientro}; oggi ${low}`,
      numeriLow, giorniTuttiHigh: serie, cambio: null,
    };
  }
  if (numeriLow.length >= soglia) {
    return { fermo: true, motivo: `${low}: ${numeriLow.join(', ')}`, numeriLow, giorniTuttiHigh: serie, cambio: 'scattato' };
  }
  return { fermo: false, motivo: low, numeriLow, giorniTuttiHigh: serie, cambio: null };
}

/** Lo stato del freno per l'arruolamento. null = lettura fallita (l'arruolamento non apre). */
export async function leggiStatoFreno(supabase: Supa): Promise<StatoFreno | null> {
  try {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', KEY_FRENO).maybeSingle();
    if (error) return null;
    return parseStatoFreno((data as { value?: unknown } | null)?.value);
  } catch {
    return null;
  }
}

/**
 * Passo del cron qualita-numeri, dopo aver scritto lo stato della qualita': valuta il
 * freno e, solo se cambia, scrive `database_freno` e l'evento. Non lancia mai: un errore
 * qui non deve fermare il controllo della qualita'.
 */
export async function aggiornaFrenoDatabase(supabase: Supa, a: {
  oggi: string;
  adesso: Date;
  stato: StatoQualita;
  tetti: Record<string, number>;
  primario: string | null;
  secondari: string[];
}): Promise<(EsitoFreno & { numeri: string[] }) | { errore: string }> {
  try {
    const { data: righe, error } = await supabase.from('app_settings').select('key, value').in('key', [KEY_FRENO, 'database_bot']);
    if (error) return { errore: 'lettura impostazioni fallita' };
    const valore = (k: string) => ((righe ?? []) as { key: string; value: unknown }[]).find((r) => r.key === k)?.value;
    const settings = parseSettingsFreno(valore('database_bot'));
    const precedente = parseStatoFreno(valore(KEY_FRENO));
    const numeri = numeriDelFreno({ primario: a.primario, secondari: a.secondari, tetti: a.tetti, pause: a.stato.pause ?? {} });
    const esito = valutaFreno({ oggi: a.oggi, numeri, stato: a.stato, precedente, sogliaLow: settings.sogliaLow, giorniHigh: settings.giorniHigh, lettureLow: settings.lettureLow });
    if (esito.cambio) {
      const nuovo: StatoFreno = esito.cambio === 'scattato'
        ? { attivo: true, dal: a.oggi, motivo: esito.motivo, numeriLow: esito.numeriLow, rientratoIl: precedente.rientratoIl ?? null }
        : { attivo: false, dal: null, motivo: esito.motivo, rientratoIl: a.oggi };
      const { error: e2 } = await supabase.from('app_settings').upsert({ key: KEY_FRENO, value: nuovo as never, updated_at: a.adesso.toISOString() });
      if (e2) return { errore: 'scrittura database_freno fallita' };
      await supabase.from('event_log').insert({
        type: esito.cambio === 'scattato' ? 'database_freno_scattato' : 'database_freno_rientrato',
        level: esito.cambio === 'scattato' ? 'warn' : 'info',
        payload: { ...esito, numeri, sogliaLow: settings.sogliaLow, giorniHigh: settings.giorniHigh, lettureLow: settings.lettureLow, disattivato: settings.disattivato, dalPrima: precedente.dal } as never,
        message: esito.cambio === 'scattato'
          ? `[freno-database] aperture database FERMATE su tutti i numeri: ${esito.motivo}${settings.disattivato ? ' (rete disattivata a mano: il fermo non si applica)' : ''}`
          : `[freno-database] aperture database RIPARTITE: ${esito.motivo}`,
      });
    }
    return { ...esito, numeri };
  } catch (e) {
    return { errore: e instanceof Error ? e.message : 'errore' };
  }
}
