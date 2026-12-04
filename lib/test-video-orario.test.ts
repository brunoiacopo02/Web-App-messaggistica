import { describe, it, expect } from 'vitest';
import {
  bloccoConDomanda,
  bloccoTrasformabile,
  bolleLink,
  braccioVideo,
  decisioneCron,
  eAnteprima,
  finestraFino,
  istanteRoma,
  leggiVideoQuando,
  linkConferenzaDelBlocco,
  linkWhatsapp,
  notaPerIlModello,
  nuovoToken,
  paginaScaduta,
  parseTestVideo,
  pianificaFallback,
  pianificaInvio,
  secchielloVideo,
  sostituisciLinkConferenza,
  statoGiro,
  statoLink,
  testApertoANuove,
  testoDomanda,
  testoProgrammato,
  testoRipiego,
  tokenValido,
  urlLinkVideo,
  LINK_TOKEN_RE,
} from './test-video-orario';
import { secchielloHoldout } from './holdout-gdo';
import { secchielloConversazione } from './mario-braccio';
import { containsVideoLink } from './confirmation-block';
import { parseMarioReply } from './mario';

const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
const CFG = { margineCallMin: 60, fascia: [8 * 60 + 30, 21 * 60 + 30] as [number, number] };
/** Un istante di Roma: '2026-12-03T18:00'. */
const roma = (s: string) => Date.parse(`${s}:00+01:00`);

describe('interruttore app_settings.test_video_orario', () => {
  it('riga assente o storta = spento, coi default', () => {
    for (const raw of [null, undefined, 'on', 42, [], {}]) {
      const c = parseTestVideo(raw);
      expect(c.attivo).toBe(false);
      expect(c.percentuale).toBe(50);
      expect(c.scadenzaOre).toBe(3);
    }
  });
  it('legge i valori e la fascia, e li tiene nei limiti', () => {
    const c = parseTestVideo({ attivo: true, percentuale: 140, scadenza_ore: 2, fino_al: '2026-12-10', risposta_entro_ore: 4, fascia: ['09:00', '21:00'] });
    expect(c).toMatchObject({ attivo: true, percentuale: 100, scadenzaOre: 2, finoAl: '2026-12-10', rispostaEntroOre: 4, fascia: [540, 1260] });
    expect(parseTestVideo({ attivo: true, fascia: ['22:00', '08:00'] }).fascia).toEqual([510, 1290]);
  });
  it('accetta chat nuove solo se attivo, con percentuale > 0 e fino a fino_al compreso', () => {
    const now = roma('2026-12-10T20:00');
    expect(testApertoANuove(parseTestVideo({ attivo: false }), now)).toBe(false);
    expect(testApertoANuove(parseTestVideo({ attivo: true, percentuale: 0 }), now)).toBe(false);
    expect(testApertoANuove(parseTestVideo({ attivo: true, fino_al: '2026-12-10' }), now)).toBe(true);
    expect(testApertoANuove(parseTestVideo({ attivo: true, fino_al: '2026-12-09' }), now)).toBe(false);
    expect(testApertoANuove(parseTestVideo({ attivo: true }), now)).toBe(true);
  });
});

describe('randomizzazione 50/50 deterministica per conversazione', () => {
  it('stesso id, stesso braccio, sempre', () => {
    for (const id of [1, 42, 3401, 29566, 123456]) {
      expect(braccioVideo(id, 50)).toBe(braccioVideo(id, 50));
      expect(secchielloVideo(id)).toBeGreaterThanOrEqual(0);
      expect(secchielloVideo(id)).toBeLessThan(100);
    }
  });
  it('su 20.000 chat consecutive i bracci sono circa meta e meta', () => {
    let test = 0;
    for (let id = 20000; id < 40000; id++) if (braccioVideo(id, 50) === 'test') test++;
    expect(test / 20000).toBeGreaterThan(0.47);
    expect(test / 20000).toBeLessThan(0.53);
  });
  it('percentuale 0 = tutti controllo, 100 = tutti test', () => {
    for (let id = 1; id < 300; id++) {
      expect(braccioVideo(id, 0)).toBe('controllo');
      expect(braccioVideo(id, 100)).toBe('test');
    }
  });
  it('indipendente dagli altri A/B (holdout GDO, Mario Opus): prefisso proprio', () => {
    let ugualiHoldout = 0;
    let ugualiMario = 0;
    const n = 10000;
    for (let id = 1; id <= n; id++) {
      const v = secchielloVideo(id) < 50;
      if (v === secchielloHoldout(id) < 50) ugualiHoldout++;
      if (v === secchielloConversazione(id) < 50) ugualiMario++;
    }
    // Indipendenti = concordano circa il 50% delle volte.
    expect(ugualiHoldout / n).toBeGreaterThan(0.45);
    expect(ugualiHoldout / n).toBeLessThan(0.55);
    expect(ugualiMario / n).toBeGreaterThan(0.45);
    expect(ugualiMario / n).toBeLessThan(0.55);
  });
});

