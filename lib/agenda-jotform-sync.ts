// Lettura e scrittura dell'agenda JotForm (titolare 30/11/2026). Il calcolo sta in
// agenda-jotform.ts; qui c'è la rete: legge il campo, scrive solo i campi che cambiano,
// rilegge il campo e gli slot che il form offre davvero, e se non tornano rimette com'era.
//
// La chiave (`JOTFORM_API_KEY`) va solo nell'header: mai nei log, mai negli errori.
import type { getSupabaseAdmin } from './supabase/admin';
import {
  AGENDA_FORM_ID, AGENDA_QID, JOTFORM_API_BASE, calcolaAgendaJotform, campiCambiati, differenzeSlot,
  estraiConfig, oggiRoma, type AgendaCalcolata, type CampoGestito, type ConfigAgenda,
} from './agenda-jotform';
import type { GiorniChiusi } from './giorni-chiusi';
import type { BlackoutRange } from './booking-blackout';

type Supa = ReturnType<typeof getSupabaseAdmin>;
type FetchFn = typeof fetch;

export const KEY_AGENDA_JOTFORM = 'agenda_jotform';

/** `app_settings.agenda_jotform` = `{ attivo: true }` accende la scrittura. Senza riga,
 *  o scritta male, è spento: il cron calcola e registra «farei». */
export function parseInterruttore(raw: unknown): { attivo: boolean } {
  const v = typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown; } catch { return null; } })() : raw;
  return { attivo: !!v && typeof v === 'object' && (v as { attivo?: unknown }).attivo === true };
}

export async function leggiInterruttore(supabase: Supa): Promise<{ attivo: boolean }> {
  const { data, error } = await supabase.from('app_settings').select('value').eq('key', KEY_AGENDA_JOTFORM).maybeSingle();
  if (error) return { attivo: false };
  return parseInterruttore((data as { value?: unknown } | null)?.value);
}

/** Errore senza la chiave dentro: il messaggio viene dal nostro testo, non dall'URL. */
class JotformError extends Error {}

async function jotGet(path: string, apiKey: string, f: FetchFn): Promise<unknown> {
  const r = await f(`${JOTFORM_API_BASE}${path}`, { headers: { APIKEY: apiKey }, cache: 'no-store' });
  const j = (await r.json().catch(() => null)) as { responseCode?: number; content?: unknown; message?: string } | null;
  if (!r.ok || !j || j.responseCode !== 200) throw new JotformError(`GET ${path.split('?')[0]} → HTTP ${r.status} ${j?.message ?? ''}`.trim());
  return j.content;
}

export async function leggiCampo(apiKey: string, f: FetchFn = fetch): Promise<ConfigAgenda> {
  const c = await jotGet(`/form/${AGENDA_FORM_ID}/question/${AGENDA_QID}`, apiKey, f);
  if (!c || typeof c !== 'object' || (c as { type?: string }).type !== 'control_appointment') {
    throw new JotformError(`il campo ${AGENDA_QID} non è un control_appointment`);
  }
  return estraiConfig(c as Record<string, unknown>);
}

