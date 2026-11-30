// L'agenda JotForm (form 240755654585063, campo appuntamento qid 3) segue in automatico
// i due giorni del bot (titolare 30/11/2026). Fino a oggi qualcuno la aggiornava a mano
// ogni giorno; qui si calcola la configurazione del campo, la rotta
// /api/cron/agenda-jotform la scrive.
//
// Questo file è solo calcolo, niente rete: dai due giorni di `computeBookingDays` (lo
// stesso calcolo di prompt, guardia e link del form) produce i valori del campo così come
// JotForm li salva (stringhe, JSON compreso).
//
// Combinazione scelta, a strati: ognuno da solo basterebbe quasi sempre, insieme si
// coprono a vicenda.
// - `intervals`: un intervallo per giorno della settimana di day1 e day2, con i suoi
//   orari. È quello che il form usa già oggi (es. Tue/Wed) e che sappiamo funzionare.
// - `startDate` = day1 ed `endDate` = day2: il calendario non va prima né dopo.
// - `blockoutDates`: ogni giorno fra day1 e day2 che non è uno dei due (8/12 fra il 7 e
//   il 9, i festivi a cavallo): copre il caso in cui un giorno in mezzo ha lo stesso
//   giorno della settimana di day1 o day2.
// - `rollingDays`: abbastanza largo da arrivare a day2 anche guardando il form il giorno
//   dopo la scrittura (con 5 fissi il 31/12 il 5 gennaio resterebbe fuori).
import { computeBookingDays, type BookingDays } from './booking-slots';
import type { BlackoutRange } from './booking-blackout';
import { ULTIMA_ORA_MATTINA, type GiorniChiusi } from './giorni-chiusi';

export const JOTFORM_API_BASE = 'https://eu-api.jotform.com';
export const AGENDA_FORM_ID = '240755654585063';
export const AGENDA_QID = '3';

/**
 * Orari che il bot dà al lead (booking-slots.ts):
 * - day1 dalle 10:00 («il primo giorno il form parte dalle 10:00», ORE_PIENE_E_FORM);
 * - day2 dalle 09:00: le 9 restano l'emergenza (NOVE_SOLO_EMERGENZA), come nel form di oggi;
 * - ultimo slot alle 21:00 (FASCIA);
 * - giorni solo mattina (24 e 31/12): dalle 10:00, ultimo slot alle 13:00.
 * `to` è la fine dell'ultimo slot da 60 minuti: con "22:00" JotForm offre ancora le
 * 21:00 (verificato in lettura su un altro form dell'account con 9:00-22:00).
 */
export const PRIMA_ORA_DAY1 = 10;
export const PRIMA_ORA_DAY2 = 9;
export const ULTIMA_ORA = 21;
export const PRIMA_ORA_MATTINA = 10;

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
type Wd = (typeof WD)[number];

/** I campi del form che il sistema governa. Tutto il resto del campo non si tocca. */
export const CAMPI_GESTITI = ['intervals', 'startDate', 'endDate', 'blockoutDates', 'rollingDays'] as const;
export type CampoGestito = (typeof CAMPI_GESTITI)[number];
export type ConfigAgenda = Record<CampoGestito, string>;

export type Intervallo = { from: string; to: string; days: Wd[] };

export type AgendaCalcolata = {
  days: BookingDays;
  config: ConfigAgenda;
  /** Slot che il form deve offrire: data ISO → ore "HH:MM". */
  slotAttesi: Record<string, string[]>;
};

const pad = (n: number) => String(n).padStart(2, '0');
const ora = (h: number) => `${h}:00`;

const toUtcNoon = (iso: string) => new Date(`${iso}T12:00:00Z`);
const isoOf = (d: Date) => d.toISOString().slice(0, 10);
const addDaysIso = (iso: string, n: number) => {
  const d = toUtcNoon(iso);
  d.setUTCDate(d.getUTCDate() + n);
  return isoOf(d);
};
const wdOf = (iso: string): Wd => WD[toUtcNoon(iso).getUTCDay()];
const diffGiorni = (from: string, to: string) => Math.round((toUtcNoon(to).getTime() - toUtcNoon(from).getTime()) / 86_400_000);

