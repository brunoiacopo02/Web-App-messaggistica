import Anthropic from '@anthropic-ai/sdk';
import { buildMarioSystem } from './mario-prompt';
import { romeNowContext } from './rome-time';
import { bookingSlotsContext, computeBookingDays } from './booking-slots';
import type { OreOccupate } from './ore-occupate';
import { sanitizeOutbound } from './outbound-sanitize';
import { isoWithOffset } from './bot-contract';
import { isSlugProfessione, type SlugProfessione } from './professioni';
import { getSupabaseAdmin } from './supabase/admin';
import { braccioConversazione, MODELLO_DEL_BRACCIO, MODELLO_SONNET, type BraccioMario } from './mario-braccio';
import { BLOCCO_OPUS } from './mario-blocco-opus';
import { leggiVideoQuando, type VideoQuando } from './test-video-orario';

/** Il modello base di Mario (braccio `sonnet` dell'A/B, e il lancio). Fino al 07/11/2026
 *  era claude-sonnet-5. */
export const MARIO_MODEL = MODELLO_SONNET;

/**
 * Il ragionamento "spento" di Sonnet 5.5. `thinking: {type:'disabled'}` su claude-sonnet-5-5
 * e' un 400: il minimo e' `between_tools` (nessun ragionamento esteso), accettato solo con
 * effort `high` o piu' basso. `high` e' il default che Sonnet 5 usava senza dirlo.
 */
export const PARAMETRI_SONNET_SENZA_RAGIONAMENTO = {
  thinking: { type: 'between_tools' },
  output_config: { effort: 'high' },
} as const;

/** I parametri della richiesta per un braccio: modello, ragionamento, system, messaggi.
 *  Esportata perche' la prova a secco usi gli stessi byte della produzione. */
export function parametriMario(
  braccio: BraccioMario,
  p: { systemStabile: string; systemVariabile: string; messages: MarioTurn[] },
): Anthropic.MessageCreateParamsNonStreaming {
  if (braccio === 'opus') {
    // Il blocco sta nella parte stabile, dentro la cache: e' uguale per tutti i lead.
    // Opus 5.5 non spegne il ragionamento: effort medio, come nella prova del 03/11.
    // max_tokens comprende i token del ragionamento (in prova ~660 di uscita in media).
    return {
      model: MODELLO_DEL_BRACCIO.opus,
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      system: [
        { type: 'text', text: `${p.systemStabile}\n\n${BLOCCO_OPUS}`, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: p.systemVariabile },
      ],
      messages: p.messages,
    } as unknown as Anthropic.MessageCreateParamsNonStreaming;
  }
  return {
    model: MODELLO_DEL_BRACCIO.sonnet,
    max_tokens: 1400,
    ...PARAMETRI_SONNET_SENZA_RAGIONAMENTO,
    system: [
      { type: 'text', text: p.systemStabile, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: p.systemVariabile },
    ],
    messages: p.messages,
  } as unknown as Anthropic.MessageCreateParamsNonStreaming;
}

