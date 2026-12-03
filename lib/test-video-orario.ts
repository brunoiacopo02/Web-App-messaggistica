/**
 * Test «video all'orario scelto» (titolare 03/12/2026).
 *
 * Idea: molti lead non guardano il video e le Conferme perdono tempo. Quando il BOT fissa
 * un appuntamento, nel braccio `test` il video non parte subito: il bot dice che c'e' un
 * video fondamentale da vedere prima della call e chiede QUANDO il lead puo' guardarlo,
 * perche' il link scade davvero poche ore dopo l'invio. Il link parte all'orario scelto
 * (o subito, se il lead lo chiede). Nel braccio `controllo` non cambia niente.
 *
 * - Solo appuntamenti fissati dal bot sui lead CRM nostri: mai il postino (lead GDO), mai
 *   il lancio, mai il Black Friday / VSL dell'offerta. Solo i quattro `vsl-conferenza-*`.
 * - Braccio stabile per conversazione: secchiello FNV-1a 0-99 dell'id (stesso meccanismo
 *   di `holdout-gdo` e `mario-braccio`, prefisso suo), `test` se secchiello < percentuale.
 *   Si scrive in `conversations.video_test_braccio` + evento `video_test_braccio` PRIMA
 *   che il testo al lead cambi; se la scrittura fallisce la chat resta come oggi.
 * - Il link del braccio test e' nostro (`/video/<token>`): reindirizza alla pagina
 *   `lp.feniceacademy.it/vsl-conferenza-*` scelta dal modello finche' e' valido, poi mostra
 *   una pagina gentile «link scaduto, scrivi a Marta». La scadenza e' vera.
 *
 * Interruttore `app_settings.test_video_orario` (niente deploy):
 *   {"attivo": true, "percentuale": 50, "scadenza_ore": 3, "fino_al": "YYYY-MM-DD",
 *    "risposta_entro_ore": 3, "margine_call_min": 60, "fascia": ["08:30", "21:30"]}
 * Riga assente, illeggibile, `attivo` != true o `fino_al` passato = nessuna chat NUOVA
 * entra nel test. Le chat gia' nel braccio test finiscono il loro giro (il lead aspetta un
 * link che gli abbiamo promesso): il cron li manda comunque.
 *
 * Questo file e' puro (niente DB, niente rete): decisioni, testi e calcoli orari.
 * L'I/O sta in `lib/test-video-orario-io.ts`.
 */
import { VIDEO_EVERGREEN } from './outbound-sanitize';
import { giornoRoma, oraRoma, romeDayKey, romeOffset } from './rome-time';

export const KEY_TEST_VIDEO_ORARIO = 'test_video_orario';

export type BraccioVideo = 'test' | 'controllo';

export type ConfigTestVideo = {
  attivo: boolean;
  percentuale: number;
  scadenzaOre: number;
  /** Ultimo giorno (Roma, incluso) in cui una chat NUOVA entra nel test. */
  finoAl: string | null;
  rispostaEntroOre: number;
  margineCallMin: number;
  /** Fascia d'invio in minuti dalla mezzanotte italiana, [da, a]. */
  fascia: [number, number];
};

export const DEFAULT_TEST_VIDEO: Omit<ConfigTestVideo, 'attivo' | 'finoAl'> = {
  percentuale: 50,
  scadenzaOre: 3,
  rispostaEntroOre: 3,
  margineCallMin: 60,
  fascia: [8 * 60 + 30, 21 * 60 + 30],
};

