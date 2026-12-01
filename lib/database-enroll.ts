/**
 * Arruolamento di un lead di DATABASE della coda marketing (PO 10/11/2026, contratto
 * v1.17: `database: true` nel push del CRM). Le regole pure stanno in lib/database-bot.ts.
 *
 * Differenze dall'arruolamento di Mario (`enrollLeadIntoMario`), tutte volute:
 * - PRIMA si decide se l'apertura puo' partire, POI si crea la chat. Se non puo'
 *   (interruttore spento, tetti pieni, nessun template approvato, fuori fascia) non si
 *   scrive niente e si risponde `accettato:false` con `database_non_aperto`: il CRM tiene
 *   il lead in coda e lo ripropone piu' tardi. Niente aperture differite: un lead vecchio
 *   non ha fretta, e una chat muta in attesa e' una chat che nessun cron saprebbe aprire
 *   col template giusto;
 * - l'apertura va SOLO a un numero che non ha gia' una chat col bot: "un solo messaggio a
 *   persona" vale anche rispetto ai giri precedenti. Chat esistente = `accettato:false`
 *   con `database_chat_esistente` (definitivo: il CRM non lo ripropone). Unica eccezione
 *   il ritento dello stesso intake (stesso leadId su una chat database): `duplicato`;
 * - il numero: tutti i numeri del giro (secondari + primario) con tetto > 0 in
 *   `tetti_numeri` (0 o assente = a riposo), HIGH e fuori pausa per il cron qualita-numeri,
 *   sotto il loro tetto di aperture di oggi (nessun trabocco: se sono pieni il lead
 *   aspetta; `fuori_tetto` salta SOLO questo), sotto il tetto database per numero, e con
 *   almeno una variante approvata e spedibile dal loro account. Vince chi ha meno aperture
 *   database oggi, poi chi ha meno aperture in tutto;
 * - la variante: ripartizione stabile per id della chat fra quelle spedibili da QUEL numero.
 *
 * Fallisce chiuso: ogni lettura che non riesce vale "non si apre". Sbagliare in quella
 * direzione costa un lead che aspetta un'ora; nell'altra un messaggio MARKETING a freddo
 * oltre il tetto di un numero.
 */
import type { getSupabaseAdmin } from './supabase/admin';
import { findOrCreateLeadConversation, sendTemplateAndLog } from './messaging';
import { inOpeningWindow } from './sequence';
import { templateName } from './name';
import { numeroPrimario, numeriSecondari } from './mittente';
import { getTettiNumeri, getStatoQualitaNumeri, eHighEFuoriPausa, tettoDi, type StatoQualitaLetto } from './tetti-numeri';
import { giornoRoma } from './qualita-numeri';
import { apertureMarioOggi, inizioGiornataRoma } from './bot2-tetto';
import { credenzialiPerMittente, eSuAltroAccount } from './twilio-account';
import { registraAperturaMario } from './scelta-mittente';
import { templateApprovatoSu } from './black-friday-apertura';
import { leggiStatoFreno, type StatoFreno } from './freno-database';
import {
  EVENTO_DATABASE_APERTURA, FUNNEL_CHAT_DATABASE, SETTING_DATABASE_BOT, cifreNumero, isChatDatabase, motivoChatNonRiapribile,
  type StatoChatEsistente,
  numeriDelGiro, parseSettingsDatabase, scegliVariante, sidDatabaseDaEnv, testoAperturaDatabase, variantiInRotazione,
  type SettingsDatabase, type VarianteDatabase,
  ePool3nr, poolAcceso, quotaPoolSulNumero, sidDatabase3nrDaEnv, type VarianteApertura,
  scegliVariante3nr, sidDatabase3nrDomandaDaEnv, sidVariante3nr, poolAltroNumeroAcceso,
} from './database-bot';

type Supa = ReturnType<typeof getSupabaseAdmin>;

/**
 * `database_non_aperto` = riprova piu' tardi (vale per tutti: il CRM ferma il giro);
 * `database_chat_attiva` = problema di QUESTO lead (chat viva, quota riaperture piena, numero
 *   della chat che oggi non apre): riprova lui piu' avanti, il giro continua;
 * `database_chat_esistente` = definitivo.
 */
export type MotivoRifiutoDatabase = 'database_non_aperto' | 'database_chat_attiva' | 'database_chat_esistente';

export type DettaglioNonAperto =
  | 'spento' | 'fuori_fascia' | 'nessuna_variante' | 'lettura_chat_fallita'
  | 'tetto_giorno' | 'conteggio_fallito' | 'tetti_illeggibili' | 'nessun_numero' | 'segno_non_scritto'
  | 'tetto_riaperture' | 'numero_chat_non_disponibile' | 'qualita_illeggibile'
  /** Lead di un pool con `pool_per_numero` 0 o assente. */
  | 'pool_spento'
  /** Freno della qualita' (titolare 30/11/2026, lib/freno-database.ts): 4+ numeri LOW, fino a 4 giorni tutti HIGH. */
  | 'freno_qualita' | 'freno_illeggibile'
  /** Lead di un pool 3NR con `pool_3nr_attivo` spento o senza `DATABASE_OPENING_SID_3NR`. */
  | 'pool_3nr_spento';