export type MarioTurn = { role: 'user' | 'assistant'; content: string };
export type MarioOutcome = 'APPUNTAMENTO' | 'RICHIAMO' | 'DA_SCARTARE' | 'INTERROTTO';
export type MarioResult = {
  visibleReply: string;
  appointmentFixed: boolean;
  passToHuman: boolean;
  videoWatched: boolean;
  outcome?: MarioOutcome;
  scheduledAt?: string;
  discardReason?: string;
  note?: string;
  /** Un secondo recapito o un'informazione che il lead vuole far arrivare a chi lo
   *  chiama. Non è un esito: non tocca lo stato del lead, la conversazione prosegue. */
  notaCrm?: string;
  /** I due giorni prenotabili ('YYYY-MM-DD') che il modello ha DAVVERO visto nel
   *  prompt di questo turno. Viaggiano fino a `checkDataAppuntamento` perché guardia e
   *  prompt giudichino la stessa finestra: ricalcolarla dopo significa, a mezzanotte,
   *  scartare la call che il bot ha appena promesso al lead. Lo riempie solo
   *  `generateMarioReply`: `parseMarioReply`, che vede solo il testo, non lo conosce. */
  bookingDays?: readonly string[];
  /** Token del prompt ripresi dalla cache di Anthropic (`letti`) e messi in cache
   *  (`scritti`) in questo turno. Serve solo a controllare che il caching lavori:
   *  `letti` a zero su tutte le risposte significa che il prefisso non e' stabile.
   *  Lo riempie solo `generateMarioReply`. */
  cache?: { letti: number; scritti: number };
  /** Braccio dell'A/B e modello che ha scritto DAVVERO questa risposta (se Opus rifiuta
   *  o fallisce si ripiega su Sonnet: `braccio` resta 'opus', `modello` dice Sonnet e
   *  `ripiego` il perche'). Lo riempie solo `generateMarioReply`. */
  braccio?: BraccioMario;
  modello?: string;
  ripiego?: string;
  /** Token della risposta, per il costo per braccio. */
  token?: { input: number; output: number };
  /** Scheda del corso che Mario chiede di inviare al lead (tag `[SCHEDA:<slug>]`). Solo
   *  slug del catalogo: un valore inventato va in `schedaNonValida`, non qui. */
  schedaRichiesta?: SlugProfessione;
  /** Argomento del tag `[SCHEDA:...]` che non è uno slug del catalogo: il testo è pulito,
   *  nessuna scheda viene inviata, ma il caso resta visibile nei log. */
  schedaNonValida?: string;
  /** Lead GDO: giorno e ora nuovi per la call, dal tag `[SPOSTA|<ISO>]` (PO 28/10/2026).
   *  Grezzo come l'ha scritto il modello: lo verifica `lib/gdo-spostamento.ts`. */
  spostaAt?: string;
  /** Test «video all'orario scelto» (lib/test-video-orario.ts): quando il lead vuole il
   *  link del video, dal tag `[VIDEO_QUANDO|<ISO>|SUBITO]`. Lo usa solo il braccio test. */
  videoQuando?: VideoQuando;
  /** Test video: il lead dice che il video non l'ha visto o non lo vedra' (tag
   *  `[VIDEO_NO|<sue parole>]`), per la nota «❌ VIDEO NO» alle Conferme. */
  videoNo?: string;
};

const ESITO_RE = /\[ESITO:(APPUNTAMENTO|RICHIAMO|SCARTO|INTERROTTO)\|([^\]]*)\]/i;
/** Globale di proposito: il modello può emetterne due (due recapiti nello stesso
 *  messaggio). Con la regex non globale la seconda restava nel testo visibile, e il
 *  lead si vedeva arrivare una bolla col tag tecnico e dentro il proprio numero. */
const NOTA_RE = /\[NOTA\|([^\]]*)\]/gi;
/** Come NOTA_RE: globale, così un secondo tag nello stesso messaggio non finisce in chat. */
const SCHEDA_RE = /\[SCHEDA:([^\]]*)\]/gi;
/** Il tag del vecchio riscaldamento (fino al 27/10/2026 le domande le faceva il modello):
 *  oggi non significa niente, ma se il modello lo ricopia dalla cronologia non deve
 *  arrivare al lead. Le domande le scrive il codice, vedi lib/gdo-warmup.ts. */
const RISCALDAMENTO_RE = /\[RISCALDAMENTO:([0-3])\]/gi;
/** Lo spostamento della call di un lead GDO (vedi lib/gdo-spostamento.ts). Globale: mai in chat. */
const SPOSTA_RE = /\[SPOSTA\|([^\]]*)\]/gi;