function minutiDaHHMM(s: unknown): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function numeroIn(v: unknown, def: number, min: number, max: number): number {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** La configurazione, sempre leggibile (spenta se la riga manca o e' storta). */
export function parseTestVideo(raw: unknown): ConfigTestVideo {
  const spento: ConfigTestVideo = { attivo: false, finoAl: null, ...DEFAULT_TEST_VIDEO };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return spento;
  const r = raw as Record<string, unknown>;
  const finoAl = typeof r.fino_al === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.fino_al) ? r.fino_al : null;
  const da = Array.isArray(r.fascia) ? minutiDaHHMM(r.fascia[0]) : null;
  const a = Array.isArray(r.fascia) ? minutiDaHHMM(r.fascia[1]) : null;
  const fascia: [number, number] = da !== null && a !== null && da < a ? [da, a] : DEFAULT_TEST_VIDEO.fascia;
  return {
    attivo: r.attivo === true,
    percentuale: Math.round(numeroIn(r.percentuale, DEFAULT_TEST_VIDEO.percentuale, 0, 100)),
    scadenzaOre: numeroIn(r.scadenza_ore, DEFAULT_TEST_VIDEO.scadenzaOre, 0.5, 48),
    finoAl,
    rispostaEntroOre: numeroIn(r.risposta_entro_ore, DEFAULT_TEST_VIDEO.rispostaEntroOre, 0.5, 48),
    margineCallMin: numeroIn(r.margine_call_min, DEFAULT_TEST_VIDEO.margineCallMin, 0, 24 * 60),
    fascia,
  };
}

/** Il test accetta chat NUOVE adesso? Spento, percentuale 0 o oltre `fino_al` = no. */
export function testApertoANuove(cfg: ConfigTestVideo, nowMs: number): boolean {
  if (!cfg.attivo || cfg.percentuale <= 0) return false;
  if (cfg.finoAl && romeDayKey(new Date(nowMs)) > cfg.finoAl) return false;
  return true;
}

/** Secchiello 0-99 stabile della conversazione (FNV-1a 32 bit, prefisso proprio del test). */
export function secchielloVideo(conversationId: number): number {
  const s = `test-video-orario:${conversationId}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 100;
}

export function braccioVideo(conversationId: number, percentuale: number): BraccioVideo {
  return secchielloVideo(conversationId) < percentuale ? 'test' : 'controllo';
}

export function braccioValido(v: unknown): BraccioVideo | null {
  return v === 'test' || v === 'controllo' ? v : null;
}

// ── Il blocco di conferma del turno dell'appuntamento ────────────────────────────────

const LINK_EVERGREEN: readonly string[] = Object.values(VIDEO_EVERGREEN);
/** I quattro conferenza (nuovi e vecchi): li riconosce, ne estrae il primo. */
const LINK_CONFERENZA_RE = /https?:\/\/(?:lp\.feniceacademy\.it\/vsl-conferenza-[A-Za-z0-9_-]+|corso\.feniceacademy\.it\/conferenza-[A-Za-z0-9_-]+)/g;

/** Il link conferenza nuovo che il modello ha scritto nelle bolle, o null. */
export function linkConferenzaDelBlocco(parts: readonly string[]): string | null {
  for (const p of parts) {
    for (const m of p.matchAll(LINK_CONFERENZA_RE)) {
      if (LINK_EVERGREEN.includes(m[0])) return m[0];
    }
  }
  return null;
}

const haConferenza = (p: string) => new RegExp(LINK_CONFERENZA_RE.source).test(p);
/** Le bolle del passaggio 3 senza link (il pitch staccato) e il passaggio 4. */
const PITCH_O_FATTO_RE = /\bFATTO\b|quando\s+(riesci|puoi)\s+a\s+veder|dentro\s+ci\s+sono\s+le\s+professioni|guarda\s+questo\s+video|20\s*minuti/i;

/**
 * Il blocco di conferma si puo' trasformare? Serve un conferenza nuovo, e le bolle del
 * video non devono contenere anche Noemi o la data (bolle fuse dal modello: togliendole si
 * perderebbe la conferma). Se no la chat resta fuori dal test, in entrambi i bracci.
 */
export function bloccoTrasformabile(parts: readonly string[]): boolean {
  if (!linkConferenzaDelBlocco(parts)) return false;
  return !parts.some((p) => (haConferenza(p) || PITCH_O_FATTO_RE.test(p)) && /Noemi|\*[^*]*\d{1,2}[:.]\d{2}[^*]*\*/.test(p));
}

/**
 * Braccio test, turno dell'appuntamento: via le bolle del video (link, pitch, FATTO), in
 * coda la domanda su quando guardarlo. Le altre bolle (conferma della data, Noemi)
 * restano identiche.
 */
export function bloccoConDomanda(parts: readonly string[], scadenzaOre: number): string[] {
  const resto = parts.filter((p) => !haConferenza(p) && !PITCH_O_FATTO_RE.test(p));
  return [...resto, testoDomanda(scadenzaOre)];
}

// ── Testi (da approvare col titolare) ────────────────────────────────────────────────

export function oreLeggibili(ore: number): string {
  if (ore === 1) return "un'ora";
  if (Number.isInteger(ore)) return `${ore} ore`;
  const min = Math.round(ore * 60);
  return `${min} minuti`;
}

/** La domanda, una bolla, al posto dei passaggi 3 e 4 del blocco di conferma. */
export function testoDomanda(scadenzaOre: number): string {
  return `Ultima cosa, importante: prima della videochiamata devi vedere un video di 20 minuti con tutte le informazioni. Il link scade ${oreLeggibili(scadenzaOre)} dopo che te lo mando, quindi te lo mando quando puoi guardarlo. Tu quando riesci a vederlo, oggi o domani, e verso che ora?`;
}

/** "oggi", "domani" o "giovedì 4": il giorno come lo legge il lead. */
export function giornoRelativo(ms: number, nowMs: number): string {
  const g = romeDayKey(new Date(ms));
  if (g === romeDayKey(new Date(nowMs))) return 'oggi';
  if (g === romeDayKey(new Date(nowMs + 24 * 3600_000))) return 'domani';
  return giornoRoma(new Date(ms));
}

export type MotivoAggiustamento = 'prima_della_call' | 'fascia' | 'finestra' | null;

/** La conferma dell'orario d'invio (una bolla). */
export function testoProgrammato(invioMs: number, nowMs: number, scadenzaOre: number, motivo: MotivoAggiustamento): string {
  const quando = `*${giornoRelativo(invioMs, nowMs)} alle ${oraRoma(new Date(invioMs))}*`;
  const coda = `Da lì hai ${oreLeggibili(scadenzaOre)} per guardarlo, poi il link scade.`;
  if (motivo === 'prima_della_call') return `La videochiamata viene prima, quindi te lo mando ${quando}. ${coda}`;
  if (motivo) return `Allora te lo mando ${quando}, è l'orario più vicino in cui posso mandartelo. ${coda}`;
  return `Perfetto, te lo mando ${quando}. ${coda}`;
}

/** Le due bolle del link (subito o all'orario). */
export function bolleLink(link: string, invioMs: number, scadeMs: number, nome: string | null): string[] {
  const saluto = nome ? `Ciao ${nome}! ` : '';
  const scade = romeDayKey(new Date(scadeMs)) === romeDayKey(new Date(invioMs))
    ? `fino alle ${oraRoma(new Date(scadeMs))}`
    : `fino a ${giornoRelativo(scadeMs, invioMs)} alle ${oraRoma(new Date(scadeMs))}`;
  return [
    `${saluto}*Ecco il video da guardare prima della videochiamata*, dura 20 minuti 👉 ${link}`,
    `Il link resta attivo ${scade}. Quando l'hai visto scrivimi FATTO qui, così lo segno`,
  ];
}

/**
 * Ripiego del cron quando il lead non ha risposto alla domanda (titolare 03/12/2026): un
 * UNICO messaggio (anti-ban) nello stile del sollecito video di oggi
 * (`fenice_sollecito_video_gdo_v1/v2`, scripts/create-sollecito-video-templates.mjs: «ti
 * ricordo il video… 20 minuti… FATTO… Noemi… richiamala»), con dentro il link a scadenza.
 * Nessun a capo: e' una bolla sola.
 */
export function testoRipiego(link: string, invioMs: number, scadeMs: number, nome: string | null): string {
  const saluto = nome ? `Ciao ${nome}` : 'Ciao';
  const scade = romeDayKey(new Date(scadeMs)) === romeDayKey(new Date(invioMs))
    ? `fino alle ${oraRoma(new Date(scadeMs))}`
    : `fino a ${giornoRelativo(scadeMs, invioMs)} alle ${oraRoma(new Date(scadeMs))}`;
  return `${saluto}, ti scrivo per il video del tuo appuntamento 🙂 te lo mando adesso così non resti senza: sono 20 minuti e servono per arrivare preparato alla call 👉 ${link} Il link resta attivo ${scade}, poi scade. Quando l'hai visto scrivimi FATTO qui, così lo segno. Ti ricordo anche che prima della call ti chiama Noemi, una collega, da un cellulare: è il passaggio che conferma l'appuntamento, se ti scappa la chiamata richiamala pure su quel numero`;
}

/** Nota per il modello nei turni dopo la domanda (contextNote, mai lo script di vendita). */
export function notaPerIlModello(i: {
  stato: 'domanda' | 'programmato' | 'inviato';
  callMs: number | null;
  invioMs: number | null;
  scadeMs: number | null;
  scadenzaOre: number;
}): string {
  const call = i.callMs ? ` La sua videochiamata è ${giornoRoma(new Date(i.callMs))} alle ${oraRoma(new Date(i.callMs))}.` : '';
  const tag = 'Il tag è [VIDEO_QUANDO|<data e ora ISO 8601 con fuso>] oppure [VIDEO_QUANDO|SUBITO].';
  const regolaLink = "Non scrivere MAI tu un link al video e non dire tu a che ora parte: la conferma con l'orario giusto e il link li aggiunge il sistema in coda al tuo messaggio.";
  const regolaNo = "Se il lead ti dice chiaramente che il video non l'ha visto o che non lo guarderà, aggiungi in fondo [VIDEO_NO|<le sue parole>] (il lead non lo vede) e continua come faresti di solito.";
  if (i.stato === 'inviato') {
    const scade = i.scadeMs ? `, il link vale fino alle ${oraRoma(new Date(i.scadeMs))} di ${giornoRoma(new Date(i.scadeMs))}` : '';
    return [
      `VIDEO PRIMA DELLA CALL: il video gli è già arrivato${scade} (il link scade ${oreLeggibili(i.scadenzaOre)} dopo l'invio).${call}`,
      'Se ti dice che il link è scaduto o non si apre, o ti chiede di rimandarglielo, scrivi una riga gentile senza link e chiudi con [VIDEO_QUANDO|SUBITO]; se ti dice un momento preciso più avanti, metti quello nel tag.',
      tag, regolaLink, regolaNo,
    ].join(' ');
  }
  if (i.stato === 'programmato') {
    const quando = i.invioMs ? ` Gli parte ${giornoRoma(new Date(i.invioMs))} alle ${oraRoma(new Date(i.invioMs))}.` : '';
    return [
      `VIDEO PRIMA DELLA CALL: il video NON gli è ancora arrivato, gliel'abbiamo programmato.${quando}${call}`,
      "Se ti chiede di averlo adesso, chiudi con [VIDEO_QUANDO|SUBITO]; se vuole cambiare orario, metti il nuovo orario nel tag. Se no non parlarne.",
      tag, regolaLink, regolaNo,
    ].join(' ');
  }
  return [
    `VIDEO PRIMA DELLA CALL: il video NON gli è ancora arrivato. Nel tuo ultimo messaggio gli hai chiesto quando può guardarlo, perché il link scade ${oreLeggibili(i.scadenzaOre)} dopo l'invio.${call}`,
    'Se nel suo messaggio ti dice quando lo guarda, anche a modo suo ("stasera dopo cena", "domani mattina", "dopo le 21", "verso le 6"), chiudi con il tag e l\'orario che ha detto lui, calcolato dall\'ora di adesso. Se è vago prendi l\'inizio di quel momento: stamattina o domani mattina 9:00, pausa pranzo 13:00, pomeriggio 15:00, stasera 20:30, dopo cena 21:00.',
    'Se ti dice adesso, subito, ora, "mandalo pure", o comunque lo vuole vedere ora, chiudi con [VIDEO_QUANDO|SUBITO].',
    tag, regolaLink, regolaNo,
    'Se oltre al quando ti scrive altro, rispondi a quello in una riga; se non c\'è altro, scrivi solo il tag, senza testo. Se non ti dice quando, non rifare la domanda e non insistere: rispondi a quello che ti scrive, il video glielo mandiamo comunque.',
  ].join(' ');
}

// ── Pianificazione dell'invio ───────────────────────────────────────────────────────

const MIN = 60_000;
const H = 3600_000;

/** Minuti dalla mezzanotte italiana di `ms`. */
export function minutiRoma(ms: number): number {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  const [h, m] = f.split(':').map(Number);
  return h * 60 + m;
}

/** L'istante del giorno italiano di `ms` all'ora `minuti` (dalla mezzanotte). */
export function istanteRoma(ms: number, minuti: number): number {
  const giorno = romeDayKey(new Date(ms));
  const hh = String(Math.floor(minuti / 60)).padStart(2, '0');
  const mm = String(minuti % 60).padStart(2, '0');
  // L'offset si prende a mezzogiorno di quel giorno: regge i giorni del cambio d'ora.
  const off = romeOffset(new Date(`${giorno}T12:00:00Z`));
  return Date.parse(`${giorno}T${hh}:${mm}:00${off}`);
}

export function inFascia(ms: number, fascia: [number, number]): boolean {
  const m = minutiRoma(ms);
  return m >= fascia[0] && m <= fascia[1];
}

export type Piano =
  | { tipo: 'subito'; invioMs: number; motivo: MotivoAggiustamento }
  | { tipo: 'programmato'; invioMs: number; motivo: MotivoAggiustamento };

/**
 * Quando mandare il link.
 *
 * - `richiestaMs` null = "subito". Una richiesta entro 10 minuti da adesso vale subito.
 * - Mai dopo `callMs - margineCallMin` (il video si guarda PRIMA della call).
 * - Mai oltre la finestra di 24h di WhatsApp: `finestraFinoMs` (ultimo inbound + 23h).
 *   Non esiste un template approvato col link variabile, quindi fuori finestra non si
 *   puo' mandare: si anticipa dentro.
 * - Solo nella fascia d'invio (es. 08:30-21:30). Fuori fascia si sposta all'orario utile
 *   piu' vicino: indietro a fine fascia della stessa sera se la richiesta e' notturna,
 *   avanti a inizio fascia se e' l'alba.
 * - Se non resta nessun orario programmabile valido si manda subito: il lead e' in chat
 *   (nel turno del modello) o comunque non c'e' alternativa onesta prima della call.
 */
export function pianificaInvio(i: {
  richiestaMs: number | null;
  nowMs: number;
  callMs: number | null;
  finestraFinoMs: number | null;
  cfg: Pick<ConfigTestVideo, 'margineCallMin' | 'fascia'>;
}): Piano {
  const { nowMs, cfg } = i;
  if (i.richiestaMs === null || !Number.isFinite(i.richiestaMs) || i.richiestaMs <= nowMs + 10 * MIN) {
    return { tipo: 'subito', invioMs: nowMs, motivo: null };
  }
  const limiteCall = i.callMs !== null ? i.callMs - cfg.margineCallMin * MIN : Infinity;
  const limiteFinestra = i.finestraFinoMs ?? Infinity;
  const limite = Math.min(limiteCall, limiteFinestra);
  let motivo: MotivoAggiustamento = null;
  let t = i.richiestaMs;
  if (t > limite) {
    t = limite;
    motivo = limiteCall <= limiteFinestra ? 'prima_della_call' : 'finestra';
  }
  if (!inFascia(t, cfg.fascia)) {
    const m = minutiRoma(t);
    const fineStessoGiorno = istanteRoma(t, cfg.fascia[1]);
    const inizioStessoGiorno = istanteRoma(t, cfg.fascia[0]);
    const fineGiornoPrima = istanteRoma(t - 24 * H, cfg.fascia[1]);
    // Notte (dopo la fascia): indietro a fine fascia della stessa sera.
    // Alba (prima della fascia): avanti a inizio fascia se sta nel limite, se no indietro
    // a fine fascia della sera prima.
    const candidati = m > cfg.fascia[1]
      ? [fineStessoGiorno, istanteRoma(t + 24 * H, cfg.fascia[0])]
      : [inizioStessoGiorno, fineGiornoPrima];
    const ok = candidati.find((c) => c > nowMs + 10 * MIN && c <= limite);
    if (ok === undefined) return { tipo: 'subito', invioMs: nowMs, motivo: motivo ?? 'fascia' };
    t = ok;
    motivo = motivo ?? 'fascia';
  }
  if (t <= nowMs + 10 * MIN) return { tipo: 'subito', invioMs: nowMs, motivo };
  return { tipo: 'programmato', invioMs: t, motivo };
}

/**
 * Fallback del cron: il lead non ha risposto alla domanda entro `rispostaEntroOre`.
 * Si manda adesso se siamo in fascia e prima del limite; se no al primo orario di fascia
 * utile dentro i limiti; se non ce n'e' nessuno, null (il cron registra e non manda).
 */
export function pianificaFallback(i: {
  nowMs: number;
  callMs: number | null;
  finestraFinoMs: number | null;
  cfg: Pick<ConfigTestVideo, 'margineCallMin' | 'fascia'>;
}): number | null {
  const limite = Math.min(
    i.callMs !== null ? i.callMs - i.cfg.margineCallMin * MIN : Infinity,
    i.finestraFinoMs ?? Infinity,
  );
  if (i.nowMs > limite) return null;
  if (inFascia(i.nowMs, i.cfg.fascia)) return i.nowMs;
  const m = minutiRoma(i.nowMs);
  const prossimo = m < i.cfg.fascia[0] ? istanteRoma(i.nowMs, i.cfg.fascia[0]) : istanteRoma(i.nowMs + 24 * H, i.cfg.fascia[0]);
  return prossimo <= limite ? prossimo : null;
}

/** Fine della finestra utile per il testo libero: ultimo inbound + 23 ore (un'ora di margine). */
export function finestraFino(ultimoInboundMs: number | null): number | null {
  return ultimoInboundMs === null ? null : ultimoInboundMs + 23 * H;
}

/**
 * Il cron puo' mandare adesso un invio programmato? Va in fascia, a finestra aperta e
 * prima della call. Se l'orario programmato e' ormai oltre il limite (call spostata
 * prima) si manda adesso, se le altre condizioni reggono.
 */
export function decisioneCron(i: {
  invioMs: number;
  nowMs: number;
  callMs: number | null;
  ultimoInboundMs: number | null;
  cfg: Pick<ConfigTestVideo, 'margineCallMin' | 'fascia'>;
}): 'manda' | 'aspetta' | 'call_passata' | 'finestra_chiusa' {
  if (i.callMs !== null && i.nowMs >= i.callMs - 20 * MIN) return 'call_passata';
  const limiteCall = i.callMs !== null ? i.callMs - i.cfg.margineCallMin * MIN : Infinity;
  const dovuto = i.invioMs <= i.nowMs || i.nowMs >= limiteCall;
  if (!dovuto) return 'aspetta';
  if (i.ultimoInboundMs === null || i.nowMs - i.ultimoInboundMs >= 24 * H - 5 * MIN) return 'finestra_chiusa';
  if (!inFascia(i.nowMs, i.cfg.fascia)) return 'aspetta';
  return 'manda';
}

// ── Tag del modello ─────────────────────────────────────────────────────────────────

const VIDEO_QUANDO_RE = /\[VIDEO_QUANDO\|([^\]]*)\]/gi;