describe('blocco di conferma del turno dell\'appuntamento', () => {
  const BLOCCO = [
    'Perfetto, allora ci siamo: la tua videochiamata è *venerdì 5 alle 18:00*. A quell\'ora devi essere libero, col telefono o il computer',
    '*Ti chiama Noemi, una nostra collega, già giovedì 4, e se non ti trova venerdì 5 nel pomeriggio, qualche ora prima della videochiamata* da un numero di cellulare. Sono 5-10 minuti e serve a confermare la videochiamata.',
    'Rispondi, perché se non rispondi la videochiamata non è confermata. Se ti scappa la chiamata, richiamala subito su quel numero',
    `*Prima della videochiamata guarda questo video*, dura 20 minuti 👉 ${VIDEO}`,
    'Dentro ci sono le professioni, i percorsi e i prezzi, così in call partiamo dal tuo caso. Quando riesci a vederlo, stasera o domani?',
    'poi scrivimi FATTO qui quando l\'hai visto, così lo segno',
  ];

  it('riconosce il conferenza scelto dal modello', () => {
    expect(linkConferenzaDelBlocco(BLOCCO)).toBe(VIDEO);
    expect(bloccoTrasformabile(BLOCCO)).toBe(true);
  });

  it('braccio test: via link, pitch e FATTO; data e Noemi identiche; in coda la domanda', () => {
    const out = bloccoConDomanda(BLOCCO, 3);
    expect(out.slice(0, 3)).toEqual(BLOCCO.slice(0, 3));
    expect(out).toHaveLength(4);
    expect(out[3]).toBe(testoDomanda(3));
    expect(out.join('\n')).not.toContain('feniceacademy');
    expect(out.join('\n')).not.toMatch(/\bFATTO\b/);
  });

  it('la domanda: una bolla, una domanda, niente trattini, dice la scadenza vera', () => {
    const d = testoDomanda(3);
    expect(d).not.toContain('\n');
    expect((d.match(/\?/g) ?? []).length).toBe(1);
    expect(d).not.toMatch(/[—–]| - /);
    expect(d).toContain('scade 3 ore dopo');
    expect(testoDomanda(1)).toContain("scade un'ora dopo");
  });

  it('VSL dell\'offerta o niente video = fuori dal test', () => {
    expect(bloccoTrasformabile(['Perfetto', 'guarda qui 👉 https://lp.feniceacademy.it/vsl-offerta'])).toBe(false);
    expect(bloccoTrasformabile(['Perfetto, ci siamo'])).toBe(false);
  });

  it('bolla fusa con Noemi = fuori dal test (non si perde la conferma)', () => {
    expect(bloccoTrasformabile([`*Ti chiama Noemi, una nostra collega, domani* e guarda il video ${VIDEO}`])).toBe(false);
  });
});

describe('tag [VIDEO_QUANDO|...]', () => {
  it('legge SUBITO, un ISO con fuso, o lo segna non valido', () => {
    expect(leggiVideoQuando('ok [VIDEO_QUANDO|SUBITO]')).toBe('subito');
    expect(leggiVideoQuando('[VIDEO_QUANDO|adesso]')).toBe('subito');
    expect(leggiVideoQuando('[VIDEO_QUANDO|2026-12-03T21:00:00+01:00]')).toEqual({ iso: '2026-12-03T21:00:00+01:00' });
    expect(leggiVideoQuando('[VIDEO_QUANDO|stasera]')).toBe('non_valido');
    expect(leggiVideoQuando('[VIDEO_QUANDO|2026-12-03T21:00:00]')).toBe('non_valido'); // senza fuso
    expect(leggiVideoQuando('niente tag')).toBeUndefined();
  });
  it('il parser di Mario lo toglie dal testo visibile', () => {
    const r = parseMarioReply('Certo! [VIDEO_QUANDO|2026-12-03T21:00:00+01:00]');
    expect(r.visibleReply).toBe('Certo!');
    expect(r.videoQuando).toEqual({ iso: '2026-12-03T21:00:00+01:00' });
    const solo = parseMarioReply('[VIDEO_QUANDO|SUBITO]');
    expect(solo.visibleReply).toBe('');
    expect(solo.videoQuando).toBe('subito');
    expect(parseMarioReply('Ciao').videoQuando).toBeUndefined();
  });
});

