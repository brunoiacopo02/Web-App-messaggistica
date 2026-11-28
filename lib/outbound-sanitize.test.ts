import { describe, it, expect } from 'vitest';
import {
  sanitizeOutbound, unknownFeniceLinks, KNOWN_LINKS, linkVideoAggiornato, VIDEO_EVERGREEN, VIDEO_EVERGREEN_VECCHI_A_NUOVI,
  VIDEO_CONFERENZA_ILIKE,
} from './outbound-sanitize';

// Dal 28/11/2026 un link vecchio scritto dal modello esce col link nuovo: la riparazione
// dei vecchi spezzati resta, ma il risultato e' il nuovo corrispondente.
const NUOVO_AX = 'https://lp.feniceacademy.it/vsl-conferenza-ax';
const NUOVO_BX = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
const NUOVO_DX = 'https://lp.feniceacademy.it/vsl-conferenza-dx';

describe('sanitizeOutbound: ripara i link noti spezzati dal modello', () => {
  it('richiude uno spazio dentro l URL del video lungo', () => {
    const t = 'Quando riesci a vederlo? 👉 https://corso.feniceacademy.it/conferenza-ax msbn9r50';
    expect(sanitizeOutbound(t)).toBe(`Quando riesci a vederlo? 👉 ${NUOVO_AX}`);
  });

  it('richiude piu spazi e tab dentro lo stesso URL', () => {
    const t = 'https://corso.feniceacademy.it/conferenza-ax\tmsbn9r 50 ecco';
    expect(sanitizeOutbound(t)).toBe(`${NUOVO_AX} ecco`);
  });

  it('ripara anche il link JotForm', () => {
    const t = 'Clicca qui 👉 https://form.jotform.com/2407556 54585063';
    expect(sanitizeOutbound(t)).toBe('Clicca qui 👉 https://form.jotform.com/240755654585063');
  });

  it('non tocca gli URL gia corretti (tutti i noti tranne i quattro vecchi, che diventano i nuovi)', () => {
    const vecchi = Object.keys(VIDEO_EVERGREEN_VECCHI_A_NUOVI);
    for (const link of KNOWN_LINKS.filter((l) => !vecchi.includes(l))) {
      expect(sanitizeOutbound(`ecco ${link} ok`)).toBe(`ecco ${link} ok`);
    }
  });

  it('ricompone un link noto che il modello ha spezzato con un a-capo', () => {
    const t = 'Guardalo qui https://corso.feniceacademy.it/conferenza-\nbx';
    expect(sanitizeOutbound(t)).toBe(`Guardalo qui ${NUOVO_BX}`);
  });

  it('non fonde due bolle che non ricompongono un link noto', () => {
    // La ricomposizione darebbe conferenza-zz, che non e nella lista: resta spezzato.
    const sconosciuto = 'https://corso.feniceacademy.it/conferenza-\nzz';
    expect(sanitizeOutbound(sconosciuto)).toBe(sconosciuto);
    // Due bolle di testo normale non vengono mai unite.
    const testo = 'Ti mando il video\nquando riesci a vederlo?';
    expect(sanitizeOutbound(testo)).toBe(testo);
  });

  it('lascia intatto un testo senza link', () => {
    expect(sanitizeOutbound('Perfetto, a domani 😊')).toBe('Perfetto, a domani 😊');
  });

  it('non confonde due URL noti diversi sulla stessa riga', () => {
    const t = `video ${NUOVO_DX} e form https://form.jotform.com/240755654585063`;
    expect(sanitizeOutbound(t)).toBe(t);
  });
});

