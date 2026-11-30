import { LANCIO_SLUG } from './lancio-fase';
import { isSlugProfessione, type SlugProfessione } from './professioni';

export interface BotIntakePayload {
  leadId: string;
  name: string | null;
  phone: string;
  email: string | null;
  funnel: string | null;
  companyId: string;
  /** Le ultime 10 cifre del telefono normalizzato: la stessa persona ha sempre la stessa
   *  chiave, anche quando dal lato CRM diventa un lead nuovo (dal 29/08/2026).
   *  Opzionali entrambi: i push precedenti al 29/08 non li hanno, e un payload che non
   *  li porta resta un payload valido. */
  personKey?: string | null;
  /** I lead precedenti della stessa persona, dal piu' recente, con il loro esito.
   *  Vuoto quando il CRM non lo manda: e' un di piu', mai una condizione. */
  previousLeadIds?: PreviousLead[];
  /** Lead del lancio (contratto v1.6). Null/assente = flusso normale. */
  lancio?: LancioIntake | null;
  /**
   * Campo del contratto v1.7, ancora accettato in lettura. Dal 26/09/2026 il
   * bot ignora questo campo per scegliere il mittente: decide da solo
   * `scegliMittenteNuovo` (lib/scelta-mittente.ts), guardando i tetti di
   * `app_settings.tetti_numeri`. Un CRM non ancora aggiornato che lo manda
   * ancora non forza piu' nessun numero.
   */
  riscaldamento?: boolean;
  /**
   * Campo del contratto v1.7, ancora accettato in lettura. Dal 26/09/2026 il
   * bot ignora questo campo per scegliere il mittente: decide da solo
   * `scegliMittenteNuovo` (lib/scelta-mittente.ts), guardando i tetti di
   * `app_settings.tetti_numeri`. Un CRM non ancora aggiornato che manda
   * `numeroBot: 2` non forza piu' il numero a riposo.
   */
  numeroBot?: 1 | 2;
  /**
   * Lead della coda marketing del CRM (PO 29/10/2026). Il bot lo apre come un lead
   * qualunque, ma dai soli numeri delle aperture a freddo (mai il 3199) e dividendo
   * alla pari i lead della coda fra quei numeri. Vedi lib/scelta-mittente.ts.
   */
  codaMarketing?: boolean;
  /**
   * Corso del funnel PROFESSIONI quando il CRM lo conosce (PO 10/11/2026): i lead AC
   * della campagna brochure lo portano nell'utm_content. Solo uno slug noto vale;
   * assente o sconosciuto = Mario chiede il corso.
   */
  professione?: SlugProfessione | null;
  /**
   * Lead di DATABASE della coda marketing (contratto v1.17, PO 10/11/2026): un contatto
   * vecchio che il marketing ha rimesso in coda. Il bot lo apre con un'apertura apposta
   * (lib/database-bot.ts), un solo messaggio, e lo lavora da solo. Solo `true` vale;
   * assente = lead ordinario, tutto come prima.
   */
  database?: boolean;
  /**
   * Contratto v1.19 (PO 30/11/2026): il lead di database viene da un POOL del CRM (es.
   * `DB_2026_09`, i contatti di settembre che avevano gia' risposto al bot), non dalla
   * coda marketing. Le sue aperture hanno una quota loro (`pool_per_numero` in
   * `app_settings.database_bot`) e non consumano i tetti del marketing. Vale solo con
   * `database: true` e solo una sigla pulita (maiuscole, cifre, `_`, 3-40 caratteri);
   * assente = database della coda marketing, tutto come prima.
   */
  pool?: string;
}

/** La sigla di un pool del CRM: `DB_2026_09`. Qualunque altra cosa = nessun pool. */
export function parsePoolIntake(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().toUpperCase();
  return /^[A-Z0-9_]{3,40}$/.test(t) ? t : null;
}

/** Come e' arrivato il lead del lancio: dalla lista AC 132 o dal pulsante della live. */
export type LancioIngresso = 'lista' | 'pulsante_webinar';

/**
 * Contratto v1.6 (spec §6.1): il CRM marca i lead del lancio "Web Developer AI" con
 * questo campo. Assente ⇒ flusso di Mario di sempre, byte per byte. Presente ⇒ il bot
 * manda il benvenuto del lancio invece dell'apertura e la chat entra nel flusso a fasi
 * (`conversations.lancio_*`).
 */