/** Data di calendario di Roma, 'YYYY-MM-DD'. */
export function oggiRoma(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Prima e ultima ora di slot di un giorno. */
function fasciaGiorno(iso: string, primo: boolean, soloMattina: readonly string[]): { da: number; a: number } {
  if (soloMattina.includes(iso)) return { da: PRIMA_ORA_MATTINA, a: ULTIMA_ORA_MATTINA };
  return { da: primo ? PRIMA_ORA_DAY1 : PRIMA_ORA_DAY2, a: ULTIMA_ORA };
}

/** Configurazione del campo dai due giorni del bot. `oggi` = giorno (Roma) della scrittura. */
export function configDaGiorni(days: BookingDays, oggi: string): AgendaCalcolata {
  const d1 = days.day1.date;
  const d2 = days.day2.date;
  const sm = days.soloMattina ?? [];
  const f1 = fasciaGiorno(d1, true, sm);
  const f2 = fasciaGiorno(d2, false, sm);

  // Stesso giorno della settimana (day2 a 7+ giorni, solo con chiusure lunghe): un solo
  // intervallo, la fascia più stretta delle due.
  const intervals: Intervallo[] = [];
  if (wdOf(d1) === wdOf(d2)) {
    const da = Math.max(f1.da, f2.da);
    const a = Math.min(f1.a, f2.a);
    f1.da = f2.da = da;
    f1.a = f2.a = a;
    intervals.push({ from: ora(da), to: ora(a + 1), days: [wdOf(d1)] });
  } else {
    intervals.push({ from: ora(f1.da), to: ora(f1.a + 1), days: [wdOf(d1)] });
    intervals.push({ from: ora(f2.da), to: ora(f2.a + 1), days: [wdOf(d2)] });
  }

  // Giorni in mezzo: tutti bloccati, a intervalli contigui.
  const blocchi: { startDate: string; endDate: string }[] = [];
  for (let g = addDaysIso(d1, 1); g < d2; g = addDaysIso(g, 1)) {
    const ultimo = blocchi[blocchi.length - 1];
    if (ultimo && addDaysIso(ultimo.endDate, 1) === g) ultimo.endDate = g;
    else blocchi.push({ startDate: g, endDate: g });
  }
  // Vuoto: JotForm salva una riga vuota, la teniamo identica per non scrivere a vuoto.
  const blockout = blocchi.length > 0 ? blocchi : [{ startDate: '', endDate: '' }];

  // +2: il form si guarda anche il giorno dopo la scrittura, e un giorno di margine.
  const rolling = Math.max(diffGiorni(oggi, d2) + 2, 5);

  const ore = (f: { da: number; a: number }) => Array.from({ length: f.a - f.da + 1 }, (_, i) => `${pad(f.da + i)}:00`);

  return {
    days,
    config: {
      intervals: JSON.stringify(intervals),
      startDate: d1,
      endDate: d2,
      blockoutDates: JSON.stringify(blockout),
      rollingDays: String(rolling),
    },
    slotAttesi: { [d1]: ore(f1), [d2]: ore(f2) },
  };
}

/** Configurazione del campo per l'istante `now` (fuso di Roma), con i giorni chiusi `gc`. */
export function calcolaAgendaJotform(now: Date, gc: GiorniChiusi, ranges?: BlackoutRange[]): AgendaCalcolata {
  return configDaGiorni(computeBookingDays(now, ranges, undefined, gc), oggiRoma(now));
}

/** Normalizza un valore per il confronto: JSON riscritto compatto, il resto come stringa. */
function norm(v: unknown): string {
  const s = v === undefined || v === null ? '' : String(v);
  const t = s.trim();
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      return JSON.stringify(JSON.parse(t));
    } catch {
      return t;
    }
  }
  return t;
}

/** I campi gestiti come stanno ora sul form. */
export function estraiConfig(campo: Record<string, unknown>): ConfigAgenda {
  return Object.fromEntries(CAMPI_GESTITI.map((k) => [k, norm(campo[k])])) as ConfigAgenda;
}

/** I campi che cambiano fra `prima` e `dopo`. Vuoto = niente da scrivere. */
export function campiCambiati(prima: ConfigAgenda, dopo: ConfigAgenda): CampoGestito[] {
  return CAMPI_GESTITI.filter((k) => norm(prima[k]) !== norm(dopo[k]));
}

/**
 * Confronta gli slot che il form offre davvero (endpoint pubblico get-appointments: data →
 * { "HH:MM": libero }) con quelli attesi. Conta l'ora, non se è libera: uno slot già
 * prenotato resta uno slot del giorno giusto. Torna la lista delle differenze.
 */
export function differenzeSlot(attesi: Record<string, string[]>, effettivi: Record<string, Record<string, unknown>>): string[] {
  const diff: string[] = [];
  for (const data of Object.keys(effettivi).sort()) {
    if (!(data in attesi)) diff.push(`giorno in più: ${data}`);
  }
  for (const [data, ore] of Object.entries(attesi)) {
    const eff = Object.keys(effettivi[data] ?? {});
    if (eff.length === 0) {
      diff.push(`giorno mancante: ${data}`);
      continue;
    }
    const mancano = ore.filter((o) => !eff.includes(o));
    const inPiu = eff.filter((o) => !ore.includes(o)).sort();
    if (mancano.length) diff.push(`${data} mancano ${mancano.join(',')}`);
    if (inPiu.length) diff.push(`${data} in più ${inPiu.join(',')}`);
  }
  return diff;
}

/** Riga leggibile di una configurazione, per log e script. */
export function descriviConfig(c: ConfigAgenda): string {
  return CAMPI_GESTITI.map((k) => `${k}=${c[k] === '' ? '(vuoto)' : c[k]}`).join(' | ');
}
