import type { getSupabaseAdmin } from './supabase/admin';
import { signPayload } from './bot-hmac';
import { validateOutcomeBody, type BotOutcome, type BotOutcomeBody, type BotReport } from './bot-contract';
import {
  buildAppuntamentoNonFissabileNote,
  buildContattoUmanoNote,
  buildLockedNote,
  buildAppuntamentoRifiutatoNote,
  buildRichiamoSenzaDataNote,
  checkDataAppuntamento,
  checkDataRichiamo,
  isRichiestaDisdetta,
  isRifissaggioDopoCallPassata,
  isRiconfermaStessaData,
  resolveOutcomeAction,
} from './bot-outcome-rules';
import { bookingBlackout } from './booking-blackout';
import { aggiornaGiorniChiusi } from './giorni-chiusi';
import {
  contestoGiudiceDaDb,
  giudicaDisdetta,
  giudiceDisdetteAcceso,
  modoPerimetroNuovo,
  notaDisdettaConEtichetta,
  type GiudizioDisdetta,
} from './giudice-disdetta';
import {
  agendaVecchia,
  contestoSpostamentoDaDb,
  giudicaSpostamento,
  giudiceSpostamentiAcceso,
  type GiudizioSpostamento,
  type VerdettoSpostamento,
} from './giudice-spostamento';
import { sameInstant } from './rome-time';
import { categoriaPerCrm, disponibilitaDalTesto, motivoRichiesta } from './contatti-umani';
import {
  noteFingerprint,
  divergiChiaveDaNotePrecedenti,
  paroleLeadDallaNota,
  tipoNota,
  type NotaCrmPrecedente,
} from './note-dedup';
import {
  classificaRichiamo,
  periodoDaCongedo,
  buildRichiamoRestituitoNote,
  buildRichiamoScartatoReason,
  RICHIAMO_FASCIA_APERTA_GG,
  RICHIAMO_FASCIA_RESTITUZIONE_GG,
} from './richiamo-fasce';

type Supa = ReturnType<typeof getSupabaseAdmin>;

/** `sendOutcome` non ha mandato niente perché era una riconferma della stessa data: è
 *  terminale come `note_duplicate`, non un fallimento da ritentare. */
export const RICONFERMA_NON_INVIATA = 'riconferma_non_inviata';

const DEFAULT_CRM_URL = 'https://crm-sales-fenice.vercel.app/api/bot/outcome';

/**
 * Il CRM deduplica una NOTA (stesso lead, entro 15 minuti) derivando una "chiave" dal
 * testo: `text.toLowerCase().indexOf('motivo:')` — substring nudo, nessun confine di
 * parola, quindi anche "ilmotivo:" scatta — e se lo trova la chiave è tutto il testo
 * fino a lì; solo se NON lo trova, la chiave è la prima frase, cioè il testo fino al
 * primo punto seguito da uno spazio.
 *
 * Questa sequenza non è sotto il nostro controllo: nella nota ci finiscono le parole
 * testuali del lead (`paroleDelLead`, che taglia solo la lunghezza) e il testo libero
 * scritto dal modello nel tag `[NOTA|...]`. Un lead che scrive «il motivo: non posso
 * quel giorno» o il modello che apre con una frase breve rompono il dedup dall'esterno,
 * in un modo che non si vede né nel nostro codice né in quello del CRM: la stessa nota
 * ri-mandata genera due chiavi diverse (niente più dedup, doppia campanella) oppure due
 * note di fatti diversi generano la stessa chiave (la seconda campanella non parte mai,
 * senza errori e senza niente nei log).
 *
 * Due interventi, nell'ordine:
 * 1. Ogni occorrenza di "motivo" seguita (spazi opzionali in mezzo) da ":" diventa
 *    "motivo -": stesso senso per chi legge, niente più due punti dopo la parola.
 *    Nessun `\b` nella regex — il parser del CRM non ne ha nessuno: sanificare troppo
 *    non fa danno, sanificare troppo poco sì.
 * 2. Quando non c'è (più) "motivo:", la chiave del CRM è la prima frase. Un punto
 *    prematuro nel testo libero del modello — una data abbreviata ("mer." invece di
 *    "mercoledì"), una frase di apertura di tre parole — la accorcerebbe fino a farla
 *    uguale per fatti diversi sullo stesso lead: qui la seconda campanella sparisce, non
 *    ne arriva una di troppo — il lato su cui non si può sbagliare. Se la chiave che ne
 *    risulterebbe è troppo corta, il primo punto prematuro diventa una lineetta (" —",
 *    che non è un punto) e si ricalcola, finché la chiave supera la soglia o non ci sono
 *    più punti da spostare. La soglia (80) sta sopra, con margine, al caso reale
 *    verificato dal CRM ("...in agenda resta mer" si ferma a 48 caratteri e già lì la
 *    dedup collide: un taglio a 40 non lo avrebbe coperto).
 *
 * La soglia di 80 è un proxy della specificità, non la specificità: un preambolo lungo
 * ma generico la supera restando identico per fatti diversi (misurato dal CRM: due note
 * che iniziano uguali per 100 caratteri, una "ha chiesto di spostare la call", l'altra
 * "ha dato un secondo recapito" — stessa chiave, fatti diversi, seconda campanella mai
 * partita). `inviaNotaAlCrm`, sotto, aggiunge un terzo intervento — il controllo esatto,
 * non un proxy: legge le note già mandate a questo lead nella finestra di dedup e, se la
 * chiave nuova collide con quella di una nota diversa (`divergiChiaveDaNotePrecedenti` in
 * `lib/note-dedup.ts`), allunga finché non diverge. Le due difese non si pestano i piedi:
 * la soglia resta un minimo generico, il controllo esatto è quello puntuale.
 */
export function neutralizzaMarcatoreMotivo(note: string): string {
  let out = note.replace(/(motivo)\s*:/gi, '$1 -');

  const SOGLIA_CHIAVE = 80;
  const MAX_ITERAZIONI = 20;
  for (let i = 0; i < MAX_ITERAZIONI; i++) {
    // Non dovrebbe più poterci essere, dopo il passo sopra — ma se per qualunque
    // ragione c'è ancora, è quel ramo a decidere la chiave: qui non c'è niente da fare.
    if (/motivo\s*:/i.test(out)) break;
    const idxPunto = out.indexOf('. ');
    if (idxPunto === -1 || idxPunto >= SOGLIA_CHIAVE) break;
    out = `${out.slice(0, idxPunto)} —${out.slice(idxPunto + 1)}`;
  }
  return out;
}

/** Una nota con la stessa impronta è già partita per questa conversazione? */
async function notaGiaInviata(
  supabase: Supa,
  type: string,
  conversationId: number,
  fingerprint: string,
): Promise<boolean> {
  const { data } = await supabase
    .from('event_log')
    .select('id')
    .eq('type', type)
    .eq('payload->>conversationId', String(conversationId))
    .eq('payload->>noteFingerprint', fingerprint)
    .limit(1);
  return (data ?? []).length > 0;
}

/** Al massimo una nota dello stesso tipo per conversazione in questa finestra. */
export const FINESTRA_NOTA_PER_TIPO_MS = 2 * 60 * 60 * 1000;

/** Il lucchetto della regola "una nota per tipo": una riga per nota partita (o in partenza). */
export const EVENTO_NOTA_TIPO = 'nota_crm_tipo';

/** Cosa resta da fare a chi ha ottenuto il via libera: se l'invio fallisce, `rilascia`
 *  toglie il lucchetto così il messaggio successivo riprova. */
export type PrenotazioneNota = { ok: true; rilascia: () => Promise<void> } | { ok: false };

const NIENTE_DA_RILASCIARE = async () => {};

/**
 * AL MASSIMO UNA NOTA PER TIPO PER CONVERSAZIONE OGNI 2 ORE (PO, 31/10/2026).
 *
 * Il modello rimette il tag a ogni turno: «ok», «grazie», «a presto» del lead dopo una
 * disdetta producevano un'altra DISDETTA (8 in 7 minuti sulla conv 29516; 199 note in
 * eccesso su 489 in 7 giorni). La dedup per impronta non le prendeva perché il testo
 * cambia sempre (parole del lead, «Causa:» riscritta dal modello).
 *
 * Il tipo è `tipoNota` (etichetta in testa; per gli SPOSTAMENTO anche la data chiesta):
 * tipi diversi non si toccano mai (SPOSTAMENTO poi DISDETTA passa). Le note senza tipo
 * (`null`) passano senza scrivere niente.
 *
 * Concorrenza, come `notaRiscrittoSeDovuta` (`lib/bot-riscritto.ts`): si scrive PRIMA il
 * lucchetto, poi si guarda chi è il più vecchio della finestra per (conversazione, tipo).
 * Di due messaggi in volo insieme spedisce solo quello col lucchetto più vecchio.
 * Se il lucchetto non si riesce a scrivere si spedisce comunque: meglio una nota doppia
 * che una persa.
 */
export async function prenotaNotaPerTipo(
  supabase: Supa,
  input: { conversationId: number; crmLeadId: string; note: string; paroleDelLead?: string | null },
): Promise<PrenotazioneNota> {
  const { conversationId, crmLeadId, note } = input;
  const tipo = tipoNota(note);
  if (!tipo) return { ok: true, rilascia: NIENTE_DA_RILASCIARE };

  let mioId: number;
  try {
    const { data: mio, error } = await supabase
      .from('event_log')
      .insert({
        type: EVENTO_NOTA_TIPO,
        payload: { conversationId, crmLeadId, tipo } as never,
        message: `[bot-fissatore] conv ${conversationId}: nota ${tipo} verso il CRM`,
        level: 'info',
      })
      .select('id')
      .single();
    if (error || !mio) return { ok: true, rilascia: NIENTE_DA_RILASCIARE };
    mioId = (mio as { id: number }).id;
  } catch {
    return { ok: true, rilascia: NIENTE_DA_RILASCIARE };
  }

  const rilascia = async () => {
    try { await supabase.from('event_log').delete().eq('id', mioId); } catch { /* resta il lucchetto: al peggio una nota in meno per 2 ore */ }
  };

  let primoId: number | undefined;
  try {
    const da = new Date(Date.now() - FINESTRA_NOTA_PER_TIPO_MS).toISOString();
    const { data } = await supabase
      .from('event_log')
      .select('id')
      .eq('type', EVENTO_NOTA_TIPO)
      .eq('payload->>conversationId', String(conversationId))
      .eq('payload->>tipo', tipo)
      .gte('created_at', da)
      .order('id', { ascending: true })
      .limit(1);
    primoId = ((data ?? [])[0] as { id: number } | undefined)?.id;
  } catch {
    return { ok: true, rilascia };
  }
  if (primoId === undefined || primoId === mioId) return { ok: true, rilascia };

  await rilascia();
  const parole = input.paroleDelLead ?? paroleLeadDallaNota(note);
  await supabase.from('event_log').insert({
    type: 'nota_doppia_non_inviata',
    payload: {
      conversationId,
      crmLeadId,
      tipo,
      paroleDelLead: parole ? parole.slice(0, 300) : null,
      nota: note.slice(0, 500),
    } as never,
    message: `[bot-fissatore] conv ${conversationId}: nota ${tipo} già partita nelle ultime 2 ore, questa non va al CRM`,
    level: 'info',
  });
  return { ok: false };
}

