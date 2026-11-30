import { romeHour, romeOffset } from './rome-time';
import { bookingBlackout, isBookableDate, type BlackoutRange } from './booking-blackout';
import { bloccoOreDistribuite, type OreOccupate } from './ore-occupate';
import {
  giorniChiusiCorrenti, isGiornoChiuso, isSoloMattina, ULTIMA_ORA_MATTINA, type GiorniChiusi,
} from './giorni-chiusi';

// Calcolo degli unici due giorni in cui Mario può fissare l'appuntamento:
// "il giorno dopo" e "il giorno dopo ancora", saltando SEMPRE la domenica, i
// giorni in cui Fenice è chiusa (vedi booking-blackout.ts) e i festivi
// (`app_settings.giorni_chiusi`, vedi giorni-chiusi.ts).

const WD_EN_TO_NUM: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

type Ymd = { y: number; m: number; d: number; wd: number };

const pad = (n: number) => String(n).padStart(2, '0');

/** Estrae anno/mese/giorno/giorno-settimana di `date` nel fuso Europe/Rome. */
function romeYmd(date: Date): Ymd {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Rome',
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { y: +get('year'), m: +get('month'), d: +get('day'), wd: WD_EN_TO_NUM[get('weekday')] ?? 0 };
}

/** Somma `n` giorni di calendario usando un'ancora UTC a mezzogiorno (immune dalla DST). */
function addDays(v: Ymd, n: number): Ymd {
  const a = new Date(Date.UTC(v.y, v.m - 1, v.d, 12));
  a.setUTCDate(a.getUTCDate() + n);
  return { y: a.getUTCFullYear(), m: a.getUTCMonth() + 1, d: a.getUTCDate(), wd: a.getUTCDay() };
}

/** Primo giorno strettamente successivo a `v` che non sia domenica. */
function nextNonSunday(v: Ymd): Ymd {
  const n = addDays(v, 1);
  return n.wd === 0 ? addDays(n, 1) : n;
}

function labelIt(v: Ymd): string {
  const a = new Date(Date.UTC(v.y, v.m - 1, v.d, 12));
  const wd = new Intl.DateTimeFormat('it-IT', { timeZone: 'UTC', weekday: 'long' }).format(a);
  return `${wd} ${pad(v.d)}/${pad(v.m)}/${v.y}`;
}

const isoDate = (v: Ymd) => `${v.y}-${pad(v.m)}-${pad(v.d)}`;

/** Oltre questo orizzonte smettiamo di cercare: una env assurda non deve azzerare l'agenda. */
const MAX_SEARCH_DAYS = 60;

type Step = {
  /** Il giorno trovato. */
  day: Ymd;
  /** Ultimo giorno CHIUSO scavalcato per arrivarci (le domeniche non contano). */
  chiusuraScavalcata: Ymd | null;
};

/** Giorni già al completo: si saltano come le domeniche, ma non sono una chiusura. */
export type GiorniPieni = ReadonlySet<string> | readonly string[];

const ePieno = (iso: string, pieni?: GiorniPieni): boolean =>
  pieni instanceof Set ? pieni.has(iso) : Array.isArray(pieni) ? pieni.includes(iso) : false;

/**
 * Primo giorno successivo a `v` che non sia domenica né chiuso.
 *
 * Se entro `MAX_SEARCH_DAYS` non trova niente, ignora le chiusure e torna al calcolo
 * semplice: meglio un bot che fissa nel giorno sbagliato che un bot che non fissa più.
 */
function nextBookable(v: Ymd, ranges: BlackoutRange[], pieni?: GiorniPieni, gc?: GiorniChiusi): Step {
  let chiusuraScavalcata: Ymd | null = null;
  let candidate = addDays(v, 1);
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const iso = isoDate(candidate);
    const chiuso = !isBookableDate(iso, ranges);
    // Al completo: si salta, ma non finisce in `chiusuraScavalcata`. Al lead non si
    // dice che siamo chiusi quando l'agenda di quel giorno è solo piena.
    const pieno = ePieno(iso, pieni);
    // Festivo (titolare 30/11/2026): si salta come la domenica. Non è la chiusura di
    // ferragosto e non ne prende le frasi: il blocco del prompt lo dice a parte.
    const festivo = gc ? isGiornoChiuso(iso, gc) : false;
    if (candidate.wd !== 0 && !chiuso && !pieno && !festivo) return { day: candidate, chiusuraScavalcata };
    if (chiuso) chiusuraScavalcata = candidate;
    candidate = addDays(candidate, 1);
  }
  return { day: nextNonSunday(v), chiusuraScavalcata: null };
}

