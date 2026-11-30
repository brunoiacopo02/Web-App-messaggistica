import type { BotOutcome } from './bot-contract';
import { formatRomeDateTime, romeDayKey, romeHour, romeMinute, sameInstant } from './rome-time';
import { isBookableDate, type BlackoutRange } from './booking-blackout';
import { computeBookingDays } from './booking-slots';
import {
  giorniChiusiCorrenti, isGiornoChiuso, isSoloMattina, ULTIMA_ORA_MATTINA, type GiorniChiusi,
} from './giorni-chiusi';

export type OutcomeArgs = {
  outcome: BotOutcome;
  date?: string;
  note?: string;
  discardReason?: string;
  /** L'ultimo messaggio del lead, testuale. Il "motivo" che il modello produce è una
   *  sintesi: le Conferme hanno chiesto anche le parole vere, per non scoprire al
   *  telefono che la disdetta diceva un'altra cosa. */
  leadWords?: string;
  /** Solo per RICHIAMO su una call già fissata che il bot può spostare: il lead non può nei
   *  giorni della finestra e riscrive lui (PO 12/11/2026). Cambia la nota alle Conferme. */
  riscriveLui?: boolean;
};

export type OutcomeAction =
  | { kind: 'normal' }
  | { kind: 'locked'; outcome: 'NOTA'; note: string; date: null };

/**
 * "SPOSTAMENTO CHIESTO": il lead, con l'appuntamento già fissato, ha chiesto di
 * spostarlo. Condivisa apposta fra il ramo `RICHIAMO` e il ramo `APPUNTAMENTO` di
 * `buildLockedNote` qui sotto: il modello può emettere l'uno o l'altro esito per la
 * STESSA richiesta di spostamento a un turno di distanza. Misurato: la stessa
 * richiesta usciva con due formulazioni diverse a 84 secondi — "alla data indicata
 * (...)" da RICHIAMO, "a ..." da APPUNTAMENTO — due chiavi di dedup diverse, due
 * campanelle alle Conferme per lo stesso fatto (5 lead APPUNTAMENTO colpiti). Un solo
 * costruttore per i due rami chiude il difetto alla radice: da qualunque ramo arrivi,
 * lo stesso fatto produce sempre lo stesso testo.
 *
 * `leadDateIso` è la data che il lead ha chiesto, o `null` se non l'ha detta:
 * IDENTIFICA il fatto — chiedere martedì o chiedere mercoledì sono due richieste
 * diverse — e resta in testa, di proposito: qui non va tolta, a differenza
 * dell'orario "quando è successa la cosa" di `buildBotRipresoNote` più sotto.
 * `inAgenda` è la data già fissata, letta dal DB (`formatRomeDateTime` già applicato
 * dal chiamante): stabile, va in coda.
 */
function buildSpostamentoChiestoNote(leadDateIso: string | null, inAgenda: string | null): string {
  const testa = leadDateIso
    ? `SPOSTAMENTO CHIESTO — il lead ha chiesto di spostare a ${formatRomeDateTime(leadDateIso)}.`
    : `SPOSTAMENTO CHIESTO — il lead ha chiesto di spostare l'appuntamento (nessuna nuova data indicata dal lead).`;
  // "Mantenuto" da solo si legge come "tutto a posto". Chi legge deve sapere che
  // l'appuntamento è ancora lì perché noi non lo spostiamo, e che tocca a loro.
  const coda = inAgenda
    ? `In agenda resta ${inAgenda}: mantenuto finché non lo spostate voi.`
    : 'Appuntamento mantenuto: da spostare voi.';
  return `${testa} ${coda}`;
}

/**
 * "IL LEAD RISCRIVE LUI PER LA NUOVA DATA" (PO 12/11/2026, chat 25906).
 *
 * Il lead chiede di spostare ma nei 3 giorni lavorativi in cui il bot può spostare non
 * può proprio («possiamo fare nella settimana dal 23/11?»). Il bot ha insistito sui giorni
 * della finestra, poi gli ha detto di riscrivere quando sa quando può: in quel momento la
 * call la sposta il bot, con la finestra contata da quel giorno. Lo spostamento "una volta
 * sola" non è consumato e il lead non è una disdetta.
 *
 * Per le Conferme è una nota diversa da «SPOSTAMENTO CHIESTO»: lì tocca a loro spostare,
 * qui NON devono fare niente e non devono chiamarlo per la call vecchia, che il lead ha
 * detto di non poter fare. La testa (fino al primo punto) è fissa: la chiave di dedup del
 * CRM non cambia fra un turno e l'altro; date e parole stanno dopo.
 */
export const NOTA_RISCRIVE_LUI_PREFISSO = 'IL LEAD RISCRIVE LUI PER LA NUOVA DATA';

