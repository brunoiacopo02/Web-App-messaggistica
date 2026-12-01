import { describe, it, expect } from 'vitest';
import {
  blackFridayContextNote, funnelBlackFridayAttivo, notaBlackFridayScaduto, parseScadenza, scadenzaLeadBf,
} from './black-friday';
import { notaAppuntamentoConOfferta, offertaBfEvergreenAttiva, offertaBfEvergreenVale, PREFISSO_NOTA_OFFERTA_BF } from './offerta-bf-evergreen';
import { databaseContextNote } from './database-bot';
import { MARIO_SYSTEM_PROMPT } from './mario-prompt';

// Fine del Black Friday per tutti il 30/11, proroga per i soli lead BF al 5/12 (titolare 30/11/2026).
const BASE = parseScadenza('2026-11-30T23:59:59+01:00');
const PROROGA = parseScadenza('2026-12-05T23:59:59+01:00');
const VSL = 'https://lp.feniceacademy.it/vsl-offerta';
const ms = (iso: string) => Date.parse(iso);
const PRIMO_DIC = ms('2026-12-01T15:00:00+01:00');
const SEI_DIC = ms('2026-12-06T10:00:00+01:00');
const SERA_30 = ms('2026-11-30T22:00:00+01:00');

describe('proroga dei soli lead Black Friday', () => {
  const bf = scadenzaLeadBf({ base: BASE, proroga: PROROGA });

  it('la scadenza del lead BF e\' la proroga, quella per tutti resta il 30/11', () => {
    expect(bf.scadenza?.atMs).toBe(PROROGA?.atMs);
    expect(bf.scadenza?.etichetta).toBe('sabato 5 dicembre');
    expect(bf.scadenzaPerTutti?.atMs).toBe(BASE?.atMs);
  });

  it('senza proroga (o con una proroga prima della fine) non cambia niente', () => {
    expect(scadenzaLeadBf({ base: BASE, proroga: null })).toEqual({ scadenza: BASE, scadenzaPerTutti: null });
    expect(scadenzaLeadBf({ base: BASE, proroga: parseScadenza('2026-11-20') })).toEqual({ scadenza: BASE, scadenzaPerTutti: null });
  });

  it('lead BF il 1/12: funnel acceso, offerta, VSL BF e «ancora in tempo»', () => {
    for (const anticipato of [false, true]) {
      expect(funnelBlackFridayAttivo({ env: null, nowMs: PRIMO_DIC, scadenzaAtMs: bf.scadenza?.atMs, anticipato })).toBe(true);
    }
    const nota = blackFridayContextNote({ vslLink: VSL, scadenza: bf.scadenza, scadenzaPerTutti: bf.scadenzaPerTutti, posti: 30, nowMs: PRIMO_DIC });
    expect(nota).toContain('ANCORA IN TEMPO, MA ULTIMI POSTI');
    expect(nota).toContain("prolungata fino a sabato 5 dicembre compreso per chi e' arrivato dal Black Friday");
    expect(nota).toContain('abbiamo aggiunto 5 posti: sono gli ultimi 5, quindi deve muoversi');
    expect(nota).not.toContain('Non dire quanti posti restano');
    expect(nota).not.toContain('solo 30');
    expect(nota).toContain("l'offerta vale fino a sabato 5 dicembre compreso");
    expect(nota).toContain(`VIDEO: il video da mandare dopo che ha fissato e' UNO SOLO, quello dell'offerta Black Friday: ${VSL}`);
  });

  it('lead BF il 30/11 sera: niente «ancora in tempo» (l\'offerta vale per tutti)', () => {
    const nota = blackFridayContextNote({ vslLink: VSL, scadenza: bf.scadenza, scadenzaPerTutti: bf.scadenzaPerTutti, posti: 30, nowMs: SERA_30 });
    expect(nota).not.toContain('ANCORA IN TEMPO');
  });

  it('lead BF il 6/12: funnel spento, nota «scaduta il sabato 5 dicembre»', () => {
    expect(funnelBlackFridayAttivo({ env: null, nowMs: SEI_DIC, scadenzaAtMs: bf.scadenza?.atMs, anticipato: true })).toBe(false);
    const nota = notaBlackFridayScaduto({ nowMs: SEI_DIC, fineMs: bf.scadenza?.atMs, giorno: bf.scadenza?.etichetta });
    expect(nota).toContain('scaduta il sabato 5 dicembre');
    expect(notaBlackFridayScaduto({ nowMs: PRIMO_DIC, fineMs: bf.scadenza?.atMs, giorno: bf.scadenza?.etichetta })).toBeNull();
  });
});