/**
 * La restituzione di un RICHIAMO (ramo `restituisci` delle tre fasce) è già partita
 * per questa conversazione?
 *
 * Niente impronta sul contenuto apposta: la domanda che serve è "una nota di
 * restituzione è già partita qui?", non "è già partita QUESTA esatta nota?". Un
 * fingerprint sul testo (round 1) o su `quando`
 * (round 2) sono entrambi fragili, perché entrambi dipendono da un input che
 * `classificaRichiamo`/il modello rigenerano ad ogni turno — `quando` cambia da solo
 * fra un turno e l'altro della STESSA restituzione (un'ora inventata diversa per
 * "sabato" senza ora, una data che attraversa la mezzanotte per "fra 5 giorni"),
 * quindi una chiave su `quando` può mancare l'aggancio esattamente nel caso che deve
 * coprire. Stesso pattern di `formGiaTrattenuto` in
 * `app/api/cron/bot-followups/route.ts`: tipo + conversazione, e basta. Chiude anche
 * la finestra di deploy: le righe scritte con l'impronta delle versioni precedenti di
 * questa guardia hanno comunque lo stesso `type` e lo stesso `conversationId`, quindi
 * restano agganciate da questo filtro.
 *
 * Nessuna finestra temporale, e non è una svista: una restituzione NON è
 * una-per-conversazione per costruzione. Una conversazione restituita può essere
 * riaperta — `shouldReopen` (`lib/fenice-autoreply.ts`) riporta ad `active` qualunque
 * chat `closed` ancora di proprietà di mario e non in pausa, e il webhook di Twilio lo
 * fa davvero quando il lead riscrive. Dopo una restituzione `bot_outcome` vale
 * `INTERROTTO`, quindi `holdsAppointment` è falso e il blocco delle tre fasce rigira
 * per intero: se il lead chiede di nuovo di essere risentito fra qualche giorno si
 * ricade nel ramo `restituisci` e questa guardia scatta. È voluto: la nota di
 * restituzione resta soppressa dalla seconda volta in poi, perché la priorità è non
 * mandare una seconda campanella alla stessa persona (122 doppie campanelle già
 * pagate), e il testo integrale viaggia comunque nel campo `note` dell'`INTERROTTO`.
 * Quello che NON si perde è la traccia: il ramo `restituisci` scrive l'evento anche
 * quando salta la nota, con il tipo `richiamo_restituito_nota_saltata`.
 */
async function richiamoGiaRestituito(supabase: Supa, conversationId: number): Promise<boolean> {
  const { data } = await supabase
    .from('event_log')
    .select('id')
    .eq('type', 'richiamo_restituito')
    .eq('payload->>conversationId', String(conversationId))
    .limit(1);
  return (data ?? []).length > 0;
}

/** Finestra di dedup del CRM: due note con la stessa chiave, sullo stesso lead, entro
 *  questo tempo, sono per loro lo stesso fatto (vedi il commento sopra
 *  `neutralizzaMarcatoreMotivo`). */
const FINESTRA_DEDUP_CRM_MS = 15 * 60_000;

/** Le `bot_note_sent` già scritte per questo lead nella finestra di dedup del CRM,
 *  ridotte a {chiave, fingerprint}: è il materiale su cui `divergiChiaveDaNotePrecedenti`
 *  decide se la nota nuova va allungata. Righe più vecchie di una `inviaNotaAlCrm` che
 *  non passava ancora da questo campo (niente `noteKey`) vengono scartate, non rotte. */
async function noteCrmRecentiPerLead(supabase: Supa, crmLeadId: string): Promise<NotaCrmPrecedente[]> {
  const dal = new Date(Date.now() - FINESTRA_DEDUP_CRM_MS).toISOString();
  const { data } = await supabase
    .from('event_log')
    .select('payload')
    .eq('type', 'bot_note_sent')
    .eq('payload->>crmLeadId', crmLeadId)
    .gte('created_at', dal)
    .order('created_at', { ascending: false })
    .limit(10);
  return (data ?? [])
    .map((r) => (r as { payload?: { noteKey?: unknown; noteFingerprint?: unknown } } | null)?.payload)
    .filter((p): p is { noteKey: string; noteFingerprint: string } =>
      typeof p?.noteKey === 'string' && typeof p?.noteFingerprint === 'string')
    .map((p) => ({ chiave: p.noteKey, fingerprint: p.noteFingerprint }));
}

/** POST di una NOTA al CRM. Solo rete e log: nessuna decisione, nessuno stato locale —
 *  a parte la difesa "controllo esatto" sulla chiave di dedup (vedi
 *  `divergiChiaveDaNotePrecedenti`), che qui legge le note recenti e decide.
 *  Esportata: la usa anche il call site del tag [NOTA|...] in `fenice-autoreply.ts`
 *  per far arrivare alle Conferme un secondo recapito che il lead dà in chat — è
 *  proprio lì, nel testo libero del modello, che il rischio di collisione sta. */
export async function inviaNotaAlCrm(
  supabase: Supa,
  conversationId: number,
  crmLeadId: string,
  note: string,
  report: BotReport | undefined,
  secret: string,
): Promise<{ sent: boolean; status?: number; error?: string }> {
  const noteBase = neutralizzaMarcatoreMotivo(note);
  // L'impronta si calcola sul testo base, PRIMA di un eventuale allungamento anti-
  // collisione: rappresenta il fatto, non il suo travestimento del momento, e deve
  // restare stabile fra due invii della stessa nota anche se in mezzo cambia il set di
  // note recenti con cui entra in collisione.
  const fingerprint = noteFingerprint(noteBase);
  const prenotazione = await prenotaNotaPerTipo(supabase, { conversationId, crmLeadId, note: noteBase });
  if (!prenotazione.ok) return { sent: false, error: 'note_duplicate' };
  const { rilascia } = prenotazione;
  // L'allungamento anti-collisione serve solo fra note di TIPO diverso (o senza tipo:
  // note libere, «Riscaldamento – ...», secondo recapito), dove due fatti diversi
  // potrebbero avere la stessa prima frase. Fra note dello stesso tipo è il contrario
  // di quello che vogliamo: la regola sopra ne lascia passare una ogni 2 ore per
  // conversazione, e se ne arriva un'altra sullo stesso lead (es. da un'altra chat)
  // il CRM DEVE poterla raggruppare con la prima invece di suonare due volte.
  const mioTipo = tipoNota(noteBase);
  const notePrecedenti = (await noteCrmRecentiPerLead(supabase, crmLeadId))
    .filter((p) => mioTipo === null || tipoNota(p.chiave) !== mioTipo);
  const divergenza = divergiChiaveDaNotePrecedenti(noteBase, fingerprint, notePrecedenti);
  const noteSicura = divergenza.note;
  if (divergenza.irriducibile) {
    // Non c'era più nessun punto da spostare: si spedisce comunque (mai inventare un
    // taglio) ma si lascia una traccia esplicita, perché una campanella persa così
    // resti tracciata invece che silenziosa come lo era prima di questa difesa.
    await supabase.from('event_log').insert({
      type: 'bot_nota_chiave_irriducibile',
      payload: {
        conversationId,
        crmLeadId,
        chiave: divergenza.chiave,
        fingerprint,
        chiaveCollisione: divergenza.collisione.chiave,
        fingerprintCollisione: divergenza.collisione.fingerprint,
      } as never,
      message: `[bot-fissatore] chiave di dedup non divergibile per lead ${crmLeadId}: rischio che le Conferme perdano questa notifica`,
      level: 'warn',
    });
  }
  const body: BotOutcomeBody = { leadId: crmLeadId, outcome: 'NOTA', note: noteSicura, ...(report ? { report } : {}) };
  const valid = validateOutcomeBody(body);
  if (!valid.ok) {
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, reason: valid.reason } as never,
      message: `[bot-fissatore] nota non valida per lead ${crmLeadId}: ${valid.reason}`,
      level: 'error',
    });
    await rilascia();
    return { sent: false, error: valid.reason };
  }
  const rawBody = JSON.stringify(body);
  const url = process.env.CRM_OUTCOME_URL ?? DEFAULT_CRM_URL;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-signature': signPayload(rawBody, secret) },
      body: rawBody,
    });
    if (res.ok) {
      // Traccia del successo: prima di questa difesa `inviaNotaAlCrm` non scriveva
      // niente su event_log se non in caso di errore, e senza questa riga il controllo
      // esatto non avrebbe materiale su cui confrontare la nota successiva. Stessa
      // forma della `bot_note_sent` scritta più sotto da `sendCrmNoteOnly`, così le due
      // restano interrogabili insieme.
      await supabase.from('event_log').insert({
        type: 'bot_note_sent',
        payload: { conversationId, crmLeadId, note: noteSicura, noteKey: divergenza.chiave, noteFingerprint: fingerprint } as never,
        message: `[bot-fissatore] nota inviata al CRM per lead ${crmLeadId}`,
        level: 'info',
      });
      return { sent: true, status: res.status };
    }
    const text = await res.text().catch(() => '');
    await rilascia();
    return { sent: false, status: res.status, error: text || `http_${res.status}` };
  } catch (e) {
    await rilascia();
    return { sent: false, error: e instanceof Error ? e.message : 'errore' };
  }
}

/** Segna che il lead ha chiesto di annullare o spostare. Non tocca bot_outcome: è un
 *  marcatore, non un declassamento. Spegne promemoria pre-call e solleciti GDO.
 *
 *  `crmLeadId` può essere nullo: i lead adottati dal webhook non ne hanno uno, ma il
 *  marcatore serve a loro esattamente come agli altri — `app/api/cron/precall-reminders`
 *  seleziona su `bot_outcome` e `cancel_requested_at`, non sul `crm_lead_id`. */
async function marcaDisdetta(supabase: Supa, conversationId: number, crmLeadId: string | null, outcome: BotOutcome): Promise<void> {
  const at = new Date().toISOString();
  await supabase.from('conversations').update({ cancel_requested_at: at }).eq('id', conversationId);
  await supabase.from('event_log').insert({
    type: 'cancel_requested',
    payload: { conversationId, crmLeadId, outcome, at } as never,
    message: `[bot-fissatore] il lead ${crmLeadId ?? `della conv ${conversationId}`} ha chiesto di annullare/spostare: automatismi spenti su questa chat`,
    level: 'info',
  });
}

/** Tempo massimo del giudice nel percorso del drain: oltre, si fa come prima. */
const GIUDICE_TIMEOUT_DRAIN_MS = 30_000;

/**
 * Giudice delle disdette sui lead dei GDO (contratto v1.10, `DISDETTA_VERIFICATA`).
 *
 * Chiama il giudice (`lib/giudice-disdetta.ts`) sulla chat fino ad adesso; se il verdetto
 * è `disdetta_vera` chiede al CRM di scartare il lead dalle Conferme. Ritorna
 * `scartato: true` solo quando il lead risulta scartato per questa disdetta (appena
 * scartato, o già scartato da un invio precedente): allora la nota DISDETTA non parte.
 * Non lancia mai: ogni errore vale "non scartato" e il chiamante manda la nota di sempre.
 *
 * Ogni volta che il giudice viene chiamato scrive un evento `giudice_disdetta`
 * (verdetto, categoria, citazione, durata, token, risposta del CRM) per l'audit. Con
 * l'interruttore spento (`GIUDICE_DISDETTE_ENABLED='0'`) il giudice non viene chiamato.
 */
async function provaScartoDisdetta(
  supabase: Supa,
  conversationId: number,
  crmLeadId: string,
  secret: string,
): Promise<{ scartato: boolean; status?: number }> {
  if (!giudiceDisdetteAcceso()) return { scartato: false };
  const t0 = Date.now();
  let giudizio: GiudizioDisdetta | null = null;
  let errore: string | null = null;
  let crm: { status?: number; corpo?: Record<string, unknown>; errore?: string } | null = null;
  let scartato = false;
  try {
    const { messaggi, fatti } = await contestoGiudiceDaDb(supabase, conversationId);
    giudizio = await giudicaDisdetta(messaggi, fatti, { timeoutMs: GIUDICE_TIMEOUT_DRAIN_MS });
    if (giudizio.verdetto === 'disdetta_vera') {
      ({ crm, scartato } = await chiediScartoAlCrm(crmLeadId, giudizio, secret));
      if (scartato) await marcaDisdetta(supabase, conversationId, crmLeadId, 'DA_SCARTARE');
    }
  } catch (e) {
    errore = e instanceof Error ? e.message : String(e);
  }
  try {
    await supabase.from('event_log').insert({
      type: 'giudice_disdetta',
      payload: {
        // Solo audit (03/12/2026): distingue questi giudizi da quelli del perimetro nuovo.
        perimetro: 'vecchio',
        conversationId,
        crmLeadId,
        verdetto: giudizio?.verdetto ?? null,
        verdettoModello: giudizio?.verdettoModello ?? null,
        categoria: giudizio?.categoria ?? null,
        citazione: giudizio?.citazione ?? null,
        motivo: giudizio?.motivo ?? null,
        guardia: giudizio?.guardia ?? [],
        modello: giudizio?.modello ?? null,
        token: giudizio?.token ?? null,
        msGiudice: giudizio?.ms ?? null,
        msTotale: Date.now() - t0,
        errore,
        crm,
        scartato,
      } as never,
      message: errore
        ? `[giudice] conv ${conversationId}: errore (${errore}) — nota DISDETTA come prima`
        : `[giudice] conv ${conversationId}: ${giudizio?.verdetto}${scartato ? ' → scartato dalle Conferme' : giudizio?.verdetto === 'disdetta_vera' ? ' ma il CRM non ha scartato → nota DISDETTA' : ' → nota DISDETTA come prima'}`,
      level: errore || (giudizio?.verdetto === 'disdetta_vera' && !scartato) ? 'warn' : 'info',
    });
  } catch {
    // solo audit: un insert fallito non cambia la decisione
  }
  return { scartato, ...(crm?.status ? { status: crm.status } : {}) };
}

