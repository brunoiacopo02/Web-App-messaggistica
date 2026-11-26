import type { getSupabaseAdmin } from './supabase/admin';
import { findOrCreateLeadConversation, sendTemplateAndLog } from './messaging';
import { feniceOpening } from './fenice-opening';
import { inOpeningWindow } from './sequence';
import { normalizeFunnel, variantIndexFor, openingEnvKey, openingBody, openingWaysFor } from './persona';
import { firstNameOf, templateName } from './name';
import type { GdoVariant, LancioIntake } from './bot-contract';
import { gdoAgendaText, videoLinkForVariant } from './gdo-agenda';
import { getLancioSettings } from './lancio-settings';
import { lancioRipartePerRiarruolamento, conMarioDopoNotte } from './lancio-fase';
import { benvenutoLancioChiuso } from './lancio-aperture';
import { componiBenvenutoLancio, messaggioBenvenutoNonComponibile } from './lancio-benvenuto';
import { leggiTettoOrario, sottoTettoOrario } from './lancio-tetto';
import { contaBenvenutiUltimaOra } from './lancio-db';
import { mittenteDiConversazione, numeroPrimario } from './mittente';
import { mittenteBenvenutoLancio } from './lancio-mittente';
import { scegliMittenteNuovo, sidAperturaMario, chatEsistente, registraAperturaMario } from './scelta-mittente';
import { regolaBfPrimarioAttiva, bfDaToglierDalPrimario, stessoNumero, EVENTO_BF_FUORI_DAL_PRIMARIO } from './bf-primario';
import { aperturaBlackFridayText, isCrmFunnelBlackFriday, MARKER_TESTO_APERTURA_BF, EVENTO_BF_SU_APPUNTAMENTO } from './black-friday';
import { aperturaBlackFriday } from './black-friday-apertura';
import { HANDOFF_VERGINI, HANDOFF_CRM_NON_DEL_BOT } from './lancio-vergini';
import { lancioInCorso } from './lancio-fase';
import { isCrmFunnelProfessioni, type SlugProfessione } from './professioni';
import { aperturaScheda, segnaSchedaDaTemplate } from './scheda-template-invio';
import { spedibileDa } from './spedibilita';

type Supa = ReturnType<typeof getSupabaseAdmin>;

export type EnrollArgs = {
  phone: string; // già E.164
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  crmLeadId?: string | null;
  crmFunnel?: string | null;
  /** Lead del lancio (contratto v1.6): benvenuto del lancio al posto dell'apertura. */
  lancio?: LancioIntake | null;
  /** Nel contratto v1.7. Dal 26/09/2026 il bot ignora questo campo per scegliere il
   *  mittente: decide `scegliMittenteNuovo` (lib/scelta-mittente.ts) guardando i tetti. */
  riscaldamento?: boolean;
  /** Nel contratto v1.7. Dal 26/09/2026 il bot ignora questo campo per scegliere il
   *  mittente: decide `scegliMittenteNuovo` (lib/scelta-mittente.ts) guardando i tetti. */
  numeroBot?: 1 | 2;
  /** Corso del funnel PROFESSIONI noto al CRM (utm_content della campagna brochure). */
  professione?: SlugProfessione | null;
};

export type EnrollResult = {
  ok: boolean; conversationId: number; sid?: string; error?: string; deferred?: boolean; duplicato?: boolean;
  /** L'apertura non e' partita perche' ricoprirebbe una chat gia' viva (`apreSopraChatViva`). */
  aperturaSaltata?: boolean;
  /** Il lead NON e' stato preso: la rotta risponde `accettato:false` col motivo e il CRM lo
   *  da' subito ai GDO (vedi `restituisciPerChatConAppuntamento`). Nessuna scrittura sulla chat. */
  rifiuto?: {
    motivo: typeof MOTIVO_CHAT_CON_APPUNTAMENTO; leadIdAppuntamento: string; appuntamento: string | null;
    /** Lead Black Friday con l'appuntamento dell'altro lead fissato PRIMA del suo arrivo (PO
     *  12/11/2026): l'apertura BF e' stata chiesta a `bf-aperture`; il lead torna comunque ai GDO. */
    aperturaBf?: 'richiesta';
  };
};

/**
 * Pure: mandare l'apertura adesso vorrebbe dire ricoprire una conversazione viva?
 *
 * Vero se Mario sta gia' parlando con questa persona E il lead ha gia' visto almeno
 * un nostro messaggio. Il caso e' quotidiano da quando il bot adotta chi scrive per primo:
 * sui 14 lead Telegram lavorati ad agosto l'intake del CRM e' arrivato a chat gia'
 * iniziata, con 0.0 ore di ritardo.
 *
 * `haOutboundPartito` conta solo i messaggi con `twilio_sid`, cioe' partiti davvero. E'
 * il criterio di `app/api/cron/riapri-mute/route.ts`, e cambiarlo lo romperebbe: quel
 * cron esiste per le conversazioni dove abbiamo PROVATO a mandare l'apertura e non e'
 * mai partita, e con "esiste una riga in uscita" diventerebbero irrecuperabili.
 *
 * Su un **adottato** — `crmLeadId` nullo e un nostro messaggio gia' partito — la guardia
 * scatta QUALUNQUE sia `aiStatus`. Il CRM legge la lista di `/api/bot/lead-entranti`
 * giorni dopo, come gli abbiamo chiesto, e quella lista contiene anche chi il bot ha gia'
 * portato a `booked`, `closed` o `handed_off`: con la sola condizione su 'active' partiva
 * "Ciao, sono Marta... le tue 10 ore gratuite" a chi aveva gia' la call in agenda, e
 * l'update dell'arruolamento riportava la conversazione ad 'active' facendole perdere il
 * lucchetto sull'appuntamento.
 *
 * Il caso legittimo "il CRM ri-arruola un lead gia' suo che era stato chiuso" resta
 * intatto: li' `crmLeadId` c'e' gia', e vale la regola di prima.
 *
 * `aiStatus` vale 'active' o 'replying': 'replying' e' il lock del drain, non uno stato
 * a parte — una chat che sta rispondendo e' viva quanto una attiva (vedi
 * `shouldAutoReply` in `lib/fenice-autoreply.ts`), e in produzione restano righe ferme
 * su quel valore dal vecchio meccanismo.
 */
export function apreSopraChatViva(g: {
  aiOwner: string | null;
  aiStatus: string | null;
  /** `crm_lead_id` della conversazione: nullo = il CRM non conosce questo lead. */
  crmLeadId: string | null;
  haOutboundPartito: boolean;
}): boolean {
  if (g.aiOwner !== 'mario' || !g.haOutboundPartito) return false;
  if (g.crmLeadId === null) return true;
  return g.aiStatus === 'active' || g.aiStatus === 'replying';
}

/**
 * Pure: l'esito scritto sulla chat va azzerato da questo arruolamento?
 *
 * Il CRM tiene piu' lead per lo stesso numero, noi una chat per numero. Quando il CRM
 * reimporta la persona con un leadId NUOVO, l'arruolamento cade sulla chat vecchia, che
 * si porta dietro l'esito del lead di prima (NON_RISPOSTO, INTERROTTO, DA_SCARTARE...).
 * Fino al 29/10/2026 restava li': `bot-followups` vedeva `bot_outcome` pieno, richiudeva
 * la chat come "gia' esitata" e al lead nuovo non arrivava mai nessun esito. Restava NEW
 * sul bot nel CRM per sempre (186 lead persi contati il 28/10). Il ramo del lancio lo
 * azzerava gia' (`lancioFields`).
 *
 * Si azzera solo se:
 * - c'e' un leadId nuovo E la chat ne aveva gia' uno DIVERSO: il ritento dello stesso
 *   lead non deve cancellare l'esito che quel lead ha gia' avuto;
 * - l'esito non e' APPUNTAMENTO: e' terminale assoluto (regola del progetto), e su quella
 *   riga leggono anche i promemoria pre-call. Il gemello di chi ha gia' la call resta
 *   un doppione da chiudere lato CRM, non un lead da rifissare.
 */
export function azzeraEsitoPerLeadNuovo(g: {
  crmLeadIdPrima: string | null;
  crmLeadIdNuovo: string | null;
  botOutcome: string | null;
}): boolean {
  if (!g.botOutcome || g.botOutcome === 'APPUNTAMENTO') return false;
  if (!g.crmLeadIdNuovo || !g.crmLeadIdPrima) return false;
  return g.crmLeadIdPrima !== g.crmLeadIdNuovo;
}

/** Oltre questo silenzio (nessun messaggio, ne' nostro ne' del lead) la chat e' ferma:
 *  e' la stessa soglia della resa (`TRACKB_GIVEUP_H`, 96h), oltre la quale nessuno fissa piu'. */
export const CHAT_FERMA_MS = 96 * 60 * 60 * 1000;

/**
 * Pure: questo arruolamento deve riprendere da capo una chat ferma, invece di saltare
 * l'apertura?
 *
 * Il caso (30/10/2026): il CRM reimporta la persona con un leadId NUOVO e la chat del
 * lead vecchio e' ancora 'active', o e' chiusa ma il lead aveva scritto negli ultimi 7
 * giorni. Le due guardie anti-doppione (`apreSopraChatViva` e `conversazione_viva` di
 * `apertutaDaFermare`) la scambiavano per una conversazione in corso: apertura saltata,
 * `crm_lead_id` spostato sul lead nuovo e basta. Ma la chat era ferma da settimane
 * (chat 17134: zitta dal 25/09, trattenuta dalla conferma del form), nessun cron la
 * classificava piu' e il lead nuovo restava NEW sul bot per sempre (19 chat al 30/10).
 * 18 su 19 erano vecchie chat "postino" di un GDO (agenda di agosto-settembre, call gia'
 * passata o mai saputa): `bot-followups` le salta come postino (l'agenda e' piu' recente
 * dell'ultimo arruolamento, che non e' mai ripartito), quindi nemmeno l'esito arrivava.
 *
 * Si riparte (apertura per il lead nuovo, esito azzerato, `ai_started_at` = adesso) solo se:
 * - il leadId e' NUOVO e diverso da quello gia' sulla chat (un ritento dello stesso lead
 *   non riapre niente);
 * - nessun messaggio, in nessuna direzione, da oltre 96h: chi ci sta parlando non deve
 *   sentirsi dire "ciao" da capo, ed e' il motivo per cui le guardie esistono;
 * - la chat non e' in mano a qualcun altro: niente APPUNTAMENTO (terminale), niente
 *   booked/handed_off, niente fermo manuale, niente call del GDO ancora da fare (una
 *   vecchia agenda GDO con la call passata o senza data non conta: il CRM ci ha appena
 *   dato il lead nuovo), niente lancio in corso.
 */
export function riapreChatFerma(g: {
  crmLeadIdPrima: string | null | undefined;
  crmLeadIdNuovo: string | null;
  aiStatus: string | null;
  botOutcome: string | null;
  aiPausedAt: string | null;
  /** La call fissata dal GDO (`gdo_appuntamento_at`) e' ancora da fare. */
  callGdoFutura: boolean;
  /** Lancio Web Dev AI in corso (`lancioInCorso`). */
  lancio: boolean;
  /** Ultimo messaggio della chat in ms, null = nessun messaggio o lettura fallita. */
  ultimoMessaggioMs: number | null;
  nowMs: number;
}): boolean {
  if (!g.crmLeadIdNuovo || !g.crmLeadIdPrima || g.crmLeadIdPrima === g.crmLeadIdNuovo) return false;
  if (g.botOutcome === 'APPUNTAMENTO') return false;
  if (g.aiStatus === 'booked' || g.aiStatus === 'handed_off') return false;
  if (g.aiPausedAt || g.callGdoFutura || g.lancio) return false;
  if (g.ultimoMessaggioMs === null) return false;
  return g.nowMs - g.ultimoMessaggioMs > CHAT_FERMA_MS;
}