function buildRiscriveLuiNote(leadDateIso: string | null, inAgenda: string | null): string {
  const testa = `${NOTA_RISCRIVE_LUI_PREFISSO} — nei prossimi giorni non può fare la videochiamata e il bot gli ha detto di riscrivere in chat quando sa quando può: appena riscrive, la sposta il bot.`;
  const vecchia = inAgenda
    ? ` La call di ${inAgenda} non la farà: non chiamatelo per quella e non spostatela voi, non serve fare niente.`
    : ' La call che aveva non la farà: non chiamatelo per quella, non serve fare niente.';
  const quando = leadDateIso ? ` Ha indicato ${formatRomeDateTime(leadDateIso)}, fuori dai giorni in cui il bot può spostare.` : '';
  return `${testa}${vecchia}${quando}`;
}

/**
 * Il lead che doveva riscrivere lui per la nuova data HA RISCRITTO (PO 12/11/2026: «se
 * scrive dopo dobbiamo essere avvisati», sempre). Due testi:
 * - il bot può ancora spostare: nota alle Conferme, così se «Spostato dal bot» non arriva
 *   (non dà la data, il CRM rifiuta) qualcuno lo sa e lo sente;
 * - il bot NON può più spostare (call vecchia passata da oltre 60 giorni, parcheggiato o
 *   esitato dalle Conferme, già spostato, no del CRM): richiesta di contatto a una persona.
 * Le parole del lead in coda: la testa resta fissa per la dedup del CRM.
 */
export const NOTA_ATTESA_RISCRITTO_PREFISSO = 'IL LEAD IN ATTESA HA RISCRITTO';

const PERCHE_NON_SPOSTA: Record<string, string> = {
  call_passata: 'la call vecchia è passata da troppo tempo',
  gia_spostato: 'la call è già stata spostata una volta',
  esito_conferme: "le Conferme hanno già dato un esito o l'hanno parcheggiato",
  gia_presentato: 'risulta già presentato o con un esito del venditore',
  data_cambiata_dal_crm: 'la data è già stata cambiata dalle Conferme',
  spento: 'lo spostamento dal bot è spento',
  tentativo_non_riuscito: 'il tentativo di spostarla non è andato a buon fine',
};

export function buildAttesaRiscrittoNote(input: { puoSpostare: boolean; motivo?: string | null; leadWords?: string }): string {
  const parole = paroleDelLead(input.leadWords);
  const citazione = parole ? ` Parole del lead: "${parole}".` : '';
  if (input.puoSpostare) {
    return `${NOTA_ATTESA_RISCRITTO_PREFISSO} — aveva detto che riscriveva lui per la nuova data e ha riscritto adesso: il bot gli sta facendo scegliere giorno e ora.`
      + ` Se non vi arriva la nota «Spostato dal bot», sentitelo voi per rifissare.${citazione}`;
  }
  const perche = (input.motivo ? PERCHE_NON_SPOSTA[input.motivo] : undefined) ?? 'non è più una call che il bot può spostare';
  return `${NOTA_ATTESA_RISCRITTO_PREFISSO} E IL BOT NON PUÒ SPOSTARLO — aveva detto che riscriveva lui per la nuova data e ha riscritto adesso, ma il bot non può spostare la call (${perche}):`
    + ` va sentito da una persona per rifissare.${citazione}`;
}

/**
 * Costruisce la nota da inviare al CRM quando un lead GIÀ fissato genera un esito
 * successivo. L'esito non declassa: viene tradotto in una nota informativa.
 */