type RispostaScartoCrm = { status?: number; corpo?: Record<string, unknown>; errore?: string };

/** POST `DISDETTA_VERIFICATA` al CRM. Non lancia: un errore di rete torna in `crm.errore`. */
async function chiediScartoAlCrm(
  crmLeadId: string,
  giudizio: GiudizioDisdetta,
  secret: string,
): Promise<{ crm: RispostaScartoCrm; scartato: boolean }> {
  const rawBody = JSON.stringify({
    leadId: crmLeadId,
    outcome: 'DISDETTA_VERIFICATA',
    note: giudizio.citazione,
    disdetta: { categoria: giudizio.categoria, citazione: giudizio.citazione, motivo: giudizio.motivo },
  });
  const url = process.env.CRM_OUTCOME_URL ?? DEFAULT_CRM_URL;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-signature': signPayload(rawBody, secret) },
      body: rawBody,
      signal: AbortSignal.timeout(15_000),
    });
    const corpo = res.ok ? await leggiCorpoJson(res) : undefined;
    const crm: RispostaScartoCrm = { status: res.status, ...(corpo ? { corpo } : { errore: res.ok ? undefined : (await res.text().catch(() => '')).slice(0, 300) }) };
    return { crm, scartato: res.ok && (corpo?.discarded === true || corpo?.skipped === 'gia_scartato_disdetta') };
  } catch (e) {
    return { crm: { errore: e instanceof Error ? e.message : 'errore' }, scartato: false };
  }
}

/** Oltre questo tempo dalla call il perimetro nuovo non chiama il giudice (stessa soglia
 *  dello scarto del CRM, `CALL_PASSATA_MAX_MS`): una disdetta su una call passata da un
 *  pezzo non dice niente alle Conferme e costerebbe una chiamata a Opus. */
const PERIMETRO_NUOVO_CALL_PASSATA_MAX_MS = 24 * 60 * 60 * 1000;

export type EsitoPerimetroNuovo =
  /** Il CRM ha scartato (modo `scarto`): la nota DISDETTA non parte. */
  | { esito: 'scartato'; status?: number }
  /** Verdetto `disdetta_vera` senza scarto: la nota parte con l'etichetta. */
  | { esito: 'etichetta'; nota: string }
  /** Niente da cambiare: la nota DISDETTA parte come prima. */
  | { esito: 'come_prima' };

/**
 * Il giudice delle disdette sul PERIMETRO NUOVO (titolare 03/12/2026): le call fissate dal
 * bot, dove la disdetta arriva come nota «DISDETTA — …» del ramo locked di `sendOutcome`.
 * Vedi `KEY_GIUDICE_PERIMETRO_NUOVO` in `lib/giudice-disdetta.ts` per i tre modi.
 *
 * Ogni giudizio lascia un evento `giudice_disdetta` con `perimetro: 'nuovo'`, il modo, il
 * verdetto, la categoria, la citazione, il lead e la call: è la riga da confrontare fra una
 * settimana con l'esito vero delle Conferme. Non lancia mai: ogni errore vale `come_prima`.
 */
async function giudicaDisdettaPerimetroNuovo(
  supabase: Supa,
  input: { conversationId: number; crmLeadId: string; secret: string; appuntamentoAt: string | null; notaBase: string },
): Promise<EsitoPerimetroNuovo> {
  if (!giudiceDisdetteAcceso()) return { esito: 'come_prima' };
  const { conversationId, crmLeadId, secret, appuntamentoAt, notaBase } = input;
  if (appuntamentoAt && Date.parse(appuntamentoAt) < Date.now() - PERIMETRO_NUOVO_CALL_PASSATA_MAX_MS) return { esito: 'come_prima' };
  const modo = await modoPerimetroNuovo(supabase);
  if (modo === 'spento') return { esito: 'come_prima' };

  const t0 = Date.now();
  let giudizio: GiudizioDisdetta | null = null;
  let errore: string | null = null;
  let crm: RispostaScartoCrm | null = null;
  let scartato = false;
  let risultato: EsitoPerimetroNuovo = { esito: 'come_prima' };
  try {
    const { messaggi, fatti } = await contestoGiudiceDaDb(supabase, conversationId, new Date(), { appuntamentoAt });
    giudizio = await giudicaDisdetta(messaggi, fatti, { timeoutMs: GIUDICE_TIMEOUT_DRAIN_MS });
    if (giudizio.verdetto === 'disdetta_vera') {
      if (modo === 'scarto') ({ crm, scartato } = await chiediScartoAlCrm(crmLeadId, giudizio, secret));
      // Anche nel modo `scarto`, se il CRM non scarta (già confermato, call passata,
      // errore) la nota parte con l'etichetta: il verdetto resta un'informazione utile.
      risultato = scartato
        ? { esito: 'scartato', ...(crm?.status ? { status: crm.status } : {}) }
        : { esito: 'etichetta', nota: notaDisdettaConEtichetta(notaBase, giudizio) };
    }
  } catch (e) {
    errore = e instanceof Error ? e.message : String(e);
  }
  try {
    await supabase.from('event_log').insert({
      type: 'giudice_disdetta',
      payload: {
        perimetro: 'nuovo',
        modo,
        conversationId,
        crmLeadId,
        appuntamentoAt,
        verdetto: giudizio?.verdetto ?? null,
        verdettoModello: giudizio?.verdettoModello ?? null,
        categoria: giudizio?.categoria ?? null,
        citazione: giudizio?.citazione ?? null,
        motivo: giudizio?.motivo ?? null,
        guardia: giudizio?.guardia ?? [],
        modello: giudizio?.modello ?? null,
        token: giudizio?.token ?? null,
        msGiudice: giudizio?.ms ?? null,
        msTotale: Date.now() - t0,
        errore,
        crm,
        scartato,
        etichetta: risultato.esito === 'etichetta',
      } as never,
      message: errore
        ? `[giudice] conv ${conversationId} (perimetro nuovo): errore (${errore}) — nota DISDETTA come prima`
        : `[giudice] conv ${conversationId} (perimetro nuovo, ${modo}): ${giudizio?.verdetto}${risultato.esito === 'scartato' ? ' → scartato dalle Conferme' : risultato.esito === 'etichetta' ? ' → nota DISDETTA con etichetta «da verificare»' : ' → nota DISDETTA come prima'}`,
      level: errore ? 'warn' : 'info',
    });
  } catch {
    // solo audit
  }
  return risultato;
}

/** `sendOutcome` non ha mandato la nota SPOSTAMENTO perché il giudice degli spostamenti
 *  ha detto che non lo era: terminale come `note_duplicate`, non un fallimento. */
export const SPOSTAMENTO_NON_INVIATO = 'spostamento_non_inviato';

const NOTA_SPOSTAMENTO_PREFISSO = 'SPOSTAMENTO CHIESTO';

/** La nota che sta per partire è una «SPOSTAMENTO CHIESTO» e il giudice è acceso? */
function spostamentoDaGiudicare(note: string): boolean {
  return giudiceSpostamentiAcceso() && note.startsWith(NOTA_SPOSTAMENTO_PREFISSO);
}

type DecisioneSpostamento =
  | { verdetto: 'spostamento_vero' | 'dubbio' }
  | { verdetto: 'non_spostamento' }
  | { verdetto: 'disdetta'; motivo: string };

/**
 * Il giudice degli spostamenti (PO 06/11/2026, `lib/giudice-spostamento.ts`), chiamato
 * DOPO le dedup (impronta e una nota per tipo ogni 2 ore): i re-invii dello stesso fatto
 * non arrivano qui. Non lancia mai: errore o timeout valgono `dubbio`, cioè la nota parte.
 *
 * Prima del modello la guardia deterministica: sul lead di un GDO una call in agenda
 * passata da più di `AGENDA_VECCHIA_GIORNI` giorni non riceve note di spostamento.
 *
 * Ogni chiamata lascia un evento `giudice_spostamento` (verdetto, citazione, guardie,
 * tempi, token, decisione) per l'audit.
 */
async function giudicaNotaSpostamento(
  supabase: Supa,
  i: { conversationId: number; crmLeadId: string; canale: 'gdo' | 'bot'; agendaAt: string | null; dataChiesta: string | null; nota: string },
): Promise<DecisioneSpostamento> {
  const t0 = Date.now();
  let giudizio: GiudizioSpostamento | null = null;
  let errore: string | null = null;
  let guardia: string[] = [];
  let verdetto: VerdettoSpostamento;
  if (i.canale === 'gdo' && agendaVecchia(i.agendaAt, Date.now())) {
    verdetto = 'non_spostamento';
    guardia = ['agenda_vecchia'];
  } else {
    try {
      const { messaggi, fatti } = await contestoSpostamentoDaDb(supabase, i.conversationId, {
        canale: i.canale,
        agendaAt: i.agendaAt,
        dataChiesta: i.dataChiesta,
      });
      giudizio = await giudicaSpostamento(messaggi, fatti, { timeoutMs: GIUDICE_TIMEOUT_DRAIN_MS });
      verdetto = giudizio.verdetto;
      guardia = giudizio.guardia;
    } catch (e) {
      errore = e instanceof Error ? e.message : String(e);
      verdetto = 'dubbio';
    }
  }
  const decisione = verdetto === 'non_spostamento' ? 'nessuna_nota' : verdetto === 'disdetta' ? 'nota_disdetta' : 'nota_spostamento';
  try {
    await supabase.from('event_log').insert({
      type: 'giudice_spostamento',
      payload: {
        conversationId: i.conversationId,
        crmLeadId: i.crmLeadId,
        canale: i.canale,
        verdetto,
        verdettoModello: giudizio?.verdettoModello ?? null,
        citazione: giudizio?.citazione ?? null,
        motivo: giudizio?.motivo ?? null,
        guardia,
        modello: giudizio?.modello ?? null,
        token: giudizio?.token ?? null,
        msGiudice: giudizio?.ms ?? null,
        msTotale: Date.now() - t0,
        errore,
        decisione,
        nota: i.nota.slice(0, 500),
      } as never,
      message: errore
        ? `[giudice-spostamento] conv ${i.conversationId}: errore (${errore}) — nota SPOSTAMENTO come prima`
        : `[giudice-spostamento] conv ${i.conversationId}: ${verdetto}${guardia.length ? ` (${guardia.join(', ')})` : ''} → ${decisione}`,
      level: errore ? 'warn' : 'info',
    });
  } catch {
    // solo audit: un insert fallito non cambia la decisione
  }
  if (verdetto === 'disdetta') {
    return { verdetto, motivo: (giudizio?.motivo ?? '').trim() || 'disdetta (giudice degli spostamenti)' };
  }
  return { verdetto };
}

/**
 * Il tag APPUNTAMENTO ri-emesso con la stessa data della call già in agenda
 * (`isRiconfermaStessaData`): al CRM non parte niente, resta solo questa riga per
 * misurare quante volte succede e su quali parole del lead. PO, 31/10/2026: le note
 * «RICONFERMA» erano false ~9 volte su 10 («ok», «grazie», «video guardato»).
 */
async function registraRiconfermaNonInviata(
  supabase: Supa,
  conversationId: number,
  crmLeadId: string,
  args: SendOutcomeArgs,
  appuntamentoInAgenda: string | null,
  noteOnly: boolean,
): Promise<void> {
  await supabase.from('event_log').insert({
    type: 'riconferma_non_inviata',
    payload: {
      conversationId,
      crmLeadId,
      date: args.date ?? null,
      appuntamentoInAgenda,
      leadWords: args.leadWords ?? null,
      noteOnly,
    } as never,
    message: `[bot-fissatore] conv ${conversationId}: APPUNTAMENTO con la stessa data già in agenda (lead ${crmLeadId}), nessuna nota RICONFERMA al CRM`,
    level: 'info',
  });
}

/**
 * Canale solo-NOTA: per i lead che restano di proprietà di un GDO (vedi
 * `enrollGdoLeadAsPostino`). Manda al CRM una NOTA e basta — mai un esito, mai una
 * data — e non tocca né lo stato del lead né la conversazione: il bot qui fa il
 * postino, l'appuntamento l'ha preso il commerciale al telefono.
 */