/** Rileva tag speciali, li rimuove dal testo visibile e ritorna flag + esito strutturato. */
export function parseMarioReply(raw: string): MarioResult {
  const legacyAppointment = raw.includes('[APPUNTAMENTO_FISSATO]');
  const passToHuman = raw.includes('[PASSAGGIO_UMANO]');
  const videoWatched = raw.includes('[VIDEO_VISTO]');

  let outcome: MarioOutcome | undefined;
  let scheduledAt: string | undefined;
  let discardReason: string | undefined;
  let note: string | undefined;

  const m = raw.match(ESITO_RE);
  if (m) {
    const kind = m[1].toUpperCase();
    const arg = (m[2] ?? '').trim();
    if (kind === 'APPUNTAMENTO') { outcome = 'APPUNTAMENTO'; scheduledAt = arg || undefined; }
    else if (kind === 'RICHIAMO') {
      outcome = 'RICHIAMO';
      // Il modello può mettere qui una data SOLO se gliel'ha detta il lead; quando il
      // lead dice "a settembre" mette le sue parole. Un argomento che non è una data
      // ISO con fuso NON diventa un istante: sarebbe un'ora inventata, ed è esattamente
      // quello che per mesi è finito in agenda ai commerciali (22 richiami su 26 su
      // un'ora tonda che nessuno aveva detto).
      if (arg && isoWithOffset(arg)) scheduledAt = arg;
      else note = arg || undefined;
    }
    else if (kind === 'SCARTO') { outcome = 'DA_SCARTARE'; discardReason = arg || undefined; }
    else if (kind === 'INTERROTTO') { outcome = 'INTERROTTO'; note = arg || undefined; }
  }

  // Tutte le note del turno, non solo la prima: al CRM ne parte una sola, quindi si
  // uniscono. Perderne una significherebbe perdere un recapito che il lead ha dato.
  const noteRaccolte = [...raw.matchAll(NOTA_RE)].map((m) => (m[1] ?? '').trim()).filter(Boolean);
  const notaCrm = noteRaccolte.length > 0 ? noteRaccolte.join('; ') : undefined;

  const schedaArg = [...raw.matchAll(SCHEDA_RE)].map((m) => (m[1] ?? '').trim().toLowerCase())[0];
  const schedaRichiesta = schedaArg && isSlugProfessione(schedaArg) ? schedaArg : undefined;
  const schedaNonValida = schedaArg && !schedaRichiesta ? schedaArg : undefined;

  const spostaAt = [...raw.matchAll(SPOSTA_RE)].map((m) => (m[1] ?? '').trim())[0];
  const videoQuando = leggiVideoQuando(raw);
  const videoNo = [...raw.matchAll(/\[VIDEO_NO\|([^\]]*)\]/gi)].map((m) => (m[1] ?? '').trim()).find(Boolean);

  const visibleReply = sanitizeOutbound(
    raw
      .replace(ESITO_RE, '')
      .replace(/\[APPUNTAMENTO_FISSATO\]/g, '')
      .replace(/\[PASSAGGIO_UMANO\]/g, '')
      .replace(/\[VIDEO_VISTO\]/g, '')
      .replace(NOTA_RE, '')
      .replace(SCHEDA_RE, '')
      .replace(RISCALDAMENTO_RE, '')
      .replace(SPOSTA_RE, '')
      .replace(/\[VIDEO_QUANDO\|[^\]]*\]/gi, '')
      .replace(/\[VIDEO_NO\|[^\]]*\]/gi, '')
      .trim(),
  );

  return {
    visibleReply,
    appointmentFixed: legacyAppointment || outcome === 'APPUNTAMENTO',
    passToHuman,
    videoWatched,
    outcome,
    scheduledAt,
    discardReason,
    note,
    notaCrm,
    schedaRichiesta,
    schedaNonValida,
    ...(spostaAt !== undefined ? { spostaAt } : {}),
    ...(videoQuando !== undefined ? { videoQuando } : {}),
    ...(videoNo ? { videoNo } : {}),
  };
}

let _client: Anthropic | null = null;
function getClient(): Anthropic {
  if (_client) return _client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('Missing ANTHROPIC_API_KEY');
  _client = new Anthropic({ apiKey, maxRetries: 5, timeout: 60_000 });
  return _client;
}

/** Il client condiviso, per gli altri generatori (lancio) che usano lo stesso modello. */
export function getAnthropicClient(): Anthropic {
  return getClient();
}

/**
 * Contesto per i lead arruolati per conto di un GDO: l'appuntamento l'ha già preso il
 * commerciale al telefono e il video è già partito, quindi il bot non deve ripartire
 * col pitch. La sezione del prompt che descrive già questo comportamento è
 * "SE L'APPUNTAMENTO È GIÀ FISSATO": qui la si attiva, non la si riscrive.
 */
export const GDO_CONTEXT_NOTE =
  "CONTESTO DI QUESTA CONVERSAZIONE: l'appuntamento di questo lead è GIÀ FISSATO — l'ha preso " +
  'un tuo collega al telefono, e tu gli hai già mandato il link per scegliere giorno e ora e il ' +
  "video da vedere prima della call. Applica la sezione \"SE L'APPUNTAMENTO È GIÀ FISSATO\": non " +
  'ripartire col pitch, non riproporre la call e non rimandare il video. Il collega non si nomina mai.';

/** Cosa vede Mario al posto di un messaggio del lead senza testo. Le note vocali arrivano
 *  già trascritte, quindi qui resta il materiale visivo e i documenti. */
export const MEDIA_SENZA_TESTO =
  '[il lead ha inviato un contenuto senza testo: una foto, uno sticker, un video o un documento]';

/** Traccia in `event_log` un chiamante che ha passato una cronologia finita su un turno
 *  assistant: la richiesta parte lo stesso (vedi `generateMarioReply`), ma il chiamante
 *  va corretto. Un log che fallisce non deve mai fermare la risposta al lead. */