export function buildLockedNote(args: OutcomeArgs, existingDate: string | null): string {
  const inAgenda = existingDate ? formatRomeDateTime(existingDate) : null;
  // Le parole del lead sono la cosa che il CRM ci ha chiesto e che mancava: il "motivo"
  // che mandavamo era la sintesi del modello, cioè una parafrasi. Restano entrambi —
  // la sintesi orienta, la citazione è la prova.
  const parole = paroleDelLead(args.leadWords);
  const citazione = parole ? ` Parole del lead: "${parole}".` : '';
  const extra = args.note && args.note.trim() ? ` ${args.note.trim()}` : '';
  let base: string;
  switch (args.outcome) {
    case 'DA_SCARTARE': {
      // Se disdice, QUANDO: senza la data le Conferme non sanno quale appuntamento
      // stanno per perdere. Quando non ce l'abbiamo lo si dice, invece di tacere.
      const quando = inAgenda ? `appuntamento di ${inAgenda} da annullare` : `appuntamento da annullare (data non nota da noi)`;
      // "Causa:", non "Motivo:": il CRM deduplica una NOTA derivando una chiave dal
      // testo fino a "motivo:" se compare (in qualunque punto, anche a metà, anche
      // senza spazio prima — vedi `neutralizzaMarcatoreMotivo` in `lib/bot-outcome.ts`).
      // Con "Motivo:" qui la chiave si allungherebbe fino a inglobare il motivo dello
      // scarto, che può cambiare fra un turno e l'altro; con "Causa:" la chiave torna a
      // essere la prima frase, che contiene la data in agenda dal DB (stabile).
      base = `DISDETTA — ${quando}. Causa: ${args.discardReason?.trim() || 'non specificato'}.`;
      break;
    }
    case 'INTERROTTO':
      base = `CHAT INTERROTTA — il lead ha smesso di rispondere dopo il fissaggio.` +
        ` Appuntamento mantenuto${inAgenda ? `: ${inAgenda}` : ''}.`;
      break;
    case 'RICHIAMO': {
      // RICHIAMO qui significa "il lead vuole spostare l'appuntamento già fissato".
      // Il prompt, quando il lead non indica una data, mette nel tag la data
      // dell'appuntamento stesso come fallback: se la riportassimo sempre come "data
      // indicata dal lead" le Conferme leggerebbero una richiesta di spostamento verso
      // la data già in agenda, che non ha senso. La mostriamo come "data indicata"
      // solo quando è davvero un istante diverso da quello in agenda: un confronto
      // testuale fallirebbe qui, perché existingDate arriva da Postgres normalizzato in
      // UTC mentre args.date arriva dal tag del modello nel fuso locale imposto dal
      // prompt, quindi lo stesso istante avrebbe quasi sempre due stringhe diverse.
      const leadDate = args.date && !sameInstant(args.date, existingDate) ? args.date : null;
      base = args.riscriveLui
        ? buildRiscriveLuiNote(leadDate, inAgenda)
        : buildSpostamentoChiestoNote(leadDate, inAgenda);
      break;
    }
    case 'NON_RISPOSTO':
      base = `NESSUNA RISPOSTA — nessun riscontro dopo il fissaggio.` +
        ` Appuntamento mantenuto${inAgenda ? `: ${inAgenda}` : ''}.`;
      break;
    case 'APPUNTAMENTO':
      if (args.date && existingDate && !sameInstant(args.date, existingDate)) {
        base = buildSpostamentoChiestoNote(args.date, inAgenda);
      } else {
        base = `RICONFERMA — il lead ha riconfermato l'appuntamento${inAgenda ? ` di ${inAgenda}` : ''}.`;
      }
      break;
    case 'NOTA':
    case 'CONTATTO_UMANO':
      // Non arrivano mai qui come esito IN INGRESSO: sono i due esiti prodotti in
      // USCITA (NOTA dal ramo locked di resolveOutcomeAction, CONTATTO_UMANO da
      // sendOutcome, che lo intercetta prima). Il caso resta per l'esaustività dello
      // switch: senza, TypeScript vede `base` potenzialmente non assegnata.
      base = `AGGIORNAMENTO — appuntamento mantenuto${inAgenda ? `: ${inAgenda}` : ''}.`;
      break;
  }
  return `${base}${extra}${citazione}`.trim();
}

/**
 * La nota per il GDO quando il CRM rifiuta (403) l'APPUNTAMENTO che il bot ha fissato su un
 * lead ancora suo (funnel Professioni su un vecchio lead GDO, `notaSeRifiutato`). La nota
 * "RICONFERMA" di `buildLockedNote` qui non va: senza data in agenda sulla riga non diceva
 * quando, e la data appena fissata si perdeva.
 */
export function buildAppuntamentoRifiutatoNote(args: OutcomeArgs): string {
  const parole = paroleDelLead(args.leadWords);
  const citazione = parole ? ` Parole del lead: "${parole}".` : '';
  const extra = args.note && args.note.trim() ? ` ${args.note.trim()}` : '';
  const quando = args.date && !Number.isNaN(Date.parse(args.date))
    ? `per ${formatRomeDateTime(args.date)}`
    : '(data non letta dalla chat)';
  const base = `CALL FISSATA DAL BOT — il bot ha fissato una call ${quando} in chat. Il lead è vostro, quindi non è entrata come appuntamento: da mettere in agenda voi.`;
  return `${base}${extra}${citazione}`.trim();
}

/**
 * Il lead aveva un appuntamento, quella call è già passata, e adesso in chat ne ha
 * fissato uno NUOVO con una data diversa. Non è uno spostamento: la call vecchia non
 * esiste più (svolta, saltata o scartata dalle Conferme), quindi non c'è un'agenda di
 * qualcun altro da scavalcare.
 *
 * Caso vero, 20/10/2026 (Francesco, 3280187804): call del 25/09 scartata dalle Conferme
 * ("posticipa senza data"); il 18/10 il lead riscrive, il bot gli fissa martedì 20 alle
 * 15:00 e gli dice "ci siamo" — ma con l'esito ancora APPUNTAMENTO al 25/09 la call
 * nuova usciva come NOTA "SPOSTAMENTO CHIESTO ... in agenda resta venerdì 25 settembre",
 * nessuno la metteva in agenda, e alle 15:03 il lead scriveva "che devo fare?".
 *
 * Solo per APPUNTAMENTO: una disdetta o un richiamo su una call passata restano note,
 * come prima. Il CRM accetta già la data nuova su un lead APPOINTMENT (aggiorna
 * `appointmentDate`, riapre lo scarto delle Conferme e le avvisa).
 */
export function isRifissaggioDopoCallPassata(
  current: BotOutcome | null,
  args: Pick<OutcomeArgs, 'outcome' | 'date'>,
  existingDate: string | null,
  nowMs: number,
): boolean {
  if (current !== 'APPUNTAMENTO' || args.outcome !== 'APPUNTAMENTO') return false;
  if (!args.date || !existingDate) return false;
  const vecchia = Date.parse(existingDate);
  if (Number.isNaN(vecchia) || vecchia >= nowMs) return false;
  return !sameInstant(args.date, existingDate);
}