/** Chat "in corso" per la riapertura Black Friday: il lead ci ha scritto nelle ultime 24h
 *  (finestra WhatsApp aperta, Mario gli sta parlando) o un nostro messaggio e' partito
 *  nelle ultime 12h (stessa soglia di `apertura_recente`: niente "ciao" doppio). */
export const BF_INBOUND_VIVO_MS = 24 * 60 * 60 * 1000;
export const BF_OUTBOUND_RECENTE_MS = 12 * 60 * 60 * 1000;

/**
 * Pure: un lead Black Friday arriva su una chat che esiste gia' e non e' viva. Va
 * ripresa da capo come lead nuovo del funnel BF?
 *
 * Il caso (08/11/2026, Elvi conv 8727 e Ana conv 31185): il CRM spinge un lead BF su un
 * numero che aveva gia' una chat chiusa (DA_SCARTARE, INTERROTTO) col lead di pochi
 * giorni prima. La guardia `conversazione_viva` (inbound negli ultimi 7 giorni) fermava
 * l'apertura; la chat tornava 'active' con l'esito azzerato ma col VECCHIO
 * `ai_started_at`: per `bot-followups` era un Track B silente da oltre 24h e al giro
 * successivo partiva INTERROTTO (entro un'ora). Anche `bf-aperture` la saltava: vedeva
 * l'inbound vecchio dopo `ai_started_at` e la leggeva come "ha risposto". Il lead BF non
 * riceveva mai il messaggio BF e tornava ai GDO come `chat_interrotta`.
 *
 * Perche' solo Black Friday (e non ogni intake con funnel diverso): BF e' un'offerta
 * nuova che il lead ha appena chiesto, con un'apertura sua (template BF o neutra) e un
 * cron che la manda (`bf-aperture`). Per gli altri funnel resta la regola anti-doppione
 * del 09/09 (25 chat su 46 ripushate erano persone che parlavano col bot nei 7 giorni
 * prima) e le aperture per funnel ripeterebbero una proposta gia' sentita; la chat ferma
 * da oltre 96h e' gia' coperta da `riapreChatFerma`.
 *
 * Si riparte solo se:
 * - l'intake e' BF e la richiesta e' NUOVA: leadId diverso da quello sulla chat, oppure
 *   stesso leadId (o chat adottata senza leadId) ma la chat non era ancora BF. Il ritento
 *   dello stesso intake trova la chat gia' BF con lo stesso leadId: non riapre niente;
 * - l'apertura BF non e' gia' partita in questa chat (una sola per persona);
 * - la chat non e' viva: nessun inbound nelle ultime 24h, nessun nostro invio nelle 12h;
 * - nessuno ce l'ha in mano: niente APPUNTAMENTO (terminale), booked/handed_off, fermo
 *   manuale, call del GDO ancora da fare, lancio in corso (le esclusioni di `riapreChatFerma`).
 */
export function riapreChatPerBlackFriday(g: {
  blackFriday: boolean;
  /** `undefined` = lettura della chat fallita: non si sa, non si riapre. */
  crmLeadIdPrima: string | null | undefined;
  crmLeadIdNuovo: string | null;
  crmFunnelPrima: string | null;
  aiStatus: string | null;
  botOutcome: string | null;
  aiPausedAt: string | null;
  callGdoFutura: boolean;
  lancio: boolean;
  aperturaBfGiaPartita: boolean;
  /** Ultimo inbound del lead in ms, null = mai scritto. */
  ultimoInboundMs: number | null;
  /** Ultimo nostro invio PARTITO (con SID) in ms, null = nessuno. */
  ultimoOutboundMs: number | null;
  nowMs: number;
}): boolean {
  if (!g.blackFriday || !g.crmLeadIdNuovo || g.crmLeadIdPrima === undefined) return false;
  const leadDiverso = g.crmLeadIdPrima !== null && g.crmLeadIdPrima !== g.crmLeadIdNuovo;
  if (!leadDiverso && isCrmFunnelBlackFriday(g.crmFunnelPrima)) return false;
  if (g.aperturaBfGiaPartita) return false;
  if (g.botOutcome === 'APPUNTAMENTO') return false;
  if (g.aiStatus === 'booked' || g.aiStatus === 'handed_off') return false;
  if (g.aiPausedAt || g.callGdoFutura || g.lancio) return false;
  if (g.ultimoInboundMs !== null && g.nowMs - g.ultimoInboundMs <= BF_INBOUND_VIVO_MS) return false;
  if (g.ultimoOutboundMs !== null && g.nowMs - g.ultimoOutboundMs <= BF_OUTBOUND_RECENTE_MS) return false;
  return true;
}

export { EVENTO_BF_SU_APPUNTAMENTO };

/**
 * Pure: un lead Black Friday arriva su una chat che ha gia' un APPUNTAMENTO del bot.
 * Gli si manda l'apertura BF lasciando intatto l'appuntamento?
 *
 * Decisione PO 09/11/2026: chi lascia i contatti per il Black Friday riceve comunque
 * l'apertura BF, anche con un appuntamento attivo col bot (si valuta dopo se confonde).
 * Dal 10/11/2026 (PO) vale solo quando l'APPUNTAMENTO e' dello STESSO lead (o la chat e'
 * adottata senza leadId): con un leadId diverso il lead nuovo torna subito ai GDO
 * (`restituisciPerChatConAppuntamento`), perche' qui restava fermo per sempre. Dal 12/11/2026
 * (PO) anche il lead rifiutato cosi' riceve l'apertura, se l'appuntamento era stato fissato
 * prima del suo arrivo (`aperturaBfConAppuntamentoDiAltroLead`): torna comunque ai GDO.
 * L'APPUNTAMENTO resta terminale: niente reset di esito, data, `ai_started_at`,
 * `crm_lead_id` (le note di Mario devono continuare ad arrivare al lead che ha la call),
 * promemoria pre-call. Cambia solo `crm_funnel` (Mario parla del BF sapendo della call)
 * e parte UNA apertura BF dal cron `bf-aperture`, con le sue regole.
 *
 * Si manda solo se:
 * - l'intake e' BF e la richiesta e' nuova (leadId diverso, o chat non ancora BF) e non
 *   e' gia' stata registrata (`giaRichiesta`: il ritento non duplica);
 * - l'apertura BF non e' gia' partita in questa chat;
 * - la chat non e' viva (stesse soglie di `riapreChatPerBlackFriday`): se il lead sta
 *   scrivendo, basta il cambio funnel;
 * - nessuna persona ce l'ha in mano (handed_off, fermo manuale), non e' una chat postino
 *   di un GDO (`gdo_agenda_at`: li' il bot fa solo il postino) e non c'e' un lancio.
 */
export function aperturaBfSuAppuntamento(g: {
  blackFriday: boolean;
  crmLeadIdPrima: string | null | undefined;
  crmLeadIdNuovo: string | null;
  crmFunnelPrima: string | null;
  aiStatus: string | null;
  botOutcome: string | null;
  aiPausedAt: string | null;
  gdoAgendaAt: string | null;
  lancio: boolean;
  giaRichiesta: boolean;
  aperturaBfGiaPartita: boolean;
  ultimoInboundMs: number | null;
  ultimoOutboundMs: number | null;
  nowMs: number;
}): boolean {
  if (!g.blackFriday || !g.crmLeadIdNuovo || g.crmLeadIdPrima === undefined) return false;
  if (g.botOutcome !== 'APPUNTAMENTO') return false;
  const leadDiverso = g.crmLeadIdPrima !== null && g.crmLeadIdPrima !== g.crmLeadIdNuovo;
  if (!leadDiverso && isCrmFunnelBlackFriday(g.crmFunnelPrima)) return false;
  if (g.giaRichiesta || g.aperturaBfGiaPartita) return false;
  if (g.aiStatus === 'handed_off' || g.aiPausedAt || g.gdoAgendaAt || g.lancio) return false;
  if (g.ultimoInboundMs !== null && g.nowMs - g.ultimoInboundMs <= BF_INBOUND_VIVO_MS) return false;
  if (g.ultimoOutboundMs !== null && g.nowMs - g.ultimoOutboundMs <= BF_OUTBOUND_RECENTE_MS) return false;
  return true;
}

/** Motivo di `accettato:false` (contratto v1.16): la chat del numero ha un APPUNTAMENTO del
 *  bot su un altro lead. Il CRM lo da' subito ai GDO con la nota del motivo. */
export const MOTIVO_CHAT_CON_APPUNTAMENTO = 'chat_con_appuntamento' as const;

/**
 * Pure: il lead nuovo arriva su una chat che ha gia' un APPUNTAMENTO del bot sotto un ALTRO
 * leadId del CRM. Va rifiutato e restituito subito ai GDO?
 *
 * Il caso (09-10/11/2026, Sara 1e6c1430 conv 11221, Massimiliano 62089433 conv 8728, tania
 * 0fce48cb conv 7400, Enrico 388a0d18 conv 31724): noi deduplichiamo per numero, quindi il
 * lead nuovo cade sulla chat vecchia, e quella chat non si puo' riaprire per lui:
 * APPUNTAMENTO e' terminale assoluto (regola 1), su quella riga leggono promemoria,
 * statistiche del fissaggio e note verso le Conferme. Prima di questa regola:
 * - con la chat ferma, l'arruolamento chiedeva l'apertura BF lasciando `crm_lead_id` sul lead
 *   vecchio: il lead nuovo non riceveva mai un esito e restava NEW sul bot per sempre;
 * - con un nostro messaggio recente (guardia `apertura_recente`), `crm_lead_id` passava al
 *   lead nuovo con l'APPUNTAMENTO addosso: l'appuntamento cambiava padrone e il lead nuovo
 *   restava fermo lo stesso (Enrico, conv 31724).
 * Ora il lead nuovo non si prende: `accettato:false` con `motivo: chat_con_appuntamento`, e il
 * CRM lo da' subito a un GDO con il motivo in chiaro. La chat non si tocca (niente esito,
 * `crm_lead_id`, funnel, stato, aperture): resta del lead che ha la call. Il ritento dello
 * stesso intake ritrova la chat com'era e risponde allo stesso modo.
 *
 * Solo con un leadId diverso e noto da entrambe le parti: la chat adottata senza leadId
 * (`crmLeadIdPrima` nullo) e' quella del lead stesso che il CRM sta conoscendo adesso, e una
 * lettura fallita (`undefined`) non decide niente.
 */
export function restituisciPerChatConAppuntamento(g: {
  crmLeadIdPrima: string | null | undefined;
  crmLeadIdNuovo: string | null;
  botOutcome: string | null;
}): boolean {
  if (!g.crmLeadIdNuovo || !g.crmLeadIdPrima) return false;
  if (g.crmLeadIdPrima === g.crmLeadIdNuovo) return false;
  return g.botOutcome === 'APPUNTAMENTO';
}

/** Un istante ISO con il fuso scritto (`Z`, `+01:00`, `+0100`, `+00`): senza fuso la stessa
 *  stringa vale un'ora diversa a seconda della macchina che la legge, quindi non si usa. */
const ISO_CON_FUSO = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)$/i;
function istanteMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const s = iso.trim();
  if (!ISO_CON_FUSO.test(s)) return null;
  // Postgres scrive anche `2026-11-10 06:55:43+00`: spazio al posto della T, fuso di sole ore.
  const ms = Date.parse(s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(ms) ? null : ms;
}