/** `'subito'`, un ISO con fuso, o `'non_valido'` (argomento che non e' una data). */
export type VideoQuando = 'subito' | { iso: string } | 'non_valido';

export function leggiVideoQuando(raw: string): VideoQuando | undefined {
  const arg = [...raw.matchAll(VIDEO_QUANDO_RE)].map((m) => (m[1] ?? '').trim())[0];
  if (arg === undefined) return undefined;
  if (/^(subito|ora|adesso)$/i.test(arg)) return 'subito';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(arg) && Number.isFinite(Date.parse(arg))) {
    return { iso: arg };
  }
  return 'non_valido';
}

export function togliVideoQuando(raw: string): string {
  return raw.replace(VIDEO_QUANDO_RE, '');
}

// ── Il link nostro ──────────────────────────────────────────────────────────────────

export const BASE_LINK_VIDEO_DEFAULT = 'https://web-app-messaggistica.vercel.app';
export const PATH_LINK_VIDEO = '/video/';
/** `ilike` dei messaggi con un nostro link video (precall-reminders). */
export const VIDEO_TOKEN_ILIKE = `%${PATH_LINK_VIDEO}%`;
/** Riconosce un nostro link video in un testo (qualunque base). */
export const LINK_TOKEN_RE = /https?:\/\/[^\s/]+\/video\/[A-Za-z0-9]{10,}/;