export type BookingDay = { label: string; date: string };

export type BookingDays = {
  day1: BookingDay;
  day2: BookingDay;
  /** day1 è il giorno immediatamente successivo all'ancora: nessun salto per arrivarci. */
  day1Imminente: boolean;
  /** Ultimo giorno chiuso scavalcato PRIMA di day1: siamo dentro la chiusura. */
  chiusuraPrimaDiDay1: BookingDay | null;
  /** Ultimo giorno chiuso scavalcato TRA day1 e day2: la chiusura arriva subito dopo day1. */
  chiusuraDopoDay1: BookingDay | null;
  /** Festivi (`giorni_chiusi.chiusi`) fra domani e day2 compresi: saltati come le domeniche. */
  festiviScavalcati: BookingDay[];
  /** Quali fra day1 e day2 sono «solo mattina» (date ISO). */
  soloMattina: string[];
};

const toBookingDay = (v: Ymd): BookingDay => ({ label: labelIt(v), date: isoDate(v) });

/** Ora (Europe/Rome) da cui il form di prenotazione si comporta come se fosse il giorno dopo. */
export const ORA_SCATTO_FORM = 20;

/**
 * La domenica sera si fissa come il sabato: lunedì e poi martedì, anche dopo le 20 (PO
 * 07/11/2026). Di giorno la domenica il calcolo dà già lunedì e martedì; è il form JotForm
 * che la domenica non offre il lunedì (27/09-01/11: 65 call su 65 spostate dal bot su
 * martedì dopo che il lead diceva «non mi fa scegliere lunedì»). Finché il form la
 * domenica sera ruota sul martedì, togliere la rotazione qui farebbe proporre al bot un
 * giorno che il form non ha (caso Guaman, 28/10): per questo si accende solo con
 * `BOOKING_DOMENICA_COME_SABATO=true`, quando anche il form la domenica tiene lunedì.
 */
export function domenicaComeSabato(env: string | undefined = process.env.BOOKING_DOMENICA_COME_SABATO): boolean {
  return env?.trim().toLowerCase() === 'true';
}

/** I due (e soli due) giorni prenotabili a partire da `now`: niente domeniche, niente giorni chiusi. */
export function computeBookingDays(
  now: Date,
  ranges?: BlackoutRange[],
  pieni?: GiorniPieni,
  gc: GiorniChiusi = giorniChiusiCorrenti(),
): BookingDays {
  const chiusure = ranges ?? bookingBlackout(process.env.BOOKING_BLACKOUT);
  // Dalle 20:00 (ora di Roma) si ragiona come se fosse già domani, perché così fa il
  // form JotForm (Bruno, 28/10/2026): alle 21:12 di lunedì il form non offre più martedì
  // ma mercoledì e giovedì. Il 24/10 la rotazione era stata tolta solo qui, il form
  // ha continuato a ruotare, e la sera il bot proponeva un giorno che il form non aveva
  // (caso Guaman). Prompt, guardia e link del form usano tutti questo calcolo.
  const oggi = romeYmd(now);
  const ruota = romeHour(now) >= ORA_SCATTO_FORM && !(oggi.wd === 0 && domenicaComeSabato());
  const today = ruota ? addDays(oggi, 1) : oggi;

  const s1 = nextBookable(today, chiusure, pieni, gc);
  const s2 = nextBookable(s1.day, chiusure, pieni, gc);

  const festiviScavalcati: BookingDay[] = [];
  for (let g = addDays(today, 1); isoDate(g) < isoDate(s2.day); g = addDays(g, 1)) {
    if (isGiornoChiuso(isoDate(g), gc)) festiviScavalcati.push(toBookingDay(g));
  }

  return {
    day1: toBookingDay(s1.day),
    day2: toBookingDay(s2.day),
    day1Imminente: isoDate(s1.day) === isoDate(addDays(today, 1)),
    chiusuraPrimaDiDay1: s1.chiusuraScavalcata ? toBookingDay(s1.chiusuraScavalcata) : null,
    chiusuraDopoDay1: s2.chiusuraScavalcata ? toBookingDay(s2.chiusuraScavalcata) : null,
    festiviScavalcati,
    soloMattina: [s1.day, s2.day].map(isoDate).filter((d) => isSoloMattina(d, gc)),
  };
}

/** Il link del form di prenotazione, come lo scrive il prompt. */
const LINK_FORM = 'form.jotform.com/';