export type DecisioneBfSuDoppione = {
  apri: boolean;
  motivo: 'appuntamento_prima_dell_arrivo' | 'appuntamento_dopo_l_arrivo' | 'stesso_istante' | 'dati_mancanti';
  /** L'istante usato come arrivo del lead al bot (ISO UTC), se si e' potuto stabilire. */
  arrivoAlBot: string | null;
};

/**
 * Pure: lead Black Friday rifiutato per `chat_con_appuntamento` (la chat del numero ha
 * l'APPUNTAMENTO di un ALTRO lead). L'apertura BF parte lo stesso?
 *
 * Decisione PO 12/11/2026, parole sue: "Va fatta l'apertura se l'appuntamento e' stato preso
 * prima che il lead arrivasse al bot, se no no."
 * - appuntamento fissato PRIMA dell'arrivo → si apre (l'appuntamento resta intatto);
 * - fissato dopo, o nello stesso istante ("prima" e' stretto) → niente, come dal 10/11;
 * - una delle due date non si sa (nulla, illeggibile, senza fuso, lettura fallita) → niente.
 * Vale anche se la call dell'altro lead e' ancora da fare: la regola guarda quando e' stata
 * FISSATA, non quando si tiene.
 *
 * Le due date:
 * - `appuntamentoFissatoIl` = `conversations.bot_outcome_at`: il momento in cui il bot ha
 *   registrato l'APPUNTAMENTO che e' sulla chat adesso (lo riscrive solo il rifissaggio dopo
 *   una call passata, che e' appunto un fissaggio nuovo). Non `bot_scheduled_at` (e' la data
 *   della call) ne' `gdo_appuntamento_set_at` (e' quando il CRM ci ha detto di una call dei
 *   GDO, vuoto su 5 chat su 7 dei casi veri dell'11-12/11).
 * - l'arrivo al bot = il PRIMO intake di questo leadId (`primoIntakeIl`, la riga `bot_intake`
 *   piu' vecchia in event_log), oppure adesso se e' la prima volta che lo vediamo (`null`).
 *   `undefined` = lettura fallita: non si sa. Al primo intake l'appuntamento sulla chat e'
 *   per forza precedente; "dopo" succede quando il CRM ci rimanda un lead gia' arrivato e nel
 *   frattempo la persona ha fissato sotto un altro lead.
 */
export function aperturaBfConAppuntamentoDiAltroLead(g: {
  appuntamentoFissatoIl: string | null | undefined;
  primoIntakeIl: string | null | undefined;
  nowMs: number;
}): DecisioneBfSuDoppione {
  const mancanti: DecisioneBfSuDoppione = { apri: false, motivo: 'dati_mancanti', arrivoAlBot: null };
  if (g.primoIntakeIl === undefined || !Number.isFinite(g.nowMs)) return mancanti;
  let arrivoMs = g.nowMs;
  if (g.primoIntakeIl !== null) {
    const primoMs = istanteMs(g.primoIntakeIl);
    if (primoMs === null) return mancanti;
    arrivoMs = Math.min(primoMs, g.nowMs);
  }
  const arrivoAlBot = new Date(arrivoMs).toISOString();
  const fissatoMs = istanteMs(g.appuntamentoFissatoIl);
  if (fissatoMs === null) return { ...mancanti, arrivoAlBot };
  if (fissatoMs < arrivoMs) return { apri: true, motivo: 'appuntamento_prima_dell_arrivo', arrivoAlBot };
  return { apri: false, motivo: fissatoMs === arrivoMs ? 'stesso_istante' : 'appuntamento_dopo_l_arrivo', arrivoAlBot };
}

/** I campi da scrivere quando `azzeraEsitoPerLeadNuovo` dice si'. */
const ESITO_AZZERATO = { bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null } as const;

/**
 * Arruola un lead nel flusso di Mario: crea/aggiorna lead+conversazione, invia il
 * template di apertura, e marca la conversazione come gestita da Mario (active).
 * Se `crmLeadId` è presente, tagga la conversazione per il callback al CRM.
 * Fuori fascia 08:30–20:30 Europe/Rome l'apertura NON parte subito (`deferred:true`):
 * la conversazione resta attiva senza outbound e il cron sequence-touches la invierà
 * al primo run in fascia.
 */