async function logTurnoAssistantFinaleRimosso(coda: readonly string[]): Promise<void> {
  try {
    await getSupabaseAdmin().from('event_log').insert({
      type: 'mario_turno_assistant_finale_rimosso',
      payload: { turni: coda.length, anteprima: coda.map((c) => c.slice(0, 120)) } as never,
      message: `Cronologia finita su ${coda.length} turno/i assistant: spostati nella nota di sistema`,
      level: 'warn',
    });
  } catch {
    // niente: il log e' un di piu'
  }
}

/** Genera la prossima risposta del bot data la cronologia. Inietta l'ora di Roma.
 *  `personaName` (default 'Mario') parametrizza SOLO il nome nel system prompt.
 *  `contextNote` aggiunge in coda al system un contesto specifico della conversazione.
 *  `giorniPieni` (date ISO) sono le giornate già al completo: il bot non le propone.
 *
 *  `timeoutMs` e `maxRetries` sovrascrivono, SOLO per questa chiamata, i valori con cui
 *  nasce il client (60s e 5 tentativi). Servono a chi gira dentro una funzione con un
 *  `maxDuration`: col default un singolo tentativo può bruciare l'intero budget della
 *  funzione, che viene uccisa a metà — e chi ha già mandato qualcosa al lead resta
 *  senza il modo di scriverselo da nessuna parte. Chi non li passa non cambia
 *  comportamento. */