/**
 * I due giorni che il form offriva quando gli abbiamo mandato il link (l'ultimo partito
 * in chat). Vuoto se il link non è mai partito.
 *
 * Serve alla guardia `fuori_finestra`: la data si concorda prima del link, ma il lead
 * può compilare il form e risponderci un giorno dopo. Caso Comaschi (24-26/10/2026):
 * sabato concorda lunedì 26 alle 18:30, compila lunedì alle 12:29, il bot gli scrive
 * «ci siamo» e la guardia scarta la call perché lunedì ormai è "oggi". Una data che stava
 * nella finestra quando è partito il link è una data concordata, non una che il bot si
 * è inventato fuori finestra.
 */
export function giorniDelLinkForm(
  msgs: readonly { direction: string; body: string | null; created_at: string }[],
  ranges?: BlackoutRange[],
): string[] {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.direction !== 'out' || !(m.body ?? '').includes(LINK_FORM)) continue;
    const t = Date.parse(m.created_at);
    if (Number.isNaN(t)) return [];
    const { day1, day2 } = computeBookingDays(new Date(t), ranges);
    return [day1.date, day2.date];
  }
  return [];
}

/**
 * Stessa fascia per entrambi i giorni (PO 24/10/2026): dalle Conferme che chiamano la
 * mattina stessa anche domani mattina è prenotabile. Le 9 restano un'opzione di
 * emergenza: la call di primo mattino è scomoda e Noemi attacca proprio alle 9.
 */
const FASCIA = 'dalle 10:00 alle 21:00 (ultimo slot alle 21:00)';

/** Fascia dei giorni «solo mattina» (24 e 31/12): la fascia «la mattina» di Mario. */
const ULTIMA_MATTINA = `${String(ULTIMA_ORA_MATTINA).padStart(2, '0')}:00`;
const FASCIA_MATTINA = `SOLO LA MATTINA, dalle 10:00 alle ${ULTIMA_MATTINA} (ultimo slot alle ${ULTIMA_MATTINA}): il pomeriggio e la sera quel giorno non si fissa`;

/**
 * Festivi e mezze giornate (titolare 30/11/2026): il form JotForm non li conosce e può
 * mostrare al lead giorni diversi da questi due. La nota vale solo quando la finestra
 * è toccata da un festivo o da un giorno solo mattina: negli altri giorni il form
 * coincide e resta la regola «se il form non gli fa scegliere».
 */
export const AGENDA_NON_AGGIORNATA =
  "SE IL LEAD TI DICE CHE L'AGENDA O IL CALENDARIO CHE VEDE NON MOSTRA I GIORNI GIUSTI (non trova il giorno che avete concordato, o vede un festivo): rispondigli che l'appuntamento glielo segni tu, anche se sull'agenda non vede i giorni corretti (es. \"Tranquillo, te lo segno io: vale anche se sull'agenda non vedi ancora i giorni giusti\"), e fissalo lo stesso col tag. Questo vale prima della regola \"se il form non gli fa scegliere\".";

function rigaFestivi(days: BookingDays): string | null {
  const parti: string[] = [];
  if (days.festiviScavalcati.length > 0) {
    parti.push(`GIORNI CHIUSI: ${days.festiviScavalcati.map((d) => d.label).join(', ')} siamo chiusi per le feste e non si fissa nessun appuntamento: non proporli e non accettarli, neanche se te li chiede il lead.`);
  }
  for (const d of [days.day1, days.day2]) {
    if (days.soloMattina.includes(d.date)) {
      parti.push(`${d.label} si lavora SOLO LA MATTINA: lì fissi solo dalle 10:00 alle ${ULTIMA_MATTINA}. Se il lead vuole il pomeriggio o la sera, proponigli la mattina o l'altro giorno.`);
    }
  }
  return parti.length > 0 ? [...parti, AGENDA_NON_AGGIORNATA].join('\n') : null;
}

/**
 * Le 9 il bot non le propone mai (PO 27/10/2026). Dal 20 al 27/10 sono finite alle 9 10
 * call su 154: in 5 le aveva messe in campo il bot ("ho disponibilità già dalle 9", "le 9,
 * le 10?", "mattina presto" tradotto in 9:00), in 4 le nominava il lead e il bot diceva sì
 * al primo colpo (una era una data registrata male). Restano accettabili (la guardia `checkDataAppuntamento` le
 * lascia passare) solo per chi insiste che è l'unico momento possibile.
 */