export interface LancioIntake {
  slug: string;
  ingresso: LancioIngresso;
}

/**
 * Letto senza pretese, come `parsePreviousLeads`: un `lancio` malformato non deve mai
 * impedire l'arruolamento — al massimo il lead entra nel flusso normale (slug assente)
 * o con ingresso `lista` (ingresso sconosciuto).
 */
export function parseLancioField(raw: unknown): LancioIntake | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const slug = typeof o.slug === 'string' ? o.slug.trim() : '';
  if (!slug) return null;
  const ingresso: LancioIngresso = o.ingresso === 'pulsante_webinar' ? 'pulsante_webinar' : 'lista';
  // Uno slug che non conosciamo si accetta lo stesso — il lead entra comunque nel
  // flusso del lancio, che e' l'unico che sappiamo fare — ma non deve passare in
  // silenzio: e' o un lancio futuro non ancora implementato o, molto piu'
  // probabilmente, un refuso lato CRM che manderebbe a queste persone i messaggi del
  // lancio sbagliato. La riga `event_log` la scrive il route di intake.
  if (slug !== LANCIO_SLUG) {
    console.warn(`[bot-contract] slug lancio sconosciuto: "${slug}" (atteso "${LANCIO_SLUG}")`);
  }
  return { slug, ingresso };
}

/** Un giro precedente della stessa persona, come lo racconta il CRM. */
export interface PreviousLead {
  leadId: string;
  status: string | null;
  outcome: string | null;
  createdAt: string | null;
}

/**
 * I lead precedenti, letti senza pretese: qualsiasi voce che non porti almeno un
 * `leadId` leggibile viene lasciata cadere. Il campo serve a capire chi abbiamo davanti,
 * e un formato inatteso non deve mai impedire l'arruolamento di un lead vero.
 */
export function parsePreviousLeads(raw: unknown): PreviousLead[] {
  if (!Array.isArray(raw)) return [];
  const out: PreviousLead[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id) out.push({ leadId: id, status: null, outcome: null, createdAt: null });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const leadId = typeof o.leadId === 'string' ? o.leadId.trim() : '';
    if (!leadId) continue;
    out.push({
      leadId,
      status: typeof o.status === 'string' ? o.status : null,
      outcome: typeof o.outcome === 'string' ? o.outcome : null,
      createdAt: typeof o.createdAt === 'string' ? o.createdAt : null,
    });
  }
  return out;
}

/** Profilo del lead raccolto dal GDO al telefono: decide quale video mandare. */
export interface GdoVariant {
  lavora: boolean;
  haFamiglia: boolean;
  offertaDelMese: boolean;
}

/** Payload di `POST /api/send-agenda`: come l'intake, più la variante del video. */
export interface SendAgendaPayload extends BotIntakePayload {
  variant: GdoVariant;
}

export type BotOutcome = 'APPUNTAMENTO' | 'DA_SCARTARE' | 'RICHIAMO' | 'NON_RISPOSTO' | 'INTERROTTO' | 'NOTA' | 'CONTATTO_UMANO';

export interface BotReport {
  summary?: string;
  painPoints?: string[];
  budgetSignal?: string;
  urgency?: string;
  objections?: string[];
  levaConsigliata?: string;
}

export interface BotOutcomeBody {
  leadId: string;
  outcome: BotOutcome;
  date?: string;
  /** RICHIAMO senza data certa (contratto v1.5): "a settembre", con le parole del lead.
   *  Sostituisce `date`; mandarne almeno uno dei due o il CRM risponde 400. */
  periodo?: string;
  note?: string;
  discardReason?: string;
  report?: BotReport;
  /** CONTATTO_UMANO (v1.5): categoria della richiesta. Il CRM normalizza e non
   *  restituisce mai 400 su un valore che non riconosce. */
  motivo?: string;
  /** CONTATTO_UMANO (v1.5): quello che sappiamo per far partire la telefonata giusta.
   *  Solo fatti — niente parafrasi del modello. `appuntamento` è la data che il lead ha
   *  già fissato: senza, il CRM instrada la segnalazione al GDO invece che alle
   *  Conferme, che sono le sole competenti su un lead già fissato (13 su 66 finivano
   *  così). Assente, mai null, se non c'è un appuntamento. */
  info?: { sintesi?: string; disponibilita?: string; telefonoPreferito?: string; urgenza?: string; argomenti?: string[]; appuntamento?: string };
  /** NON_RISPOSTO (v1.11, PO 29/10/2026): il lead ha letto almeno un nostro messaggio.
   *  Con `true` il CRM non lo parcheggia, lo dà ai GDO. Assente = come prima. */
  letto?: boolean;
}

