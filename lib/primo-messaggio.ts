import { funnelDaPrimoMessaggio } from './persona';
import { isMarkerBlackFriday, PROVENIENZA_BLACK_FRIDAY } from './black-friday';
import { isMarkerProfessioni, riconosciProfessione, PROVENIENZA_PROFESSIONI, type SlugProfessione } from './professioni';
import { isMarkerAumentoPrezzi, PROVENIENZA_AUMENTO_PREZZI } from './aumento-prezzi';

/**
 * Chi ci scrive per primo sul numero Fenice arriva da tre porte, e le tre non devono
 * mai confondersi (vincolo del PO, 14/09: "i lead di Telegram che scrivono sono roba
 * molto diversa"):
 *
 *  - il link del canale Telegram, che consegna una frase precompilata → TELEGRAM,
 *    flusso Mario standard, lead entrante normale sul CRM;
 *  - il pulsante WhatsApp mostrato la sera del webinar (spec lancio §6.3) → la chat
 *    entra nel lancio in fase `post_pitch`; se nasce adesso, il CRM la crea nel bucket
 *    del lancio;
 *  - il link "professione dello Sviluppatore AI" (PO 24/09/2026) → la chat entra nel
 *    lancio gia' in fase `chiuso`, cioe' Mario standard col video della live, e sul CRM
 *    nasce nel bucket del lancio (stessa provenienza del pulsante);
 *  - il funnel Professioni (PO 14/10/2026): la landing manda "scheda del corso" con il
 *    nome della professione → PROFESSIONI, Mario standard col corso scelto (lib/professioni.ts);
 *  - il funnel Black Friday (PO 06/11/2026): la frase dell'email "offerta Black Friday"
 *    → BLACK FRIDAY, Mario con la nota dell'offerta (lib/black-friday.ts), solo a funnel acceso;
 *  - il link "prima dell'aumento dei prezzi" (titolare 30/11/2026) → AUMENTO PREZZI, Mario
 *    standard con la nota sull'aumento (lib/aumento-prezzi.ts);
 *  - tutto il resto → INBOUND, Mario standard.
 *
 * La provenienza Telegram si legge dal PRIMO inbound della conversazione (chi riscrive
 * dopo giorni non cambia porta) OPPURE dall'inbound CORRENTE, se contiene la stessa
 * frase: un lead che ha scritto altro all'apertura e poi manda la frase del canale (un
 * "avanti e indietro" fra bot diversi, o un incollato in ritardo) resta comunque
 * TELEGRAM — e non deve MAI confondersi con INBOUND o col lancio (vincolo PO 14/09).
 * Il pulsante invece scatta SOLO sull'inbound CORRENTE, e vince su tutto: il lead della
 * lista d'attesa ha la chat aperta da settimane (magari con un primo inbound Telegram),
 * e la preme la sera del 5 — e' quel messaggio che conta, non il primo.
 */

export const PROVENIENZA_LANCIO_WEBDEV = 'Lancio Web Dev AI' as const;

/** Testo precompilato del link wa.me del pulsante (spec §6.3). Cambiarlo qui = cambiarlo nella pagina. */
export const TESTO_PULSANTE_WEBINAR = 'Ho seguito la live Web Developer AI e voglio saperne di più 🚀';

/** Marker del pulsante (spec §6.3). Sul nome della live, non sull'intera frase: un
 *  lead che aggiunge una riga o perde l'emoji resta riconosciuto. */
export const MARKER_PULSANTE_WEBINAR = /live web developer ai/i;

/** Testo precompilato del link wa.me "professione dello Sviluppatore AI" (PO 24/09/2026). */
export const TESTO_LINK_SVILUPPATORE = 'Ciao, ho visto la professione dello Sviluppatore AI e vorrei più informazioni';

/** Marker del link: la parte che la persona difficilmente tocca, non l'intera frase. */
export const MARKER_LINK_SVILUPPATORE = /professione dello sviluppatore ai/i;

/** `conversations.lancio_ingresso` di chi entra dal link (accanto a 'lista' e 'pulsante_webinar'). */
export const LANCIO_INGRESSO_LINK_SVILUPPATORE = 'link_sviluppatore' as const;

export type ProvenienzaLeadEntrante = 'TELEGRAM' | 'INBOUND' | typeof PROVENIENZA_LANCIO_WEBDEV | typeof PROVENIENZA_PROFESSIONI | typeof PROVENIENZA_BLACK_FRIDAY | typeof PROVENIENZA_AUMENTO_PREZZI;

export type EsitoPrimoMessaggio =
  | { tipo: 'telegram'; provenienza: 'TELEGRAM' }
  | { tipo: 'inbound'; provenienza: 'INBOUND' }
  | { tipo: 'lancio_pulsante'; provenienza: typeof PROVENIENZA_LANCIO_WEBDEV }
  | { tipo: 'lancio_link'; provenienza: typeof PROVENIENZA_LANCIO_WEBDEV }
  | { tipo: 'professioni'; provenienza: typeof PROVENIENZA_PROFESSIONI; professione: SlugProfessione | null }
  | { tipo: 'black_friday'; provenienza: typeof PROVENIENZA_BLACK_FRIDAY }
  | { tipo: 'aumento_prezzi'; provenienza: typeof PROVENIENZA_AUMENTO_PREZZI };