export type EsitoEnrollDatabase =
  | { tipo: 'rifiuto'; motivo: MotivoRifiutoDatabase; dettaglio: string; conversationId?: number }
  | { tipo: 'duplicato'; conversationId: number }
  | { tipo: 'aperto'; ok: boolean; conversationId: number; variante: VarianteApertura; numero: string; sid?: string; error?: string; riaperta?: boolean };

export type ChatDelNumero =
  | { esiste: false }
  | { esiste: true; conversationId: number; crmLeadId: string | null; crmFunnel: string | null };

/** Tutto cio' che tocca DB, Twilio e orologio: i test lo sostituiscono. */
export type DepsDatabase = {
  nowMs: () => number;
  leggiSettings: () => Promise<SettingsDatabase>;
  /** Stato del freno della qualita' (`app_settings.database_freno`). null = lettura fallita. */
  freno: () => Promise<StatoFreno | null>;
  /** null = lettura fallita. */
  /**
   * `pool`: fra piu' chat della persona (nessuna del giro database) vince quella con il
   * messaggio in arrivo piu' recente, cioe' quella in cui la persona ci ha risposto.
   */
  chatDelNumero: (phone: string, opzioni?: { pool?: boolean }) => Promise<ChatDelNumero | null>;
  /** Stato della chat esistente per decidere la riapertura. null = lettura fallita. */
  statoChat: (conversationId: number) => Promise<StatoChatEsistente | null>;
  /** Aperture database del MARKETING di oggi su chat riaperte (il pool escluso). null = conteggio fallito. */
  contaRiapertureOggi: () => Promise<number | null>;
  /**
   * Aperture database del MARKETING di oggi (giorno di Roma), su tutti i numeri o su uno.
   * Le aperture di un pool (`payload.pool`) non contano: hanno la loro quota. null = fallito.
   */
  contaDatabaseOggi: (numero?: string) => Promise<number | null>;
  /** Aperture dei POOL di oggi sul numero (qualunque pool, o solo `bucket`). null = conteggio fallito. */
  contaPoolOggi: (numero: string, bucket?: string) => Promise<number | null>;
  /** I numeri del giro, in ordine: secondari e poi il primario. */
  numeri: () => string[];
  /** null = illeggibili. */
  tetti: () => Promise<Map<string, number> | null>;
  /** Stato del cron qualita-numeri (letture HIGH e pause). null = illeggibile. */
  statoQualita: () => Promise<StatoQualitaLetto | null>;
  /** Aperture di Mario di oggi sul numero (il conteggio di `tetti_numeri`). null = fallito. */
  apertureOggi: (numero: string) => Promise<number | null>;
  credenzialiOk: (numero: string) => boolean;
  /** Il template e' approvato sull'account del numero e il presidio lo lascia partire. */
  approvato: (sid: string, numero: string) => Promise<boolean>;
  creaChat: (a: { phone: string; firstName?: string | null; email?: string | null; mittente: string }) =>
    Promise<{ conversationId: number; waNumber: string | null }>;
  registraApertura: (a: { numero: string; conversationId: number; crmLeadId: string | null }) => Promise<void>;
  invia: (a: { conversationId: number; phone: string; sid: string; etichetta: string; from: string; nome: string; testo: string }) =>
    Promise<{ ok: boolean; sid?: string; error?: string }>;
  /** false = l'update non e' andato: si scrive PRIMA dell'invio, quindi niente invio. */
  aggiornaChat: (conversationId: number, patch: Record<string, unknown>) => Promise<boolean>;
  log: (type: string, level: 'info' | 'warn' | 'error', payload: Record<string, unknown>, message: string) => Promise<void>;
};

export type ArgsEnrollDatabase = {
  phone: string; // gia' E.164
  firstName?: string | null;
  email?: string | null;
  crmLeadId: string;
  /** Il funnel come lo scrive il CRM ("Database"): resta solo nel log. */
  crmFunnel?: string | null;
  /**
   * Il pool del CRM da cui viene il lead (contratto v1.19, es. `DB_2026_09`). Presente =
   * quota `pool_per_numero` al posto dei tetti del marketing, solo chat gia' esistenti in
   * cui la persona ci aveva scritto, varianti `pool_varianti`. Assente = come prima.
   */
  pool?: string | null;
};