const OUTCOMES: BotOutcome[] = ['APPUNTAMENTO', 'DA_SCARTARE', 'RICHIAMO', 'NON_RISPOSTO', 'INTERROTTO', 'NOTA', 'CONTATTO_UMANO'];
// CONTATTO_UMANO resta FUORI da DATE_REQUIRED: non è un appuntamento, è una
// segnalazione. Chiedere una data qui rimetterebbe il modello nella condizione di
// inventarne una — il bug chiuso il 06/08 sulle date di RICHIAMO.
const DATE_REQUIRED: BotOutcome[] = ['APPUNTAMENTO', 'RICHIAMO'];

/** True solo se ISO 8601 con offset di fuso (`Z` oppure `±HH:MM`). */
export function isoWithOffset(date: string): boolean {
  if (typeof date !== 'string') return false;
  // Deve avere data+ora e terminare con Z oppure ±HH:MM
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(date)) return false;
  return !Number.isNaN(Date.parse(date));
}

export function parseIntakePayload(
  raw: unknown,
): { ok: true; value: BotIntakePayload } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'bad_request' };
  const o = raw as Record<string, unknown>;
  const leadId = typeof o.leadId === 'string' ? o.leadId.trim() : '';
  const phone = typeof o.phone === 'string' ? o.phone.trim() : '';
  const companyId = typeof o.companyId === 'string' ? o.companyId : '';
  if (companyId !== 'fenice') return { ok: false, reason: 'forbidden' };
  if (!leadId || !phone) return { ok: false, reason: 'bad_request' };
  // v1.19 (revisione 30/11/2026): un `pool` scritto male su un lead di database si rifiuta,
  // non si lavora come database del marketing (consumerebbe i tetti sbagliati).
  if (o.database === true && o.pool !== undefined && o.pool !== null && !parsePoolIntake(o.pool)) {
    return { ok: false, reason: 'pool_non_valido' };
  }
  return {
    ok: true,
    value: {
      leadId,
      phone,
      companyId,
      name: typeof o.name === 'string' ? o.name : null,
      email: typeof o.email === 'string' ? o.email : null,
      funnel: typeof o.funnel === 'string' ? o.funnel : null,
      personKey: typeof o.personKey === 'string' && o.personKey.trim() ? o.personKey.trim() : null,
      previousLeadIds: parsePreviousLeads(o.previousLeadIds),
      lancio: parseLancioField(o.lancio),
      // Solo `true` vale: un campo assente, o qualunque altra cosa, e' un lead
      // ordinario. Nel dubbio si sceglie il numero storico, che e' il flusso di
      // sempre e non tocca il numero in riscaldamento.
      riscaldamento: o.riscaldamento === true,
      // Solo un 2 esplicito manda al numero nuovo. Qualunque altra cosa — 1,
      // assente, illeggibile — vale il numero storico, che regge il volume.
      numeroBot: o.numeroBot === 2 ? 2 : 1,
      // Solo `true` vale: assente o sporco = lead ordinario.
      codaMarketing: o.codaMarketing === true,
      // Solo `true` vale, e il campo esiste solo allora: un payload senza resta identico.
      ...(o.database === true ? { database: true } : {}),
      // Il pool conta solo sui lead di database (v1.19).
      ...(o.database === true && parsePoolIntake(o.pool) ? { pool: parsePoolIntake(o.pool) as string } : {}),
      // Solo uno slug dei sei corsi: qualunque altra cosa = corso non noto (campo assente).
      ...(typeof o.professione === 'string' && isSlugProfessione(o.professione.trim())
        ? { professione: o.professione.trim() as SlugProfessione } : {}),
    },
  };
}