export async function enrollLeadIntoMario(
  supabase: Supa,
  args: EnrollArgs,
): Promise<EnrollResult> {
  // Lead del lancio: un flusso a parte, con il suo template e le sue fasi. Sta prima di
  // tutto il resto perche' nessuna delle regole di Mario (A/B delle aperture, funnel
  // C/T/J, sequenza) deve poter toccare questi lead.
  if (args.lancio) return enrollLancio(supabase, { ...args, lancio: args.lancio });

  const templateSid = process.env.FENICE_OPENING_TEMPLATE_SID;
  const primario = numeroPrimario();
  if (!templateSid || !primario) {
    throw new Error('FENICE_OPENING_TEMPLATE_SID o TWILIO_WHATSAPP_NUMBER_FENICE non configurati');
  }

  const firstName = args.firstName ?? undefined;
  // Da quale numero nasce la chat lo decide il bot, e solo il bot (26/09/2026):
  // `numeroBot` e `riscaldamento` del CRM non forzano piu' niente. Vedi
  // lib/scelta-mittente.ts. Su una chat che esiste gia' la scelta non ha effetto:
  // `findOrCreateLeadConversation` tiene il suo numero.
  // Lead Black Friday dalle inserzioni (PO 07/11/2026): apertura neutra (il template
  // legacy di Mario, "ci hai lasciato i tuoi contatti in una nostra pubblicita'") e
  // numero HIGH meno carico senza tetto giornaliero. Le aperture A/B per funnel
  // parlerebbero di 10 ore, Telegram o simulatore: promesse sbagliate per questi lead.
  const blackFriday = isCrmFunnelBlackFriday(args.crmFunnel);
  // Lead PROFESSIONI dalle inserzioni della brochure su AC (PO 10/11/2026): stessa apertura
  // neutra del Black Friday, mai quella del Telegram o delle 10 ore (11 lead su 32 non
  // hanno avuto il PDF). La scheda parte alla prima risposta (`schedaSubito`). Tetti dei
  // numeri invariati: niente `senzaTettiSoloHigh`, che resta solo del BF.
  const aperturaNeutra = blackFriday || isCrmFunnelProfessioni(args.crmFunnel);
  // Black Friday (PO 12/11/2026): dal 3199 solo chi ha gia' una chat con lui. Una chat
  // nuova non nasce li'; una chat gia' li' senza una risposta del lead si sposta prima
  // dell'invio (piu' sotto). Vedi lib/bf-primario.ts.
  const regolaBfPrimario = blackFriday ? await regolaBfPrimarioAttiva(supabase) : false;
  // Black Friday (PO 26/11/2026): il numero si sceglie fra quelli da cui parte il template
  // che il lead riceve davvero, l'apertura BF (`BF_OPENING_TEMPLATE_SID`), non il neutro
  // legacy. Il neutro (`aperturabotchat`) non esiste sull'account di 8718/2245/2508:
  // provarlo li' escludeva quei tre numeri e tutto il BF finiva su 8061 e 0047. Senza la
  // env BF si resta sul neutro, come prima.
  const sidBfScelta = blackFriday ? process.env.BF_OPENING_TEMPLATE_SID?.trim() || null : null;
  const scelta = await scegliMittenteNuovo(supabase, {
    templateSids: sidBfScelta ? [sidBfScelta] : aperturaNeutra ? [templateSid] : sidAperturaMario(),
    chiave: args.phone,
    crmLeadId: args.crmLeadId ?? null,
    includiPrimario: true,
    senzaTettiSoloHigh: blackFriday,
    escludiPrimario: regolaBfPrimario,
  });
  const mittenteImposto: string | undefined = scelta.from;
  // Il tetto di ogni numero conta le chat che NASCONO qui (PO 06/11/2026): si guarda
  // prima se la chat c'era gia', e se nasce adesso si scrive la riga che la conta.
  const esistevaGia = await chatEsistente(supabase, args.phone);
  const { conversationId, waNumber } = await findOrCreateLeadConversation(supabase, {
    phone: args.phone,
    firstName,
    lastName: args.lastName ?? undefined,
    email: args.email ?? undefined,
  }, { mittente: mittenteImposto });
  if (esistevaGia !== true && waNumber && waNumber === scelta.from) {
    await registraAperturaMario(supabase, { numero: waNumber, conversationId, crmLeadId: args.crmLeadId ?? null });
  }
  // Il numero della chat: quello scelto da `scegliMittenteNuovo` se e' appena nata, il
  // suo se esisteva gia'. Il `?? primario` e' solo per il tipo — col primario
  // configurato non e' mai undefined.
  const from = mittenteDiConversazione({ wa_number: waNumber }) ?? primario;

  // Non si lascia cadere un'apertura sopra una conversazione gia' avviata: il lead
  // vedrebbe il bot ricominciare da capo. Si prende comunque in carico il lead per il
  // CRM, cosi' da parte loro non risulta fermo.
  // Esito del lead precedente sulla stessa chat: va via se il CRM ci manda un leadId
  // nuovo (vedi `azzeraEsitoPerLeadNuovo`). Calcolato nel blocco qui sotto, che e' l'unico
  // a leggere la riga; se la lettura fallisce resta false e non si tocca niente.
  let azzeraEsito = false;
  // Il leadId del CRM gia' scritto sulla chat; `undefined` = lettura fallita, non si sa.
  let crmLeadIdPrima: string | null | undefined;
  // Chat ferma da oltre 96h con un leadId nuovo: le guardie anti-doppione non valgono
  // (vedi `riapreChatFerma`).
  let chatFerma = false;
  // Lead Black Friday su una chat vecchia non viva (vedi `riapreChatPerBlackFriday`).
  let riaperturaBf = false;
  // Lead Black Friday su una chat con APPUNTAMENTO (vedi `aperturaBfSuAppuntamento`).
  let bfSuAppuntamento = false;
  {
    // Se una delle due letture non si sa com'è andata, l'apertura PARTE: un lead che
    // resta muto per sempre è peggio di un'apertura di troppo.
    //
    // Sul conteggio dei messaggi basta il valore vuoto (`partiti` a null ⇒ nessun
    // outbound ⇒ la guardia non scatta). Sulla riga della conversazione NO, e da quando
    // `crmLeadId` nullo fa scattare la guardia da solo è diventato pericoloso: una
    // select fallita darebbe `convRow` undefined, quindi `crm_lead_id` letto come nullo,
    // e con un outbound partito la guardia scatterebbe su un lead del CRM che non ha
    // mai parlato col bot — apertura saltata e `ai_owner`/`ai_status`/`ai_started_at`
    // mai scritti: preso in carico sulla carta, muto nei fatti. Per questo l'errore
    // della select si controlla: "non lo so" non è "è nullo", e nel dubbio si apre.
    const { data: convRow, error: erroreConv } = await supabase
      .from('conversations')
      .select('ai_owner, ai_status, crm_lead_id, crm_funnel, bot_outcome, bot_outcome_at, bot_scheduled_at, ai_paused_at, gdo_appuntamento_at, gdo_agenda_at, lancio_slug, lancio_fase, last_inbound_at')
      .eq('id', conversationId).single();
    const { count: partiti } = await supabase
      .from('messages').select('id', { count: 'exact', head: true })
      .eq('conversation_id', conversationId).eq('direction', 'out').not('twilio_sid', 'is', null);
    const riga = convRow as {
      crm_lead_id?: string | null; crm_funnel?: string | null; bot_outcome?: string | null; ai_status?: string | null;
      bot_outcome_at?: string | null;
      bot_scheduled_at?: string | null; ai_paused_at?: string | null; gdo_appuntamento_at?: string | null; gdo_agenda_at?: string | null; last_inbound_at?: string | null;
      lancio_slug?: string | null; lancio_fase?: string | null;
    } | null;
    crmLeadIdPrima = erroreConv ? undefined : (riga?.crm_lead_id ?? null);
    // Chat con APPUNTAMENTO del bot su un altro lead: il lead nuovo non si attacca qui, torna
    // subito al CRM (vedi `restituisciPerChatConAppuntamento`). Prima di ogni scrittura.
    if (restituisciPerChatConAppuntamento({
      crmLeadIdPrima,
      crmLeadIdNuovo: args.crmLeadId ?? null,
      botOutcome: riga?.bot_outcome ?? null,
    })) {
      const leadIdAppuntamento = crmLeadIdPrima as string;
      const appuntamento = riga?.bot_scheduled_at ?? null;
      // Lead Black Friday (PO 12/11/2026): se l'appuntamento dell'altro lead e' stato fissato
      // PRIMA dell'arrivo di questo lead al bot, l'apertura BF parte lo stesso (vedi
      // `aperturaBfConAppuntamentoDiAltroLead`). Il lead resta rifiutato e torna ai GDO: su
      // questa chat non potrebbe mai avere un esito suo. L'appuntamento non si tocca: cambia
      // solo `crm_funnel` e si scrive la richiesta che `bf-aperture` legge, come per lo stesso
      // lead dal 09/11. Le guardie di `aperturaBfSuAppuntamento` restano tutte (una sola
      // apertura BF per chat, chat non viva, niente handed_off/fermo/postino GDO/lancio).
      let decisioneBf: DecisioneBfSuDoppione | null = null;
      let aperturaBfRichiesta = false;
      if (blackFriday) {
        const nowMs = Date.now();
        // Il primo arrivo di questo lead: la riga `bot_intake` piu' vecchia (la scrive la rotta
        // dopo l'arruolamento, quindi al primo giro non c'e'). Filtro sulla chat per usare
        // l'indice `event_log_bot_intake_conv_idx`.
        const { data: primi, error: errorePrimo } = await supabase.from('event_log').select('created_at')
          .eq('type', 'bot_intake').eq('payload->>conversationId', String(conversationId))
          .eq('payload->>crmLeadId', args.crmLeadId as string)
          .order('created_at', { ascending: true })
          .limit(1);
        decisioneBf = aperturaBfConAppuntamentoDiAltroLead({
          appuntamentoFissatoIl: riga?.bot_outcome_at ?? null,
          primoIntakeIl: errorePrimo ? undefined : ((primi as { created_at?: string }[] | null)?.[0]?.created_at ?? null),
          nowMs,
        });
        if (decisioneBf.apri) {
          const condizioni = {
            blackFriday,
            crmLeadIdPrima,
            crmLeadIdNuovo: args.crmLeadId ?? null,
            crmFunnelPrima: riga?.crm_funnel ?? null,
            aiStatus: riga?.ai_status ?? null,
            botOutcome: riga?.bot_outcome ?? null,
            aiPausedAt: riga?.ai_paused_at ?? null,
            gdoAgendaAt: riga?.gdo_agenda_at ?? null,
            lancio: lancioInCorso(riga ?? {}),
            ultimoInboundMs: riga?.last_inbound_at ? Date.parse(riga.last_inbound_at) : null,
            nowMs,
          };
          if (aperturaBfSuAppuntamento({ ...condizioni, giaRichiesta: false, aperturaBfGiaPartita: false, ultimoOutboundMs: null })) {
            const [ultimoOut, bfPartita, richiesta] = await Promise.all([
              supabase.from('messages').select('created_at')
                .eq('conversation_id', conversationId).eq('direction', 'out').not('twilio_sid', 'is', null)
                .order('created_at', { ascending: false })
                .limit(1),
              supabase.from('messages').select('id')
                .eq('conversation_id', conversationId).eq('direction', 'out').not('twilio_sid', 'is', null)
                .ilike('body', `%${MARKER_TESTO_APERTURA_BF}%`)
                .limit(1),
              supabase.from('event_log').select('id')
                .eq('type', EVENTO_BF_SU_APPUNTAMENTO).eq('payload->>conversationId', String(conversationId))
                .limit(1),
            ]);
            // Una lettura fallita non apre: resta il rifiuto semplice.
            if (!ultimoOut.error && !bfPartita.error && !richiesta.error) {
              const at = (ultimoOut.data as { created_at: string }[] | null)?.[0]?.created_at;
              aperturaBfRichiesta = aperturaBfSuAppuntamento({
                ...condizioni,
                aperturaBfGiaPartita: ((bfPartita.data as unknown[] | null) ?? []).length > 0,
                giaRichiesta: ((richiesta.data as unknown[] | null) ?? []).length > 0,
                ultimoOutboundMs: at ? Date.parse(at) : null,
              });
            }
          }
        }
        if (aperturaBfRichiesta) {
          await supabase.from('conversations').update({ crm_funnel: args.crmFunnel }).eq('id', conversationId);
          await supabase.from('event_log').insert({
            type: EVENTO_BF_SU_APPUNTAMENTO,
            payload: {
              phone: args.phone, conversationId: String(conversationId), crmLeadIdBf: args.crmLeadId ?? null,
              crmLeadIdAppuntamento: leadIdAppuntamento, funnelPrima: riga?.crm_funnel ?? null,
              aiStatusPrima: riga?.ai_status ?? null, altroLead: true,
              appuntamentoFissatoIl: riga?.bot_outcome_at ?? null, arrivoAlBot: decisioneBf.arrivoAlBot,
            } as never,
            message: `[bf] conv ${conversationId}: lead Black Friday ${args.crmLeadId} su chat con l'APPUNTAMENTO del lead ${leadIdAppuntamento} fissato prima del suo arrivo, apertura BF richiesta (appuntamento intatto, lead ai GDO)`,
            level: 'info',
          });
        }
      }
      await supabase.from('event_log').insert({
        type: 'fenice_enroll_rifiuto_chat_con_appuntamento',
        payload: {
          phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null, crmFunnel: args.crmFunnel ?? null,
          leadIdAppuntamento, appuntamento, aiStatus: riga?.ai_status ?? null, funnelChat: riga?.crm_funnel ?? null,
          ...(decisioneBf ? {
            aperturaBf: aperturaBfRichiesta ? 'richiesta' : 'no', regolaDate: decisioneBf.motivo,
            appuntamentoFissatoIl: riga?.bot_outcome_at ?? null, arrivoAlBot: decisioneBf.arrivoAlBot,
          } : {}),
        } as never,
        message: `[bot-fissatore] conv ${conversationId}: APPUNTAMENTO del lead ${leadIdAppuntamento}, lead nuovo ${args.crmLeadId} non preso (chat_con_appuntamento): torna ai GDO${aperturaBfRichiesta ? ', apertura BF richiesta' : ''}`,
        level: 'info',
      });
      return {
        ok: true, conversationId,
        rifiuto: {
          motivo: MOTIVO_CHAT_CON_APPUNTAMENTO, leadIdAppuntamento, appuntamento,
          ...(aperturaBfRichiesta ? { aperturaBf: 'richiesta' as const } : {}),
        },
      };
    }
    azzeraEsito = !erroreConv && azzeraEsitoPerLeadNuovo({
      crmLeadIdPrima: riga?.crm_lead_id ?? null,
      crmLeadIdNuovo: args.crmLeadId ?? null,
      botOutcome: riga?.bot_outcome ?? null,
    });
    // Chat ferma da oltre 96h con un lead nuovo: si riparte da capo (vedi `riapreChatFerma`).
    // L'ultimo messaggio si legge solo quando il resto delle condizioni c'e' gia'.
    const nowMs = Date.now();
    const condizioniFerma = {
      crmLeadIdPrima,
      crmLeadIdNuovo: args.crmLeadId ?? null,
      aiStatus: riga?.ai_status ?? null,
      botOutcome: riga?.bot_outcome ?? null,
      aiPausedAt: riga?.ai_paused_at ?? null,
      callGdoFutura: !!riga?.gdo_appuntamento_at && Date.parse(riga.gdo_appuntamento_at) > nowMs,
      lancio: lancioInCorso(riga ?? {}),
      nowMs,
    };
    if (!erroreConv && riapreChatFerma({ ...condizioniFerma, ultimoMessaggioMs: 0 })) {
      const { data: ultimo, error: erroreUltimo } = await supabase
        .from('messages').select('created_at')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: false })
        .limit(1);
      const at = (ultimo as { created_at: string }[] | null)?.[0]?.created_at;
      chatFerma = !erroreUltimo && riapreChatFerma({ ...condizioniFerma, ultimoMessaggioMs: at ? Date.parse(at) : null });
    }
    // Lead Black Friday su una chat vecchia non viva: si riparte come lead nuovo del
    // funnel BF (vedi `riapreChatPerBlackFriday`). Le letture dei messaggi si fanno solo
    // se il resto delle condizioni c'e' gia'; se una fallisce non si riapre (resta il
    // comportamento di prima: solo il cambio funnel).
    if (!erroreConv && !chatFerma && blackFriday) {
      const condizioniBf = {
        blackFriday,
        crmLeadIdPrima,
        crmLeadIdNuovo: args.crmLeadId ?? null,
        crmFunnelPrima: riga?.crm_funnel ?? null,
        aiStatus: riga?.ai_status ?? null,
        botOutcome: riga?.bot_outcome ?? null,
        aiPausedAt: riga?.ai_paused_at ?? null,
        callGdoFutura: condizioniFerma.callGdoFutura,
        lancio: condizioniFerma.lancio,
        ultimoInboundMs: riga?.last_inbound_at ? Date.parse(riga.last_inbound_at) : null,
        nowMs,
      };
      const condizioniApp = {
        ...condizioniBf,
        gdoAgendaAt: riga?.gdo_agenda_at ?? null,
      };
      const forseRiapre = riapreChatPerBlackFriday({ ...condizioniBf, aperturaBfGiaPartita: false, ultimoOutboundMs: null });
      const forseSuApp = !forseRiapre && aperturaBfSuAppuntamento({
        ...condizioniApp, giaRichiesta: false, aperturaBfGiaPartita: false, ultimoOutboundMs: null,
      });
      if (forseRiapre || forseSuApp) {
        const [ultimoOut, bfPartita, richiesta] = await Promise.all([
          supabase.from('messages').select('created_at')
            .eq('conversation_id', conversationId).eq('direction', 'out').not('twilio_sid', 'is', null)
            .order('created_at', { ascending: false })
            .limit(1),
          supabase.from('messages').select('id')
            .eq('conversation_id', conversationId).eq('direction', 'out').not('twilio_sid', 'is', null)
            .ilike('body', `%${MARKER_TESTO_APERTURA_BF}%`)
            .limit(1),
          // Solo per la chat con APPUNTAMENTO: la richiesta gia' registrata da un intake
          // precedente (ritento): non se ne scrive una seconda.
          forseSuApp
            ? supabase.from('event_log').select('id')
              .eq('type', EVENTO_BF_SU_APPUNTAMENTO).eq('payload->>conversationId', String(conversationId))
              .limit(1)
            : Promise.resolve({ data: [] as unknown[], error: null }),
        ]);
        if (!ultimoOut.error && !bfPartita.error && !richiesta.error) {
          const at = (ultimoOut.data as { created_at: string }[] | null)?.[0]?.created_at;
          const letture = {
            aperturaBfGiaPartita: ((bfPartita.data as unknown[] | null) ?? []).length > 0,
            ultimoOutboundMs: at ? Date.parse(at) : null,
          };
          if (forseRiapre) riaperturaBf = riapreChatPerBlackFriday({ ...condizioniBf, ...letture });
          else bfSuAppuntamento = aperturaBfSuAppuntamento({
            ...condizioniApp, ...letture, giaRichiesta: ((richiesta.data as unknown[] | null) ?? []).length > 0,
          });
        }
      }
    }
    // Chat con APPUNTAMENTO del bot (PO 09/11/2026): l'appuntamento non si tocca. Si
    // segna solo il funnel e si chiede l'apertura BF a `bf-aperture`; `crm_lead_id`
    // resta quello del lead che ha la call, cosi' note e disdette arrivano li'.
    if (bfSuAppuntamento) {
      await supabase.from('conversations').update({ crm_funnel: args.crmFunnel }).eq('id', conversationId);
      await supabase.from('event_log').insert({
        type: EVENTO_BF_SU_APPUNTAMENTO,
        payload: {
          phone: args.phone, conversationId: String(conversationId), crmLeadIdBf: args.crmLeadId ?? null,
          crmLeadIdAppuntamento: crmLeadIdPrima ?? null, funnelPrima: riga?.crm_funnel ?? null,
          aiStatusPrima: riga?.ai_status ?? null,
        } as never,
        message: `[bf] conv ${conversationId}: lead Black Friday ${args.crmLeadId} su chat con APPUNTAMENTO, apertura BF richiesta (appuntamento intatto)`,
        level: 'info',
      });
      return { ok: true, conversationId, duplicato: true };
    }
    if (riaperturaBf) {
      await supabase.from('event_log').insert({
        type: 'fenice_enroll_bf_riapertura',
        payload: {
          phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null,
          leadIdPrecedente: crmLeadIdPrima ?? null, funnelPrima: riga?.crm_funnel ?? null,
          aiStatusPrima: riga?.ai_status ?? null, esitoPrima: riga?.bot_outcome ?? null,
          ultimoInboundPrima: riga?.last_inbound_at ?? null,
        } as never,
        message: `[bf] conv ${conversationId}: chat vecchia non viva, riparte come lead Black Friday ${args.crmLeadId}`,
        level: 'info',
      });
    }
    if (chatFerma) {
      await supabase.from('event_log').insert({
        type: 'fenice_enroll_chat_ferma_ripresa',
        payload: {
          phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null,
          leadIdPrecedente: crmLeadIdPrima ?? null, aiStatusPrima: riga?.ai_status ?? null,
          esitoPrima: riga?.bot_outcome ?? null,
        } as never,
        message: `[bot-fissatore] conv ${conversationId}: chat ferma da oltre 96h, riparte per il lead nuovo ${args.crmLeadId}`,
        level: 'info',
      });
    }
    if (!erroreConv && !chatFerma && !riaperturaBf && apreSopraChatViva({
      aiOwner: convRow?.ai_owner ?? null,
      aiStatus: convRow?.ai_status ?? null,
      crmLeadId: (convRow as { crm_lead_id?: string | null } | null)?.crm_lead_id ?? null,
      haOutboundPartito: (partiti ?? 0) > 0,
    })) {
      // Solo i campi valorizzati: scrivere null cancellerebbe il `crm_funnel` che il
      // webhook ha appena dedotto dal primo messaggio del lead.
      const patch = {
        ...(args.crmLeadId ? { crm_lead_id: args.crmLeadId } : {}),
        ...(args.crmFunnel ? { crm_funnel: args.crmFunnel } : {}),
        ...(azzeraEsito ? ESITO_AZZERATO : {}),
      };
      if (Object.keys(patch).length > 0) {
        await supabase.from('conversations').update(patch).eq('id', conversationId);
      }
      await supabase.from('event_log').insert({
        type: 'apertura_saltata_chat_in_corso',
        payload: { phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null } as never,
        message: `[bot-fissatore] apertura saltata per ${args.phone}: la chat e' gia' avviata`,
        level: 'info',
      });
      return { ok: true, conversationId, aperturaSaltata: true };
    }
  }

  const convUpdate = {
    ai_owner: 'mario',
    ai_status: 'active',
    ai_started_at: new Date().toISOString(),
    crm_lead_id: args.crmLeadId ?? null,
    // Il funnel si scrive solo se c'e': un intake che non lo manda cancellerebbe il
    // `crm_funnel` (TELEGRAM) che il webhook ha dedotto dal primo messaggio del lead.
    // Stessa regola del ramo guardia qui sopra. `crm_lead_id` invece resta come prima:
    // e' proprio il campo che questo arruolamento porta.
    ...(args.crmFunnel ? { crm_funnel: args.crmFunnel } : {}),
    // Corso noto al CRM (campagna brochure): la scheda giusta parte alla prima risposta.
    ...(args.professione ? { professione: args.professione } : {}),
    // Lead nuovo del CRM su una chat che aveva l'esito di un altro lead: senza azzerarlo
    // il cron richiude la chat come gia' esitata e il lead nuovo resta senza esito.
    ...(azzeraEsito ? ESITO_AZZERATO : {}),
    // Chat ferma ripresa per il lead nuovo: una vecchia agenda del GDO (call passata o mai
    // saputa, `riapreChatFerma` esclude quella ancora da fare) apparteneva al lead di prima.
    // Lasciata li', la chat resterebbe "postino" per sempre: niente apertura differita
    // (sequence-touches salta chi ha `gdo_agenda_at`) e il drain risponderebbe da postino
    // parlando di una call che non c'e' piu'.
    ...(chatFerma || riaperturaBf ? { gdo_agenda_at: null } : {}),
    // Riapertura Black Friday: l'esito del lead di prima va via anche se il leadId e' lo
    // stesso (richiesta nuova = funnel cambiato). APPUNTAMENTO e' escluso a monte.
    ...(riaperturaBf ? ESITO_AZZERATO : {}),
  };

  // Riapertura Black Friday: lo stato riparte da adesso (`ai_started_at` nel convUpdate,
  // cosi' la classificazione la tratta come un lead nuovo e non come un Track B silente),
  // e l'apertura la manda `bf-aperture` con le sue regole: template BF se spedibile dal
  // numero (HIGH, presidio UTILITY_ONLY), neutra se `bf_apertura_modo`='neutra', una sola
  // per chat (claim + marker), fascia 07-23, tetto per giro. Il cron gira ogni 10 minuti.
  if (riaperturaBf) {
    await supabase.from('conversations').update(convUpdate).eq('id', conversationId);
    await supabase.from('event_log').insert({
      type: 'fenice_enroll_deferred',
      payload: { phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null, riaperturaBf: true } as never,
      message: `Lead Black Friday su chat vecchia (Mario): stato azzerato, apertura BF dal cron bf-aperture: ${args.phone}`,
      level: 'info',
    });
    return { ok: true, conversationId, deferred: true };
  }

  // Apertura differita: nel cuore della notte i template aprono peggio (-10pt
  // risposta) e disturbano. La conv viene comunque presa in carico da Mario, senza
  // outbound: sarà il cron sequence-touches a inviare l'apertura al primo run in
  // fascia, cioè alle 07:00.
  // La fascia qui è quella LARGA (07:00-23:00, `inOpeningWindow`) e non quella dei
  // touch: è il primo messaggio a chi ha appena lasciato il numero, e una risposta
  // se l'aspetta. Vedi il commento su `inOpeningWindow` per i numeri.
  // Black Friday (PO 07/11/2026): il template BF se approvato sull'account del numero;
  // in attesa dell'approvazione l'apertura si differisce come di notte (la manda il cron
  // sequence-touches appena il template e' approvato, o il neutro a fine attesa).
  // Chat gia' sul 3199 senza una risposta del lead: l'apertura BF parte dal numero scelto
  // fra gli altri (`scelta`, calcolata senza il primario). Qui si decide soltanto; la chat
  // cambia numero solo se l'apertura parte davvero (dopo la guardia dei ritenti). Le
  // differite le manda `bf-aperture`, che applica la stessa regola.
  const bfFuoriDalPrimario = blackFriday && !stessoNumero(scelta.from, primario)
    && await bfDaToglierDalPrimario(supabase, { attiva: regolaBfPrimario, conversationId, numeroChat: from, primario });
  const fromInvio = bfFuoriDalPrimario ? scelta.from : from;
  const aperturaBf = blackFriday && !riaperturaBf ? await aperturaBlackFriday(supabase, fromInvio) : null;
  if (!inOpeningWindow(Date.now()) || aperturaBf?.scelta === 'attesa') {
    await supabase.from('conversations').update(convUpdate).eq('id', conversationId);
    await supabase.from('event_log').insert({
      type: 'fenice_enroll_deferred',
      payload: { phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null, ...(aperturaBf?.scelta === 'attesa' ? { attesaTemplateBf: true } : {}) } as never,
      message: aperturaBf?.scelta === 'attesa'
        ? `Lead Black Friday arruolato (Mario), apertura in attesa del template BF: ${args.phone}`
        : `Lead arruolato (Mario), apertura differita in fascia: ${args.phone}`,
      level: 'info',
    });
    return { ok: true, conversationId, deferred: true };
  }

  // Ritento del CRM sullo stesso lead: l'apertura è già partita, non se ne manda una
  // seconda. Serve dal 09/09/2026, quando il CRM ha iniziato a ritentare sui 429 e sui
  // timeout (113 in 30 giorni: il loro AbortSignal scatta a 5s, ma la nostra richiesta
  // era arrivata lo stesso). Senza questa guardia ogni ritento è un secondo "ciao" allo
  // stesso lead — il modo più veloce per farsi bloccare da un numero già a qualità LOW.
  //
  // La guardia guarda la CHAT, non il leadId: un outbound nelle ultime 12 ore basta a
  // fermare l'apertura. Il leadId non serviva e anzi lasciava passare il caso peggiore —
  // il CRM tiene più lead per lo stesso numero (1.708 gruppi con presenze diverse), noi
  // deduplichiamo la chat per numero, quindi in un blast due leadId della stessa persona
  // cadono nella stessa conversazione e quella sentirebbe due "ciao" di fila. Per la
  // stessa ragione non serve la loro `personKey`: è lo stesso numero, quindi è già la
  // stessa chat. La persona che torna dopo giorni ha l'ultimo outbound fuori finestra e
  // riceve la sua apertura come sempre.
  const guardia = args.crmLeadId && !chatFerma ? await apertutaDaFermare(supabase, conversationId) : null;
  if (guardia) {
    // Stessa persona, leadId NUOVO: l'apertura non riparte, ma la chat passa al lead
    // nuovo. Fino al 29/10/2026 qui non si scriveva niente: rispondevamo al CRM
    // `leadIdCorrente` = il nuovo, ma gli esiti continuavano a partire sotto il vecchio
    // e il lead nuovo restava fermo sul bot per sempre (153 casi in 45 giorni). E' la
    // stessa regola del ramo "chat viva" qui sopra: l'ultimo leadId vince.
    const leadNuovo = crmLeadIdPrima !== undefined && args.crmLeadId != null && crmLeadIdPrima !== args.crmLeadId;
    if (leadNuovo) {
      await supabase.from('conversations').update({
        crm_lead_id: args.crmLeadId,
        ...(args.crmFunnel ? { crm_funnel: args.crmFunnel } : {}),
        ...(azzeraEsito ? ESITO_AZZERATO : {}),
      }).eq('id', conversationId);
      // Chat chiusa con l'esito del lead di prima: senza riaprirla nessun cron la
      // classificherebbe, e il lead nuovo resterebbe senza esito come prima del fix.
      // Una chat booked/handed_off resta a chi ce l'ha in mano.
      if (azzeraEsito) {
        await supabase.from('conversations')
          .update({ ai_status: 'active' })
          .eq('id', conversationId)
          .or('ai_status.is.null,ai_status.eq.closed');
      }
    }
    await supabase.from('event_log').insert({
      type: 'fenice_enroll_duplicato',
      payload: {
        phone: args.phone, conversationId, crmLeadId: args.crmLeadId, motivo: guardia,
        ...(leadNuovo ? { leadIdPrecedente: crmLeadIdPrima, esitoAzzerato: azzeraEsito } : {}),
      } as never,
      message: `Intake ripetuto per lead ${args.crmLeadId}: ${guardia}, nessun reinvio`,
      level: 'info',
    });
    return { ok: true, conversationId, duplicato: true };
  }

  // Selezione apertura: legacy (Mario) di default; se NEW_OPENING_ENABLED === '1'
  // apertura per-funnel A/B (Marta) con variante per parità di conversationId.
  // SID env mancante → fallback INTERO al ramo legacy + event opening_config_error.
  let sendSid = templateSid;
  let sendLabel = 'Fenice apertura';
  // Il CRM manda nome+cognome in un campo solo: negli invii va solo il nome proprio.
  const cleanName = firstNameOf(firstName);
  let variables: Record<string, string> = cleanName ? { '3': cleanName } : {};
  let bodyOverride = feniceOpening(firstName);
  // Lead della campagna brochure (PO 10/11/2026): il template della scheda al posto del
  // neutro, col PDF se il corso e' noto. Spento finche' SCHEDA_TEMPLATE_ENABLED!=1 o il
  // template non e' approvato sull'account del numero: null = neutro di sempre.
  const apSch = !blackFriday && isCrmFunnelProfessioni(args.crmFunnel)
    ? await aperturaScheda({ from, firstName, professione: args.professione }).catch(() => null)
    : null;
  if (aperturaBf?.scelta === 'template_bf' && aperturaBf.sid) {
    sendSid = aperturaBf.sid;
    sendLabel = 'Apertura Black Friday';
    variables = { '1': templateName(firstName) };
    bodyOverride = aperturaBlackFridayText(templateName(firstName));
  } else if (apSch) {
    sendSid = apSch.sid;
    sendLabel = apSch.tipo === 'scheda' ? 'Apertura scheda del corso' : 'Apertura scelta del corso';
    variables = apSch.variabili;
    bodyOverride = apSch.testo;
  } else if (process.env.NEW_OPENING_ENABLED === '1' && !aperturaNeutra) {
    const funnel = normalizeFunnel(args.crmFunnel);
    const ways = openingWaysFor(funnel, (k) => Boolean(process.env[k]));
    const variant = variantIndexFor(conversationId, ways);
    const envKey = openingEnvKey(funnel, variant);
    const openingSid = process.env[envKey];
    if (openingSid) {
      sendSid = openingSid;
      sendLabel = `Apertura ${envKey}`;
      variables = { '1': templateName(firstName) };
      bodyOverride = openingBody(funnel, variant, firstName);
    } else {
      await supabase.from('event_log').insert({
        type: 'opening_config_error',
        payload: { phone: args.phone, conversationId, envKey, funnel, variant } as never,
        message: `Apertura A/B: env ${envKey} mancante, fallback al template legacy per ${args.phone}`,
        level: 'error',
      });
    }
  }

  if (bfFuoriDalPrimario) {
    await supabase.from('conversations').update({ wa_number: fromInvio }).eq('id', conversationId);
    await supabase.from('event_log').insert({
      type: EVENTO_BF_FUORI_DAL_PRIMARIO,
      payload: { phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null, da: from, a: fromInvio, punto: 'arruolamento' } as never,
      message: `[bf] conv ${conversationId}: nessuna chat passata sul numero storico, apertura Black Friday da ${fromInvio}`,
      level: 'info',
    });
  }
  const res = await sendTemplateAndLog(
    supabase, conversationId, args.phone, sendSid, sendLabel, fromInvio, variables, bodyOverride,
  );

  await supabase.from('conversations').update(convUpdate).eq('id', conversationId);
  if (res.ok && apSch) await segnaSchedaDaTemplate(supabase, { conversationId, apertura: apSch });

  await supabase.from('event_log').insert({
    type: res.ok ? 'fenice_enroll' : 'send_error',
    payload: { phone: args.phone, conversationId, sid: res.sid, error: res.error, crmLeadId: args.crmLeadId ?? null } as never,
    message: res.ok ? `Lead arruolato (Mario): ${args.phone}` : `Arruolamento fallito ${args.phone}: ${res.error}`,
    level: res.ok ? 'info' : 'error',
  });

  return { ok: res.ok, conversationId, sid: res.sid, error: res.error };
}