/**
 * Il tag APPUNTAMENTO ri-emesso su una call già fissata, con la STESSA data e ora di
 * quella in agenda. Non è un fatto nuovo: il modello rimette il tag quando il lead
 * scrive «ok», «grazie», «video guardato». Misurato (24-31/10/2026): 166 note
 * «RICONFERMA» al CRM in 7 giorni, ~90% false, 151 su 163 entro 30 minuti dal
 * fissaggio. Da qui (PO, 31/10/2026) al CRM non parte più niente: resta solo l'evento
 * `riconferma_non_inviata` nel registro del bot, per misurarlo.
 *
 * Solo stessa data certa su entrambi i lati: una data diversa è uno spostamento (nota
 * SPOSTAMENTO CHIESTO o rifissaggio dopo una call passata), e senza una delle due date
 * non si può dire che sia la stessa call.
 */
export function isRiconfermaStessaData(
  args: Pick<OutcomeArgs, 'outcome' | 'date'>,
  existingDate: string | null,
): boolean {
  if (args.outcome !== 'APPUNTAMENTO' || !args.date || !existingDate) return false;
  return sameInstant(args.date, existingDate);
}

/**
 * Decide cosa fare con un esito in arrivo dato l'esito corrente della conversazione.
 * Se la conversazione è già APPUNTAMENTO l'esito è terminale: 'locked' (nota, niente
 * declassamento). Altrimenti 'normal' (comportamento standard). Unica eccezione: il
 * nuovo appuntamento dopo una call già passata (`isRifissaggioDopoCallPassata`).
 */
export function resolveOutcomeAction(
  current: BotOutcome | null,
  args: OutcomeArgs,
  existingDate: string | null,
  nowMs: number = Date.now(),
): OutcomeAction {
  if (isRifissaggioDopoCallPassata(current, args, existingDate, nowMs)) return { kind: 'normal' };
  if (current === 'APPUNTAMENTO') {
    // Giorno e ora di una call gia' fissata non li muove il bot, nemmeno quando il lead
    // gli detta la data nuova: fra il 28/08 e il 04/09 il bot ha spostato 28
    // appuntamenti da solo, a volte due volte nello stesso minuto, dando al lead un
    // orario che l'agenda di chi lo chiama non conosceva. Adesso lo spostamento e' una
    // NOTA ("SPOSTAMENTO CHIESTO ... mantenuto finche' non lo spostate voi") e in chat
    // il lead viene rimandato alla chiamata di preselezione, dove l'orario si decide
    // con chi ha l'agenda vera.
    return { kind: 'locked', outcome: 'NOTA', note: buildLockedNote(args, existingDate), date: null };
  }
  return { kind: 'normal' };
}

/**
 * Oltre questo orizzonte una data di richiamo non è più un appuntamento telefonico: è
 * un numero che il modello ha tirato fuori da "più avanti". ~6 mesi.
 */
export const RICHIAMO_ORIZZONTE_MS = 183 * 24 * 3600_000;

export type MotivoDataNonUsabile = 'assente' | 'illeggibile' | 'passato' | 'oltre_orizzonte';
export type RichiamoCheck = { ok: true } | { ok: false; motivo: MotivoDataNonUsabile };

/**
 * La data di un RICHIAMO è utilizzabile? `isoWithOffset` valida il FORMATO; qui si
 * guarda la plausibilità, che è la cosa che mancava: una data nel passato o a due anni
 * da oggi passa il formato e finisce in agenda a un commerciale.
 */
export function checkDataRichiamo(date: string | undefined, nowMs: number): RichiamoCheck {
  if (!date || !date.trim()) return { ok: false, motivo: 'assente' };
  const t = Date.parse(date);
  if (Number.isNaN(t)) return { ok: false, motivo: 'illeggibile' };
  if (t < nowMs) return { ok: false, motivo: 'passato' };
  if (t - nowMs > RICHIAMO_ORIZZONTE_MS) return { ok: false, motivo: 'oltre_orizzonte' };
  return { ok: true };
}

/** Fascia in cui Fenice fissa le call, ora di Roma, estremi inclusi (l'ultimo slot è
 *  alle 21:00). Sta scritta anche nel prompt, in `bookingSlotsContext`. */
export const APPUNTAMENTO_ORA_MIN = 9;
export const APPUNTAMENTO_ORA_MAX = 21;

export type MotivoAppuntamentoNonFissabile =
  | 'assente'
  | 'illeggibile'
  | 'passato'
  | 'domenica'
  | 'giorno_chiuso'
  | 'fuori_fascia'
  | 'solo_mattina'
  | 'fuori_finestra';
export type AppuntamentoCheck = { ok: true } | { ok: false; motivo: MotivoAppuntamentoNonFissabile };

