/**
 * Funnel "Aumento prezzi" (titolare 30/11/2026). Il marketing distribuisce un link wa.me sul
 * 3199 con la frase "Vorrei maggiori info sui Percorsi di Fenice Academy prima dell'aumento
 * dei prezzi": il lead scrive per primo e sul CRM nasce nel funnel "AUMENTO PREZZI".
 *
 * Il comportamento di Mario resta quello di SEMPRE (evergreen: qualifica, call, video e
 * passaggi soliti): niente offerta speciale, niente VSL del Black Friday. L'unica aggiunta e'
 * una nota di contesto: se il lead chiede di quanto aumentano i prezzi, Mario dice solo
 * "di circa mille euro a percorso", senza cifre precise, prezzi o date.
 *
 * Nessuna colonna nuova, come per il Black Friday: la chat e' del funnel se e' stata adottata
 * con quella provenienza (`crm_funnel`) oppure se nella cronologia c'e' un messaggio del lead
 * con la frase del link.
 */
export const PROVENIENZA_AUMENTO_PREZZI = 'AUMENTO PREZZI' as const;

/** Testo precompilato del link wa.me del marketing (30/11/2026). */
export const TESTO_LINK_AUMENTO_PREZZI = "Vorrei maggiori info sui Percorsi di Fenice Academy prima dell'aumento dei prezzi";

/**
 * Due pezzi, entrambi necessari: l'aumento dei prezzi ("aumento dei prezzi", "aumento
 * prezzi", "aumenti di prezzo") E i percorsi di Fenice ("percorsi di Fenice", "Fenice
 * Academy"). Nessuno dei due dipende dall'apostrofo di "dell'aumento" (dritto, curvo o
 * assente) ne' dalle maiuscole. Da solo, un "quanto costa? ci sono aumenti?" scritto a Fenice
 * non basta: resta un inbound normale.
 */
const MARKER_AUMENTO = /aument\w*\s+(?:d\w{0,2}\s+)?prezz/i;
const MARKER_FENICE = /percors\w*\s+(?:di\s+)?fenice|fenice\s+academy/i;

export function isMarkerAumentoPrezzi(t: string | null | undefined): boolean {
  const testo = t ?? '';
  return MARKER_AUMENTO.test(testo) && MARKER_FENICE.test(testo);
}

/** La chat e' del funnel: adottata come AUMENTO PREZZI o con la frase del link in cronologia. */
export function chatAumentoPrezzi(i: {
  crmFunnel: string | null | undefined;
  testiInbound: readonly (string | null | undefined)[];
}): boolean {
  return (i.crmFunnel ?? '').trim().toUpperCase() === PROVENIENZA_AUMENTO_PREZZI
    || i.testiInbound.some((t) => isMarkerAumentoPrezzi(t));
}

/**
 * Nota di contesto per Mario (parte variabile del prompt: manuale e cache intatti). Non
 * cambia il flusso: dice solo da dove arriva il lead e cosa rispondere sull'aumento.
 */
export const AUMENTO_PREZZI_CONTEXT_NOTE = [
  "CONTESTO AUMENTO PREZZI: questo lead ci ha scritto per primo dal link \"Vorrei maggiori info sui Percorsi di Fenice Academy prima dell'aumento dei prezzi\". Vuole informazioni sui percorsi prima che i prezzi aumentino.",
  "FLUSSO: tutto come sempre, secondo il manuale: qualifica completa, quota, videocall col consulente, video e passaggi soliti. Non c'e' nessuna offerta speciale, nessuno sconto e nessuna promozione: non inventarne.",
  "SE TI CHIEDE DI QUANTO AUMENTANO I PREZZI: rispondi SOLO che aumentano di circa mille euro a percorso, e che i dettagli glieli spiega il consulente in call. Niente cifre precise, niente prezzi di oggi o di dopo l'aumento per un percorso, niente conti (\"oggi costa X, dopo costera' Y\") e niente date: ne' quando aumentano ne' fino a quando valgono i prezzi di oggi. Se insiste, resta su questo e riporta la call.",
  "NON TIRARE FUORI TU L'AUMENTO CON DEI NUMERI: la cifra dei mille euro la dici solo se ti chiede di quanto aumentano. La quota del manuale la dici come sempre, senza presentarla come il prezzo prima dell'aumento.",
].join('\n');

/** La nota del turno: quella dell'aumento per le chat del funnel, null per tutte le altre. */
export function notaAumentoPrezziPer(i: {
  crmFunnel: string | null | undefined;
  testiInbound: readonly (string | null | undefined)[];
}): string | null {
  return chatAumentoPrezzi(i) ? AUMENTO_PREZZI_CONTEXT_NOTE : null;
}