/**
 * Perché fermare l'apertura, o null per mandarla.
 *
 * Due motivi, misurati sul ripescaggio del 09/09 sera: su 46 conversazioni ripushate dal
 * CRM, 26 hanno ricevuto un secondo messaggio entro 24 ore dal primo (la più ravvicinata
 * a 2 ore e mezza) e 25 erano chat in cui il lead aveva risposto negli ultimi 7 giorni.
 * Il solo controllo sull'outbound recente ne avrebbe fermate circa metà: chi ci sta
 * parlando da giorni non deve sentirsi dire "ciao" da capo, e la distanza dall'ultimo
 * invio non lo dice.
 *
 * Conta solo l'outbound PARTITO, cioè con `twilio_sid`. Una riga in uscita senza SID è
 * un invio fallito prima di Twilio (`sendTemplateAndLog` la scrive nel `catch`, e dal
 * 01/09 le righe senza SID sono tutte e sole `failed`): il lead non ha ricevuto niente.
 * Il 17/09 la guardia contava anche quelle, e `riapri-mute` — che esiste apposta per
 * queste chat — chiamava questa funzione, si sentiva dire "apertura_recente" e
 * dichiarava 53 aperture "partite" a ogni giro senza mandarne una. Stesso criterio di
 * `apreSopraChatViva` e della rotta: l'unica prova che qualcosa sia uscito è il SID.
 */