export const NOVE_SOLO_EMERGENZA =
  "LE 09:00 NON LE PROPONI MAI: non le nomini fra gli orari che offri, neanche come alternativa (mai \"le 9 o le 10\", mai \"dalle 9\"). " +
  "Se il lead chiede le 9, \"la mattina presto\" o \"il prima possibile la mattina\", proponigli con garbo un orario dalle 10:00 in poi, oppure il pomeriggio o la sera fino alle 21, quello che si incastra meglio con la sua giornata. " +
  "Le 09:00 le accetti SOLO se, dopo la tua alternativa, il lead insiste che è l'unico momento in cui può fare la call: è un'emergenza, non un orario come gli altri.";

/**
 * Il form ha slot da 60 minuti: solo ore piene. Il prompt aveva un esempio "alle 19:30"
 * e il modello proponeva mezz'ore che il lead poi non trovava sul form. E quando il form
 * non gli fa scegliere un orario il bot insisteva o passava a una persona: qui si dice
 * di tornare su un orario che il form ha davvero.
 */
export const ORE_PIENE_E_FORM = (primo: string) =>
  "SOLO ORE PIENE: il form ha slot da un'ora, quindi proponi e accetti solo orari tipo 10:00, 11:00, 18:00, 19:00, mai le mezz'ore (mai 18:30, mai 19:30). Se il lead chiede una mezz'ora, proponigli l'ora piena prima o dopo. " +
  `Il primo giorno (${primo}) il form parte dalle 10:00: prima delle 10 quel giorno non c'è nessuno slot. ` +
  'SE IL LEAD TI DICE CHE IL FORM NON GLI FA SCEGLIERE un giorno o un orario: non insistere su quello e non passarlo a un collega. Il form mostra solo questi due giorni e solo gli orari ancora liberi: digli che quello non è più disponibile e proponigli tu un altro orario a ora piena dentro questi due giorni, da scegliere sul form.';

const INTESTAZIONE = 'SLOT APPUNTAMENTO DISPONIBILI (la domenica non è mai disponibile, fuso Europe/Rome):';

// Il modello usava questi giorni anche per "correggere" la data di una call che il
// lead aveva già fissato con un collega: a chi diceva "domani alle 17" rispondeva col
// giorno dei propri slot. L'ambito va detto dove stanno i giorni, non solo nel prompt.
const AMBITO =
  'Questi slot valgono SOLO per gli appuntamenti che fissi TU adesso in chat. ' +
  'Se il lead ha già una call fissata, la sua data non si tocca: non correggerlo con questi giorni.';

// Vale anche dentro una chiusura: al rientro il primo giorno aperto si riempie da solo
// (il 18/08 ha raccolto 98 call in una giornata), e più la call è lontana più l'imprevisto
// se la mangia. Il secondo giorno esiste solo dopo un no sul primo.
const UNO_ALLA_VOLTA = (primo: string) =>
  `Proponi UN GIORNO ALLA VOLTA: parti da ${primo} e non nominare l'altro. Il secondo giorno esiste solo dopo che il lead ti ha detto che il primo non gli va bene, e prima di passarci prova a trovargli un orario dentro il primo. Più è vicina la call, meno probabilità c'è che gli capiti un imprevisto e la salti.`;

/**
 * Blocco da iniettare nel prompt: gli unici slot in cui Mario può fissare.
 *
 * I giorni si propongono UNO ALLA VOLTA, partendo dal primo: l'attesa mediana fra
 * fissaggio e call è 44 ore e il 39% supera le 48h — più la call è lontana, più
 * l'imprevisto di lavoro se la mangia (28% dei motivi di disdetta).
 */
export function bookingSlotsContext(
  now: Date,
  opts?: { ranges?: BlackoutRange[]; pieni?: GiorniPieni; days?: BookingDays; oreOccupate?: OreOccupate | null },
): string {
  // Le ore meno piene dal CRM (PO 09/11/2026) vanno in coda, in tutte e tre le forme.
  // Senza dati dal CRM il blocco è parola per parola quello di prima.
  const base = bookingSlotsBase(now, opts);
  const ore = opts?.oreOccupate
    ? bloccoOreDistribuite([base.day1, base.day2], opts.oreOccupate, base.soloMattina)
    : null;
  return ore ? `${base.testo}\n${ore}` : base.testo;
}