describe('unknownFeniceLinks: segnala i link Fenice non riconosciuti', () => {
  it('elenca un URL conferenza fuori dalla lista ufficiale', () => {
    const t = 'guarda https://corso.feniceacademy.it/conferenza-zz9 qui';
    expect(unknownFeniceLinks(t)).toEqual(['https://corso.feniceacademy.it/conferenza-zz9']);
  });

  it('non segnala nulla quando gli URL sono quelli ufficiali', () => {
    expect(unknownFeniceLinks('https://corso.feniceacademy.it/conferenza-bx')).toEqual([]);
  });

  it('non segnala nulla dopo la sanificazione di un URL spezzato', () => {
    const t = sanitizeOutbound('https://corso.feniceacademy.it/conferenza-ax msbn9r50');
    expect(unknownFeniceLinks(t)).toEqual([]);
  });

  it('non segnala un link ufficiale seguito da un punto di fine frase', () => {
    const t = 'guarda qui: https://corso.feniceacademy.it/conferenza-bx.';
    expect(unknownFeniceLinks(t)).toEqual([]);
  });

  it('non segnala un link ufficiale seguito da virgola o parentesi chiusa', () => {
    expect(unknownFeniceLinks('video (https://corso.feniceacademy.it/conferenza-dx), guardalo')).toEqual([]);
    expect(unknownFeniceLinks('ecco https://corso.feniceacademy.it/conferenza-ex, a presto')).toEqual([]);
  });

  it('segnala comunque un link davvero sconosciuto seguito da un punto, senza il punto in coda', () => {
    const t = 'guarda https://corso.feniceacademy.it/conferenza-zz9.';
    expect(unknownFeniceLinks(t)).toEqual(['https://corso.feniceacademy.it/conferenza-zz9']);
  });
});

describe('link Black Summer (offerta del mese, invii per conto GDO)', () => {
  const BS = 'https://corso.feniceacademy.it/conferenza-black-summer';

  it('non è un link inventato: non va segnalato', () => {
    expect(unknownFeniceLinks(`Eccolo 👉 ${BS}`)).toEqual([]);
  });

  it('spezzato dal modello viene ricomposto come gli altri', () => {
    expect(sanitizeOutbound(`Eccolo 👉 https://corso.feniceacademy.it/conferenza-black-\nsummer`)).toContain(BS);
  });
});

describe('unknownFeniceLinks con link extra (video della live, offerta del mese)', () => {
  const live = 'https://corso.feniceacademy.it/live-webdev-2026';
  it('un link extra noto non e piu inventato; senza extra lo e', () => {
    expect(unknownFeniceLinks(`ecco il video ${live}`, [live])).toEqual([]);
    expect(unknownFeniceLinks(`ecco il video ${live}`)).toEqual([live]);
  });
  // Il link dell'offerta del mese viene da `app_settings.offerta_del_mese_link` e non
  // sta (ne puo' stare) nella whitelist statica: sia il drain sia il cron dei solleciti
  // glielo passano come extra, altrimenti ogni offerta sarebbe un falso "link inventato".
  it('il link dell offerta del mese passato come extra non e inventato', () => {
    const offerta = 'https://corso.feniceacademy.it/webdev-offerta';
    expect(unknownFeniceLinks(`ecco il video ${offerta}`, [offerta])).toEqual([]);
    expect(unknownFeniceLinks(`ecco il video ${offerta}`)).toEqual([offerta]);
  });

  it('gli altri link ignoti restano segnalati', () => {
    expect(unknownFeniceLinks(`${live} e https://corso.feniceacademy.it/conferenza-zx`, [live])).toEqual(['https://corso.feniceacademy.it/conferenza-zx']);
  });
});