async function apertutaDaFermare(
  supabase: Supa,
  conversationId: number,
): Promise<'apertura_recente' | 'conversazione_viva' | null> {
  const soglia = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
  const { data: out } = await supabase
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('direction', 'out')
    .not('twilio_sid', 'is', null)
    .gte('created_at', soglia)
    .limit(1);
  if ((out?.length ?? 0) > 0) return 'apertura_recente';

  const { data: conv } = await supabase
    .from('conversations')
    .select('last_inbound_at')
    .eq('id', conversationId)
    .maybeSingle();
  const ultimoInbound = (conv as { last_inbound_at: string | null } | null)?.last_inbound_at;
  if (ultimoInbound && Date.now() - new Date(ultimoInbound).getTime() <= 7 * 24 * 60 * 60 * 1000) {
    return 'conversazione_viva';
  }
  return null;
}

export type GdoEnrollArgs = {
  phone: string; // già E.164
  name?: string | null;
  email?: string | null;
  crmLeadId: string;
  crmFunnel?: string | null;
  variant: GdoVariant;
  /** Link video già risolto dal chiamante (offerta del mese da impostazione). `null` =
   *  nessun video. Assente = si calcola dalla variante. */
  gdoVideoUrl?: string | null;
};

/**
 * Arruola in modalità POSTINO un lead che resta di proprietà del GDO: manda il
 * template agenda e prepara la conversazione per il video, che partirà alla prima
 * risposta del lead (vedi `drainMarioReplies`).
 *
 * Tre differenze dall'arruolamento normale, tutte volute:
 * - si invia SEMPRE, anche fuori dalla fascia 08:30–20:30: il GDO è al telefono col
 *   lead proprio adesso, un'apertura differita gli farebbe dire una cosa falsa;
 * - la conversazione viene RIAPERTA anche se era chiusa/booked con un esito nostro:
 *   sui lead già passati dal bot, all'arrivo dell'agenda vince il GDO;
 * - `ai_started_at` riparte da adesso, così Mario legge solo la parte postino della
 *   cronologia e non ricomincia il vecchio pitch.
 *
 * `gdo_agenda_at` è anche il marcatore che tiene questi lead fuori dalla sequenza,
 * dal follow-up agenda e dalla classificazione a 14 giorni.
 */