/**
 * La data di un APPUNTAMENTO è fissabile davvero?
 *
 * Le regole su giorni e orari vivevano solo nel prompt, dentro `bookingSlotsContext`:
 * valevano finché era il bot a proporre il giorno, e cadevano appena era il lead a
 * proporlo. Il 24/08/2026, sui dati: 27 call finite dentro la chiusura di ferragosto
 * (15 fissate a blocco già attivo) e 3 a mezzanotte. Una call in un giorno o a un'ora
 * in cui non c'è nessuno arriva alle Conferme e al venditore come se fosse vera.
 *
 * Il giorno e l'ora si leggono SEMPRE in ora di Roma: un tag "T22:00" senza offset è
 * mezzanotte italiana, non le 22.
 *
 * `bookingDays` sono i due giorni ('YYYY-MM-DD') che il modello ha visto nel prompt di
 * QUEL turno. Vanno passati sempre che si possa: senza, la finestra si ricalcola qui e
 * dopo la mezzanotte non è più la stessa (vedi sotto). Chi non li ha — la route di recupero
 * manuale, i cron — non perde la guardia: si ricade sul calcolo.
 */
export function checkDataAppuntamento(
  date: string | undefined,
  nowMs: number,
  ranges: BlackoutRange[],
  bookingDays?: readonly string[] | null,
  gc: GiorniChiusi = giorniChiusiCorrenti(),
): AppuntamentoCheck {
  if (!date || !date.trim()) return { ok: false, motivo: 'assente' };
  const t = Date.parse(date);
  if (Number.isNaN(t)) return { ok: false, motivo: 'illeggibile' };
  if (t < nowMs) return { ok: false, motivo: 'passato' };

  const quando = new Date(t);
  const giorno = romeDayKey(quando);
  // romeDayKey dà 'YYYY-MM-DD' del giorno italiano: parsarlo a mezzogiorno UTC evita
  // che il giorno della settimana slitti col fuso.
  if (new Date(`${giorno}T12:00:00Z`).getUTCDay() === 0) return { ok: false, motivo: 'domenica' };
  if (!isBookableDate(giorno, ranges)) return { ok: false, motivo: 'giorno_chiuso' };
  // Festivi (titolare 30/11/2026, `app_settings.giorni_chiusi`): chiusi come la chiusura
  // lunga, anche se il giorno sta nei due che il modello aveva davanti.
  if (isGiornoChiuso(giorno, gc)) return { ok: false, motivo: 'giorno_chiuso' };

  const ora = romeHour(quando);
  if (ora < APPUNTAMENTO_ORA_MIN || ora > APPUNTAMENTO_ORA_MAX) return { ok: false, motivo: 'fuori_fascia' };
  // 24 e 31/12: solo la mattina, l'ultima call parte alle 13:00 (fascia «la mattina»).
  if (isSoloMattina(giorno, gc) && ora * 60 + romeMinute(quando) > ULTIMA_ORA_MATTINA * 60) {
    return { ok: false, motivo: 'solo_mattina' };
  }

  // La finestra è "domani + dopodomani": un appuntamento fuori di lì l'agenda vera non
  // lo regge. La regola stava solo nel prompt e il modello la violava: 32 call su 251
  // fissate fuori finestra a settembre.
  //
  // I giorni sono quelli che il modello ha visto nel blocco SLOT APPUNTAMENTO
  // DISPONIBILI quando ha scritto al lead, non un secondo calcolo fatto adesso:
  // `computeBookingDays` ruota l'ancora a mezzanotte (fino al 25/10/2026 alle 20:00),
  // quindi il bot che alle 23:50 promette "domani alle 20" e il lead che risponde alle
  // 00:10 cadono su due finestre diverse, e la call promessa in chat verrebbe scartata. Quando i giorni non
  // arrivano (chiamanti fuori dal drain: recupero manuale, cron) si ricalcola qui:
  // meglio la finestra di adesso che nessun controllo.
  const finestra =
    bookingDays && bookingDays.length > 0
      ? bookingDays
      : (({ day1, day2 }) => [day1.date, day2.date])(computeBookingDays(new Date(nowMs), ranges, undefined, gc));
  if (!finestra.includes(giorno)) return { ok: false, motivo: 'fuori_finestra' };

  return { ok: true };
}

/**
 * Il tag APPUNTAMENTO di questo turno verrà scartato dalla guardia? Stessa decisione di
 * `sendOutcome` (prima `resolveOutcomeAction`, poi `checkDataAppuntamento` solo sul
 * fissaggio vero), fatta PRIMA di mandare il testo al lead: se la data non passa, il
 * lead non deve leggere «ci siamo» per una call che in agenda non entrerà.
 * `null` = nessuno scarto (o non è un fissaggio).
 */
export function motivoScartoAppuntamento(input: {
  current: BotOutcome | null;
  outcome: BotOutcome | undefined;
  date: string | undefined;
  existingDate: string | null;
  nowMs: number;
  ranges: BlackoutRange[];
  bookingDays?: readonly string[] | null;
}): MotivoAppuntamentoNonFissabile | null {
  if (input.outcome !== 'APPUNTAMENTO') return null;
  const action = resolveOutcomeAction(
    input.current,
    { outcome: 'APPUNTAMENTO', date: input.date },
    input.existingDate,
    input.nowMs,
  );
  if (action.kind !== 'normal') return null;
  const check = checkDataAppuntamento(input.date, input.nowMs, input.ranges, input.bookingDays);
  return check.ok ? null : check.motivo;
}