export function baseLinkVideo(env: string | undefined = process.env.VIDEO_LINK_BASE_URL): string {
  const b = (env ?? '').trim().replace(/\/+$/, '');
  return b || BASE_LINK_VIDEO_DEFAULT;
}

export function urlLinkVideo(token: string, base: string = baseLinkVideo()): string {
  return `${base}${PATH_LINK_VIDEO}${token}`;
}

const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
/** Token casuale di 12 caratteri (≈ 70 bit), senza caratteri ambigui. */
export function nuovoToken(randomBytes: (n: number) => Uint8Array): string {
  const b = randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += ALFABETO[b[i] % ALFABETO.length];
  return s;
}

export function tokenValido(t: string): boolean {
  return /^[A-Za-z0-9]{10,32}$/.test(t);
}

/** Lo user agent e' un'anteprima/robot (WhatsApp, Facebook, ...), non il lead? */
export function eAnteprima(userAgent: string | null): boolean {
  return /whatsapp|facebookexternalhit|facebot|meta-externalagent|twitterbot|telegrambot|slackbot|discordbot|googlebot|bingbot|bot\b|crawler|spider|preview/i.test(userAgent ?? '');
}

export type StatoLink = 'valido' | 'scaduto' | 'inesistente';
export function statoLink(row: { scade_at: string } | null, nowMs: number): StatoLink {
  if (!row) return 'inesistente';
  return nowMs < Date.parse(row.scade_at) ? 'valido' : 'scaduto';
}