describe('pianificazione dell\'invio (vincoli)', () => {
  const now = roma('2026-12-03T18:00'); // giovedì sera
  const callVen18 = roma('2026-12-05T18:00');
  const finestra = finestraFino(now); // il lead ha appena scritto

  it('"stasera alle 21" = programmato alle 21, nessun aggiustamento', () => {
    const p = pianificaInvio({ richiestaMs: roma('2026-12-03T21:00'), nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG });
    expect(p).toEqual({ tipo: 'programmato', invioMs: roma('2026-12-03T21:00'), motivo: null });
  });
  it('"adesso" o entro 10 minuti = subito', () => {
    expect(pianificaInvio({ richiestaMs: null, nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG }).tipo).toBe('subito');
    expect(pianificaInvio({ richiestaMs: now + 5 * 60_000, nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG }).tipo).toBe('subito');
    expect(pianificaInvio({ richiestaMs: now - 3600_000, nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG }).tipo).toBe('subito');
  });
  it('dopo la call (o troppo vicino) = anticipato a call meno il margine', () => {
    const callDomani11 = roma('2026-12-04T11:00');
    const p = pianificaInvio({ richiestaMs: roma('2026-12-04T15:00'), nowMs: now, callMs: callDomani11, finestraFinoMs: finestra, cfg: CFG });
    expect(p).toEqual({ tipo: 'programmato', invioMs: roma('2026-12-04T10:00'), motivo: 'prima_della_call' });
  });
  it('di notte (23:30) = indietro alle 21:30 della stessa sera', () => {
    const p = pianificaInvio({ richiestaMs: roma('2026-12-03T23:30'), nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG });
    expect(p).toEqual({ tipo: 'programmato', invioMs: roma('2026-12-03T21:30'), motivo: 'fascia' });
  });
  it('all\'alba (06:00) = avanti alle 08:30', () => {
    const p = pianificaInvio({ richiestaMs: roma('2026-12-04T06:00'), nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG });
    expect(p).toEqual({ tipo: 'programmato', invioMs: roma('2026-12-04T08:30'), motivo: 'fascia' });
  });
  it('oltre la finestra di 24h = dentro la finestra (ultimo inbound + 23h)', () => {
    const p = pianificaInvio({ richiestaMs: roma('2026-12-04T20:00'), nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG });
    expect(p).toEqual({ tipo: 'programmato', invioMs: roma('2026-12-04T17:00'), motivo: 'finestra' });
  });
  it('call imminente, nessun orario utile = subito', () => {
    const callFra40 = now + 40 * 60_000;
    expect(pianificaInvio({ richiestaMs: roma('2026-12-03T21:00'), nowMs: now, callMs: callFra40, finestraFinoMs: finestra, cfg: CFG }).tipo).toBe('subito');
  });
  it('mai dopo la call: per ogni richiesta l\'invio e\' prima di call - margine, in fascia se programmato', () => {
    for (let h = 0; h < 72; h += 1) {
      const richiesta = now + h * 3600_000;
      const p = pianificaInvio({ richiestaMs: richiesta, nowMs: now, callMs: callVen18, finestraFinoMs: finestra, cfg: CFG });
      expect(p.invioMs).toBeLessThanOrEqual(callVen18 - 60 * 60_000);
      if (p.tipo === 'programmato') {
        expect(p.invioMs).toBeLessThanOrEqual(finestra as number);
        const min = (new Date(p.invioMs).getUTCHours() + 1) * 60 + new Date(p.invioMs).getUTCMinutes(); // dicembre = UTC+1
        expect(min).toBeGreaterThanOrEqual(510);
        expect(min).toBeLessThanOrEqual(1290);
      }
    }
  });
  it('istanteRoma regge il cambio d\'ora (estate +02:00)', () => {
    expect(new Date(istanteRoma(Date.parse('2026-07-10T10:00:00Z'), 510)).toISOString()).toBe('2026-07-10T06:30:00.000Z');
    expect(new Date(istanteRoma(Date.parse('2026-12-10T10:00:00Z'), 510)).toISOString()).toBe('2026-12-10T07:30:00.000Z');
  });
});