/** Unisce più elenchi di giorni 'YYYY-MM-DD' senza doppioni (ordine di arrivo). */
export function unisciGiorni(...liste: (readonly string[] | null | undefined)[]): string[] {
  return [...new Set(liste.flatMap((l) => l ?? []))];
}

/** Il testo che il lead riceve al posto del «ci siamo» quando la data viene scartata:
 *  niente conferma, e la segnalazione `conferma_senza_appuntamento` parte nello stesso
 *  momento verso chi lo ricontatta. */
export const TESTO_DATA_DA_VERIFICARE =
  'Grazie! Su quel giorno e orario devo fare una verifica in agenda prima di confermartelo: ti ricontatta una collega per sistemarlo insieme';

const DETTAGLIO_APPUNTAMENTO: Record<MotivoAppuntamentoNonFissabile, string> = {
  assente: 'il tag non portava nessuna data',
  illeggibile: 'la data non era leggibile',
  passato: 'la data era già passata',
  domenica: 'cadeva di domenica, quando non fissiamo',
  giorno_chiuso: 'cadeva in un giorno di chiusura',
  fuori_fascia: `era fuori dalla fascia ${APPUNTAMENTO_ORA_MIN}:00-${APPUNTAMENTO_ORA_MAX}:00`,
  solo_mattina: `cadeva di pomeriggio in un giorno in cui fissiamo solo la mattina (entro le ${ULTIMA_ORA_MATTINA}:00)`,
  fuori_finestra: 'era fuori dai due giorni che possiamo proporre',
};

/**
 * La nota che parte al posto dell'appuntamento scartato. Deve dire in testa che
 * l'appuntamento NON c'è: se le Conferme leggessero "appuntamento" chiamerebbero un
 * lead che non aspetta nessuna call.
 *
 * `appuntamentoInAgenda` cambia la nota da cima a fondo, e non è un dettaglio: la
 * guardia scatta anche sullo SPOSTAMENTO di una call già presa. Lì "in agenda non c'è
 * niente" è falso e pericoloso — chi legge cancella un appuntamento vivo, e il lead ci
 * si presenta credendo di averlo spostato.
 */
export function buildAppuntamentoNonFissabileNote(input: {
  motivo: MotivoAppuntamentoNonFissabile;
  dataScartata?: string;
  leadWords?: string;
  /** L'appuntamento che il lead HA GIÀ e che resta dov'è (ISO dal DB). */
  appuntamentoInAgenda?: string | null;
  /** Il drain ha fermato il «ci siamo»: in chat la conferma NON è partita. */
  confermaNonMandata?: boolean;
}): string {
  const parole = paroleDelLead(input.leadWords);
  const citazione = parole ? ` Parole del lead: "${parole}".` : '';
  const leggibile = (d: string | null | undefined) =>
    d && !Number.isNaN(Date.parse(d)) ? formatRomeDateTime(d) : null;
  const quandoChiesto = leggibile(input.dataScartata);
  const quando = quandoChiesto ? ` (${quandoChiesto})` : '';
  const inAgenda = leggibile(input.appuntamentoInAgenda);

  // Spostamento di una call che esiste: la data vecchia è la cosa più importante della
  // nota, perché è quella a cui il lead NON si presenterà.
  //
  // La testa (prima frase, fino al primo punto) è quello che il CRM usa per deduplicare
  // i re-invii della stessa nota sullo stesso lead entro 15 minuti: deve restare
  // IDENTICA fra un tentativo e l'altro, quindi qui dentro non può esserci la data
  // RICHIESTA dal lead (arriva dal modello e può cambiare turno per turno) — solo
  // `appuntamentoInAgenda`, che viene dal DB ed è stabile.
  if (input.appuntamentoInAgenda) {
    const testa = inAgenda
      ? `SPOSTAMENTO NON REGISTRATO — in agenda resta ${inAgenda}, e non è stato spostato niente.`
      : `SPOSTAMENTO NON REGISTRATO — l'appuntamento che aveva resta in agenda, e non è stato spostato niente.`;
    return (
      `${testa} Il bot stava per spostare la call${quando} ma ` +
      `${DETTAGLIO_APPUNTAMENTO[input.motivo]}. Il lead può aver ricevuto in chat la ` +
      `conferma del nuovo giorno e credere di averlo spostato: NON cancellate ` +
      `l'appuntamento, ricontattatelo per rimettervi d'accordo su giorno e ora.${citazione}`
    );
  }

  // Il modello, quando emette il tag, ha già detto al lead che la call è presa: la
  // guardia ferma la scrittura, non la frase già mandata in chat. La nota deve dirlo,
  // altrimenti chi legge crede che il lead sia solo da richiamare.
  //
  // Stessa ragione di sopra: la testa non porta la data richiesta (instabile), solo il
  // motivo dello scarto (stabile, è sempre lo stesso per lo stesso fatto). La data
  // richiesta, quando c'è, segue dopo il primo punto.
  const dataRichiesta = quandoChiesto ? ` Data richiesta dal lead: ${quandoChiesto}.` : '';
  return (
    `APPUNTAMENTO NON FISSATO — il bot stava per fissare una call ma ` +
    `${DETTAGLIO_APPUNTAMENTO[input.motivo]}: in agenda non c'è niente.` +
    `${dataRichiesta}` +
    (input.confermaNonMandata
      ? ' In chat NON gli abbiamo confermato niente (gli abbiamo scritto che lo ricontatta una collega): va ricontattato per concordare giorno e ora.'
      : ' Il lead potrebbe aver ricevuto una conferma in chat: va ricontattato per concordare giorno e ora.') +
    citazione
  );
}