export function isMarkerPulsanteWebinar(body: string | null | undefined): boolean {
  return MARKER_PULSANTE_WEBINAR.test(body ?? '');
}

export function isMarkerLinkSviluppatore(body: string | null | undefined): boolean {
  return MARKER_LINK_SVILUPPATORE.test(body ?? '');
}

/**
 * A questo lead va mandato il riaggancio di Marta ("ci eravamo persi a meta' discorso")?
 *
 * No a chi e' arrivato dal pulsante del webinar: quella chat entra nel lancio, e a
 * rispondergli ci pensa il turno del lancio nel drain. Il riaggancio di Marta sopra un
 * lead del lancio sarebbe una seconda voce sulla stessa persona, per giunta con un testo
 * che col webinar non c'entra niente.
 */
export function vaRiagganciato(esito: EsitoPrimoMessaggio): boolean {
  return esito.tipo !== 'lancio_pulsante';
}

export function classificaPrimoMessaggio(input: {
  primoInbound: string | null | undefined;
  inboundCorrente: string | null | undefined;
  /**
   * L'interruttore `lancio_pulsante_attivo` (lib/lancio-settings.ts). Spento, il marker
   * del pulsante vale come assente: quella persona e' un inbound come un altro, e la
   * classificazione torna a essere quella di prima del lancio. Default acceso: chi
   * ragiona solo sui testi (i test del modulo) non deve passarlo.
   */
  pulsanteAttivo?: boolean;
  /**
   * Il funnel Black Friday e' acceso (`funnelBlackFridayAttivo`, lib/black-friday.ts)?
   * Spento, la frase vale come assente. Default spento: chi non lo passa non lo accende.
   */
  blackFridayAttivo?: boolean;
}): EsitoPrimoMessaggio {
  if ((input.pulsanteAttivo ?? true) && isMarkerPulsanteWebinar(input.inboundCorrente)) {
    return { tipo: 'lancio_pulsante', provenienza: PROVENIENZA_LANCIO_WEBDEV };
  }
  // Il link non ha interruttore: e' una pubblicita' che gira da subito. Primo O corrente,
  // come Telegram: chi manda "ciao" e poi incolla la frase e' arrivato comunque da li'.
  if (isMarkerLinkSviluppatore(input.inboundCorrente) || isMarkerLinkSviluppatore(input.primoInbound)) {
    return { tipo: 'lancio_link', provenienza: PROVENIENZA_LANCIO_WEBDEV };
  }
  // Funnel Black Friday (PO 06/11/2026): primo O corrente, come il link, e prima delle
  // Professioni (e' la richiesta piu' recente se il lead le ha scritte entrambe).
  if ((input.blackFridayAttivo ?? false)
    && (isMarkerBlackFriday(input.inboundCorrente) || isMarkerBlackFriday(input.primoInbound))) {
    return { tipo: 'black_friday', provenienza: PROVENIENZA_BLACK_FRIDAY };
  }
  // Funnel Professioni (PO 14/10/2026): primo O corrente, come il link. Il corso si legge
  // dal messaggio che contiene la frase; senza corso riconosciuto Mario chiede quale.
  const frase = isMarkerProfessioni(input.inboundCorrente) ? input.inboundCorrente
    : isMarkerProfessioni(input.primoInbound) ? input.primoInbound : null;
  if (frase) {
    return { tipo: 'professioni', provenienza: PROVENIENZA_PROFESSIONI, professione: riconosciProfessione(frase) };
  }
  // Link "prima dell'aumento dei prezzi" (titolare 30/11/2026): primo O corrente, come gli
  // altri link, senza interruttore. Dopo i funnel con un flusso proprio: e' Mario standard.
  if (isMarkerAumentoPrezzi(input.inboundCorrente) || isMarkerAumentoPrezzi(input.primoInbound)) {
    return { tipo: 'aumento_prezzi', provenienza: PROVENIENZA_AUMENTO_PREZZI };
  }
  // OR e non solo il primo: un Telegram scritto ORA (dopo un primo messaggio diverso)
  // deve restare TELEGRAM tanto quanto un Telegram scritto all'apertura — altrimenti
  // due lead con la stessa identica frase in mano finirebbero su funnel diversi solo
  // per l'ordine in cui l'hanno scritta.
  const isTelegram =
    funnelDaPrimoMessaggio(input.primoInbound) === 'TELEGRAM' ||
    funnelDaPrimoMessaggio(input.inboundCorrente) === 'TELEGRAM';
  return isTelegram
    ? { tipo: 'telegram', provenienza: 'TELEGRAM' }
    : { tipo: 'inbound', provenienza: 'INBOUND' };
}