export async function enrollDatabaseLead(
  supabase: Supa,
  args: ArgsEnrollDatabase,
  deps: DepsDatabase = depsDatabase(supabase),
): Promise<EsitoEnrollDatabase> {
  const pool = args.pool ?? null;
  const base = { phone: args.phone, crmLeadId: args.crmLeadId, ...(pool ? { pool } : {}) };
  const nonAperto = async (dettaglio: DettaglioNonAperto, extra: Record<string, unknown> = {}): Promise<EsitoEnrollDatabase> => {
    await deps.log('database_intake_rifiutato', dettaglio === 'spento' ? 'info' : 'warn',
      { ...base, motivo: 'database_non_aperto', dettaglio, ...extra },
      `[database] lead ${args.crmLeadId} non aperto (${dettaglio}): resta in coda al CRM`);
    return { tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio };
  };

  const settings = await deps.leggiSettings();
  if (!settings.attivo) return nonAperto('spento');
  // Freno della qualita' (titolare 30/11/2026): con 4+ numeri LOW si ferma OGNI apertura
  // database, marketing e pool, finche' tutti i numeri non sono HIGH per 4 giorni di fila.
  // "Non adesso" per tutti: il CRM ferma il giro e ripropone piu' tardi, senza contare la
  // spinta sul lead. `freno.disattivato` = interruttore d'emergenza. Fallisce chiuso.
  if (!settings.frenoDisattivato) {
    const freno = await deps.freno();
    if (freno === null) return nonAperto('freno_illeggibile');
    if (freno.attivo) return nonAperto('freno_qualita', { frenoDal: freno.dal, frenoMotivo: freno.motivo });
  }
  if (pool && !poolAcceso(settings)) return nonAperto('pool_spento');
  // Pool 3NR (titolare 30/11/2026): solo l'apertura dedicata, solo con l'interruttore
  // acceso e il SID in env. Spento = "non adesso" (il CRM ferma il giro di quell'infornata).
  const tre = ePool3nr(pool);
  const sid3nr = tre ? sidDatabase3nrDaEnv() : null;
  if (tre && (!settings.pool3nrAttivo || !sid3nr)) return nonAperto('pool_3nr_spento');

  const nowMs = deps.nowMs();
  if (!inOpeningWindow(nowMs)) return nonAperto('fuori_fascia');

  const sidPerVariante = sidDatabaseDaEnv();
  const inRotazione = variantiInRotazione({ settings, nowMs });
  if (!tre && inRotazione.length === 0) return nonAperto('nessuna_variante');

  // Chat gia' esistente col bot. Il ritento dello stesso intake e' un duplicato. Senza
  // `giorni_fermo` resta la regola di prima (un solo messaggio a persona,
  // rifiuto definitivo). Con l'opzione, una chat FERMA da quei giorni si riapre: e' la
  // strada principale per i lead di database di pochi mesi fa (PO 11/11/2026), quasi
  // tutti gia' scritti dal bot. Un solo messaggio anche qui: l'apertura database e basta.
  const chat = await deps.chatDelNumero(args.phone, pool ? { pool: true } : undefined);
  if (chat === null) return nonAperto('lettura_chat_fallita');
  let riapri: { conversationId: number; numero: string | null; stato: StatoChatEsistente } | null = null;
  // `riapri_tutti` (PO 12/11/2026): vedi SettingsDatabase.
  // Pool (revisione 30/11/2026): MAI `riapri_tutti`. Si apre solo dal numero della chat,
  // dove la persona ci ha gia' risposto; se oggi non puo' aprire, "non adesso" solo per
  // questo lead, e `wa_number` non cambia mai. Pausa, chat di un GDO, lancio e scarto del
  // bot restano un rifiuto.
  const tutti = settings.riapriTutti && !pool;
  // Prova del titolare (01/12/2026, fino a `pool_altro_numero_fino`, 5/12/2026): per il pool
  // prima il numero della chat; se oggi non puo' aprire, il numero HIGH meno carico di
  // `pool_numeri` con quota per il bucket, e la chat passa li'. Solo la scelta del numero:
  // le regole della chat (viva, opt-out, senza WhatsApp, pausa, GDO) restano quelle del pool.
  const altroNumero = !!pool && poolAltroNumeroAcceso(settings, nowMs);
  // Giro aperto: la chat puo' partire da un numero diverso dal suo.
  const giroAperto = tutti || altroNumero;
  // Pool (PO 30/11/2026): sono persone che avevano GIA' risposto al bot. Senza una chat
  // trovata non si apre a freddo una chat nuova: e' lo schema che abbassa la qualita'.
  // Pool 3NR (titolare 30/11/2026, "facciamolo lo stesso"): senza chat si apre una chat
  // nuova sul numero meno carico, come i database del marketing.
  if (pool && !tre && !chat.esiste) {
    await deps.log('database_intake_rifiutato', 'info', { ...base, motivo: 'database_chat_esistente', dettaglio: 'pool_senza_chat' },
      `[database] lead ${args.crmLeadId} del pool ${pool}: nessuna chat col bot, nessuna apertura a freddo`);
    return { tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'pool_senza_chat' };
  }
  if (chat.esiste) {
    if (chat.crmLeadId === args.crmLeadId && isChatDatabase(chat.crmFunnel)) {
      await deps.log('database_intake_duplicato', 'info', { ...base, conversationId: chat.conversationId },
        `[database] intake ripetuto per il lead ${args.crmLeadId}: apertura gia' partita, nessun reinvio`);
      return { tipo: 'duplicato', conversationId: chat.conversationId };
    }
    const definitivo = async (dettaglio: string, extra: Record<string, unknown> = {}): Promise<EsitoEnrollDatabase> => {
      await deps.log('database_intake_rifiutato', 'info',
        { ...base, motivo: 'database_chat_esistente', dettaglio, conversationId: chat.conversationId, leadIdChat: chat.crmLeadId, funnelChat: chat.crmFunnel, ...extra },
        `[database] lead ${args.crmLeadId}: il numero ha gia' la chat ${chat.conversationId} (${dettaglio}), nessuna apertura`);
      return { tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio, conversationId: chat.conversationId };
    };
    if (settings.riprendiChatDopoGiorni === null) return definitivo('chat_esistente');
    // Una chat gia' del giro database (di un altro lead della stessa persona) non si riapre:
    // la persona ha gia' avuto la sua apertura database.
    if (isChatDatabase(chat.crmFunnel)) return definitivo('gia_aperta_dal_database');
    const stato = await deps.statoChat(chat.conversationId);
    if (stato === null) return nonAperto('lettura_chat_fallita');
    // Pool: sempre e solo chi ci aveva scritto (la prenotazione del CRM l'ha gia' scelto cosi').
    // Pool 3NR: nessun `solo_chi_ha_risposto`, e la chat del GDO (agenda/postino, 477 su 745:
    // l'appuntamento l'aveva fissato un GDO), la pausa, il lancio e lo scarto del bot non
    // fermano la riapertura: quell'appuntamento non c'e' piu'. Il numero resta quello della chat.
    const soloChiHaRisposto = tre ? false : settings.soloChiHaRisposto || !!pool;
    const perche = motivoChatNonRiapribile(stato, { nowMs, giorni: settings.riprendiChatDopoGiorni, soloChiHaRisposto, tutti: tutti || tre });
    if (perche === 'chat_attiva') {
      await deps.log('database_intake_rifiutato', 'info',
        { ...base, motivo: 'database_chat_attiva', conversationId: chat.conversationId, ultimoMessaggioMs: stato.ultimoMessaggioMs },
        `[database] lead ${args.crmLeadId}: la chat ${chat.conversationId} e' ancora viva, si riprova piu' avanti`);
      return { tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'chat_attiva', conversationId: chat.conversationId };
    }
    if (perche) return definitivo(perche);
    // La chat resta sul suo numero: la persona ci ha gia' parlato da li'. Con `riapri_tutti`
    // se quel numero manca o oggi non apre si parte da un numero del giro (vedi sotto).
    if (!stato.waNumber && !giroAperto) return definitivo('chat_senza_numero');
    riapri = { conversationId: chat.conversationId, numero: stato.waNumber, stato };
  }

  // La quota delle riaperture e' del marketing: il pool ha la sua (`pool_per_numero`).
  if (riapri && !pool && settings.riapertureMaxGiorno !== null) {
    const riaperteOggi = await deps.contaRiapertureOggi();
    if (riaperteOggi === null) return nonAperto('conteggio_fallito');
    if (riaperteOggi >= settings.riapertureMaxGiorno) {
      // Quota delle riaperture piena: riprova questo lead domani, il giro continua con gli altri.
      await deps.log('database_intake_rifiutato', 'info', { ...base, motivo: 'database_chat_attiva', dettaglio: 'tetto_riaperture', riaperteOggi },
        `[database] lead ${args.crmLeadId}: quota riaperture di oggi piena (${riaperteOggi})`);
      return { tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'tetto_riaperture', conversationId: riapri.conversationId };
    }
  }
  // Pool: `pool_varianti`, poi `varianti_riapertura`, poi la rotazione (sempre dentro la rotazione).
  const scelteVarianti = pool ? (settings.poolVarianti ?? settings.variantiRiapertura) : (riapri ? settings.variantiRiapertura : null);
  const variantiAmmesse = scelteVarianti ? inRotazione.filter((v) => scelteVarianti.includes(v)) : inRotazione;
  if (!tre && variantiAmmesse.length === 0) return nonAperto('nessuna_variante');

  // Il tetto del giorno e' del marketing: il pool non lo consuma e non lo guarda.
  if (!pool) {
    const oggi = await deps.contaDatabaseOggi();
    if (oggi === null) return nonAperto('conteggio_fallito');
    if (oggi >= settings.tettoGiorno) return nonAperto('tetto_giorno', { oggi, tetto: settings.tettoGiorno });
  }

  const tetti = await deps.tetti();
  if (tetti === null) return nonAperto('tetti_illeggibili');
  // Qualita' dei numeri (revisione 11/11/2026): un MARKETING a freddo solo da un numero
  // HIGH e fuori pausa, con o senza `fuori_tetto`. Illeggibile = nessuno apre.
  const qualita = await deps.statoQualita();
  if (qualita === null) return nonAperto('qualita_illeggibile');
  const oggiG = giornoRoma(new Date(nowMs));
  const ieriG = giornoRoma(new Date(nowMs - 24 * 3600_000));

  // Chat da riaprire il cui numero oggi non puo' aprire (pieno, a riposo, non HIGH, fuori
  // dal giro): e' un problema di QUESTO lead, non di tutti. Risposta `database_chat_attiva`:
  // il CRM salta solo lui e lo ripropone al giro dopo, senza segnarlo per sempre
  // (revisione 11/11/2026: con `database_non_aperto` un lead fermava tutta la coda).
  const numeroChatNonDisponibile = async (extra: Record<string, unknown>): Promise<EsitoEnrollDatabase> => {
    await deps.log('database_intake_rifiutato', 'info',
      { ...base, motivo: 'database_chat_attiva', dettaglio: 'numero_chat_non_disponibile', conversationId: riapri!.conversationId, numeroChat: riapri!.numero, ...extra },
      `[database] lead ${args.crmLeadId}: il numero ${riapri!.numero} della chat ${riapri!.conversationId} oggi non apre, si riprova piu' avanti`);
    return { tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'numero_chat_non_disponibile', conversationId: riapri!.conversationId };
  };

  // I numeri sotto tutti e tre i tetti, dal meno carico.
  type Candidato = { numero: string; databaseOggi: number; apertureOggi: number; ordine: number };
  const candidati: Candidato[] = [];
  const scartati: { numero: string; motivo: string }[] = [];
  // `numeri` nelle impostazioni restringe il giro; `fuori_tetto` salta il tetto quotidiano
  // di aperture di un numero SANO (PO 11/11/2026: "5 a numero, al di la' del tetto"). Non
  // salta mai il riposo (tetto 0 o assente), la qualita' non HIGH, la pausa, `tetto_numero`.
  // Pool: `pool_numeri`, se assente `numeri` (PO 30/11/2026: lo 0042 fuori fino alla settimana dopo).
  const giroCompleto = numeriDelGiro(settings, deps.numeri(), !!pool);
  // Chat riaperta: solo il suo numero, e solo se e' nel giro. Con `riapri_tutti` tutto il
  // giro: il numero della chat passa davanti se oggi puo' aprire, altrimenti il meno carico.
  const eDellaChat = (n: string) => !!riapri?.numero && cifreNumero(n) === cifreNumero(riapri.numero);
  const giro = riapri && !giroAperto ? giroCompleto.filter(eDellaChat) : giroCompleto;
  if (riapri && !giroAperto && giro.length === 0) return numeroChatNonDisponibile({ scartati: [{ numero: riapri.numero ?? '', motivo: 'fuori_dal_giro' }] });
  for (const [ordine, numero] of giro.entries()) {
    const tettoNumero = tettoDi(tetti, numero);
    if (tettoNumero <= 0) { scartati.push({ numero, motivo: 'tetto_zero' }); continue; }
    if (!eHighEFuoriPausa(qualita, numero, oggiG, ieriG)) { scartati.push({ numero, motivo: 'non_high_o_in_pausa' }); continue; }
    if (!deps.credenzialiOk(numero)) { scartati.push({ numero, motivo: 'credenziali_mancanti' }); continue; }
    const aperture = await deps.apertureOggi(numero);
    if (aperture === null) { scartati.push({ numero, motivo: 'conteggio_fallito' }); continue; }
    if (!settings.fuoriTetto && aperture >= tettoNumero) { scartati.push({ numero, motivo: 'tetto_raggiunto' }); continue; }
    // Pool: la sua quota per numero; marketing: `tetto_numero`. Ognuno conta solo le sue aperture.
    const db = pool ? await deps.contaPoolOggi(numero) : await deps.contaDatabaseOggi(numero);
    if (db === null) { scartati.push({ numero, motivo: 'conteggio_fallito' }); continue; }
    if (pool) {
      // `pool_quote` (titolare 30/11/2026): la quota del bucket; la parte 3NR vale solo dove
      // l'apertura 3NR e' approvata sull'account del numero, altrimenti torna a settembre.
      const sidTre = sidDatabase3nrDaEnv();
      const serve3nr = !!settings.poolQuote && settings.pool3nrAttivo && !!sidTre
        && Object.entries(settings.poolQuote).some(([k, n]) => ePool3nr(k) && n > 0);
      const disponibile3nr = serve3nr && await deps.approvato(sidTre as string, numero).catch(() => false);
      if (tre && !disponibile3nr) { scartati.push({ numero, motivo: 'apertura_3nr_non_approvata' }); continue; }
      const { quota, totale } = quotaPoolSulNumero(settings, pool, disponibile3nr);
      if (db >= totale) { scartati.push({ numero, motivo: 'tetto_pool_numero' }); continue; }
      if (settings.poolQuote) {
        const delBucket = quota > 0 ? await deps.contaPoolOggi(numero, pool) : 0;
        if (delBucket === null) { scartati.push({ numero, motivo: 'conteggio_fallito' }); continue; }
        if (delBucket >= quota) { scartati.push({ numero, motivo: 'tetto_pool_bucket' }); continue; }
      }
    }
    if (!pool && db >= settings.tettoNumero) { scartati.push({ numero, motivo: 'tetto_database_numero' }); continue; }
    candidati.push({ numero, databaseOggi: db, apertureOggi: aperture, ordine });
  }
  candidati.sort((a, b) => (a.databaseOggi - b.databaseOggi) || (a.apertureOggi - b.apertureOggi) || (a.ordine - b.ordine));
  if (riapri && giroAperto) candidati.sort((a, b) => Number(eDellaChat(b.numero)) - Number(eDellaChat(a.numero)));

  // Il primo numero da cui almeno una variante in rotazione e' approvata e spedibile.
  let scelto: { numero: string; spedibili: VarianteDatabase[] } | null = null;
  // Pool 3NR: l'approvazione l'ha gia' guardata il giro dei numeri: vince il meno carico.
  if (tre && candidati.length > 0) scelto = { numero: candidati[0].numero, spedibili: [] };
  // Test A/B 3NR (titolare 30/11/2026): la domanda aperta entra solo se approvata su TUTTI
  // i numeri del pool (quindi su tutti gli account), cosi' le due meta' sono confrontabili.
  const sidDomanda = tre ? sidDatabase3nrDomandaDaEnv() : null;
  const domandaPronta = !!sidDomanda && !!scelto && giroCompleto.length > 0
    && (await Promise.all(giroCompleto.map((n) => deps.approvato(sidDomanda, n).catch(() => false)))).every(Boolean);
  for (const c of tre ? [] : candidati) {
    const esiti = await Promise.all(variantiAmmesse.map(async (v) =>
      (await deps.approvato(sidPerVariante[v] as string, c.numero).catch(() => false)) ? v : null));
    const spedibili = esiti.filter((v): v is VarianteDatabase => v !== null);
    if (spedibili.length > 0) { scelto = { numero: c.numero, spedibili }; break; }
    scartati.push({ numero: c.numero, motivo: 'nessun_template_approvato' });
  }
  // Con `riapri_tutti` la chat puo' partire da ogni numero: se non ce n'e' uno e' un "non
  // adesso" che vale per tutti, come per una chat nuova.
  if (!scelto) return riapri && !tutti ? numeroChatNonDisponibile({ scartati }) : nonAperto('nessun_numero', { scartati });
  const cambiaNumero = !!riapri && !eDellaChat(scelto.numero);

  const nata = riapri
    ? { conversationId: riapri.conversationId, waNumber: scelto.numero }
    : await deps.creaChat({
      phone: args.phone, firstName: args.firstName ?? null, email: args.email ?? null, mittente: scelto.numero,
    });
  const { conversationId, waNumber } = nata;
  // La chat e' nata fra il controllo e adesso (due intake insieme) su un altro numero:
  // non e' piu' una chat nuova, e da un altro numero la variante potrebbe non partire.
  if (!riapri && waNumber !== scelto.numero) {
    await deps.log('database_intake_rifiutato', 'warn',
      { ...base, motivo: 'database_chat_esistente', conversationId, numeroChat: waNumber, numeroScelto: scelto.numero },
      `[database] lead ${args.crmLeadId}: la chat ${conversationId} esisteva gia' su ${waNumber}, nessuna apertura`);
    return { tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'chat_nata_nel_frattempo', conversationId };
  }

  const variante3nr = tre ? scegliVariante3nr(conversationId, domandaPronta) : null;
  const variante: VarianteApertura = variante3nr ?? scegliVariante(conversationId, scelto.spedibili) as VarianteDatabase;
  const sid = variante3nr ? (sidVariante3nr(variante3nr) ?? sid3nr) as string : sidPerVariante[variante as VarianteDatabase] as string;
  const nome = templateName(args.firstName);
  // Prima dell'invio: cosi' l'apertura cade DENTRO la cronologia che Marta rilegge.
  const arruolatoAt = new Date(deps.nowMs()).toISOString();

  // Il segno sulla chat PRIMA dell'invio (revisione 11/11/2026): una chat con l'apertura
  // partita ma senza segno verrebbe adottata dal webhook come lead entrante (flusso
  // ordinario, touch, GDO), e un ritento del CRM la leggerebbe come "chat di un altro".
  // Le strade che mandano messaggi saltano gia' le chat database, quindi firmarla prima
  // non fa partire niente. Se l'update non va, non si manda niente.
  // Sulla chat riaperta si ripulisce cio' che la teneva chiusa (esito vecchio, passaggio a
  // una persona, contatore dei nudge): la cronologia del drain riparte da `ai_started_at`,
  // quindi Marta vede la conversazione da qui. L'esito vecchio resta in `event_log`.
  const firmata = await deps.aggiornaChat(conversationId, {
    ai_owner: 'mario',
    ai_status: 'active',
    ai_started_at: arruolatoAt,
    crm_lead_id: args.crmLeadId,
    crm_funnel: FUNNEL_CHAT_DATABASE,
    // `cancel_requested_at`: la disdetta o l'attesa «riscrivo io» della call VECCHIA (PO
    // 12/11/2026) non deve spegnere i promemoria di un appuntamento nuovo preso dopo questa
    // apertura: il cron dei promemoria salta le chat col marcatore.
    ...(riapri ? { bot_outcome: null, bot_outcome_at: null, bot_followups_sent: 0, handed_off_at: null, handed_off_reason: null, cancel_requested_at: null } : {}),
    // `riapri_tutti`: via cio' che terrebbe Marta zitta sulla risposta del lead (fermo
    // manuale, chat "postino" di un GDO, fase del lancio rimasta a meta': il lancio e'
    // finito), e la chat segue il numero da cui parte l'apertura: e' li' che rispondera'.
    ...(riapri && (tutti || tre) ? {
      ai_paused_at: null, gdo_agenda_at: null,
      ...(riapri.stato.lancioInCorso ? { lancio_fase: 'chiuso' } : {}),
    } : {}),
    // La chat segue il numero da cui parte l'apertura: e' li' che rispondera'.
    ...(cambiaNumero ? { wa_number: scelto.numero } : {}),
  });
  if (!firmata) {
    await deps.log('database_intake_rifiutato', 'error', { ...base, motivo: 'database_non_aperto', dettaglio: 'segno_non_scritto', conversationId },
      `[database] lead ${args.crmLeadId}: segno sulla chat ${conversationId} non scritto, nessun invio`);
    return { tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'segno_non_scritto', conversationId };
  }

  // Conta nel tetto del numero come ogni altra apertura (`tetti_numeri`).
  await deps.registraApertura({ numero: scelto.numero, conversationId, crmLeadId: args.crmLeadId });
  const res = await deps.invia({
    conversationId, phone: args.phone, sid, etichetta: `Apertura database ${variante}`,
    from: scelto.numero, nome, testo: testoAperturaDatabase(variante, nome),
  });
  // Una riga per apertura tentata: e' il conteggio dei due tetti database e la base delle
  // statistiche per variante. Conta anche l'invio fallito (il tetto sbaglia per eccesso).
  await deps.log(EVENTO_DATABASE_APERTURA, res.ok ? 'info' : 'error',
    {
      conversationId, numero: scelto.numero, variante, sid, crmLeadId: args.crmLeadId, funnelCrm: args.crmFunnel ?? null, inviato: res.ok,
      riaperta: !!riapri,
      // Il segno che separa le aperture del pool da quelle del marketing nei conteggi.
      ...(pool ? { pool } : {}),
      ...(riapri ? { esitoPrima: riapri.stato.botOutcome, ultimoMessaggioPrimaMs: riapri.stato.ultimoMessaggioMs } : {}),
      ...(cambiaNumero ? { numeroDiverso: true, numeroPrima: riapri!.numero } : {}),
      ...(res.ok ? {} : { error: res.error ?? null }),
    },
    res.ok
      ? `[database] conv ${conversationId}: apertura ${variante} da ${scelto.numero}`
      : `[database] conv ${conversationId}: apertura ${variante} da ${scelto.numero} NON partita (${res.error ?? 'errore'})`);

  return { tipo: 'aperto', ok: res.ok, conversationId, variante, numero: scelto.numero, sid: res.sid, error: res.error, ...(riapri ? { riaperta: true } : {}) };
}