describe('link video nuovi lp.feniceacademy.it/vsl-conferenza-* (titolare 28/11/2026)', () => {
  const NUOVI = {
    ax: 'https://lp.feniceacademy.it/vsl-conferenza-ax',
    bx: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
    dx: 'https://lp.feniceacademy.it/vsl-conferenza-dx',
    ex: 'https://lp.feniceacademy.it/vsl-conferenza-ex',
  };

  it('i quattro nuovi sono link noti e i quattro vecchi restano noti', () => {
    for (const l of Object.values(NUOVI)) expect(KNOWN_LINKS as readonly string[]).toContain(l);
    for (const l of Object.keys(VIDEO_EVERGREEN_VECCHI_A_NUOVI)) expect(KNOWN_LINKS as readonly string[]).toContain(l);
  });

  it('la mappa vecchio → nuovo ha lo stesso significato di prima', () => {
    expect(VIDEO_EVERGREEN_VECCHI_A_NUOVI).toEqual({
      'https://corso.feniceacademy.it/conferenza-axmsbn9r50': NUOVI.ax,
      'https://corso.feniceacademy.it/conferenza-bx': NUOVI.bx,
      'https://corso.feniceacademy.it/conferenza-dx': NUOVI.dx,
      'https://corso.feniceacademy.it/conferenza-ex': NUOVI.ex,
    });
    expect(VIDEO_EVERGREEN).toEqual({
      nonLavora: NUOVI.ax, lavora: NUOVI.bx, lavoraFamiglia: NUOVI.dx, nonLavoraFamiglia: NUOVI.ex,
    });
  });

  it('ripara un link nuovo spezzato da uno spazio o da un a-capo', () => {
    expect(sanitizeOutbound('guarda 👉 https://lp.feniceacademy.it/vsl-conferenza- ax')).toBe(`guarda 👉 ${NUOVI.ax}`);
    expect(sanitizeOutbound('guarda https://lp.feniceacademy.it/vsl-\nconferenza-dx ok')).toBe(`guarda ${NUOVI.dx} ok`);
  });

  it('non tocca i link nuovi gia corretti', () => {
    for (const l of Object.values(NUOVI)) expect(sanitizeOutbound(`ecco ${l}.`)).toBe(`ecco ${l}.`);
  });

  it('un link vecchio scritto dal modello esce come il nuovo (anche se spezzato)', () => {
    expect(sanitizeOutbound('video 👉 https://corso.feniceacademy.it/conferenza-bx')).toBe(`video 👉 ${NUOVI.bx}`);
    expect(sanitizeOutbound('video 👉 https://corso.feniceacademy.it/conferenza-ax msbn9r50.')).toBe(`video 👉 ${NUOVI.ax}.`);
  });

  it('black summer e JotForm non vengono riscritti', () => {
    const bs = 'https://corso.feniceacademy.it/conferenza-black-summer';
    expect(sanitizeOutbound(`ecco ${bs}`)).toBe(`ecco ${bs}`);
    expect(sanitizeOutbound('https://form.jotform.com/240755654585063')).toBe('https://form.jotform.com/240755654585063');
  });

  it('un path piu lungo che inizia come un vecchio non viene riscritto', () => {
    const t = 'https://corso.feniceacademy.it/conferenza-bx2';
    expect(sanitizeOutbound(t)).toBe(t);
  });

  it('linkVideoAggiornato: vecchio → nuovo, tutto il resto invariato', () => {
    expect(linkVideoAggiornato('https://corso.feniceacademy.it/conferenza-ex')).toBe(NUOVI.ex);
    expect(linkVideoAggiornato(NUOVI.dx)).toBe(NUOVI.dx);
    expect(linkVideoAggiornato('https://lp.feniceacademy.it/vsl-offerta-bf')).toBe('https://lp.feniceacademy.it/vsl-offerta-bf');
    expect(linkVideoAggiornato(null)).toBeNull();
  });

  it('i link nuovi non sono segnalati come inventati', () => {
    for (const l of Object.values(NUOVI)) expect(unknownFeniceLinks(`guarda ${l}, a dopo`)).toEqual([]);
  });

  it('un vsl-conferenza-* fuori lista su lp e segnalato come inventato', () => {
    expect(unknownFeniceLinks('guarda https://lp.feniceacademy.it/vsl-conferenza-zx.')).toEqual(['https://lp.feniceacademy.it/vsl-conferenza-zx']);
  });

  it('i pattern ilike del "video gia inviato" prendono vecchi e nuovi, non la VSL offerta', () => {
    const daIlike = (p: string) => new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/%/g, '.*')}$`, 'i');
    const prende = (body: string) => VIDEO_CONFERENZA_ILIKE.some((p) => daIlike(p).test(body));
    expect(prende(`guarda ${NUOVI.ax} ok`)).toBe(true);
    expect(prende('guarda https://corso.feniceacademy.it/conferenza-bx')).toBe(true);
    expect(prende('guarda https://lp.feniceacademy.it/vsl-offerta-black-friday')).toBe(false);
  });

  it('la VSL dell offerta (lp.feniceacademy.it/vsl-offerta...) non e mai segnalata, anche senza extra', () => {
    expect(unknownFeniceLinks('guarda https://lp.feniceacademy.it/vsl-offerta-black-friday')).toEqual([]);
    expect(unknownFeniceLinks('guarda https://lp.feniceacademy.it/vsl-offerta')).toEqual([]);
  });
});