async function sendCrmNoteOnly(
  supabase: Supa,
  conversationId: number,
  crmLeadId: string,
  args: SendOutcomeArgs,
  existingDate: string | null,
  secret: string,
  /** Testo gia' pronto al posto di `buildLockedNote` (fallback dell'APPUNTAMENTO rifiutato). */
  testo?: string,
): Promise<{ sent: boolean; status?: number; error?: string; disdetta?: string }> {
  const note = testo ?? buildLockedNote(args, existingDate);
  // Una nota SPOSTAMENTO da far passare al giudice marca la chat solo dopo il verdetto:
  // il marcatore spegne i promemoria pre-call, e su un «grazie» non deve succedere.
  const daGiudicare = !testo && spostamentoDaGiudicare(note);
  if (isRichiestaDisdetta(args.outcome) && !daGiudicare) await marcaDisdetta(supabase, conversationId, crmLeadId, args.outcome);
  const fp = noteFingerprint(note);
  if (await notaGiaInviata(supabase, 'bot_note_sent', conversationId, fp)) {
    await supabase.from('event_log').insert({
      type: 'bot_outcome_note_duplicate',
      payload: { conversationId, crmLeadId, attemptedOutcome: args.outcome, noteFingerprint: fp, note, noteOnly: true } as never,
      message: `[gdo] nota identica già inviata per lead ${crmLeadId} (esito ${args.outcome}): non rimandata al CRM`,
      level: 'info',
    });
    return { sent: false, error: 'note_duplicate' };
  }
  // Una nota per tipo ogni 2 ore (vedi `prenotaNotaPerTipo`). La call fissata dal bot e
  // rifiutata con 403 (`testo`) ha l'etichetta esclusa, quindi passa sempre.
  const prenotazione = await prenotaNotaPerTipo(supabase, { conversationId, crmLeadId, note, paroleDelLead: args.leadWords ?? null });
  if (!prenotazione.ok) return { sent: false, error: 'note_duplicate' };
  const { rilascia } = prenotazione;

  if (daGiudicare) {
    const d = await giudicaNotaSpostamento(supabase, {
      conversationId,
      crmLeadId,
      canale: 'gdo',
      agendaAt: existingDate,
      dataChiesta: args.date && !sameInstant(args.date, existingDate) ? args.date : null,
      nota: note,
    });
    if (d.verdetto === 'non_spostamento') {
      await rilascia();
      return { sent: false, error: SPOSTAMENTO_NON_INVIATO };
    }
    if (d.verdetto === 'disdetta') {
      // Il chiamante la rimanda come DISDETTA (giudice delle disdette compreso).
      await rilascia();
      return { sent: false, error: SPOSTAMENTO_NON_INVIATO, disdetta: d.motivo };
    }
    if (isRichiestaDisdetta(args.outcome)) await marcaDisdetta(supabase, conversationId, crmLeadId, args.outcome);
  }

  const body: BotOutcomeBody = {
    leadId: crmLeadId,
    outcome: 'NOTA',
    note,
    ...(args.report ? { report: args.report } : {}),
  };
  const valid = validateOutcomeBody(body);
  if (!valid.ok) {
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, reason: valid.reason, noteOnly: true } as never,
      message: `[gdo] nota non valida per lead ${crmLeadId}: ${valid.reason}`,
      level: 'error',
    });
    await rilascia();
    return { sent: false, error: valid.reason };
  }

  const rawBody = JSON.stringify(body);
  const url = process.env.CRM_OUTCOME_URL ?? DEFAULT_CRM_URL;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-signature': signPayload(rawBody, secret) },
      body: rawBody,
    });
    if (res.ok) {
      await supabase.from('event_log').insert({
        type: 'bot_note_sent',
        payload: { conversationId, crmLeadId, attemptedOutcome: args.outcome, note, noteFingerprint: fp } as never,
        message: `[gdo] nota inviata al CRM per lead ${crmLeadId} (esito ${args.outcome} non applicato: lead del GDO)`,
        level: 'info',
      });
      return { sent: true, status: res.status };
    }
    const text = await res.text().catch(() => '');
    await rilascia();
    // Anche il 403 qui è solo informativo: non c'è nessuno stato locale da
    // congelare, la conversazione va avanti comunque.
    await supabase.from('event_log').insert({
      type: res.status === 403 ? 'bot_outcome_rejected' : 'bot_outcome_error',
      payload: { conversationId, crmLeadId, outcome: args.outcome, status: res.status, body: text, noteOnly: true } as never,
      message: `[gdo] il CRM ha risposto ${res.status} alla nota per lead ${crmLeadId}`,
      level: res.status === 403 ? 'warn' : 'error',
    });
    return { sent: false, status: res.status, error: text || `http_${res.status}` };
  } catch (e) {
    await rilascia();
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, error: e instanceof Error ? e.message : 'errore', noteOnly: true } as never,
      message: `[gdo] invio nota al CRM fallito (rete) per lead ${crmLeadId}`,
      level: 'error',
    });
    return { sent: false, error: e instanceof Error ? e.message : 'errore' };
  }
}

/**
 * `CONTATTO_UMANO`: il lead ha chiesto di parlare con una persona. Non è un esito, è
 * una segnalazione — non cambia stato, non riassegna, non tocca l'appuntamento. Prima
 * del 06/08 il tag [PASSAGGIO_UMANO] impostava solo `ai_status='handed_off'` in locale
 * e la richiesta non usciva mai dal nostro database.
 *
 * Il CRM sopprime la notifica se ce n'è già stata una nelle 24h sullo stesso lead
 * (`notifySuppressed: true`): non è un errore e non si ritenta.
 */
async function inviaContattoUmano(
  supabase: Supa,
  conversationId: number,
  crmLeadId: string,
  args: SendOutcomeArgs,
  secret: string,
  waNumber?: string | null,
  scheduledAt?: string | null,
): Promise<{ sent: boolean; status?: number; error?: string; notifySuppressed?: true }> {
  const note = args.notaContattoUmano
    ?? buildContattoUmanoNote({ leadWords: args.note, motivo: args.discardReason });
  // Contratto v1.5: oltre alle parole del lead viaggiano la categoria e i pochi fatti
  // che sappiamo. Una notifica senza questi arriva comunque, ma chi richiama parte
  // alla cieca — ed e' il motivo per cui 52 richieste su 53 non erano state lavorate.
  // La categoria esce dalle stesse regole dell'elenco in `/api/bot/contatti-umani`,
  // applicate alle parole con cui il lead ha chiesto la persona.
  const motivo = args.motivoContattoUmano ?? categoriaPerCrm(
    motivoRichiesta([{ body: args.note ?? '', created_at: new Date().toISOString() }]).categoria,
  );
  const disponibilita = disponibilitaDalTesto(args.note);
  // Un lead con l'appuntamento già fissato è di competenza delle Conferme, non di chi
  // fissa: senza questo campo il CRM non ha modo di saperlo e instrada la segnalazione
  // al GDO come tutte le altre (13 su 66 finivano così). Solo se c'è: niente null.
  const info = {
    ...(disponibilita ? { disponibilita } : {}),
    ...(waNumber ? { telefonoPreferito: waNumber } : {}),
    ...(scheduledAt ? { appuntamento: scheduledAt } : {}),
  };
  const body: BotOutcomeBody = {
    leadId: crmLeadId,
    outcome: 'CONTATTO_UMANO',
    note,
    motivo,
    ...(Object.keys(info).length > 0 ? { info } : {}),
  };
  const valid = validateOutcomeBody(body);
  if (!valid.ok) {
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, reason: valid.reason, outcome: 'CONTATTO_UMANO' } as never,
      message: `[bot-fissatore] contatto umano non valido per lead ${crmLeadId}: ${valid.reason}`,
      level: 'error',
    });
    return { sent: false, error: valid.reason };
  }

  const rawBody = JSON.stringify(body);
  const url = process.env.CRM_OUTCOME_URL ?? DEFAULT_CRM_URL;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-signature': signPayload(rawBody, secret) },
      body: rawBody,
    });
    const testo = await res.text().catch(() => '');
    if (res.ok) {
      let soppressa = false;
      // Un corpo che non è JSON vale come notifica passata: il 2xx l'ha già detto.
      try { soppressa = (JSON.parse(testo) as { notifySuppressed?: boolean })?.notifySuppressed === true; } catch { /* niente */ }
      await supabase.from('event_log').insert({
        type: soppressa ? 'bot_contatto_umano_soppresso' : 'bot_contatto_umano_inviato',
        payload: { conversationId, crmLeadId, note, motivo, info } as never,
        message: soppressa
          ? `[bot-fissatore] contatto umano già segnalato nelle ultime 24h per lead ${crmLeadId}: notifica soppressa dal CRM`
          : `[bot-fissatore] contatto umano segnalato al CRM per lead ${crmLeadId}`,
        level: 'info',
      });
      return soppressa
        ? { sent: true, status: res.status, notifySuppressed: true }
        : { sent: true, status: res.status };
    }
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, outcome: 'CONTATTO_UMANO', status: res.status, body: testo } as never,
      message: `[bot-fissatore] il CRM ha risposto ${res.status} al contatto umano per lead ${crmLeadId}`,
      level: 'error',
    });
    return { sent: false, status: res.status, error: testo || `http_${res.status}` };
  } catch (e) {
    const errore = e instanceof Error ? e.message : 'errore';
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, outcome: 'CONTATTO_UMANO', error: errore } as never,
      message: `[bot-fissatore] segnalazione del contatto umano fallita (rete) per lead ${crmLeadId}`,
      level: 'error',
    });
    return { sent: false, error: errore };
  }
}

export type SendOutcomeArgs = {
  outcome: BotOutcome;
  date?: string;
  note?: string;
  discardReason?: string;
  report?: BotReport;
  /** L'ultimo messaggio del lead, testuale: finisce fra virgolette nella nota al CRM.
   *  `note` e `discardReason` sono la sintesi del modello, cioè una parafrasi — le
   *  Conferme hanno chiesto anche le parole vere. */
  leadWords?: string;
  /** Solo per RICHIAMO su una call già fissata: il lead non può nei giorni in cui il bot
   *  può spostare e riscrive lui (PO 12/11/2026). Vedi `buildLockedNote`. */
  riscriveLui?: boolean;
  /** Solo per `NON_RISPOSTO` (contratto v1.11): il lead ha letto almeno un nostro
   *  messaggio. Va nel corpo al CRM, che con `true` lo dà ai GDO invece di parcheggiarlo. */
  letto?: boolean;
  /** Solo per `CONTATTO_UMANO`: la categoria da mandare al CRM al posto di quella
   *  dedotta dalle parole del lead. Serve ai casi che non nascono da una richiesta —
   *  la risposta dopo il terzo tentativo di chiamata, che le regole leggerebbero come
   *  un "altro" qualunque mentre per le Conferme è un lead da riaprire. */
  motivoContattoUmano?: string;
  /** Solo per `CONTATTO_UMANO`: la nota già scritta, al posto di quella standard che
   *  dice "il bot si è fatto da parte" — cosa che in quei casi non è vera. */
  notaContattoUmano?: string;
  /** I due giorni prenotabili ('YYYY-MM-DD') che il modello aveva davanti quando ha
   *  fissato: li porta il drain, presi dal prompt di quel turno. Servono alla guardia
   *  `fuori_finestra`, che senza li ricalcolerebbe — e a mezzanotte (ora di Roma) l'ancora
   *  ruota, così la call appena promessa al lead risulterebbe fuori finestra. Chi non li ha (la
   *  route di recupero manuale, i cron) li lascia vuoti: la guardia ricalcola. */
  bookingDays?: readonly string[];
  /** Interno, usato solo dalla ricorsione del ramo `restituisci` delle tre fasce
   *  RICHIAMO: `report` deve comunque persistere su `bot_report` (colonna locale, che
   *  `inviaNotaAlCrm` non scrive mai — per questo NON basta ometterlo da `args.report`),
   *  ma non deve ripetersi nel corpo della POST se la nota di restituzione l'ha già
   *  portato al CRM. Le due cose — persistenza locale e corpo della richiesta — sono
   *  disaccoppiate apposta: prima erano un solo argomento (`report: undefined`), e
   *  quando la nota falliva sparivano entrambe. */
  omitReportFromCrmBody?: boolean;
};