/** Ultime 10 cifre del numero (la chiave persona del CRM); null se ne ha meno di 9. */
export function chiaveTelefono(phone: string | null | undefined): string | null {
  const d = (phone ?? '').replace(/\D/g, '').slice(-10);
  return d.length >= 9 ? d : null;
}

export async function leggiSettingsDatabase(supabase: Supa): Promise<SettingsDatabase> {
  try {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', SETTING_DATABASE_BOT).maybeSingle();
    if (error) return parseSettingsDatabase(null);
    return parseSettingsDatabase((data as { value?: unknown } | null)?.value);
  } catch {
    return parseSettingsDatabase(null);
  }
}

export function depsDatabase(supabase: Supa): DepsDatabase {
  return {
    nowMs: () => Date.now(),
    leggiSettings: () => leggiSettingsDatabase(supabase),
    freno: () => leggiStatoFreno(supabase),
    chatDelNumero: async (phone, opzioni) => {
      try {
        // Lo stesso numero scritto in un altro modo (PO 11/11/2026: `+39 333...` contro
        // `333...`): si cercano tutte le schede con le stesse ultime 10 cifre, e basta una
        // chat su una qualunque di loro. Le schede del bot sono in E.164, quindi il
        // suffisso basta. Il ritento dello stesso intake resta riconoscibile (stesso leadId).
        const chiave = chiaveTelefono(phone);
        const q = supabase.from('leads').select('id');
        const { data: righe, error } = chiave ? await q.like('phone_e164', `%${chiave}`).limit(20) : await q.eq('phone_e164', phone).limit(20);
        if (error) return null;
        const ids = ((righe ?? []) as { id: number }[]).map((r) => r.id);
        if (ids.length === 0) return { esiste: false };
        const { data: convs, error: e2 } = await supabase
          .from('conversations').select('id, crm_lead_id, crm_funnel').in('lead_id', ids).order('id', { ascending: true }).limit(20);
        if (e2) return null;
        const lista = (convs ?? []) as { id: number; crm_lead_id?: string | null; crm_funnel?: string | null }[];
        if (lista.length === 0) return { esiste: false };
        // Prima la chat del giro database (e' quella che rende riconoscibile il ritento).
        let c = lista.find((x) => isChatDatabase(x.crm_funnel)) ?? lista[0];
        // Pool: la chat in cui la persona ci ha scritto per ultima.
        if (opzioni?.pool && !isChatDatabase(c.crm_funnel) && lista.length > 1) {
          const { data: ultimo, error: e3 } = await supabase.from('messages').select('conversation_id')
            .in('conversation_id', lista.map((x) => x.id)).eq('direction', 'in')
            .order('created_at', { ascending: false }).limit(1);
          if (e3) return null;
          const id = ((ultimo ?? []) as { conversation_id: number }[])[0]?.conversation_id;
          c = lista.find((x) => x.id === id) ?? c;
        }
        return { esiste: true, conversationId: c.id, crmLeadId: c.crm_lead_id ?? null, crmFunnel: c.crm_funnel ?? null };
      } catch {
        return null;
      }
    },
    statoChat: async (conversationId) => {
      try {
        const { data: c, error } = await supabase.from('conversations')
          .select('wa_number, ai_paused_at, gdo_agenda_at, lancio_slug, lancio_fase, bot_outcome, bot_outcome_at')
          .eq('id', conversationId).maybeSingle();
        if (error || !c) return null;
        const conv = c as Record<string, string | null>;
        const ultimo = await supabase.from('messages').select('created_at').eq('conversation_id', conversationId)
          .order('created_at', { ascending: false }).limit(1);
        if (ultimo.error) return null;
        // Opt-out: il lead ci ha chiesto di non scrivergli (stesse parole del congedo database).
        const opt = await supabase.from('messages').select('id').eq('conversation_id', conversationId).eq('direction', 'in')
          .or('body.ilike.stop,body.ilike.%non mi interessa%,body.ilike.%non scriv%,body.ilike.%non contatt%,body.ilike.%cancellami%,body.ilike.%rimuovimi%')
          .limit(1);
        if (opt.error) return null;
        const morto = await supabase.from('messages').select('id').eq('conversation_id', conversationId).eq('twilio_error_code', 63024).limit(1);
        if (morto.error) return null;
        const risposto = await supabase.from('messages').select('id').eq('conversation_id', conversationId).eq('direction', 'in').limit(1);
        if (risposto.error) return null;
        // Apertura Black Friday gia' ricevuta (lead BF o giro database): un nostro template che la nomina.
        const bf = await supabase.from('messages').select('id').eq('conversation_id', conversationId).eq('direction', 'out')
          .not('template_sid', 'is', null).ilike('body', '%black friday%').limit(1);
        if (bf.error) return null;
        const ms = (v: string | null | undefined) => (v ? Date.parse(v) : null);
        const ultimoAt = ((ultimo.data ?? []) as { created_at: string }[])[0]?.created_at ?? null;
        return {
          waNumber: conv.wa_number ?? null,
          ultimoMessaggioMs: ms(ultimoAt),
          pausata: !!conv.ai_paused_at,
          chatGdo: !!conv.gdo_agenda_at,
          lancioInCorso: !!conv.lancio_slug && !['chiuso', 'restituito'].includes(conv.lancio_fase ?? ''),
          botOutcome: conv.bot_outcome ?? null,
          botOutcomeMs: ms(conv.bot_outcome_at),
          optOut: (opt.data ?? []).length > 0,
          senzaWhatsapp: (morto.data ?? []).length > 0,
          haRisposto: (risposto.data ?? []).length > 0,
          giaAperturaBf: (bf.data ?? []).length > 0,
        };
      } catch {
        return null;
      }
    },
    contaRiapertureOggi: async () => {
      try {
        const { count, error } = await supabase.from('event_log').select('id', { count: 'exact', head: true })
          .eq('type', EVENTO_DATABASE_APERTURA).eq('payload->>riaperta', 'true').is('payload->>pool', null)
          .gte('created_at', inizioGiornataRoma(new Date()));
        return error || count === null || count === undefined ? null : count;
      } catch {
        return null;
      }
    },
    contaDatabaseOggi: async (numero) => {
      try {
        // Solo il marketing: le aperture dei pool hanno `payload.pool` e la loro quota.
        let q = supabase.from('event_log').select('id', { count: 'exact', head: true }).eq('type', EVENTO_DATABASE_APERTURA)
          .is('payload->>pool', null);
        if (numero) q = q.eq('payload->>numero', numero);
        const { count, error } = await q.gte('created_at', inizioGiornataRoma(new Date()));
        if (error || count === null || count === undefined) return null;
        return count;
      } catch {
        return null;
      }
    },
    contaPoolOggi: async (numero, bucket) => {
      try {
        let q = supabase.from('event_log').select('id', { count: 'exact', head: true })
          .eq('type', EVENTO_DATABASE_APERTURA).not('payload->>pool', 'is', null).eq('payload->>numero', numero);
        if (bucket) q = q.eq('payload->>pool', bucket);
        const { count, error } = await q.gte('created_at', inizioGiornataRoma(new Date()));
        return error || count === null || count === undefined ? null : count;
      } catch {
        return null;
      }
    },
    numeri: () => {
      const primario = numeroPrimario();
      return [...numeriSecondari(), ...(primario ? [primario] : [])];
    },
    tetti: () => getTettiNumeri(supabase),
    statoQualita: () => getStatoQualitaNumeri(supabase),
    apertureOggi: (numero) => apertureMarioOggi(supabase as never, numero),
    // Numero dichiarato su un altro account ma senza le sue credenziali: Twilio
    // risponderebbe 401 a ogni invio (stessa guardia di `scegliMittenteNuovo`).
    credenzialiOk: (numero) => !(eSuAltroAccount(numero) && credenzialiPerMittente(numero)?.sid === process.env.TWILIO_ACCOUNT_SID),
    approvato: (sid, numero) => templateApprovatoSu(sid, numero),
    creaChat: async (a) => {
      const r = await findOrCreateLeadConversation(supabase, {
        phone: a.phone, firstName: a.firstName ?? undefined, email: a.email ?? undefined,
      }, { mittente: a.mittente });
      return { conversationId: r.conversationId, waNumber: r.waNumber };
    },
    registraApertura: (a) => registraAperturaMario(supabase, a),
    invia: (a) => sendTemplateAndLog(supabase, a.conversationId, a.phone, a.sid, a.etichetta, a.from, { '1': a.nome }, a.testo),
    aggiornaChat: async (conversationId, patch) => {
      try {
        const { error } = await supabase.from('conversations').update(patch as never).eq('id', conversationId);
        return !error;
      } catch {
        return false;
      }
    },
    log: async (type, level, payload, message) => {
      await supabase.from('event_log').insert({ type, level, payload: payload as never, message }).then(() => undefined, () => undefined);
    },
  };
}