const DETTAGLIO_MOTIVO: Record<MotivoDataNonUsabile, string> = {
  assente: 'ma non ha indicato quando',
  illeggibile: 'ma non ha indicato quando in modo utilizzabile',
  passato: 'ma la data raccolta è nel passato e non è utilizzabile',
  oltre_orizzonte: 'ma la data raccolta è troppo lontana per essere quella vera',
};

/** Oltre questa lunghezza una citazione smette di essere leggibile al volo. */
const MAX_PAROLE_LEAD = 400;

/**
 * Le parole del lead pronte per una nota: a-capo e spazi doppi via, taglio su confine
 * di parola. Le note le leggono le Conferme pochi minuti prima di chiamare il cliente,
 * quindi devono stare su una riga e finire dove finisce un pensiero.
 */
export function paroleDelLead(testo: string | undefined, max = MAX_PAROLE_LEAD): string | null {
  const pulito = (testo ?? '').replace(/\s+/g, ' ').trim();
  if (!pulito) return null;
  if (pulito.length <= max) return pulito;
  const tagliato = pulito.slice(0, max);
  const ultimoSpazio = tagliato.lastIndexOf(' ');
  const base = ultimoSpazio > max * 0.6 ? tagliato.slice(0, ultimoSpazio) : tagliato;
  return `${base.trimEnd()}…`;
}

/**
 * La nota del CONTATTO_UMANO. Il CRM la mostra alle Conferme: il fatto in testa, poi
 * le parole del lead. La richiesta non si parafrasa mai — "vuole assistenza" e "voglio
 * disdire e parlare con un responsabile" non sono la stessa cosa, e chi chiama deve
 * sapere quale delle due ha davanti.
 */
export function buildContattoUmanoNote(input: { leadWords?: string; motivo?: string }): string {
  const parole = paroleDelLead(input.leadWords);
  const motivo = input.motivo?.replace(/\s+/g, ' ').trim();
  const coda = parole
    ? ` Parole del lead: "${parole}".`
    : ' Il lead ha chiesto esplicitamente di parlare con una persona.';
  const contesto = motivo ? ` Contesto: ${motivo}.` : '';
  return `RICHIESTA DI PARLARE CON UNA PERSONA — il bot si è fatto da parte.${coda}${contesto}`;
}

/**
 * Scrive su WhatsApp qualcuno che alla call c'è già andato, o che ha già comprato. Il bot
 * si toglie di mezzo — non è una conversazione da prequalifica — ma il silenzio sarebbe
 * peggio: quella persona ha scritto e merita una risposta da chi la segue davvero.
 */
export function buildScriveDopoLaCallNote(input: { leadWords?: string; cliente: boolean }): string {
  const parole = paroleDelLead(input.leadWords);
  const chi = input.cliente
    ? 'UN CLIENTE HA SCRITTO IN CHAT'
    : 'HA SCRITTO CHI SI È GIÀ PRESENTATO ALLA CALL';
  const coda = parole ? ` Parole del lead: "${parole}".` : '';
  return (
    `${chi} — il bot si è tolto di mezzo perché non è una conversazione da prequalifica, ` +
    'e la chat aspetta una persona.' + coda
  );
}

/**
 * Il lead aveva detto sì a un giorno e un'ora — o aveva compilato il form — e
 * l'appuntamento al CRM non è mai arrivato. Fino al 29/08/2026 una chat così tornava
 * indietro come "interrotta" e basta: in agosto è successo 49 volte, e su una di quelle
 * (Giulia, «si esatto confermo mercoledì 19 alle 12») il sì era nero su bianco.
 *
 * La nota dice il fatto e riporta le parole, perché chi legge decida se telefonare: non
 * fissa niente da sola, e la chat resta restituita come prima.
 */