/**
 * Invia l'esito al CRM per una conversazione CRM-linked. No-op per lead non-CRM.
 * Su 2xx persiste bot_outcome/at/scheduled/report e chiude la conversazione.
 */
/**
 * Una NOTA diretta al CRM, senza passare da `resolveOutcomeAction` e senza toccare
 * nessuno stato locale. Serve per i fatti che non sono esiti — il bot che riprende una
 * chat già restituita: la logica del lead terminale li tradurrebbe in altro.
 */
export async function sendCrmNota(
  supabase: Supa,
  conversationId: number,
  note: string,
): Promise<{ sent: boolean; status?: number; error?: string }> {
  const secret = process.env.BOT_WEBHOOK_SECRET;
  if (!secret) return { sent: false, error: 'not_configured' };
  const { data: conv } = await supabase
    .from('conversations')
    .select('crm_lead_id')
    .eq('id', conversationId)
    .maybeSingle();
  const crmLeadId = (conv as { crm_lead_id: string | null } | null)?.crm_lead_id ?? null;
  if (!crmLeadId) return { sent: false, error: 'not_crm_lead' };
  return inviaNotaAlCrm(supabase, conversationId, crmLeadId, note, undefined, secret);
}

export type SendOutcomeOpts = {
  /** RICHIAMO non-terminale: POST al CRM per visibilità, ma la conversazione resta
   * aperta e bot_outcome non viene toccato (la sequenza continua). */
  interim?: boolean;
  /** Lead di proprietà di un GDO: al CRM va solo una NOTA, mai un esito. Non tocca
   * lo stato del lead, non tocca l'appuntamento, non chiude la conversazione. */
  noteOnly?: boolean;
  /** Lead ancora di un GDO al CRM su cui il funnel Professioni ha fissato una call (conv
   * 3292): il CRM accetta APPUNTAMENTO solo se il bot aveva il lead (BOT_PUSHED). Sul 403
   * l'appuntamento va al GDO come NOTA e la chat resta aperta, invece di chiudersi in
   * silenzio. Vale solo per APPUNTAMENTO. */
  notaSeRifiutato?: boolean;
  /** Solo dal drain, che ha GIÀ sostituito il «ci siamo» con `TESTO_DATA_DA_VERIFICARE`:
   * se la guardia scarta la data di un fissaggio nuovo, al CRM parte subito la
   * segnalazione `conferma_senza_appuntamento` (prima arrivava solo una nota, e la
   * segnalazione la mandava il cron 24 ore dopo). */
  segnalaSeDataScartata?: boolean;
};

/** Cosa si e' deciso di fare con un esito che al CRM non puo' partire. */
export type DecisioneLocale =
  /** Persistito e conversazione da chiudere. */
  | 'registrato'
  /** Solo la data e' cambiata: appuntamento spostato, esito intatto. */
  | 'spostato'
  /** Appuntamento gia' in piedi: nessun declassamento, resta tutto com'e'. */
  | 'appuntamento_intatto'
  /** Data non fissabile (domenica, giorno chiuso, fuori fascia): niente in agenda. */
  | 'data_non_fissabile'
  /** RICHIAMO senza una data ne' un periodo: non e' un esito, si continua a parlare. */
  | 'richiamo_senza_data';

/**
 * L'esito di un lead che il CRM non conosce ancora: stesse decisioni di `sendOutcome`,
 * senza la chiamata di rete.
 *
 * Su un lead adottato dal webhook `crm_lead_id` e' nullo, quindi non c'e' dove
 * consegnare — ma l'esito va comunque registrato da noi, altrimenti l'appuntamento
 * appena fissato non esiste da nessuna parte e `/api/bot/lead-entranti` lo consegna al
 * CRM con `esito` e `appuntamento` nulli.
 *
 * Sta QUI e non dentro il drain apposta: quello che conta di un esito non e' la
 * scrittura, sono le decisioni che la precedono — `resolveOutcomeAction`, la guardia
 * sulla data dell'appuntamento, il richiamo senza data. Duplicarle in un secondo posto
 * vorrebbe dire vederle divergere: la prima versione di questo ramo copiava la sola
 * persistenza e cosi' declassava un appuntamento gia' fissato (contro la regola dura del
 * progetto: una volta fissato resta Preso) e metteva in agenda le call di domenica che la
 * guardia del 24/08 esiste per fermare.
 *
 * `stato` arriva dal claim del drain: e' l'esito che la conversazione ha gia' in piedi.
 * Non chiude mai la conversazione da se': ritorna `chiudi` e decide il chiamante, che e'
 * l'unico a sapere se il lucchetto del turno e' ancora suo.
 */
export async function registraEsitoSenzaLeadId(
  supabase: Supa,
  conversationId: number,
  args: SendOutcomeArgs,
  stato: { botOutcome: BotOutcome | null; botScheduledAt: string | null },
): Promise<{ decisione: DecisioneLocale; chiudi: boolean }> {
  await aggiornaGiorniChiusi(supabase);
  const registra = async (decisione: DecisioneLocale, dettaglio: Record<string, unknown> = {}) => {
    await supabase.from('event_log').insert({
      type: 'bot_outcome_senza_leadid',
      payload: {
        conversationId,
        esito: args.outcome,
        appuntamento: args.date ?? null,
        decisione,
        ...dettaglio,
      } as never,
      message: `[bot-fissatore] conv ${conversationId}: esito ${args.outcome} senza leadId del CRM — ${decisione}`,
      level: 'warn',
    });
    return decisione;
  };

  // Stesso ordine di `sendOutcome`, perche' l'ordine E' la decisione.

  // 0. Chi ha l'appuntamento in piedi e chiede di annullare o spostare va marcato
  //    SUBITO, prima di ogni ritorno anticipato: `cancel_requested_at` e' quello che
  //    spegne i promemoria pre-call, e `app/api/cron/precall-reminders/route.ts`
  //    seleziona su `bot_outcome` e `cancel_requested_at` — del `crm_lead_id` non sa
  //    niente. Sugli adottati questo caso e' diventato raggiungibile solo adesso, da
  //    quando `bot_outcome` viene persistito anche senza leadId: senza il marcatore, a
  //    chi ha appena scritto "annullate" arriverebbe "ti ricordo la call di domani"
  //    (10 casi su 23 misurati il 04/08/2026, prima che il marcatore esistesse).
  if (stato.botOutcome === 'APPUNTAMENTO' && isRichiestaDisdetta(args.outcome)) {
    await marcaDisdetta(supabase, conversationId, null, args.outcome);
  }

  // 1. Un RICHIAMO senza una data che regga non e' un richiamo. Col periodo detto a
  //    parole si registra comunque (senza data); senza, non e' un esito e il bot deve
  //    poter ancora chiedere al lead quando gli va bene.
  const dataCheck = args.outcome === 'RICHIAMO' ? checkDataRichiamo(args.date, Date.now()) : { ok: true as const };
  // `periodoDaCongedo` e non `estraiPeriodo` (vedi il suo commento): qui un periodo
  // riconosciuto porta dritto a chiudere la conversazione, e su un adottato non c'e'
  // nessun GDO che lo riceve indietro — chiuderla vuol dire che non lo tocca piu'
  // nessuno. Solo un "quando" della fascia `scarta` giustifica quella fine.
  const periodo = !dataCheck.ok ? periodoDaCongedo(args.note, Date.now()) : null;
  if (!dataCheck.ok && !periodo) {
    const decisione = await registra('richiamo_senza_data', {
      motivo: dataCheck.motivo,
      nota: buildRichiamoSenzaDataNote({ motivo: dataCheck.motivo, leadWords: args.note }),
    });
    return { decisione, chiudi: false };
  }

  const action = resolveOutcomeAction(stato.botOutcome, args, stato.botScheduledAt);

  // 2. La guardia sulla data: un appuntamento di domenica, in un giorno chiuso o fuori
  //    fascia non e' un appuntamento. Gli adottati sono proprio i lead che lo slot se lo
  //    propongono da soli. Non si scrive niente e la conversazione resta aperta.
  //    `args.bookingDays` sono i due giorni che il modello aveva davanti in QUESTO turno:
  //    senza, la guardia li ricalcola, e a mezzanotte (ora di Roma) l'ancora ruota — la
  //    call promessa al lead alle 23:50 e accettata alle 00:10 uscirebbe `fuori_finestra`. Stesso
  //    argomento che il drain passa gia' a `sendOutcome`.
  if (args.outcome === 'APPUNTAMENTO' && action.kind === 'normal') {
    const check = checkDataAppuntamento(
      args.date,
      Date.now(),
      bookingBlackout(process.env.BOOKING_BLACKOUT),
      args.bookingDays,
    );
    if (!check.ok) {
      const decisione = await registra('data_non_fissabile', {
        motivo: check.motivo,
        nota: buildAppuntamentoNonFissabileNote({
          motivo: check.motivo,
          dataScartata: args.date,
          leadWords: args.leadWords ?? args.note,
        }),
      });
      return { decisione, chiudi: false };
    }
  }

  // 3. Appuntamento gia' in piedi: l'esito non declassa mai. Niente `bot_outcome`,
  //    niente data, e la conversazione resta aperta — non c'e' nessun cron che
  //    rimanderebbe la nota, perche' quelli lavorano sui lead con un `crm_lead_id`.
  if (action.kind === 'locked') {
    const decisione = await registra('appuntamento_intatto', {
      esitoMantenuto: stato.botOutcome,
      appuntamentoInAgenda: stato.botScheduledAt,
      nota: action.note,
    });
    return { decisione, chiudi: false };
  }

  // 4. Il caso normale. `bot_scheduled_at` si scrive sempre, null compreso: lasciarlo
  //    fuori dalla patch terrebbe in piedi la data di un appuntamento precedente accanto
  //    a un esito che appuntamento non e'.
  await supabase.from('conversations')
    .update({
      bot_outcome: args.outcome,
      bot_outcome_at: new Date().toISOString(),
      bot_scheduled_at: periodo ? null : (args.date ?? null),
    })
    .eq('id', conversationId);
  const decisione = await registra('registrato', periodo ? { periodo } : {});
  return { decisione, chiudi: true };
}

/** Il JSON di una risposta 2xx del CRM, se c'e' e se e' un oggetto; altrimenti undefined.
 *  Non lancia mai: un corpo che non si legge non rende meno vero l'esito appena inviato. */