/**
 * Come `parseIntakePayload`, più la variante del video. I flag non booleani non sono
 * un errore: il GDO è al telefono col lead e un `variant` sporco non deve impedire
 * l'invio dell'agenda — al massimo il lead riceve il video di default.
 */
export function parseSendAgendaPayload(
  raw: unknown,
): { ok: true; value: SendAgendaPayload } | { ok: false; reason: string } {
  const base = parseIntakePayload(raw);
  if (!base.ok) return base;
  const v = (raw as Record<string, unknown>).variant;
  const flag = (k: keyof GdoVariant): boolean =>
    !!v && typeof v === 'object' && (v as Record<string, unknown>)[k] === true;
  return {
    ok: true,
    value: {
      ...base.value,
      variant: {
        lavora: flag('lavora'),
        haFamiglia: flag('haFamiglia'),
        offertaDelMese: flag('offertaDelMese'),
      },
    },
  };
}

/** Data e ora della call comunicate dal CRM: primo fissaggio o spostamento. */
export interface AppointmentSetPayload {
  leadId: string;
  /** ISO 8601 con offset esplicito di fuso. */
  appointmentAt: string;
}

// Non abbiamo la loro specifica scritta e le loro chiamate finora morivano in un 404,
// quindi non ne abbiamo nemmeno una da leggere: si accettano gli alias plausibili e il
// route registra il corpo grezzo di tutto il resto. Il primo giorno di traffico vero
// vale piu' di un documento.
const ALIAS_LEAD = ['leadId', 'lead_id', 'crmLeadId', 'crm_lead_id'] as const;
const ALIAS_DATA = [
  'appointmentAt', 'appuntamentoAt', 'appointment_at', 'appuntamento_at',
  'scheduledAt', 'scheduled_at', 'date', 'at',
] as const;

const primaStringa = (o: Record<string, unknown>, chiavi: readonly string[]): string | null => {
  for (const k of chiavi) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
};

export type AppointmentSetReason = 'bad_request' | 'lead_mancante' | 'data_mancante' | 'data_senza_offset';

export function parseAppointmentSetPayload(
  raw: unknown,
): { ok: true; value: AppointmentSetPayload } | { ok: false; reason: AppointmentSetReason } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'bad_request' };
  const o = raw as Record<string, unknown>;
  const leadId = primaStringa(o, ALIAS_LEAD);
  if (!leadId) return { ok: false, reason: 'lead_mancante' };
  const data = primaStringa(o, ALIAS_DATA);
  if (!data) return { ok: false, reason: 'data_mancante' };
  // Senza offset non sappiamo se le 18:00 sono italiane o UTC, e un appuntamento
  // sbagliato di due ore in silenzio vale meno di un 400 che si legge subito. E' la
  // stessa regola che il loro endpoint applica alle date che mandiamo noi.
  if (!isoWithOffset(data)) return { ok: false, reason: 'data_senza_offset' };
  return { ok: true, value: { leadId, appointmentAt: data } };
}

export function validateOutcomeBody(
  b: BotOutcomeBody,
): { ok: true } | { ok: false; reason: string } {
  if (!b || typeof b.leadId !== 'string' || !b.leadId.trim()) return { ok: false, reason: 'bad_request' };
  if (!OUTCOMES.includes(b.outcome)) return { ok: false, reason: 'bad_request' };
  if (DATE_REQUIRED.includes(b.outcome)) {
    // Dal contratto v1.5 un RICHIAMO puo' viaggiare con `periodo` al posto di `date`:
    // e' il rimedio all'ora inventata (22 RICHIAMO su 26 cadevano su ore tonde che
    // nessun lead aveva mai detto). L'APPUNTAMENTO no: li' la data serve davvero.
    const periodoOk = b.outcome === 'RICHIAMO' && typeof b.periodo === 'string' && b.periodo.trim() !== '';
    if (!periodoOk && (!b.date || !isoWithOffset(b.date))) return { ok: false, reason: 'bad_request' };
  }
  // La nota È il contenuto per questi due esiti: senza, il CRM risponde 400.
  if ((b.outcome === 'NOTA' || b.outcome === 'CONTATTO_UMANO') && (!b.note || !b.note.trim())) {
    return { ok: false, reason: 'note_required' };
  }
  return { ok: true };
}