export function buildConfermaPersaNote(input: { leadWords?: string; stage?: string }): string {
  const parole = paroleDelLead(input.leadWords);
  const dove = input.stage?.replace(/\s+/g, ' ').trim();
  const coda = parole ? ` Parole del lead: "${parole}".` : '';
  const contesto = dove ? ` La chat si è fermata ${dove}.` : '';
  return (
    "AVEVA CONFERMATO E L'APPUNTAMENTO NON C'È — il lead ha detto sì a un giorno e un'ora " +
    '(o ha completato il form) ma da noi non è mai partito nessun appuntamento, quindi ' +
    'in agenda non esiste.' + coda + contesto + " Vale una telefonata: il sì c'era già."
  );
}

/**
 * La nota di chi ha risposto DOPO il terzo tentativo di chiamata. È un caso diverso dal
 * `CONTATTO_UMANO` normale e la nota deve dirlo: il bot non si è fatto da parte, e
 * soprattutto dall'altra parte quel lead è già stato scartato in automatico dal terzo
 * NR. Chi legge deve capire in una riga che c'è un lead da RIAPRIRE, non da richiamare
 * come tutti gli altri.
 */
export function buildRispostaPostNrNote(input: { leadWords?: string; quandoNrIso: string }): string {
  const parole = paroleDelLead(input.leadWords);
  const coda = parole ? ` Parole del lead: "${parole}".` : '';
  return (
    'IL LEAD HA RISPOSTO DOPO IL TERZO TENTATIVO DI CHIAMATA — gli avevamo scritto ' +
    `${formatRomeDateTime(input.quandoNrIso)} dicendogli che senza una risposta ` +
    "l'appuntamento sarebbe stato annullato, e lui ha risposto." +
    `${coda} Da riaprire dalle Conferme: l'appuntamento è ancora recuperabile.`
  );
}

/**
 * Il lead era già stato restituito al CRM (esito non APPUNTAMENTO) e ha riscritto su
 * WhatsApp. Decisione del PO (31/10/2026): se il lead è arrivato al GDO ormai è suo. Il
 * bot può continuare a rispondere, ma la nota NON dice più di aspettare il bot né di non
 * chiamarlo: prima diceva «Non chiamatelo a mano finché non vi arriva un nuovo esito dal
 * bot», e quell'esito non arrivava mai (il CRM rifiuta con 403 gli esiti non
 * APPUNTAMENTO su un lead che non è più di un account bot, e il bot chiude in silenzio).
 *
 * Il prefisso «IL BOT HA RIPRESO LA CHAT» NON si tocca: il CRM riconosce la nota da lì
 * (`isNotaBotRipreso` in src/lib/bot-fissatore/ripresaChat.ts, regex ancorata all'inizio)
 * e su un lead aperto e senza GDO lo manda subito ai ridati come chat interrotta.
 *
 * Le parole del lead stanno in testa: identificano IL FATTO (due messaggi diversi sono
 * due fatti diversi; lo stesso messaggio re-inviato dà la stessa chiave di dedup CRM,
 * che si taglia al primo punto). L'orario di invio e l'esito precedente vanno in coda,
 * dove un valore che cambia non spacca la chiave. Il tetto di una nota ogni 6 ore per
 * conversazione sta nel chiamante (`lib/bot-riscritto.ts`).
 */
export function buildBotRipresoNote(input: {
  esitoPrecedente: string;
  quandoIso: string;
  leadWords?: string;
}): string {
  const parole = paroleDelLead(input.leadWords);
  const testa = parole
    ? `IL BOT HA RIPRESO LA CHAT — IL LEAD HA RISCRITTO SU WHATSAPP: «${parole}».`
    : `IL BOT HA RIPRESO LA CHAT — IL LEAD HA RISCRITTO SU WHATSAPP (messaggio senza testo).`;
  return (
    `${testa} Il lead è vostro: richiamatelo. ` +
    `Ve lo avevamo restituito come ${input.esitoPrecedente}; ha riscritto ${formatRomeDateTime(input.quandoIso)}.`
  );
}

/**
 * La nota che parte al posto di un RICHIAMO con una data che non ci fidiamo a mandare.
 * Nessuna data dentro, di proposito: si riportano le parole del lead e si dice
 * esplicitamente che giorno e ora sono da concordare. La data scartata viaggia
 * nell'event_log, dove serve a noi e non confonde il commerciale.
 */
export function buildRichiamoSenzaDataNote(input: {
  motivo: MotivoDataNonUsabile;
  leadWords?: string;
}): string {
  const parole = paroleDelLead(input.leadWords);
  const citazione = parole ? ` Parole del lead: "${parole}".` : '';
  return (
    `DA RICHIAMARE — giorno e ora da concordare: il lead ha chiesto di essere ` +
    `ricontattato ${DETTAGLIO_MOTIVO[input.motivo]}.${citazione}`
  );
}

/**
 * Questo esito, su un lead con l'appuntamento GIÀ fissato, è una richiesta di
 * disdetta o di spostamento? Serve a spegnere gli automatismi (promemoria, solleciti)
 * senza toccare `bot_outcome`, che resta terminale.
 * INTERROTTO e NON_RISPOSTO no: lì il lead non ha chiesto niente, è sparito.
 */
export function isRichiestaDisdetta(outcome: BotOutcome): boolean {
  return outcome === 'DA_SCARTARE' || outcome === 'RICHIAMO';
}