describe('ripiego del cron e decisione d\'invio', () => {
  const call = roma('2026-12-05T18:00');
  it('ripiego in fascia = adesso', () => {
    const now = roma('2026-12-03T19:00');
    expect(pianificaFallback({ nowMs: now, callMs: call, finestraFinoMs: finestraFino(roma('2026-12-03T16:00')), cfg: CFG })).toBe(now);
  });
  it('ripiego di notte = 08:30 del mattino dopo, se la finestra regge', () => {
    const now = roma('2026-12-03T23:00');
    expect(pianificaFallback({ nowMs: now, callMs: call, finestraFinoMs: finestraFino(roma('2026-12-03T20:00')), cfg: CFG })).toBe(roma('2026-12-04T08:30'));
  });
  it('ripiego senza orario utile (finestra che chiude di notte) = null, non si manda', () => {
    const now = roma('2026-12-03T23:00');
    expect(pianificaFallback({ nowMs: now, callMs: call, finestraFinoMs: finestraFino(roma('2026-12-03T06:00')), cfg: CFG })).toBeNull();
  });
  it('il cron manda solo in fascia, a finestra aperta e prima della call', () => {
    const base = { invioMs: roma('2026-12-04T10:00'), callMs: call, cfg: CFG };
    expect(decisioneCron({ ...base, nowMs: roma('2026-12-04T09:00'), ultimoInboundMs: roma('2026-12-03T18:00') })).toBe('aspetta');
    expect(decisioneCron({ ...base, nowMs: roma('2026-12-04T10:02'), ultimoInboundMs: roma('2026-12-03T18:00') })).toBe('manda');
    expect(decisioneCron({ ...base, nowMs: roma('2026-12-04T10:02'), ultimoInboundMs: roma('2026-12-03T09:00') })).toBe('finestra_chiusa');
    expect(decisioneCron({ ...base, nowMs: roma('2026-12-05T17:50'), ultimoInboundMs: roma('2026-12-05T09:00') })).toBe('call_passata');
    // Call spostata prima dell'orario programmato: si manda adesso.
    expect(decisioneCron({ invioMs: roma('2026-12-04T20:00'), callMs: roma('2026-12-04T15:00'), cfg: CFG, nowMs: roma('2026-12-04T14:00'), ultimoInboundMs: roma('2026-12-04T09:00') })).toBe('manda');
  });
});

