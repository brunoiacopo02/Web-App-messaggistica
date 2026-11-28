// Modulo puro e client-safe: nessun import da supabase/twilio (lo usa anche il simulatore).

/** I quattro video evergreen (titolare 28/11/2026): stesso significato dei vecchi
 * `corso.feniceacademy.it/conferenza-*`, nuova pagina. Sono gli unici che si mandano. */
export const VIDEO_EVERGREEN = {
  nonLavora: 'https://lp.feniceacademy.it/vsl-conferenza-ax',
  lavora: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
  lavoraFamiglia: 'https://lp.feniceacademy.it/vsl-conferenza-dx',
  nonLavoraFamiglia: 'https://lp.feniceacademy.it/vsl-conferenza-ex',
} as const;

/** I quattro link di prima, col nuovo che li sostituisce. Restano riconosciuti (chat già
 * aperte, `gdo_video_url` già salvati, "ha già ricevuto un video"), ma non si mandano più:
 * dove il bot li ripeterebbe esce il nuovo. */
export const VIDEO_EVERGREEN_VECCHI_A_NUOVI: Readonly<Record<string, string>> = {
  'https://corso.feniceacademy.it/conferenza-axmsbn9r50': VIDEO_EVERGREEN.nonLavora,
  'https://corso.feniceacademy.it/conferenza-bx': VIDEO_EVERGREEN.lavora,
  'https://corso.feniceacademy.it/conferenza-dx': VIDEO_EVERGREEN.lavoraFamiglia,
  'https://corso.feniceacademy.it/conferenza-ex': VIDEO_EVERGREEN.nonLavoraFamiglia,
};

/** Pattern `ilike` dei messaggi con un video conferenza, vecchio o nuovo (la VSL
 * dell'offerta `lp.feniceacademy.it/vsl-offerta...` NON ci rientra: ha il suo). */
export const VIDEO_CONFERENZA_ILIKE = [
  '%corso.feniceacademy.it/conferenza-%',
  '%lp.feniceacademy.it/vsl-conferenza-%',
] as const;

/** I link che il bot riconosce come ufficiali: i video nuovi, i vecchi (solo per
 * riconoscerli in cronologia), il Black Summer e il form di prenotazione. */
export const KNOWN_LINKS = [
  'https://lp.feniceacademy.it/vsl-conferenza-ax',
  'https://lp.feniceacademy.it/vsl-conferenza-bx',
  'https://lp.feniceacademy.it/vsl-conferenza-dx',
  'https://lp.feniceacademy.it/vsl-conferenza-ex',
  // Vecchi (fino al 28/11/2026): riconosciuti, riscritti nel nuovo in uscita.
  'https://corso.feniceacademy.it/conferenza-axmsbn9r50',
  'https://corso.feniceacademy.it/conferenza-bx',
  'https://corso.feniceacademy.it/conferenza-dx',
  'https://corso.feniceacademy.it/conferenza-ex',
  // Offerta del mese (invii per conto dei GDO): prevale sulle altre varianti.
  'https://corso.feniceacademy.it/conferenza-black-summer',
  'https://form.jotform.com/240755654585063',
] as const;

const escapeRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Per ogni link noto, una regex che tollera qualunque spaziatura — spazi, tab e
 * a-capo — tra un carattere e l'altro. L'a-capo è incluso perché la regex matcha
 * SOLO quando la ricomposizione è esattamente un link noto: non può fondere due
 * bolle non correlate, può soltanto ricongiungere un link che il modello ha spezzato
 * a metà (`conferenza-\nbx`), caso probabile quanto lo spazio dato che il blocco di
 * copy del video è pieno di a-capo. */
const REPAIR = KNOWN_LINKS.map((link) => ({
  link,
  re: new RegExp(link.split('').map(escapeRe).join('[ \\t\\r\\n]*'), 'g'),
}));

/** Un vecchio link intero (non il pezzo iniziale di un path più lungo). */
const VECCHI_RE = Object.entries(VIDEO_EVERGREEN_VECCHI_A_NUOVI).map(([vecchio, nuovo]) => ({
  nuovo,
  re: new RegExp(`${escapeRe(vecchio)}(?![A-Za-z0-9_\\-/])`, 'g'),
}));

/** Il link da mandare al posto di uno salvato prima del 28/11/2026: il vecchio diventa
 * il nuovo corrispondente, qualunque altro link resta com'è. */
export function linkVideoAggiornato<T extends string | null | undefined>(link: T): T {
  if (!link) return link;
  return (VIDEO_EVERGREEN_VECCHI_A_NUOVI[link] ?? link) as T;
}

/** Rimette a posto i link noti che il modello ha spezzato con spazi, tab o a-capo, e
 * riscrive nel nuovo un vecchio video che il modello ha ripreso dalla cronologia. */
export function sanitizeOutbound(text: string): string {
  let out = text;
  for (const { link, re } of REPAIR) out = out.replace(re, link);
  for (const { nuovo, re } of VECCHI_RE) out = out.replace(re, nuovo);
  return out;
}

/** Link da controllare: tutto `corso.feniceacademy.it` come prima e, su
 * `lp.feniceacademy.it`, solo i path `vsl-conferenza*`. Il resto di `lp` (le VSL
 * `vsl-offerta...` dell'offerta del mese) arriva da `app_settings` e cambia senza
 * deploy: il drain lo passa come extra, il recupero non-risposta no, e segnalarlo
 * riempirebbe il log di falsi "link inventati". */
const FENICE_LINK_RE = /https:\/\/(?:corso\.feniceacademy\.it\/\S+|lp\.feniceacademy\.it\/vsl-conferenza\S*)/g;

/** Punteggiatura di chiusura frase che il testo puo attaccare in coda a un URL
 * (mai in mezzo: `corso.feniceacademy.it` ha punti legittimi). */
const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"]+$/;

/** URL del dominio dei video che non sono nella lista ufficiale: vanno loggati,
 * significa che il modello si e inventato un link. `extraKnown` sono i link che
 * arrivano da `app_settings` a runtime (live editata, offerta del mese): per quella
 * conversazione sono ufficiali quanto gli altri. */
export function unknownFeniceLinks(text: string, extraKnown: readonly string[] = []): string[] {
  const found = text.match(FENICE_LINK_RE) ?? [];
  const cleaned = found.map((u) => u.replace(TRAILING_PUNCT_RE, ''));
  return cleaned.filter((u) => !(KNOWN_LINKS as readonly string[]).includes(u) && !extraKnown.includes(u));
}