function bookingSlotsBase(
  now: Date,
  opts?: { ranges?: BlackoutRange[]; pieni?: GiorniPieni; days?: BookingDays },
): { testo: string; day1: BookingDay; day2: BookingDay; soloMattina: string[] } {
  // `days` già calcolati: serve a chi deve tenersi i due giorni che il modello ha
  // visto e farli viaggiare fino alla guardia (`checkDataAppuntamento`). Ricalcolarli
  // là è la cosa che rompeva le sere quando l'ancora ruotava alle 20:00 (oggi ruota solo
  // a mezzanotte): il prompt e la guardia vedevano finestre diverse.
  const days = opts?.days ?? computeBookingDays(now, opts?.ranges, opts?.pieni);
  const { day1, day2, chiusuraPrimaDiDay1, chiusuraDopoDay1 } = days;
  // Giorni solo mattina: la loro fascia è la mattina. `?? []` per i `days` costruiti a mano.
  const fasciaDi = (d: BookingDay) => ((days.soloMattina ?? []).includes(d.date) ? FASCIA_MATTINA : FASCIA);
  const festivi = rigaFestivi({ ...days, festiviScavalcati: days.festiviScavalcati ?? [], soloMattina: days.soloMattina ?? [] });
  const conFestivi = (righe: string[]) => (festivi ? [...righe.slice(0, -1), festivi, righe[righe.length - 1]] : righe);
  // L'offset è quello del giorno scelto, non di adesso: a cavallo del cambio d'ora
  // (25/10/2026) "+02:00" su un lunedì sposterebbe la call di un'ora.
  const off1 = romeOffset(new Date(`${day1.date}T12:00:00Z`));
  const off2 = romeOffset(new Date(`${day2.date}T12:00:00Z`));
  const fuso = off1 === off2 ? `fuso ${off1}` : `fuso ${off1} per ${day1.date} e ${off2} per ${day2.date}`;
  const tag = `Nel tag [ESITO:APPUNTAMENTO|...] usa la data ISO 8601 del giorno scelto (${day1.date} oppure ${day2.date}) con l'ora concordata e ${fuso}.`;

  const giorni = { day1, day2, soloMattina: days.soloMattina ?? [] };
  // Forma A — la chiusura si apre subito dopo day1: quel giorno è l'ultimo utile prima dello stop.
  if (chiusuraDopoDay1) {
    return { ...giorni, testo: conFestivi([
      INTESTAZIONE,
      `- ${day1.label}, ${fasciaDi(day1)}`,
      `CHIUSURA: dopo ${day1.label} siamo chiusi fino a ${chiusuraDopoDay1.label} compreso, si riparte ${day2.label}.`,
      `Proponi SOLO ${day1.label}. Se serve dire perché, dì come stanno le cose: dopo quel giorno siamo chiusi per la settimana di ferragosto. È un fatto, non una leva di vendita: dillo semplicemente, senza spingere sulla fretta.`,
      `Solo se il lead dice che non può, proponi ${day2.label}, ${fasciaDi(day2)}.`,
      NOVE_SOLO_EMERGENZA,
      ORE_PIENE_E_FORM(day1.label),
      tag,
      AMBITO,
    ]).join('\n') };
  }

  // Forma B — siamo dentro la chiusura: si riparte da day1, e il perché si dice.
  if (chiusuraPrimaDiDay1) {
    return { ...giorni, testo: conFestivi([
      INTESTAZIONE,
      `- PROPONI SEMPRE PRIMA questo: ${day1.label}, ${fasciaDi(day1)}`,
      `- SOLO se il lead proprio non riesce nel giorno sopra: ${day2.label}, ${fasciaDi(day2)}`,
      `CHIUSURA: siamo chiusi fino a ${chiusuraPrimaDiDay1.label} compreso, la prima data utile è ${day1.label}. Se il lead chiede una data prima, dì come stanno le cose: siamo fermi per la settimana di ferragosto. È un fatto, non una leva di vendita.`,
      UNO_ALLA_VOLTA(day1.label),
      `Puoi fissare l'appuntamento SOLO in uno di questi due giorni e dentro queste fasce orarie. Nessun altro giorno o orario è ammesso.`,
      NOVE_SOLO_EMERGENZA,
      ORE_PIENE_E_FORM(day1.label),
      tag,
      AMBITO,
    ]).join('\n') };
  }

  // Forma normale — nessuna chiusura in vista: parola per parola com'è sempre stato.
  return { ...giorni, testo: conFestivi([
    INTESTAZIONE,
    `- PROPONI SEMPRE PRIMA questo: ${day1.label}, ${fasciaDi(day1)}`,
    `- SOLO se il lead proprio non riesce nel giorno sopra: ${day2.label}, ${fasciaDi(day2)}`,
    UNO_ALLA_VOLTA(day1.label),
    `Puoi fissare l'appuntamento SOLO in uno di questi due giorni e dentro queste fasce orarie. Nessun altro giorno o orario è ammesso.`,
    NOVE_SOLO_EMERGENZA,
    ORE_PIENE_E_FORM(day1.label),
    tag,
    AMBITO,
  ]).join('\n') };
}