export async function generateMarioReply(
  history: MarioTurn[],
  opts?: {
    now?: Date;
    personaName?: string;
    contextNote?: string;
    giorniPieni?: readonly string[];
    /** Ore gia' piene dal CRM (lib/ore-occupate.ts): Mario propone le meno piene. Senza, prompt come prima. */
    oreOccupate?: OreOccupate | null;
    timeoutMs?: number;
    maxRetries?: number;
    /** La conversazione: decide il braccio dell'A/B (lib/mario-braccio.ts). Senza, Sonnet. */
    conversationId?: number;
  },
): Promise<MarioResult> {
  // Un media senza didascalia (foto, sticker, documento) entra in `messages` con body
  // vuoto: l'API rifiuta l'intera richiesta con 400 "user messages must have non-empty
  // content", e siccome il messaggio resta nello storico quella chat non riceve più una
  // risposta, a nessun tentativo. Si sistema qui, al confine con Claude, così vale per
  // tutti i chiamanti.
  //
  // Il turno del lead NON si può scartare: il vuoto è quasi sempre l'ultimo messaggio
  // della chat, e togliendolo la conversazione finirebbe su un turno assistant — che
  // Sonnet 4.6 rifiuta a sua volta, con 400 "does not support assistant message prefill".
  // Si dice a Mario cosa è arrivato, così risponde al lead invece di ignorarlo.
  const turni = history.flatMap((t) => {
    if (typeof t.content === 'string' && t.content.trim() !== '') return [t];
    if (t.role === 'user') return [{ role: 'user' as const, content: MEDIA_SENZA_TESTO }];
    return []; // un turno di Mario senza testo non ha nulla da dire: via.
  });
  // La conversazione non puo' finire su un turno di Mario: claude-sonnet-5 rifiuta la
  // richiesta intera con 400 "does not support assistant message prefill". Succedeva
  // con la scheda "subito" del funnel Professioni (31/10-06/11/2026: 17 su 17, il lead
  // riceveva il PDF senza una riga). I turni di coda escono dai messaggi e Mario li
  // legge come nota di sistema, cosi' sa cosa ha gia' mandato e non lo ripete.
  const codaAssistant: string[] = [];
  while (turni.length > 0 && turni[turni.length - 1].role === 'assistant') {
    codaAssistant.unshift(turni.pop()!.content);
  }
  if (codaAssistant.length > 0) await logTurnoAssistantFinaleRimosso(codaAssistant);
  const notaCoda = codaAssistant.length > 0
    ? `GIA' INVIATO DA TE DOPO L'ULTIMO MESSAGGIO DEL LEAD (e' gia' in chat, non ripeterlo):\n${codaAssistant.map((c) => `«${c}»`).join('\n')}`
    : null;
  const messages =
    turni.length > 0
      ? turni
      : [{ role: 'user' as const, content: 'Inizia la conversazione presentandoti.' }];

  const now = opts?.now ?? new Date();
  const note = [opts?.contextNote, notaCoda].filter(Boolean).join('\n\n');
  const contextNote = note ? `\n\n${note}` : '';
  // I due giorni si calcolano UNA volta e si passano al blocco del prompt, così quelli
  // che il modello legge sono esattamente quelli che restituiamo al chiamante: sono
  // loro a dover arrivare fino alla guardia sull'esito, non un secondo calcolo fatto
  // qualche minuto dopo (a mezzanotte l'ancora ruota e la finestra cambia sotto i piedi).
  const giorni = computeBookingDays(now);
  // Il prompt e' spezzato in due SOLO per la cache di Anthropic: il primo blocco e'
  // il manuale, identico per ogni lead (varia solo col nome persona, quindi due sole
  // voci in cache), il secondo e' cio' che cambia a ogni turno. Concatenati danno la
  // stessa identica stringa di prima — i `\n\n` di giunzione stanno in testa al
  // secondo blocco — quindi il modello legge esattamente gli stessi byte.
  const systemStabile = buildMarioSystem(opts?.personaName ?? 'Mario');
  const systemVariabile = `\n\n${romeNowContext(now)}\n\n${bookingSlotsContext(now, { days: giorni, oreOccupate: opts?.oreOccupate })}${contextNote}`;

  const requestOptions = {
    ...(opts?.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
    ...(opts?.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
  };

  const braccio: BraccioMario = opts?.conversationId !== undefined
    ? await braccioConversazione(getSupabaseAdmin(), opts.conversationId)
    : 'sonnet';
  const opzioni = Object.keys(requestOptions).length > 0 ? requestOptions : undefined;
  const chiama = (b: BraccioMario) =>
    getClient().messages.create(parametriMario(b, { systemStabile, systemVariabile, messages }), opzioni);

  let response: Anthropic.Message;
  let ripiego: string | undefined;
  if (braccio === 'opus') {
    // Opus non deve mai lasciare il lead senza risposta: un rifiuto (stop_reason
    // 'refusal'), una risposta senza testo o un errore dell'API ripiegano su Sonnet.
    // L'errore ripiega solo se il chiamante non ha un budget di tempo suo (call-attempt):
    // li' un secondo giro intero sforerebbe il maxDuration.
    try {
      const r = await chiama('opus');
      const testo = r.content.some((b) => b.type === 'text' && b.text.trim() !== '');
      if (r.stop_reason === 'refusal' || !testo) {
        ripiego = r.stop_reason === 'refusal' ? 'rifiuto' : 'senza_testo';
        response = await chiama('sonnet');
      } else {
        response = r;
      }
    } catch (err) {
      if (opts?.timeoutMs !== undefined) throw err;
      ripiego = `errore: ${err instanceof Error ? err.message.slice(0, 160) : 'sconosciuto'}`;
      response = await chiama('sonnet');
    }
    if (ripiego) await logRipiegoOpus(opts?.conversationId, ripiego);
  } else {
    response = await chiama('sonnet');
  }

  const textBlock = response.content.find((b) => b.type === 'text');
  const raw = textBlock && 'text' in textBlock ? textBlock.text : '';
  // Serve a verificare che la cache stia davvero lavorando: se `letti` resta 0 su
  // tutte le risposte, il prefisso non e' stabile e la modifica va tolta, non lasciata
  // a meta'. Si legge dall'evento `fenice_ai_reply`.
  const u = response.usage as { cache_read_input_tokens?: number; cache_creation_input_tokens?: number; input_tokens?: number; output_tokens?: number };
  const cache = { letti: u?.cache_read_input_tokens ?? 0, scritti: u?.cache_creation_input_tokens ?? 0 };
  const token = { input: u?.input_tokens ?? 0, output: u?.output_tokens ?? 0 };
  return {
    ...parseMarioReply(raw),
    bookingDays: [giorni.day1.date, giorni.day2.date],
    cache,
    braccio,
    modello: response.model ?? MODELLO_DEL_BRACCIO[braccio],
    ...(ripiego ? { ripiego } : {}),
    token,
  };
}

/** Traccia un ripiego da Opus a Sonnet. Un log che fallisce non ferma la risposta. */
async function logRipiegoOpus(conversationId: number | undefined, motivo: string): Promise<void> {
  try {
    await getSupabaseAdmin().from('event_log').insert({
      type: 'mario_opus_ripiego',
      payload: { conversationId: conversationId ?? null, motivo } as never,
      message: `Opus non ha risposto (${motivo}): risposta scritta da Sonnet`,
      level: 'warn',
    });
  } catch {
    // niente: il log e' un di piu'
  }
}
