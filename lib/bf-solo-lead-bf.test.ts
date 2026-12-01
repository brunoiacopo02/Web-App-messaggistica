import { describe, it, expect } from 'vitest';
import {
  blackFridayVince, funnelBlackFridayAttivo, notaBlackFridayScaduto, parseScadenza, testiInboundBlackFridaySpontanei,
} from './black-friday';
import { offertaBfEvergreenAttiva } from './offerta-bf-evergreen';
import { videoLiveDelLancioVale } from './lancio-followup';
import { MARIO_SYSTEM_PROMPT } from './mario-prompt';

// Titolare 01/12/2026: il Black Friday resta solo ai lead BF veri. Casi reali di oggi.
const BASE = parseScadenza('2026-11-30T23:59:59+01:00');
const PROROGA = parseScadenza('2026-12-05T23:59:59+01:00');
const ORE_14_PRIMO_DIC = Date.parse('2026-12-01T14:00:00+01:00');

const base = {
  lancioSlug: null, lancioFase: null, gdoAgendaAt: null, botScheduledAt: null, gdoAppuntamentoAt: null,
  now: ORE_14_PRIMO_DIC,
};
// Il funnel BF e' acceso per i lead BF fino alla proroga (come in drainMarioReplies).
const attivoLeadBf = funnelBlackFridayAttivo({ nowMs: ORE_14_PRIMO_DIC, scadenzaAtMs: PROROGA!.atMs });

describe('conv 37331: lead CORSO 10 ORE che ripete "black friday" dopo il pitch evergreen', () => {
  const rows = [
    { direction: 'out', body: "Ciao Raffaele, sono Marta, l'assistente digitale di Fenice Academy. Le tue 10 ore gratuite arrivano via email a minuti." },
    { direction: 'in', body: 'Per il momento punto a una seconda entrata' },
    { direction: 'out', body: 'Con il Black Friday la quota, che normalmente va dai 2.000 ai 4.000 euro, è dai 1.000 ai 3.000 euro a seconda del percorso, e si può rateizzare.' },
    { direction: 'in', body: 'Possiamo fare la mattina alle 8:30? Solo questo orario, sennò possiamo fare anche dopo lunedì tanto non farò in tempo per il prezzo black friday' },
    { direction: 'in', body: 'Buongiorno purtroppo devo disdire tutto per lavoro' },
  ];

  it('la sua frase non lo fa lead del Black Friday', () => {
    expect(testiInboundBlackFridaySpontanei(rows)).toEqual([]);
  });

  it('non vince il funnel BF (niente "per te vale fino al 5 dicembre")', () => {
    expect(attivoLeadBf).toBe(true);
    expect(blackFridayVince({
      ...base, attivo: attivoLeadBf, crmFunnel: 'CORSO 10 ORE', testiInbound: testiInboundBlackFridaySpontanei(rows),
    })).toBe(false);
  });

  it('riceve la nota «scaduta il 30 novembre» (fine per tutti, non la proroga)', () => {
    const nota = notaBlackFridayScaduto({ nowMs: ORE_14_PRIMO_DIC });
    expect(nota).toContain('scaduta il 30 novembre');
    expect(nota).toContain('Non nominarla mai');
  });

  it('anche dopo la VSL dell\'offerta mandata da noi la frase non conta', () => {
    expect(testiInboundBlackFridaySpontanei([
      { direction: 'out', body: '*Prima della videochiamata guarda questo video* 👉 https://lp.feniceacademy.it/vsl-offerta' },
      { direction: 'in', body: 'ho visto il video del black friday' },
    ])).toEqual([]);
  });
});

describe('i lead BF veri restano BF fino al 5/12', () => {
  it('chi scrive per primo la frase del link resta del funnel', () => {
    const rows = [
      { direction: 'in', body: "Ciao, sono interessato a saperne di più sull'offerta Black Friday" },
      { direction: 'out', body: "Ciao! L'offerta Black Friday..." },
      { direction: 'in', body: 'lavoro' },
    ];
    const testi = testiInboundBlackFridaySpontanei(rows);
    expect(testi).toHaveLength(1);
    expect(blackFridayVince({ ...base, attivo: attivoLeadBf, crmFunnel: null, testiInbound: testi })).toBe(true);
  });

  it('crm_funnel BLACK FRIDAY resta BF anche senza frase', () => {
    expect(blackFridayVince({ ...base, attivo: attivoLeadBf, crmFunnel: 'BLACK FRIDAY', testiInbound: [] })).toBe(true);
  });
});

describe('un evergreen di oggi: VSL conferenza e nessun Black Friday', () => {
  it('l\'offerta evergreen e\' spenta dopo il 30/11 anche con l\'interruttore on', () => {
    expect(offertaBfEvergreenAttiva({ interruttore: 'on', nowMs: ORE_14_PRIMO_DIC, scadenzaAtMs: BASE!.atMs })).toBe(false);
  });

  it('il manuale di Mario ha i quattro vsl-conferenza-*', () => {
    for (const v of ['ax', 'bx', 'dx', 'ex']) {
      expect(MARIO_SYSTEM_PROMPT).toContain(`lp.feniceacademy.it/vsl-conferenza-${v}`);
    }
  });
});

describe('conv 17618: lead di database su una vecchia chat del lancio', () => {
  it('non riceve la registrazione della live (vsl-offerta)', () => {
    expect(videoLiveDelLancioVale({ lancioStandard: true, eventoPassato: true, chatDatabase: true })).toBe(false);
  });
  it('la chat del lancio vera la riceve ancora', () => {
    expect(videoLiveDelLancioVale({ lancioStandard: true, eventoPassato: true, chatDatabase: false })).toBe(true);
  });
});