export async function enrollGdoLeadAsPostino(
  supabase: Supa,
  args: GdoEnrollArgs,
): Promise<{ ok: boolean; conversationId: number; sid?: string; error?: string }> {
  const templateSid = process.env.AGENDA_GDO_TEMPLATE_SID;
  const primario = numeroPrimario();
  if (!templateSid) throw new Error('AGENDA_GDO_TEMPLATE_SID non configurato');
  if (!primario) throw new Error('TWILIO_WHATSAPP_NUMBER_FENICE non configurato');

  // Da quale numero parte l'agenda (PO 17/11/2026, confermato 26/11/2026): dal numero
  // su cui il lead ha GIA' la chat col bot, cosi' il lead non si vede scrivere da un
  // secondo numero e il 3199 non porta da solo tutte le agende. Chi non ha una chat la
  // riceve dal numero storico, come prima.
  //
  // La chat segue l'agenda (PO, 24/09/2026): il lead risponde al numero da cui ha appena
  // ricevuto il link, e da li' partono video, solleciti, promemoria e risposte (tutti
  // leggono `wa_number`). Se l'agenda partisse da un numero e la chat restasse su un
  // altro, Twilio respingerebbe il video (63016): e' successo a 18 chat dal 21 al 24/09.
  // Quindi `wa_number` = il numero da cui l'agenda parte, sempre.
  //
  // Il numero della chat si usa solo se e' un numero del bot e se l'agenda e' spedibile
  // da li' (template approvato UTILITY sul suo account o, sull'account dello 0047, la v4
  // per alias: lib/template-account.ts). Altrimenti numero storico e la chat ci passa.
  const { conversationId, waNumber } = await findOrCreateLeadConversation(supabase, {
    phone: args.phone,
    firstName: args.name ?? undefined,
    email: args.email ?? undefined,
  }, { mittente: primario });
  const numeroChat = waNumber ? mittenteDiConversazione({ wa_number: waNumber }) : undefined;
  let from = primario;
  if (numeroChat && !stessoNumero(numeroChat, primario)) {
    const sped = await spedibileDa(templateSid, numeroChat).catch(() => ({ ok: false as const, motivo: 'errore', errore: 'verifica fallita' }));
    if (sped.ok) {
      from = numeroChat;
    } else {
      await supabase.from('event_log').insert({
        type: 'gdo_agenda_numero_chat_non_spedibile',
        payload: { conversationId, crmLeadId: args.crmLeadId, numeroChat, motivo: (sped as { motivo?: string }).motivo ?? null, errore: (sped as { errore?: string }).errore ?? null } as never,
        message: `[gdo] conv ${conversationId}: agenda non spedibile da ${numeroChat}, parte dal numero storico`,
        level: 'warn',
      });
    }
  }
  if (from !== primario) {
    await supabase.from('event_log').insert({
      type: 'gdo_agenda_dal_numero_della_chat',
      payload: { conversationId, crmLeadId: args.crmLeadId, numero: from } as never,
      message: `[gdo] conv ${conversationId}: l'agenda parte dal numero della chat ${from}`,
      level: 'info',
    });
  } else if (waNumber && waNumber !== primario) {
    await supabase.from('event_log').insert({
      type: 'gdo_agenda_chat_su_numero_storico',
      payload: { conversationId, crmLeadId: args.crmLeadId, da: waNumber, a: primario } as never,
      message: `[gdo] conv ${conversationId}: l'agenda parte dal numero storico e la chat ci passa (era su ${waNumber})`,
      level: 'info',
    });
  }

  const res = await sendTemplateAndLog(
    supabase,
    conversationId,
    args.phone,
    templateSid,
    'Agenda GDO',
    from,
    { '1': templateName(args.name) },
    // Dal numero storico il testo e' quello di sempre; da un altro account si legge dal
    // template che parte davvero (sull'account dello 0047 e' la v4, con un testo diverso).
    from === primario ? gdoAgendaText(args.name) : undefined,
  );

  const now = new Date().toISOString();
  await supabase
    .from('conversations')
    .update({
      ai_owner: 'mario',
      ai_status: 'active',
      ai_started_at: now,
      ai_lock_at: null,
      wa_number: from,
      crm_lead_id: args.crmLeadId,
      crm_funnel: args.crmFunnel ?? null,
      gdo_agenda_at: now,
      // Esito provvisorio: la route lo aggiorna dopo l'attesa di consegna. Se il
      // processo muore prima, la deduplica trova comunque un esito coerente.
      gdo_agenda_esito: res.ok ? 'inviato' : 'fallito',
      gdo_video_url: args.gdoVideoUrl !== undefined ? args.gdoVideoUrl : videoLinkForVariant(args.variant),
      // Nuova agenda = nuovo appuntamento: il video deve poter ripartire, e con lui i
      // suoi due solleciti. Senza questo azzeramento un lead ri-arruolato (il GDO
      // sposta la call, cosa ordinaria) resterebbe a followups 2 e con la conferma
      // del video vecchia: decideGdoVideoFollowup direbbe 'none' per sempre.
      gdo_video_sent_at: null,
      gdo_video_followups_sent: 0,
      gdo_video_watched_at: null,
      // gdo_noemi_reminded_at NO: chi è Noemi e cosa fa la sua chiamata si spiega una
      // volta per lead, non a ogni appuntamento. Ripeterlo suonerebbe come un disco.
    })
    .eq('id', conversationId);

  // Le chat del lancio ferme per il pool (PO 07/10/2026, lib/lancio-vergini.ts) le ha
  // fissate un GDO: da qui il bot fa da postino come per ogni lead GDO (video alla prima
  // risposta, solleciti), quindi il fermo del pool cade. Un fermo messo a mano dal
  // pannello invece resta: il filtro sul motivo lo lascia stare.
  try {
    await supabase
      .from('conversations')
      .update({ ai_paused_at: null, handed_off_at: null, handed_off_reason: null })
      .eq('id', conversationId)
      .in('handed_off_reason', [HANDOFF_VERGINI, HANDOFF_CRM_NON_DEL_BOT]);
  } catch (e) {
    // Best-effort: l'agenda e' gia' partita, non deve fallire per questo.
    await supabase.from('event_log').insert({
      type: 'gdo_agenda_sblocco_pool_fallito',
      payload: { conversationId, error: e instanceof Error ? e.message : String(e) } as never,
      message: `[gdo] conv ${conversationId}: fermo del pool non tolto dopo l'agenda`,
      level: 'warn',
    });
  }

  await supabase.from('event_log').insert({
    type: res.ok ? 'gdo_agenda_sent' : 'send_error',
    payload: { phone: args.phone, conversationId, sid: res.sid, error: res.error, crmLeadId: args.crmLeadId } as never,
    message: res.ok
      ? `[gdo] agenda inviata per conto del GDO a ${args.phone}`
      : `[gdo] agenda fallita per ${args.phone}: ${res.error}`,
    level: res.ok ? 'info' : 'error',
  });

  return { ok: res.ok, conversationId, sid: res.sid, error: res.error };
}

/**
 * Arruolamento di un lead del lancio "Web Developer AI" (spec §5.1).
 *
 * Differenze dal flusso di Mario, tutte volute:
 * - il primo messaggio e' il template di benvenuto del lancio, l'UNICO messaggio
 *   preimpostato che questo blocco manda (il numero e' a qualita' LOW);
 * - la guardia anti-doppione viene PRIMA della finestra: una chat gia' viva non riceve
 *   un secondo benvenuto nemmeno differito, ma entra comunque nel flusso lancio
 *   (`lancio_*` valorizzati) e la cronologia non si azzera;
 * - un ri-arruolamento su una chat GIA' in questo lancio (stesso `lancio_slug`) e a meta'
 *   percorso non ne tocca l'avanzamento: fase, esito e timbri restano dove sono, si
 *   aggiorna solo l'anagrafica, e resta un `lancio_riarruolamento_ignorato` in
 *   `event_log`. Se invece la fase e' terminale (`chiuso`, `restituito`) la chat riparte
 *   da capo — iscriversi di nuovo e' un atto nuovo di interesse — con l'evento
 *   `lancio_riarruolamento_ripartito`. Chi entra adesso, o arriva da un lancio diverso,
 *   viene inizializzato come sempre;
 * - fuori dalla fascia 07-23, con `lancio_attivo` spento, o oltre il tetto orario dei
 *   benvenuti (`LANCIO_WELCOME_MAX_PER_HOUR`, spec §11.3), il lead e' preso in carico
 *   senza outbound: lo riprende il cron `lancio-aperture`, NON `sequence-touches`.
 *   Le esclusioni ci sono (Task 10): queste chat sono fuori dai cron di Mario
 *   — sequenza, nudge, promemoria, solleciti — finche' la fase non e' terminale,
 *   via `FILTRO_FUORI_LANCIO`.
 */