/** `POST /form/{id}/question/{qid}` con `question[campo]=valore`, solo i campi dati. */
export async function scriviCampo(apiKey: string, valori: Partial<ConfigAgenda>, f: FetchFn = fetch): Promise<void> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(valori)) body.set(`question[${k}]`, v ?? '');
  const r = await f(`${JOTFORM_API_BASE}/form/${AGENDA_FORM_ID}/question/${AGENDA_QID}`, {
    method: 'POST',
    headers: { APIKEY: apiKey, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const j = (await r.json().catch(() => null)) as { responseCode?: number; message?: string } | null;
  if (!r.ok || !j || j.responseCode !== 200) throw new JotformError(`POST question → HTTP ${r.status} ${j?.message ?? ''}`.trim());
}

/** Gli slot che il form mostra al lead (endpoint pubblico del calendario, senza chiave). */
export async function leggiSlot(da: string, a: string, f: FetchFn = fetch): Promise<Record<string, Record<string, unknown>>> {
  const q = `qid=${AGENDA_QID}&timezone=${encodeURIComponent('Europe/Rome')}&startDate=${da}&endDate=${a}`;
  const r = await f(`${JOTFORM_API_BASE}/form/${AGENDA_FORM_ID}/get-appointments?${q}`, { cache: 'no-store' });
  const j = (await r.json().catch(() => null)) as { responseCode?: number; content?: unknown } | null;
  if (!r.ok || !j || j.responseCode !== 200) throw new JotformError(`get-appointments → HTTP ${r.status}`);
  const c = j.content;
  return c && typeof c === 'object' && !Array.isArray(c) ? (c as Record<string, Record<string, unknown>>) : {};
}

const addDaysIso = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

export type EsitoAgenda = {
  stato: 'invariata' | 'farei' | 'aggiornata' | 'errore';
  giorni: [string, string];
  prima: ConfigAgenda | null;
  atteso: ConfigAgenda;
  cambiati: CampoGestito[];
  dopo?: ConfigAgenda;
  /** Differenze fra gli slot offerti dal form e quelli attesi (vuoto = il form è giusto). */
  slotDiff?: string[];
  ripristinata?: boolean;
  errore?: string;
};

/** Finestra in cui si guardano gli slot: da oggi a ben oltre day2. */
function finestraSlot(now: Date, calc: AgendaCalcolata): [string, string] {
  return [oggiRoma(now), addDaysIso(calc.days.day2.date, 10)];
}

/**
 * Un giro: calcola, legge, e se `scrivi` scrive solo ciò che cambia, rilegge e controlla
 * gli slot veri. Se dopo la scrittura il form non offre esattamente i due giorni attesi,
 * rimette i valori di prima (meglio il form di ieri che un form rotto) e lo dice.
 * Non lancia: ogni errore finisce in `stato: 'errore'`.
 */
export async function eseguiAgendaJotform(opts: {
  apiKey: string;
  now: Date;
  gc: GiorniChiusi;
  scrivi: boolean;
  ranges?: BlackoutRange[];
  fetchFn?: FetchFn;
}): Promise<EsitoAgenda> {
  const f = opts.fetchFn ?? fetch;
  const calc = calcolaAgendaJotform(opts.now, opts.gc, opts.ranges);
  const giorni: [string, string] = [calc.days.day1.date, calc.days.day2.date];
  const atteso = calc.config;
  let prima: ConfigAgenda | null = null;
  let cambiati: CampoGestito[] = [];
  try {
    prima = await leggiCampo(opts.apiKey, f);
    cambiati = campiCambiati(prima, atteso);
    const [da, a] = finestraSlot(opts.now, calc);

    if (cambiati.length === 0) {
      const slotDiff = differenzeSlot(calc.slotAttesi, await leggiSlot(da, a, f));
      return { stato: slotDiff.length ? 'errore' : 'invariata', giorni, prima, atteso, cambiati, slotDiff, ...(slotDiff.length ? { errore: 'campo già giusto ma gli slot non tornano' } : {}) };
    }
    if (!opts.scrivi) return { stato: 'farei', giorni, prima, atteso, cambiati };

    const daScrivere = Object.fromEntries(cambiati.map((k) => [k, atteso[k]])) as Partial<ConfigAgenda>;
    await scriviCampo(opts.apiKey, daScrivere, f);
    const dopo = await leggiCampo(opts.apiKey, f);
    const nonPresi = campiCambiati(dopo, atteso);
    const slotDiff = differenzeSlot(calc.slotAttesi, await leggiSlot(da, a, f));
    if (nonPresi.length === 0 && slotDiff.length === 0) {
      return { stato: 'aggiornata', giorni, prima, atteso, cambiati, dopo, slotDiff };
    }
    // Non torna: si rimette com'era.
    const indietro = Object.fromEntries(cambiati.map((k) => [k, prima![k]])) as Partial<ConfigAgenda>;
    let ripristinata = false;
    try {
      await scriviCampo(opts.apiKey, indietro, f);
      ripristinata = true;
    } catch {
      ripristinata = false;
    }
    return {
      stato: 'errore', giorni, prima, atteso, cambiati, dopo, slotDiff, ripristinata,
      errore: nonPresi.length ? `campi non presi da JotForm: ${nonPresi.join(',')}` : 'gli slot del form non tornano',
    };
  } catch (e) {
    return { stato: 'errore', giorni, prima, atteso, cambiati, errore: e instanceof JotformError ? e.message : 'errore di rete o di lettura' };
  }
}

/** Una riga in `event_log` per ogni giro: aggiornata, farei, errore (invariata non scrive). */
export async function registraEsito(supabase: Supa, esito: EsitoAgenda, origine: string): Promise<void> {
  if (esito.stato === 'invariata') return;
  const type = esito.stato === 'aggiornata' ? 'agenda_jotform_aggiornata' : esito.stato === 'farei' ? 'agenda_jotform_farei' : 'agenda_jotform_errore';
  const [d1, d2] = esito.giorni;
  const message =
    esito.stato === 'aggiornata' ? `[agenda-jotform] form aggiornato a ${d1} e ${d2}`
    : esito.stato === 'farei' ? `[agenda-jotform] spento: porterei il form a ${d1} e ${d2} (${esito.cambiati.join(',')})`
    : `[agenda-jotform] errore: ${esito.errore}${esito.ripristinata ? ' (rimesso com\'era)' : ''}`;
  await supabase.from('event_log').insert({
    type,
    payload: { origine, ...esito } as never,
    message,
    level: esito.stato === 'errore' ? 'error' : 'info',
  });
}