describe('lead non Black Friday dal 1/12', () => {
  it('evergreen: offerta BF spenta anche con l\'interruttore acceso (la scadenza per tutti resta il 30/11)', () => {
    for (const interruttore of ['on', 'off']) {
      expect(offertaBfEvergreenAttiva({ interruttore, env: null, nowMs: PRIMO_DIC, scadenzaAtMs: BASE?.atMs })).toBe(false);
    }
    // Il 30/11 sera con l'interruttore acceso valeva ancora (com'era).
    expect(offertaBfEvergreenAttiva({ interruttore: 'on', env: null, nowMs: SERA_30, scadenzaAtMs: BASE?.atMs })).toBe(true);
    expect(offertaBfEvergreenVale({ attiva: false, vslLink: VSL, altroFlusso: false, esitoInPiedi: null, giaPresentata: false, rows: [] })).toBe(false);
  });

  it('database del pool con variante bf: l\'interruttore forzato non lo riaccende, la nota dice scaduta', () => {
    expect(offertaBfEvergreenAttiva({ interruttore: 'on', env: null, nowMs: PRIMO_DIC, scadenzaAtMs: BASE?.atMs })).toBe(false);
    const nota = databaseContextNote({ variante: 'bf', offertaBfNelPrompt: false, offertaBfScaduta: true });
    expect(nota).toContain("e' scaduta il 30 novembre");
    expect(nota).not.toContain('glieli spiega il consulente');
    expect(databaseContextNote({ variante: null, offertaBfNelPrompt: false, offertaBfScaduta: true })).not.toContain('Black Friday');
  });

  it('nota «offerta scaduta il 30 novembre» solo dopo la fine', () => {
    expect(notaBlackFridayScaduto({ nowMs: SERA_30 })).toBeNull();
    const nota = notaBlackFridayScaduto({ nowMs: PRIMO_DIC });
    expect(nota).toContain("e' scaduta il 30 novembre");
    expect(nota).toContain('Non nominarla mai di tua iniziativa');
    expect(notaBlackFridayScaduto({ nowMs: ms('2027-02-01T10:00:00+01:00') })).toBeNull();
  });

  it('senza offerta valgono i quattro video vsl-conferenza del manuale', () => {
    expect(MARIO_SYSTEM_PROMPT).toContain('Lavora, senza famiglia: https://lp.feniceacademy.it/vsl-conferenza-bx');
    expect(MARIO_SYSTEM_PROMPT).toContain('Non lavora, senza famiglia: https://lp.feniceacademy.it/vsl-conferenza-ax');
    expect(MARIO_SYSTEM_PROMPT).toContain('Lavora, con famiglia: https://lp.feniceacademy.it/vsl-conferenza-dx');
    expect(MARIO_SYSTEM_PROMPT).toContain('Non lavora, con famiglia: https://lp.feniceacademy.it/vsl-conferenza-ex');
    expect(MARIO_SYSTEM_PROMPT).not.toContain('vsl-offerta');
  });
});

describe('nota per le Conferme', () => {
  it('l\'appuntamento con l\'offerta porta il prefisso una volta sola', () => {
    const n = notaAppuntamentoConOfferta('Lavora, ha due figli');
    expect(n.startsWith(PREFISSO_NOTA_OFFERTA_BF)).toBe(true);
    expect(notaAppuntamentoConOfferta(n)).toBe(n);
  });
});