async function enrollLancio(
  supabase: Supa,
  args: EnrollArgs & { lancio: LancioIntake },
): Promise<EnrollResult> {
  const templateSid = process.env.LANCIO_WELCOME_TEMPLATE_SID;
  const primario = numeroPrimario();
  if (!templateSid || !primario) {
    throw new Error('LANCIO_WELCOME_TEMPLATE_SID o TWILIO_WHATSAPP_NUMBER_FENICE non configurati');
  }

  const firstName = args.firstName ?? undefined;
  // Le impostazioni si leggono PRIMA della nascita della chat: da `lancio_sender` e
  // `lancio_quota_secondario` dipende il numero che finisce in `conversations.wa_number`,
  // e quel numero si scrive una volta sola, nell'INSERT.
  const settings = await getLancioSettings(supabase);
  // Nessuna richiesta del CRM conta piu' (26/09/2026): decide il lancio
  // (`lancio_sender`, `lancio_quota_secondario`) e sotto la scelta unica dei numeri.
  const sceltaLancio = await mittenteBenvenutoLancio(supabase, {
    settings,
    chiave: args.phone,
    templateSid,
    primario,
    crmLeadId: args.crmLeadId ?? null,
  });
  const mittenteImposto: string | undefined = sceltaLancio.from;
  const { conversationId, waNumber } = await findOrCreateLeadConversation(supabase, {
    phone: args.phone,
    firstName,
    lastName: args.lastName ?? undefined,
    email: args.email ?? undefined,
  }, { mittente: mittenteImposto });
  // Come nel ramo di Mario: il numero e' della chat, e se il benvenuto viene differito
  // il cron `lancio-aperture` lo rilegge da `wa_number`.
  const from = mittenteDiConversazione({ wa_number: waNumber }) ?? primario;

  // Entra ADESSO nel lancio, o c'e' gia' dentro? E' la domanda da cui dipende tutto
  // quello che si scrive qui sotto, e la si fa PRIMA di ogni update.
  //  - `lancio_slug` diverso (o assente) = la chat entra adesso: si inizializza tutto,
  //    fase compresa. E' il caso di chi il bot aveva gia' contattato per altri funnel, ed
  //    e' giusto che riparta da capo; lo stesso varrebbe per una chat di un lancio
  //    PASSATO che entra in uno nuovo — per questo il confronto e' sull'uguaglianza
  //    dello slug e non su "ha gia' un lancio".
  //  - stesso `lancio_slug` e fase NON terminale = ci e' gia' dentro a meta' percorso, e
  //    riscriverle la fase la riporterebbe in coda: uno che la sera della live ha
  //    bloccato il posto tornerebbe ad 'attesa', riceverebbe di nuovo il benvenuto e il 7
  //    ottobre finirebbe fra i restituiti come "non ha mai risposto". Un ri-arruolamento
  //    capita per poco (sync rifatto, intake ritentato, doppio evento da ActiveCampaign)
  //    e non deve cancellare niente;
  //  - stesso `lancio_slug` ma fase TERMINALE (`chiuso`, `restituito`) = riparte da capo.
  //    Iscriversi di nuovo al lancio e' un atto nuovo di interesse — la persona e'
  //    tornata sulla pagina e ha rilasciato il numero — e vale piu' del no di prima
  //    (decisione del PO, 19/09). Il criterio sta in `lancioRipartePerRiarruolamento`,
  //    su una mappa esaustiva delle fasi: vedi lib/lancio-fase.ts.
  const { data: rigaPrima, error: erroreStato } = await supabase
    .from('conversations')
    .select('lancio_slug, lancio_fase, lancio_benvenuto_at')
    .eq('id', conversationId)
    .maybeSingle();
  const stato = rigaPrima as
    { lancio_slug?: string | null; lancio_fase?: string | null; lancio_benvenuto_at?: string | null } | null;
  const fasePrima = stato?.lancio_fase ?? null;
  // Lettura fallita = non si sa: si ricade sul comportamento di sempre (inizializza), ma
  // con una riga `warn`, perche' e' l'unico caso in cui il reset puo' ancora succedere.
  const stessoLancio = !erroreStato && (stato?.lancio_slug ?? null) === args.lancio.slug;
  const ripartenza = stessoLancio && lancioRipartePerRiarruolamento(fasePrima);
  const giaInQuestoLancio = stessoLancio && !ripartenza;

  const lancioFields = {
    lancio_slug: args.lancio.slug,
    // Su una chat gia' in questo lancio si fermano qui: `lancio_fase`, `lancio_ingresso`
    // e l'esito registrano cose GIA' successe, e riscriverle sarebbe cancellarle.
    ...(giaInQuestoLancio ? {} : {
      lancio_fase: 'attesa',
      lancio_ingresso: args.lancio.ingresso,
      // Chat riusata: l'esito del giro precedente resta scritto sulla riga. Va azzerato
      // qui, all'ingresso nel lancio, o la restituzione di fine lancio (NON_RISPOSTO) si
      // troverebbe davanti un APPUNTAMENTO vecchio e `resolveOutcomeAction` la
      // declasserebbe a NOTA — su un lead che con questo lancio non c'entra niente.
      // Su una conversazione appena creata sono gia' null: scriverli non cambia nulla.
      bot_outcome: null,
      bot_outcome_at: null,
      bot_scheduled_at: null,
      // Il timbro del giro precedente va via con la fase, o la ripartenza resta finta: il
      // cron `lancio-aperture` pesca `lancio_fase='attesa' AND lancio_benvenuto_at IS
      // NULL`, e con il timbro vecchio la chat tornerebbe in 'attesa' ma muta. Vale
      // uguale per chi arriva da un lancio diverso: quel timbro e' di un'altra storia, e
      // lasciarlo sarebbe anche un'ancora sbagliata per il follow-up. Su una riga appena
      // nata e' gia' null. Se il benvenuto parte da qui, poche righe piu' sotto lo
      // ritimbra ad adesso.
      lancio_benvenuto_at: null,
    }),
  };
  const base = { phone: args.phone, conversationId, crmLeadId: args.crmLeadId ?? null, slug: args.lancio.slug, ingresso: args.lancio.ingresso };

  // Quante volte succede davvero oggi non lo sa nessuno: da qui in poi si conta. E si
  // contano separate, perche' sono due storie diverse: "ho protetto uno a meta' strada"
  // e "ho fatto ripartire uno che aveva chiuso".
  if (giaInQuestoLancio) {
    await supabase.from('event_log').insert({
      type: 'lancio_riarruolamento_ignorato',
      payload: { ...base, fasePreservata: fasePrima, benvenutoAt: stato?.lancio_benvenuto_at ?? null } as never,
      message: `[lancio] conv ${conversationId} e' gia' in ${args.lancio.slug} (fase ${fasePrima ?? 'nulla'}): il ri-arruolamento del lead ${args.crmLeadId ?? args.phone} (ingresso ${args.lancio.ingresso}) non tocca fase ne' esito`,
      level: 'info',
    });
  } else if (ripartenza) {
    await supabase.from('event_log').insert({
      type: 'lancio_riarruolamento_ripartito',
      payload: { ...base, fasePrecedente: fasePrima, benvenutoAtPrecedente: stato?.lancio_benvenuto_at ?? null } as never,
      message: `[lancio] conv ${conversationId} era ${fasePrima ?? 'senza fase'} in ${args.lancio.slug} e si e' riscritta: il lead ${args.crmLeadId ?? args.phone} (ingresso ${args.lancio.ingresso}) riparte da 'attesa'`,
      level: 'info',
    });
  } else if (erroreStato) {
    await supabase.from('event_log').insert({
      type: 'lancio_stato_non_letto',
      payload: { ...base, errore: erroreStato.message } as never,
      message: `[lancio] conv ${conversationId}: stato del lancio illeggibile (${erroreStato.message}), si inizializza come un ingresso nuovo`,
      level: 'warn',
    });
  }
  const evento = (extra: Record<string, unknown>, message: string) =>
    supabase.from('event_log').insert({
      type: 'lancio_intake',
      payload: { ...base, ...extra } as never,
      message,
      level: 'info',
    });

  // Dopo la live (decisione PO del 25/09): nessun benvenuto del lancio, a nessuno. Da
  // `lancio_evento_at` + 100' il benvenuto direbbe "lunedi' 5 alle 21" con un link Zoom
  // morto. Vale a lancio acceso o spento, perche' qui non parte nessun messaggio del lancio.
  if (benvenutoLancioChiuso(Date.now(), settings.eventoAt)) {
    // Gia' dentro questo lancio e oltre la coda del benvenuto (l'ha avuto, o la fase e'
    // avanzata): e' il ri-arruolamento di sempre, che non tocca niente. Si aggiorna solo
    // il legame col CRM, e nessun messaggio parte.
    const aMetaStrada = giaInQuestoLancio && !(fasePrima === 'attesa' && !stato?.lancio_benvenuto_at);
    if (aMetaStrada) {
      await supabase.from('conversations')
        .update({ ...(args.crmLeadId ? { crm_lead_id: args.crmLeadId } : {}), ...(args.crmFunnel ? { crm_funnel: args.crmFunnel } : {}) })
        .eq('id', conversationId);
      await evento({ dopoLive: true, nessunBenvenuto: true, fasePreservata: fasePrima },
        `[lancio] lead ${args.crmLeadId ?? args.phone} dopo la live, gia' nel lancio (fase ${fasePrima ?? 'nulla'}): nessun benvenuto`);
      return { ok: true, conversationId, duplicato: true };
    }
    // Iscritto adesso, o rimasto in coda senza benvenuto: lo prende Mario standard, come
    // chi arriva dal link "professione dello Sviluppatore AI" (f8400a0). La chat entra nel
    // lancio gia' in fase `chiuso` — fuori da blast, follow-up e restituzioni — col
    // marcatore che fa usare al drain la nota "la live c'e' gia' stata, ecco la
    // registrazione". Poi l'apertura di Mario, con tutte le sue guardie: chat viva,
    // doppio intake, fascia 07-23 (fuori fascia la manda `sequence-touches`, che sulle
    // fasi terminali del lancio lavora come su qualunque chat di Mario).
    await supabase.from('conversations').update({
      lancio_slug: args.lancio.slug,
      ...(giaInQuestoLancio ? {} : { lancio_ingresso: args.lancio.ingresso }),
      lancio_fase: 'chiuso',
      lancio_info: conMarioDopoNotte(null, 'iscritto_dopo_live', new Date().toISOString()) as never,
      lancio_benvenuto_at: null,
      bot_outcome: null,
      bot_outcome_at: null,
      bot_scheduled_at: null,
    }).eq('id', conversationId);
    await evento({ dopoLive: true, aMario: true },
      `[lancio] lead ${args.crmLeadId ?? args.phone} iscritto dopo la live: nessun benvenuto, passa a Mario standard con la registrazione`);
    return enrollLeadIntoMario(supabase, { ...args, lancio: null });
  }

  const guardia = args.crmLeadId ? await apertutaDaFermare(supabase, conversationId) : null;
  if (guardia) {
    await supabase.from('conversations')
      // `crm_funnel` solo se c'e': un intake del lancio che non lo manda cancellerebbe
      // il funnel che la chat si porta dietro (il TELEGRAM dedotto dal webhook su un
      // adottato). Stessa regola del ramo normale di `enrollLeadIntoMario`.
      .update({ ...lancioFields, ai_owner: 'mario', crm_lead_id: args.crmLeadId ?? null, ...(args.crmFunnel ? { crm_funnel: args.crmFunnel } : {}) })
      .eq('id', conversationId);
    // Una chat chiusa (o mai governata) torna attiva; una booked/handed_off resta a chi ce l'ha in mano.
    await supabase.from('conversations')
      .update({ ai_status: 'active' })
      .eq('id', conversationId)
      .or('ai_status.is.null,ai_status.eq.closed');
    await evento({ duplicato: true, motivo: guardia }, `[lancio] lead ${args.crmLeadId}: chat gia' viva (${guardia}), nessun benvenuto, entra nel flusso lancio`);
    return { ok: true, conversationId, duplicato: true };
  }

  const convUpdate = {
    ai_owner: 'mario',
    ai_status: 'active',
    ai_started_at: new Date().toISOString(),
    crm_lead_id: args.crmLeadId ?? null,
    // Come sopra: il funnel si scrive solo se l'intake lo manda, mai a null.
    ...(args.crmFunnel ? { crm_funnel: args.crmFunnel } : {}),
    ...lancioFields,
  };

  let differita: 'lancio_spento' | 'fuori_fascia' | 'tetto_orario' | 'benvenuto_non_componibile' | null = !settings.attivo
    ? 'lancio_spento'
    : !inOpeningWindow(Date.now())
      ? 'fuori_fascia'
      : null;

  // Tetto orario (spec §11.3): il benvenuto parte in tempo reale, quindi una campagna
  // che spinge forte per un'ora rifarebbe il picco del 15/09 — 7.882 intake in un
  // giorno e il numero uscito a qualita' LOW. Oltre il tetto NON si manda: il lead resta
  // preso in carico e il benvenuto lo fa partire il cron `lancio-aperture`, che rispetta
  // lo stesso tetto e spalma la coda. Il conteggio si fa solo se si sarebbe mandato
  // davvero: col lancio spento o di notte sarebbe una query per niente.
  const cap = leggiTettoOrario(process.env.LANCIO_WELCOME_MAX_PER_HOUR);
  let inviatiUltimaOra: number | null = null;
  // Conteggio illeggibile = tetto raggiunto. Si sbaglia dalla parte del differire: il
  // cron ripassa ogni 15 minuti, quindi il prezzo e' un ritardo; lasciar passare alla
  // cieca proprio mentre il DB e' in affanno e' il modo di ritrovarsi col picco.
  if (!differita) {
    inviatiUltimaOra = await contaBenvenutiUltimaOra(supabase, templateSid);
    if (inviatiUltimaOra === null || !sottoTettoOrario({ inviatiUltimaOra, cap })) {
      differita = 'tetto_orario';
    }
  }

  // Le variabili del benvenuto le detta il TEMPLATE, non questo codice: quello nuovo
  // (`fenice_lancio_benvenuto_v2`) ne vuole due, e la seconda e' il link della live. Se
  // il template le chiede e `lancio_zoom_link` e' vuoto NON si manda: partirebbe un
  // messaggio col buco al posto del link. Il lead resta preso in carico e senza timbro,
  // quindi il cron `lancio-aperture` lo manda appena il link c'e'. Vedi
  // lib/lancio-benvenuto.ts.
  const benvenuto = !differita
    ? await componiBenvenutoLancio({ templateSid, nome: firstName, zoomLink: settings.zoomLink })
    : null;
  if (benvenuto && !benvenuto.ok) differita = 'benvenuto_non_componibile';

  // `!benvenuto?.ok` e' la stessa condizione di sopra: sta qui perche' e' cosi' che
  // TypeScript sa, dopo il `return`, che il benvenuto c'e' ed e' componibile.
  if (differita || !benvenuto?.ok) {
    await supabase.from('conversations').update(convUpdate).eq('id', conversationId);
    if (benvenuto && !benvenuto.ok) {
      // L'allarme: senza questo, un link vuoto sarebbe solo del silenzio.
      await supabase.from('event_log').insert({
        type: 'lancio_benvenuto_senza_link',
        payload: { ...base, motivo: benvenuto.motivo, templateSid, variabili: benvenuto.variabili } as never,
        message: messaggioBenvenutoNonComponibile(benvenuto.motivo, conversationId, templateSid),
        level: 'error',
      });
    }
    await evento(
      differita === 'benvenuto_non_componibile'
        ? { differita, motivo: benvenuto && !benvenuto.ok ? benvenuto.motivo : null, templateSid }
        : differita !== 'tetto_orario'
          ? { differita }
          : inviatiUltimaOra === null
            ? { differita, motivo: 'conteggio_fallito', cap }
            : { differita, inviatiUltimaOra, cap },
      `[lancio] lead ${args.crmLeadId ?? args.phone} preso in carico, benvenuto differito (${differita})`,
    );
    return { ok: true, conversationId, deferred: true };
  }

  const res = await sendTemplateAndLog(
    supabase, conversationId, args.phone, templateSid, 'Lancio benvenuto', from,
    benvenuto.variables, benvenuto.corpo,
  );
  // Il benvenuto e' partito: si timbra `lancio_benvenuto_at`, che e' il lucchetto letto
  // dal cron `lancio-aperture` (una riga timbrata non e' nemmeno candidata). Se l'invio
  // e' fallito NON si timbra: il cron deve poterci riprovare.
  // Su una chat gia' in questo lancio che il timbro ce l'ha, invece, resta quello di
  // allora: e' l'ancora da cui il follow-up misura il silenzio del lead, e riportarla ad
  // oggi gli farebbe ricominciare il conto.
  const timbraBenvenuto = res.ok && !(giaInQuestoLancio && stato?.lancio_benvenuto_at);
  await supabase
    .from('conversations')
    .update(timbraBenvenuto ? { ...convUpdate, lancio_benvenuto_at: new Date().toISOString() } : convUpdate)
    .eq('id', conversationId);

  if (!res.ok) {
    await supabase.from('event_log').insert({
      type: 'send_error',
      payload: { ...base, error: res.error } as never,
      message: `[lancio] benvenuto fallito per ${args.phone}: ${res.error}`,
      level: 'error',
    });
  }
  await evento(
    { sid: res.sid ?? null, ok: res.ok, error: res.error ?? null },
    res.ok ? `[lancio] benvenuto inviato a ${args.phone}` : `[lancio] benvenuto NON partito per ${args.phone}`,
  );
  return { ok: res.ok, conversationId, sid: res.sid, error: res.error };
}