describe('testi', () => {
  const now = roma('2026-12-03T18:00');
  it('conferma dell\'orario: oggi/domani, e il perche\' se aggiustato', () => {
    expect(testoProgrammato(roma('2026-12-03T21:00'), now, 3, null)).toBe('Perfetto, te lo mando *oggi alle 21:00*. Da lì hai 3 ore per guardarlo, poi il link scade.');
    expect(testoProgrammato(roma('2026-12-04T10:00'), now, 3, 'prima_della_call')).toBe('La videochiamata viene prima, quindi te lo mando *domani alle 10:00*. Da lì hai 3 ore per guardarlo, poi il link scade.');
    expect(testoProgrammato(roma('2026-12-03T21:30'), now, 3, 'fascia')).toContain("è l'orario più vicino in cui posso mandartelo");
  });
  it('bolle del link: link, scadenza vera, FATTO', () => {
    const url = urlLinkVideo('Abcdefghjk23', 'https://x.example');
    const [b1, b2] = bolleLink(url, roma('2026-12-03T21:00'), roma('2026-12-04T00:00'), 'Luca');
    expect(b1).toBe(`Ciao Luca! *Ecco il video da guardare prima della videochiamata*, dura 20 minuti 👉 ${url}`);
    expect(b2).toBe("Il link resta attivo fino a domani alle 00:00. Quando l'hai visto scrivimi FATTO qui, così lo segno");
    expect(bolleLink(url, roma('2026-12-03T18:00'), roma('2026-12-03T21:00'), null)[1]).toContain('fino alle 21:00');
  });
  it('ripiego: UN messaggio (nessun a capo) stile sollecito video, col link a scadenza e Noemi', () => {
    const url = urlLinkVideo('Abcdefghjk23', 'https://x.example');
    const t = testoRipiego(url, roma('2026-12-03T21:00'), roma('2026-12-04T00:00'), 'Luca');
    expect(t).not.toContain('\n');
    expect(t.startsWith('Ciao Luca, ti scrivo per il video del tuo appuntamento 🙂')).toBe(true);
    expect(t).toContain(`👉 ${url} `);
    expect(t).toContain('Il link resta attivo fino a domani alle 00:00, poi scade.');
    expect(t).toMatch(/scrivimi FATTO qui, così lo segno/);
    expect(t).toContain('ti chiama Noemi');
    expect(t).not.toMatch(/[—–]/);
    expect(testoRipiego(url, roma('2026-12-03T18:00'), roma('2026-12-03T21:00'), null).startsWith('Ciao, ti scrivo')).toBe(true);
  });
  it('la nota al modello cambia con lo stato, e vieta i link scritti a mano', () => {
    for (const stato of ['domanda', 'programmato', 'inviato'] as const) {
      const n = notaPerIlModello({ stato, callMs: roma('2026-12-05T18:00'), invioMs: roma('2026-12-04T10:00'), scadeMs: roma('2026-12-04T13:00'), scadenzaOre: 3 });
      expect(n).toContain('[VIDEO_QUANDO|');
      expect(n).toContain('Non scrivere MAI tu un link');
    }
    expect(statoGiro({ domandaAt: 'x', invioAt: null, inviatoAt: null })).toBe('domanda');
    expect(statoGiro({ domandaAt: 'x', invioAt: 'y', inviatoAt: null })).toBe('programmato');
    expect(statoGiro({ domandaAt: 'x', invioAt: 'y', inviatoAt: 'z' })).toBe('inviato');
  });
  it('un conferenza scritto dal modello diventa il link a scadenza', () => {
    const r = sostituisciLinkConferenza([`eccolo 👉 ${VIDEO}`, 'ok'], 'https://x.example/video/Abcdefghjk23');
    expect(r.sostituiti).toBe(1);
    expect(r.parts[0]).toBe('eccolo 👉 https://x.example/video/Abcdefghjk23');
  });
});

describe('link a scadenza', () => {
  it('token: 12 caratteri senza ambigui, validato', () => {
    const t = nuovoToken((n) => Uint8Array.from({ length: n }, (_, i) => i * 37));
    expect(t).toHaveLength(12);
    expect(tokenValido(t)).toBe(true);
    expect(tokenValido('../../etc')).toBe(false);
    expect(tokenValido('abc')).toBe(false);
  });
  it('valido fino a scade_at, poi scaduto; riga assente = inesistente', () => {
    const riga = { scade_at: '2026-12-03T21:00:00.000Z' };
    expect(statoLink(riga, Date.parse('2026-12-03T20:59:59Z'))).toBe('valido');
    expect(statoLink(riga, Date.parse('2026-12-03T21:00:00Z'))).toBe('scaduto');
    expect(statoLink(null, Date.now())).toBe('inesistente');
  });
  it('le anteprime di WhatsApp non contano come aperture', () => {
    expect(eAnteprima('WhatsApp/2.23.20.0 A')).toBe(true);
    expect(eAnteprima('facebookexternalhit/1.1')).toBe(true);
    expect(eAnteprima('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')).toBe(false);
    expect(eAnteprima(null)).toBe(false);
  });
  it('pagina scaduta gentile, col bottone verso la chat di Marta', () => {
    const wa = linkWhatsapp('whatsapp:+393520158061');
    expect(wa).toMatch(/^https:\/\/wa\.me\/393520158061\?text=/);
    const html = paginaScaduta({ scadenzaOre: 3, wa });
    expect(html).toContain('Questo link è scaduto');
    expect(html).toContain('scrivi a Marta');
    expect(html).toContain(wa as string);
    expect(linkWhatsapp(null)).toBeNull();
  });
  it('il drain riconosce il link a scadenza come «video gia\' inviato»', () => {
    const url = urlLinkVideo('Abcdefghjk23');
    expect(LINK_TOKEN_RE.test(`eccolo 👉 ${url}`)).toBe(true);
    expect(containsVideoLink(`eccolo 👉 ${url}`)).toBe(true);
    expect(containsVideoLink('nessun link qui')).toBe(false);
  });
});