async function leggiCorpoJson(res: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const j: unknown = await res.json();
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export async function sendOutcome(
  supabase: Supa,
  conversationId: number,
  args: SendOutcomeArgs,
  opts: SendOutcomeOpts = {},
): Promise<{ sent: boolean; status?: number; error?: string; keepOpen?: true; notifySuppressed?: true; corpo?: Record<string, unknown> }> {
  const interim = opts.interim === true && args.outcome === 'RICHIAMO';
  const secret = process.env.BOT_WEBHOOK_SECRET;
  if (!secret) return { sent: false, error: 'not_configured' };
  // Festivi (giorni-chiusi.ts): anche chi arriva qui fuori dal drain (recupero manuale).
  await aggiornaGiorniChiusi(supabase);

  const { data: conv } = await supabase
    .from('conversations')
    .select('crm_lead_id, bot_outcome, bot_scheduled_at, gdo_appuntamento_at, wa_number')
    .eq('id', conversationId)
    .maybeSingle();
  const row = conv as {
    crm_lead_id: string | null;
    bot_outcome: string | null;
    bot_scheduled_at: string | null;
    wa_number?: string | null;
    gdo_appuntamento_at?: string | null;
  } | null;
  const crmLeadId = row?.crm_lead_id ?? null;
  if (!crmLeadId) return { sent: false, error: 'not_crm_lead' };

  if (opts.noteOnly === true) {
    // Sui lead dei GDO l'appuntamento l'ha preso il commerciale al telefono e
    // bot_scheduled_at è nullo: la disdetta arrivava al CRM senza dire QUALE
    // appuntamento. `gdo_appuntamento_at` è la data che ci manda il CRM
    // (POST /api/appointment-set) ed è l'unica che abbiamo per quei lead.
    // Col giudice degli spostamenti acceso, `bot_scheduled_at` vale solo se è la data di un
    // APPUNTAMENTO del bot: il ramo normale la scrive per qualsiasi esito con una data, e un
    // vecchio RICHIAMO del bot (31/08, 30/06) finiva nelle note come «in agenda resta» al
    // posto della call vera del GDO (misurato il 06/11/2026: conv 7626, 1278).
    const dataNota = giudiceSpostamentiAcceso()
      ? ((row?.bot_outcome ?? null) === 'APPUNTAMENTO' ? row?.bot_scheduled_at ?? null : null)
        ?? row?.gdo_appuntamento_at ?? null
      : row?.bot_scheduled_at ?? row?.gdo_appuntamento_at ?? null;
    // Il giudice delle disdette (PO 28/10/2026): solo qui, dove nasce la nota DISDETTA sui
    // lead dei GDO. Se la disdetta è vera il CRM scarta il lead dalle Conferme e la nota
    // non serve più; in ogni altro caso (dubbio, errore, timeout, CRM che non scarta) si
    // prosegue esattamente come prima.
    if (args.outcome === 'DA_SCARTARE') {
      const scarto = await provaScartoDisdetta(supabase, conversationId, crmLeadId, secret);
      if (scarto.scartato) return { sent: true, status: scarto.status };
    }
    if (isRiconfermaStessaData(args, dataNota)) {
      await registraRiconfermaNonInviata(supabase, conversationId, crmLeadId, args, dataNota, true);
      return { sent: false, error: RICONFERMA_NON_INVIATA };
    }
    const inviata = await sendCrmNoteOnly(supabase, conversationId, crmLeadId, args, dataNota, secret);
    if (inviata.disdetta === undefined) return inviata;
    // Il giudice degli spostamenti dice che è una disdetta: parte come DISDETTA, passando
    // dal giudice delle disdette come ogni altra disdetta sui lead dei GDO.
    const comeDisdetta: SendOutcomeArgs = { ...args, outcome: 'DA_SCARTARE', date: undefined, discardReason: inviata.disdetta };
    const scarto = await provaScartoDisdetta(supabase, conversationId, crmLeadId, secret);
    if (scarto.scartato) return { sent: true, status: scarto.status };
    return sendCrmNoteOnly(supabase, conversationId, crmLeadId, comeDisdetta, dataNota, secret);
  }

  // Passa PRIMA di resolveOutcomeAction apposta: su un lead già APPUNTAMENTO il ramo
  // locked lo tradurrebbe in una nota generica "appuntamento mantenuto", e la richiesta
  // di parlare con una persona si perderebbe un'altra volta.
  if (args.outcome === 'CONTATTO_UMANO') {
    // Quale appuntamento ha davvero questo lead, e solo se ce l'ha.
    //
    // `bot_scheduled_at` da sola non basta e non basta nemmeno da sola: la valorizza il
    // ramo normale per QUALSIASI esito con una data, RICHIAMO compreso, e un lead con
    // un richiamo arriverebbe al CRM marcato "gia' fissato" e finirebbe alle Conferme
    // per un appuntamento che non esiste. Vale quindi solo quando l'esito e'
    // APPUNTAMENTO, come fa il cron dei promemoria pre-call.
    // `gdo_appuntamento_at` invece e' gia' di per se' un appuntamento -- l'ha preso un
    // commerciale al telefono e ce lo manda il CRM -- ed e' l'unica data che i lead
    // postino hanno: senza, escono senza data e il CRM li instrada al GDO invece che
    // alle Conferme, cioe' esattamente il caso che questo campo esiste per chiudere.
    const appuntamento =
      ((row?.bot_outcome ?? null) === 'APPUNTAMENTO' ? row?.bot_scheduled_at ?? null : null)
      ?? row?.gdo_appuntamento_at ?? null;
    return inviaContattoUmano(supabase, conversationId, crmLeadId, args, secret, row?.wa_number ?? null, appuntamento);
  }

  // Un lead con l'appuntamento già fissato che chiede di annullare o spostare va
  // marcato SUBITO: sotto, il ramo "RICHIAMO senza data" ritorna presto (prima di
  // arrivare a resolveOutcomeAction) e perderebbe la marcatura se non lo facessimo
  // qui. L'interim è un aggiornamento automatico della sequenza, non una richiesta
  // del lead: non marca mai.
  // Un APPUNTAMENTO con una data DIVERSA da quella in agenda è la stessa richiesta
  // detta in un altro modo — "spostami al giovedì" — e da quando il bot non rifissa
  // più finisce anch'esso in una nota: senza la marcatura i promemoria continuerebbero
  // a spingere la vecchia data addosso a chi ha appena chiesto di cambiarla.
  const holdsAppointment = (row?.bot_outcome ?? null) === 'APPUNTAMENTO';
  // Un appuntamento nuovo dopo una call già passata non è uno spostamento: è un
  // fissaggio vero (vedi `isRifissaggioDopoCallPassata`) e i promemoria devono partire.
  const rifissaDopoCallPassata = !interim && isRifissaggioDopoCallPassata(
    (row?.bot_outcome ?? null) as BotOutcome | null,
    args,
    row?.bot_scheduled_at ?? null,
    Date.now(),
  );
  const chiedeSpostamento =
    isRichiestaDisdetta(args.outcome) ||
    (args.outcome === 'APPUNTAMENTO' && !rifissaDopoCallPassata && !!args.date && !sameInstant(args.date, row?.bot_scheduled_at ?? null));
  // Sulla call fissata dal bot una nota «SPOSTAMENTO CHIESTO» passa dal giudice degli
  // spostamenti, e la marcatura (che spegne i promemoria) aspetta il verdetto. Solo quando
  // la nota arriva di sicuro al ramo locked: un RICHIAMO senza data valida prende un'altra
  // strada (nota "richiamo senza data") e lì si marca subito come sempre.
  const spostamentoLockedDaGiudicare =
    holdsAppointment && !interim && !rifissaDopoCallPassata &&
    (args.outcome !== 'RICHIAMO' || checkDataRichiamo(args.date, Date.now()).ok) &&
    spostamentoDaGiudicare(buildLockedNote(args, row?.bot_scheduled_at ?? null));
  if (holdsAppointment && !interim && chiedeSpostamento && !spostamentoLockedDaGiudicare) {
    await marcaDisdetta(supabase, conversationId, crmLeadId, args.outcome);
  }

  // LE TRE FASCE DI UN "RISENTIAMOCI PIÙ AVANTI" (PO, 22/09/2026).
  //
  // Il bot non manda più `RICHIAMO` al CRM su una trattativa aperta: quell'esito
  // scriveva una `recallDate` sul lead del bot, che non telefona — quindi il richiamo
  // non lo faceva nessuno e il lead restava fermo (93 lead così al 22/09). E quando poi
  // il lead passava a un umano, il GDO se lo ritrovava in "Richiami" a un'ora scelta
  // dalla macchina, per una persona che non aveva mai sentito.
  //
  // `holdsAppointment` esclude il caso "vuole spostare l'appuntamento già fissato": lì
  // RICHIAMO ha un altro significato e la sua strada (→ NOTA via resolveOutcomeAction)
  // resta quella di prima. `interim` è il ping della sequenza, che non passa più di qui.
  if (args.outcome === 'RICHIAMO' && !interim && !holdsAppointment) {
    const { fascia, quando } = classificaRichiamo({
      date: args.date,
      // `note` è il campo che il modello cura apposta per il "quando" di un RICHIAMO
      // (vedi `mario.ts`): prova PRIMA lì, perché `leadWords` è solo l'ultimo turno
      // verbatim e può non contenere più la data se il lead l'ha detta due turni
      // prima e ora ha scritto solo "ok va bene". Nell'unico call site di produzione
      // (`fenice-autoreply.ts`) `leadWords` è sempre valorizzato, quindi senza questo
      // ordine `note` non veniva MAI consultato.
      periodoWords: args.note,
      leadWords: args.leadWords,
      nowMs: Date.now(),
    });

    if (fascia === 'tieni_aperta') {
      // Non è un esito: nessun POST, la chat resta aperta. NON la ripesca la chiusura
      // della sequenza (SEQUENCE_END_DAYS vale solo per chi non ha mai risposto, Track A):
      // questo lead ha risposto, quindi sta sul Track B (`decideTrackB`) — un nudge
      // free-text a 12-24h di silenzio e poi, a TRACKB_GIVEUP_H (24h dal 02/10/2026,
      // prima 96h), la restituzione come INTERROTTO.
      // È questo evento, con il suo `quando`, che il cron (bot-followups, ramo
      // `interrotto_classify`) rilegge per dire al GDO quando il lead voleva essere
      // risentito: il payload non si cambia senza cambiare anche lì.
      await supabase.from('event_log').insert({
        type: 'richiamo_tenuto_aperto',
        payload: { conversationId, crmLeadId, date: args.date ?? null, quando } as never,
        message: `[bot-fissatore] richiamo entro ${RICHIAMO_FASCIA_APERTA_GG} giorni per lead ${crmLeadId}: chat tenuta aperta, nessun esito`,
        level: 'info',
      });
      return { sent: false, error: 'richiamo_entro_finestra', keepOpen: true };
    }

    if (fascia === 'restituisci') {
      // Prima la nota (così il GDO che lo riceve legge il "quando" che il lead ha
      // detto), poi la restituzione vera. Stesso ordine del ramo
      // `conferma_senza_appuntamento` in bot-followups: l'esito chiude la chat, la
      // segnalazione deve precederlo. La citazione riporta le parole VERE del lead
      // (`leadWords`), mai la sintesi del modello: per quella c'è `quando`.
      const nota = buildRichiamoRestituitoNote({ quando, leadWords: args.leadWords });
      // Idempotenza: guarda `richiamoGiaRestituito` sopra per il perché non è (più) un
      // fingerprint sul contenuto.
      const notaGiaPartita = await richiamoGiaRestituito(supabase, conversationId);
      // `notaAndataABuonFine` decide se `report` può ancora viaggiare nel CORPO della
      // POST dell'INTERROTTO che segue (vedi sotto): è vero sia quando la nota è
      // appena partita con successo, sia quando risultava già partita da un giro
      // precedente. NON decide se `report` si persiste su `bot_report`: quella colonna
      // si scrive sempre, vedi `omitReportFromCrmBody` più sotto.
      let notaAndataABuonFine = notaGiaPartita;
      // `null` = la nota non è stata nemmeno tentata, perché una restituzione era già
      // partita su questa conversazione. È il terzo caso che la traccia qui sotto deve
      // saper distinguere, e si riconosce solo da qui: `notaAndataABuonFine` da solo
      // non basta, vale `true` sia per "appena inviata con successo" sia per "saltata".
      let esitoNota: { sent: boolean; status?: number; error?: string } | null = null;
      if (!notaGiaPartita) {
        esitoNota = await inviaNotaAlCrm(supabase, conversationId, crmLeadId, nota, args.report, secret);
        // Compromesso accettato: `esitoNota.sent` può essere `false` anche quando la
        // nota È arrivata al CRM ma la risposta si è persa (timeout, 5xx dopo la
        // scrittura) — non solo quando non è mai partita. In quel caso
        // `notaAndataABuonFine` resta `false`, il `report` viaggia ANCHE sull'INTERROTTO
        // che segue, e la stessa riga può atterrare due volte sul CRM. È la stessa
        // classe di trappola già pagata altrove in questo progetto ("un timeout riletto
        // come mancata consegna"): qui la si accetta di proposito, perché l'alternativa
        // (dare per scontato il successo) rischierebbe di perdere il report per sempre.
        // Meglio due volte che zero.
        notaAndataABuonFine = esitoNota.sent;
      }
      // La traccia si scrive SEMPRE, anche quando la nota è stata saltata. Prima questa
      // insert stava dentro l'`if` qui sopra, e la seconda restituzione della stessa
      // conversazione (caso reale: vedi il commento di `richiamoGiaRestituito`) non
      // lasciava nessuna riga — invisibile a chi legge il registro. I tre tipi sono
      // distinti apposta, perché chi legge deve sapere quale dei tre è successo; e
      // `richiamo_restituito` resta il tipo della SOLA nota davvero inviata, perché è
      // quello su cui gira la guardia: se lo portasse anche la riga "saltata", quella
      // riga varrebbe da sola come prova che una nota è partita.
      const tipoTraccia = esitoNota === null
        ? 'richiamo_restituito_nota_saltata'
        : esitoNota.sent ? 'richiamo_restituito' : 'richiamo_restituito_nota_fallita';
      const intestazioneTraccia = `[bot-fissatore] richiamo oltre ${RICHIAMO_FASCIA_APERTA_GG} giorni per lead ${crmLeadId}`;
      await supabase.from('event_log').insert({
        type: tipoTraccia,
        payload: {
          conversationId, crmLeadId, quando,
          ...(esitoNota === null ? { notaSaltata: true } : {}),
          ...(esitoNota && !esitoNota.sent ? { notaError: esitoNota.error ?? null, notaStatus: esitoNota.status ?? null } : {}),
        } as never,
        message: esitoNota === null
          // La soppressione è voluta, non un errore: la nota di restituzione parte una
          // volta sola per conversazione, per non mandare una seconda campanella alla
          // stessa persona. Il testo integrale viaggia comunque nel campo `note`
          // dell'INTERROTTO che parte subito dopo, quindi il GDO l'informazione ce l'ha.
          ? `${intestazioneTraccia}: lead restituito di nuovo a un GDO, nota NON rimandata (già partita su questa conversazione)`
          : esitoNota.sent
            ? `${intestazioneTraccia}: lead restituito a un GDO con nota`
            // ATTENZIONE a chi legge questo evento `richiamo_restituito_nota_fallita`:
            // se il POST che segue (l'INTERROTTO, qui sotto) va a buon fine,
            // `sendOutcome` chiude la conversazione (ai_status: 'closed') e il drain
            // non la riclaima più da 'active' — quindi NON c'è un turno successivo che
            // ritenta questa nota, e questa campanella dedicata è persa per sempre. Il
            // testo resta comunque leggibile nel campo `note` dell'esito INTERROTTO che
            // parte subito dopo (il GDO la spiegazione ce l'ha, anche se non come
            // notifica a sé stante); questo evento `warn` è la traccia per un recupero
            // manuale (via `resend-outcome`), non la prova che qualcosa la ritenterà da
            // sola.
            : `${intestazioneTraccia}: la nota di restituzione NON è partita al CRM (${esitoNota.error ?? esitoNota.status ?? 'errore sconosciuto'})`,
        level: tipoTraccia === 'richiamo_restituito_nota_fallita' ? 'warn' : 'info',
      });
      // Ritenta solo l'esito, mai una nota già partita (idempotenza sopra). `report`
      // viaggia PER INTERO qui: `bot_report` è una colonna locale che `inviaNotaAlCrm`
      // non scrive mai, quindi deve valorizzarsi anche quando la nota è fallita — non
      // solo quando è passata. Quello che si evita non è la persistenza, è la
      // duplicazione nel corpo della richiesta al CRM: `omitReportFromCrmBody` filtra
      // SOLO quella, quando la nota è già passata con `report` incluso.
      return sendOutcome(supabase, conversationId, {
        ...args,
        outcome: 'INTERROTTO',
        date: undefined,
        note: nota,
        omitReportFromCrmBody: notaAndataABuonFine,
      }, opts);
    }

    // fascia === 'scarta'
    await supabase.from('event_log').insert({
      type: 'richiamo_scartato',
      payload: { conversationId, crmLeadId, quando } as never,
      message: `[bot-fissatore] richiamo oltre ${RICHIAMO_FASCIA_RESTITUZIONE_GG} giorni per lead ${crmLeadId}: scartato, riscriverà lui`,
      level: 'info',
    });
    return sendOutcome(supabase, conversationId, {
      ...args,
      outcome: 'DA_SCARTARE',
      date: undefined,
      discardReason: buildRichiamoScartatoReason({ quando }),
    }, opts);
  }

  // Un RICHIAMO senza una data che regga non è un richiamo: è un'ora inventata che
  // finisce in agenda a un commerciale. Al CRM va una nota con le parole del lead, e
  // la conversazione resta aperta — il bot deve poter ancora chiedere quando.
  // Esclude l'interim: quel RICHIAMO non è una richiesta del lead ma un ping
  // automatico della sequenza di follow-up, con data calcolata dal cron — se questa
  // guardia lo intercettasse lo tradurrebbe in una nota che racconta al commerciale
  // qualcosa che il lead non ha mai detto. L'interim ha già il suo percorso e le sue
  // regole più sotto (vedi `interim && action.kind !== 'normal'`).
  const dataCheck = args.outcome === 'RICHIAMO' && !interim ? checkDataRichiamo(args.date, Date.now()) : { ok: true as const };
  // Dal contratto v1.5 un richiamo senza data certa non deve piu' degradare a nota: se
  // il lead ha detto QUANDO con parole sue ("a settembre"), quelle parole viaggiano nel
  // campo `periodo` e il CRM lo registra come RICHIAMO vero. Nessuna deduzione: senza
  // un'espressione di tempo nelle sue parole si resta sulla nota di prima.
  // Stessa ragione del gemello in `registraEsitoSenzaLeadId`: qui si arriva solo con
  // l'appuntamento gia' in piedi (`holdsAppointment`), dove un periodo riconosciuto
  // porta a `resolveOutcomeAction` → `locked` → NOTA e chat chiusa. Chiuderla a chi ha
  // la call fissata e chiede solo di spostarla e' esattamente cio' che
  // `lib/mario-prompt.ts` vieta di dirgli ("non ti scrivo piu'"): finche' il "quando"
  // non e' da congedo vale come "nessun periodo", nota generica e conversazione aperta.
  const periodo = !dataCheck.ok ? periodoDaCongedo(args.note, Date.now()) : null;
  if (!dataCheck.ok && periodo) {
    await supabase.from('event_log').insert({
      type: 'richiamo_con_periodo',
      payload: { conversationId, crmLeadId, motivo: dataCheck.motivo, dataScartata: args.date ?? null, periodo } as never,
      message: `[bot-fissatore] RICHIAMO senza data (${dataCheck.motivo}) per lead ${crmLeadId}: mandato come periodo "${periodo}"`,
      level: 'info',
    });
  }
  if (!dataCheck.ok && !periodo) {
    // Call del bot, lead che non può nei giorni della finestra e riscrive lui (PO
    // 12/11/2026): alle Conferme va la nota che lo dice, non «DA RICHIAMARE».
    const note = args.riscriveLui && holdsAppointment
      ? buildLockedNote(args, row?.bot_scheduled_at ?? null)
      : buildRichiamoSenzaDataNote({ motivo: dataCheck.motivo, leadWords: args.note });
    await supabase.from('event_log').insert({
      type: 'richiamo_senza_data',
      payload: { conversationId, crmLeadId, motivo: dataCheck.motivo, dataScartata: args.date ?? null, note } as never,
      message: `[bot-fissatore] RICHIAMO senza data utilizzabile (${dataCheck.motivo}) per lead ${crmLeadId}: inviato come nota`,
      level: 'warn',
    });
    const esito = await inviaNotaAlCrm(supabase, conversationId, crmLeadId, note, args.report, secret);
    return { ...esito, keepOpen: true };
  }

  let action = resolveOutcomeAction(
    (row?.bot_outcome ?? null) as BotOutcome | null,
    args,
    row?.bot_scheduled_at ?? null,
  );

  // RICHIAMO interim: mai su lead già esitati (un RICHIAMO su un APPUNTAMENTO lo
  // riporterebbe indietro di stato lato CRM — avvertenza esplicita del loro team).
  if (interim && action.kind !== 'normal') {
    return { sent: false, error: 'interim_skipped_locked' };
  }

  // Stessa data della call già fissata: non è un fatto nuovo, al CRM non parte la nota
  // «RICONFERMA». L'esito resta terminale come quando la nota partiva, quindi la
  // conversazione si chiude allo stesso modo (altrimenti il backstop la riclassifica).
  if (action.kind === 'locked' && isRiconfermaStessaData(args, row?.bot_scheduled_at ?? null)) {
    await registraRiconfermaNonInviata(supabase, conversationId, crmLeadId, args, row?.bot_scheduled_at ?? null, false);
    await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
    return { sent: false, error: RICONFERMA_NON_INVIATA };
  }

  // Un appuntamento in un giorno chiuso, di domenica, fuori dalla fascia 09-21 o fuori
  // dai due giorni prenotabili non è un appuntamento: è una riga in agenda a cui non
  // risponde nessuno, e le Conferme e il venditore la leggono come vera. Le regole
  // stavano solo nel prompt, quindi valevano finché era il bot a proporre il giorno e
  // cadevano appena lo proponeva il lead (27 call dentro la chiusura di ferragosto, 3 a
  // mezzanotte, 32 fuori dai due giorni prenotabili a settembre).
  //
  // Dopo `resolveOutcomeAction` di proposito: su un lead che ha GIÀ un appuntamento
  // questo esito è una richiesta di spostamento, non un nuovo fissaggio, e ha già il
  // suo percorso (`locked` → NOTA). Qui si guarda solo il fissaggio vero.
  const appuntamentoCheck =
    args.outcome === 'APPUNTAMENTO' && !interim && action.kind === 'normal'
      ? checkDataAppuntamento(
          args.date,
          Date.now(),
          bookingBlackout(process.env.BOOKING_BLACKOUT),
          args.bookingDays,
        )
      : { ok: true as const };
  if (!appuntamentoCheck.ok) {
    // Se una call c'è già, questa non è un fissaggio mancato ma uno SPOSTAMENTO non
    // registrato, e la nota deve dirlo: la versione "in agenda non c'è niente" ha
    // fatto cancellare appuntamenti vivi a chi la leggeva.
    // Una call già passata non "resta in agenda": qui è un fissaggio nuovo non riuscito.
    const inAgenda =
      (row?.bot_outcome ?? null) === 'APPUNTAMENTO' && !rifissaDopoCallPassata
        ? row?.bot_scheduled_at ?? null
        : null;
    const segnala = opts.segnalaSeDataScartata === true && !inAgenda;
    const note = buildAppuntamentoNonFissabileNote({
      motivo: appuntamentoCheck.motivo,
      dataScartata: args.date,
      leadWords: args.leadWords ?? args.note,
      appuntamentoInAgenda: inAgenda,
      confermaNonMandata: segnala,
    });
    await supabase.from('event_log').insert({
      type: 'appuntamento_non_fissabile',
      payload: { conversationId, crmLeadId, motivo: appuntamentoCheck.motivo, dataScartata: args.date ?? null, note, segnalato: segnala } as never,
      message: `[bot-fissatore] APPUNTAMENTO scartato (${appuntamentoCheck.motivo}) per lead ${crmLeadId}: ${segnala ? 'segnalato subito come conferma senza appuntamento' : 'inviato come nota'}`,
      level: 'warn',
    });
    if (segnala) {
      // Il lead aveva detto sì (di solito ha anche compilato il form): è il caso
      // `conferma_senza_appuntamento`, che il CRM mette in cima alla lista di chi ha il
      // lead. La riga `restituzione_bloccata_conferma_form` è la stessa che scrive il
      // cron quando la segnala lui: così non la rimanda una seconda volta 24h dopo e non
      // restituisce il lead come chat interrotta.
      const esito = await inviaContattoUmano(supabase, conversationId, crmLeadId, {
        outcome: 'CONTATTO_UMANO',
        note: args.leadWords ?? args.note,
        motivoContattoUmano: 'conferma_senza_appuntamento',
        notaContattoUmano: note,
      }, secret, row?.wa_number ?? null, null);
      await supabase.from('event_log').insert({
        type: 'restituzione_bloccata_conferma_form',
        payload: {
          conversationId,
          crmLeadId,
          esito: esito.sent ? 'inviato' : 'fallito',
          ...(esito.sent ? {} : { errore: esito.error ?? (esito.status ? `http_${esito.status}` : 'errore') }),
          origine: 'data_scartata_nel_turno',
        } as never,
        message: `[bot-fissatore] conv ${conversationId}: data scartata nel turno, segnalazione conferma senza appuntamento ${esito.sent ? 'inviata' : 'fallita'}`,
        level: esito.sent ? 'warn' : 'error',
      });
      return { ...esito, keepOpen: true };
    }
    const esito = await inviaNotaAlCrm(supabase, conversationId, crmLeadId, note, args.report, secret);
    return { ...esito, keepOpen: true };
  }

  // La marcatura (se dovuta) è già stata scritta sopra, prima del ramo "RICHIAMO
  // senza data": qui action.kind === 'locked' equivale a holdsAppointment, quindi non
  // si ripete. Resta comunque PRIMA della dedup che segue, altrimenti una nota già
  // inviata farebbe perdere il marcatore.

  // Una nota identica a una gia inviata su questa conversazione non aggiunge
  // informazione: il commerciale la vedrebbe solo duplicata sul CRM.
  if (action.kind === 'locked') {
    const fp = noteFingerprint(action.note);
    if (await notaGiaInviata(supabase, 'bot_outcome_locked', conversationId, fp)) {
      // Questa è l'unica guardia che fa sparire un dato diretto al CRM: senza una
      // traccia esplicita una soppressione sbagliata sarebbe invisibile.
      await supabase.from('event_log').insert({
        type: 'bot_outcome_note_duplicate',
        payload: { conversationId, crmLeadId, attemptedOutcome: args.outcome, noteFingerprint: fp, note: action.note } as never,
        message: `[bot-fissatore] nota identica già inviata per lead ${crmLeadId} (esito ${args.outcome}): non rimandata al CRM`,
        level: 'info',
      });
      // La nota non parte perché era già partita: l'esito resta terminale, quindi la
      // conversazione va chiusa come nel ramo di invio riuscito. Se restasse 'active'
      // il cron backstop la riclassificherebbe al run successivo (finestra fino a
      // un'ora con una riga aperta che ha già un esito terminale).
      await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
      return { sent: false, error: 'note_duplicate' };
    }
  }

  // Una nota per tipo ogni 2 ore (vedi `prenotaNotaPerTipo`): stesso trattamento della
  // nota identica qui sopra, esito terminale e conversazione chiusa.
  let rilasciaNota: () => Promise<void> = NIENTE_DA_RILASCIARE;
  if (action.kind === 'locked') {
    const prenotazione = await prenotaNotaPerTipo(supabase, {
      conversationId, crmLeadId, note: action.note, paroleDelLead: args.leadWords ?? null,
    });
    if (!prenotazione.ok) {
      await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
      return { sent: false, error: 'note_duplicate' };
    }
    rilasciaNota = prenotazione.rilascia;
  }

  // Il giudice degli spostamenti, dopo le due dedup: i re-invii dello stesso fatto non
  // arrivano qui (vedi `giudicaNotaSpostamento`).
  if (action.kind === 'locked' && spostamentoLockedDaGiudicare && action.note.startsWith(NOTA_SPOSTAMENTO_PREFISSO)) {
    const agenda = row?.bot_scheduled_at ?? null;
    const d = await giudicaNotaSpostamento(supabase, {
      conversationId,
      crmLeadId,
      canale: 'bot',
      agendaAt: agenda,
      dataChiesta: args.date && !sameInstant(args.date, agenda) ? args.date : null,
      nota: action.note,
    });
    if (d.verdetto === 'non_spostamento') {
      // Nessuna nota: esito terminale come la nota doppia, conversazione chiusa.
      await rilasciaNota();
      await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
      return { sent: false, error: SPOSTAMENTO_NON_INVIATO };
    }
    if (d.verdetto === 'disdetta') {
      await rilasciaNota();
      rilasciaNota = NIENTE_DA_RILASCIARE;
      const comeDisdetta: SendOutcomeArgs = { ...args, outcome: 'DA_SCARTARE', date: undefined, discardReason: d.motivo };
      action = { kind: 'locked', outcome: 'NOTA', note: buildLockedNote(comeDisdetta, agenda), date: null };
      await marcaDisdetta(supabase, conversationId, crmLeadId, 'DA_SCARTARE');
      const prenotazione = await prenotaNotaPerTipo(supabase, {
        conversationId, crmLeadId, note: action.note, paroleDelLead: args.leadWords ?? null,
      });
      if (!prenotazione.ok) {
        await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
        return { sent: false, error: 'note_duplicate' };
      }
      rilasciaNota = prenotazione.rilascia;
    } else if (chiedeSpostamento) {
      await marcaDisdetta(supabase, conversationId, crmLeadId, args.outcome);
    }
  }

  // Il giudice delle disdette sul perimetro nuovo (titolare 03/12/2026): la call fissata dal
  // bot e una nota DISDETTA in partenza (dal tag DA_SCARTARE o dal giudice degli spostamenti).
  // Dopo le due dedup: un re-invio della stessa disdetta non paga un'altra chiamata a Opus.
  // L'impronta della nota resta quella SENZA etichetta, così la dedup continua a riconoscerla.
  const notaLockedBase = action.kind === 'locked' ? action.note : null;
  if (action.kind === 'locked' && action.note.startsWith('DISDETTA —')) {
    const nuovo = await giudicaDisdettaPerimetroNuovo(supabase, {
      conversationId,
      crmLeadId,
      secret,
      appuntamentoAt: row?.bot_scheduled_at ?? null,
      notaBase: action.note,
    });
    if (nuovo.esito === 'scartato') {
      // Come sul perimetro vecchio: lo scarto del CRM sostituisce la nota. La marcatura
      // della disdetta è già stata scritta sopra; l'esito è terminale, chat chiusa. Il
      // lucchetto «una DISDETTA ogni 2 ore» resta: niente altro giudizio sullo stesso fatto.
      await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
      return { sent: true, status: nuovo.status };
    }
    if (nuovo.esito === 'etichetta') action = { ...action, note: nuovo.nota };
  }

  const body: BotOutcomeBody = action.kind === 'locked'
    ? {
        leadId: crmLeadId,
        outcome: 'NOTA',
        note: action.note,
        ...(args.report ? { report: args.report } : {}),
      }
    : {
        leadId: crmLeadId,
        outcome: args.outcome,
        // Col periodo la data non parte: e' proprio quella che non ci fidavamo a mandare.
        ...(periodo ? { periodo } : args.date ? { date: args.date } : {}),
        ...(args.note ? { note: args.note } : {}),
        ...(args.discardReason ? { discardReason: args.discardReason } : {}),
        ...(args.outcome === 'NON_RISPOSTO' && typeof args.letto === 'boolean' ? { letto: args.letto } : {}),
        // `omitReportFromCrmBody`: solo per non duplicare il report nel corpo della
        // richiesta quando l'ha già portato una POST precedente (vedi il ramo
        // `restituisci` delle tre fasce RICHIAMO). Non tocca `bot_report`: quella
        // colonna si scrive più sotto da `args.report` direttamente, non dal corpo.
        ...(args.report && !args.omitReportFromCrmBody ? { report: args.report } : {}),
      };

  const valid = validateOutcomeBody(body);
  if (!valid.ok) {
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, reason: valid.reason } as never,
      message: `[bot-fissatore] outcome non valido per lead ${crmLeadId}: ${valid.reason}`,
      level: 'error',
    });
    await rilasciaNota();
    return { sent: false, error: valid.reason };
  }

  const rawBody = JSON.stringify(body);
  const url = process.env.CRM_OUTCOME_URL ?? DEFAULT_CRM_URL;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-signature': signPayload(rawBody, secret) },
      body: rawBody,
    });
    if (res.ok) {
      // Il corpo della 2xx serve alle restituzioni del lancio: il CRM risponde 200 anche
      // quando NON ha rimesso il lead nel pool (`returnedToPool: false, skipped`). Chi
      // non lo guarda si comporta esattamente come prima.
      const corpo = await leggiCorpoJson(res);
      if (interim) {
        // Visibilità sul cruscotto CRM, ma la lavorazione continua: niente
        // bot_outcome, niente chiusura.
        await supabase.from('event_log').insert({
          type: 'bot_outcome_sent',
          payload: { conversationId, crmLeadId, outcome: args.outcome, interim: true } as never,
          message: `[bot-fissatore] RICHIAMO interim inviato per lead ${crmLeadId} (sequenza in corso)`,
          level: 'info',
        });
        return { sent: true, status: res.status, corpo };
      }
      if (action.kind === 'normal') {
        await supabase.from('conversations').update({
          bot_outcome: args.outcome,
          bot_outcome_at: new Date().toISOString(),
          bot_scheduled_at: periodo ? null : (args.date ?? null),
          bot_report: (args.report ?? null) as never,
          ai_status: 'closed',
          // La disdetta segnata sulla call vecchia spegnerebbe i promemoria della nuova.
          ...(rifissaDopoCallPassata ? { cancel_requested_at: null } : {}),
        }).eq('id', conversationId);
        await supabase.from('event_log').insert({
          type: 'bot_outcome_sent',
          payload: { conversationId, crmLeadId, outcome: args.outcome, ...(rifissaDopoCallPassata ? { rifissaDopoCallPassata: true, appuntamentoPrecedente: row?.bot_scheduled_at ?? null } : {}) } as never,
          message: `[bot-fissatore] esito ${args.outcome} inviato per lead ${crmLeadId}`,
          level: 'info',
        });
      } else {
        // Lead terminale: l'esito resta congelato (niente bot_outcome/date), ma la
        // conversazione va richiusa: se restasse 'active' il cron backstop la
        // riclassificherebbe a ogni run, reinviando una NOTA al CRM ad ogni giro.
        await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
        await supabase.from('event_log').insert({
          type: 'bot_outcome_locked',
          payload: { conversationId, crmLeadId, attemptedOutcome: args.outcome, keptOutcome: 'APPUNTAMENTO', sentAs: 'NOTA', note: action.note, noteFingerprint: noteFingerprint(notaLockedBase ?? action.note) } as never,
          message: `[bot-fissatore] esito ${args.outcome} intercettato (lead ${crmLeadId} già APPUNTAMENTO) → nota CRM`,
          level: 'info',
        });
      }
      return { sent: true, status: res.status, corpo };
    }
    const text = await res.text().catch(() => '');
    // Nota non arrivata: il lucchetto si toglie, il prossimo messaggio riprova.
    await rilasciaNota();
    if (res.status === 403 && opts.notaSeRifiutato === true && args.outcome === 'APPUNTAMENTO' && action.kind === 'normal' && !interim) {
      // Il lead e' di un GDO e il CRM non prende l'appuntamento dal bot: la call fissata in
      // chat arriva comunque a chi ha il lead, come nota. Niente bot_outcome, niente
      // chiusura: il bot resta il canale di quella chat.
      await supabase.from('event_log').insert({
        type: 'bot_appuntamento_rifiutato_mandato_come_nota',
        payload: { conversationId, crmLeadId, date: args.date ?? null, status: res.status, body: text } as never,
        message: `[professioni] CRM ha rifiutato (403) l'APPUNTAMENTO per lead ${crmLeadId}: mandato come nota al GDO, chat aperta`,
        level: 'warn',
      });
      const dataNota = row?.bot_scheduled_at ?? row?.gdo_appuntamento_at ?? null;
      const nota = await sendCrmNoteOnly(supabase, conversationId, crmLeadId, args, dataNota, secret, buildAppuntamentoRifiutatoNote(args));
      return { ...nota, keepOpen: true };
    }
    if (res.status === 403) {
      // Il CRM rifiuta l'esito (lead non più assegnato al bot, es. già richiamato
      // nel pool umano): ritentare non può che ridare 403, quindi registra l'esito
      // localmente e chiudi la conversazione per fermare il loop del cron.
      // (Per gli interim niente persistenza: RICHIAMO non è un esito nostro.)
      if (action.kind === 'normal' && !interim) {
        await supabase.from('conversations').update({
          bot_outcome: args.outcome,
          bot_outcome_at: new Date().toISOString(),
          bot_scheduled_at: periodo ? null : (args.date ?? null),
          bot_report: (args.report ?? null) as never,
          ai_status: 'closed',
        }).eq('id', conversationId);
      } else if (!interim) {
        // Lead terminale: mai declassare bot_outcome, chiudi soltanto.
        await supabase.from('conversations').update({ ai_status: 'closed' }).eq('id', conversationId);
      }
      await supabase.from('event_log').insert({
        type: 'bot_outcome_rejected',
        payload: { conversationId, crmLeadId, outcome: args.outcome, status: res.status, body: text } as never,
        message: `[bot-fissatore] CRM ha rifiutato (403) l'esito ${args.outcome} per lead ${crmLeadId}: chiuso localmente`,
        level: 'warn',
      });
      return { sent: false, status: res.status, error: text || 'http_403' };
    }
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, status: res.status, body: text } as never,
      message: `[bot-fissatore] callback CRM ha risposto ${res.status} per lead ${crmLeadId}`,
      level: 'error',
    });
    return { sent: false, status: res.status, error: text || `http_${res.status}` };
  } catch (e) {
    await rilasciaNota();
    await supabase.from('event_log').insert({
      type: 'bot_outcome_error',
      payload: { conversationId, crmLeadId, error: e instanceof Error ? e.message : 'errore' } as never,
      message: `[bot-fissatore] callback CRM fallito (rete) per lead ${crmLeadId}`,
      level: 'error',
    });
    return { sent: false, error: e instanceof Error ? e.message : 'errore' };
  }
}