/** wa.me del numero della chat, per il bottone «scrivi a Marta» della pagina scaduta. */
export function linkWhatsapp(waNumber: string | null | undefined): string | null {
  const n = (waNumber ?? '').replace(/^whatsapp:/i, '').replace(/[^\d]/g, '');
  if (n.length < 8) return null;
  return `https://wa.me/${n}?text=${encodeURIComponent('Ciao Marta, mi rimandi il link del video?')}`;
}

export function paginaScaduta(i: { scadenzaOre: number; wa: string | null }): string {
  const bottone = i.wa
    ? `<a class="btn" href="${i.wa}">Scrivi a Marta su WhatsApp</a>`
    : '<p>Scrivi a Marta nella chat WhatsApp da cui ti è arrivato il link.</p>';
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Link scaduto</title>
<style>body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#faf7f2;color:#222;display:flex;min-height:100vh;align-items:center;justify-content:center}main{max-width:420px;margin:24px 16px;background:#fff;border-radius:16px;padding:28px 24px;box-shadow:0 2px 12px rgba(0,0,0,.08);text-align:center}h1{font-size:1.3rem;margin:0 0 12px}p{line-height:1.5;margin:0 0 18px}.btn{display:inline-block;background:#25d366;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:999px}</style></head>
<body><main><h1>Questo link è scaduto</h1><p>Il video si poteva aprire per ${oreLeggibili(i.scadenzaOre)} dall'invio. Nessun problema: scrivi a Marta e te ne manda subito uno nuovo.</p>${bottone}</main></body></html>`;
}

/**
 * Braccio test, turni dopo la domanda: se il modello ha scritto lui un conferenza (non
 * dovrebbe), il link grezzo NON parte: al suo posto il link a scadenza. Torna le bolle e
 * quanti link ha sostituito.
 */
export function sostituisciLinkConferenza(parts: readonly string[], url: string): { parts: string[]; sostituiti: number } {
  let sostituiti = 0;
  const out = parts.map((p) => p.replace(new RegExp(LINK_CONFERENZA_RE.source, 'g'), () => {
    sostituiti++;
    return url;
  }));
  return { parts: out, sostituiti };
}

/** Il primo conferenza (nuovo o vecchio) nelle bolle, qualunque sia. */
export function linkConferenzaQualsiasi(parts: readonly string[]): string | null {
  for (const p of parts) {
    const m = p.match(new RegExp(LINK_CONFERENZA_RE.source));
    if (m) return m[0];
  }
  return null;
}

/** In che punto del giro e' la chat del braccio test. */
export function statoGiro(s: { domandaAt: string | null; invioAt: string | null; inviatoAt: string | null }): 'domanda' | 'programmato' | 'inviato' | null {
  if (s.inviatoAt) return 'inviato';
  if (s.invioAt) return 'programmato';
  if (s.domandaAt) return 'domanda';
  return null;
}

export function paginaInesistente(): string {
  return `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Link non valido</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px 16px"><h1 style="font-size:1.2rem">Link non valido</h1><p>Scrivi a Marta nella chat WhatsApp da cui ti è arrivato il link.</p></body></html>`;
}
