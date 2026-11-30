import { describe, it, expect } from 'vitest';
import {
  AUMENTO_PREZZI_CONTEXT_NOTE,
  chatAumentoPrezzi,
  isMarkerAumentoPrezzi,
  notaAumentoPrezziPer,
  PROVENIENZA_AUMENTO_PREZZI,
  TESTO_LINK_AUMENTO_PREZZI,
} from './aumento-prezzi';
import { classificaPrimoMessaggio } from './primo-messaggio';
import { TESTO_LINK_BLACK_FRIDAY } from './black-friday';

describe('isMarkerAumentoPrezzi', () => {
  it('riconosce la frase precompilata del link', () => {
    expect(isMarkerAumentoPrezzi(TESTO_LINK_AUMENTO_PREZZI)).toBe(true);
  });

  it("regge apostrofo curvo, assente o con spazio, maiuscole e minuscole", () => {
    expect(isMarkerAumentoPrezzi('Vorrei maggiori info sui Percorsi di Fenice Academy prima dell’aumento dei prezzi')).toBe(true);
    expect(isMarkerAumentoPrezzi('vorrei maggiori info sui percorsi di fenice academy prima dell aumento dei prezzi')).toBe(true);
    expect(isMarkerAumentoPrezzi("VORREI MAGGIORI INFO SUI PERCORSI DI FENICE ACADEMY PRIMA DELL'AUMENTO DEI PREZZI")).toBe(true);
    expect(isMarkerAumentoPrezzi("Vorrei maggiori info sui Percorsi di Fenice Academy prima dell' aumento dei prezzi")).toBe(true);
  });

  it('regge frase accorciata o riscritta, e una riga in piu\'', () => {
    expect(isMarkerAumentoPrezzi('info sui percorsi di Fenice prima dell\'aumento prezzi')).toBe(true);
    expect(isMarkerAumentoPrezzi('Ciao! Fenice Academy, vorrei sapere dei corsi prima degli aumenti di prezzo')).toBe(true);
    expect(isMarkerAumentoPrezzi(`${TESTO_LINK_AUMENTO_PREZZI}\nMi chiamo Sara`)).toBe(true);
  });

  it('non scatta su frasi normali, ne su null', () => {
    expect(isMarkerAumentoPrezzi('Ciao, vorrei info sui corsi')).toBe(false);
    expect(isMarkerAumentoPrezzi('Quanto costano i percorsi di Fenice Academy?')).toBe(false);
    expect(isMarkerAumentoPrezzi('Ma ci sono stati aumenti dei prezzi?')).toBe(false);
    expect(isMarkerAumentoPrezzi('Ho visto un aumento dei prezzi ovunque, quanto costa?')).toBe(false);
    expect(isMarkerAumentoPrezzi(TESTO_LINK_BLACK_FRIDAY)).toBe(false);
    expect(isMarkerAumentoPrezzi(null)).toBe(false);
    expect(isMarkerAumentoPrezzi('')).toBe(false);
  });
});

describe('classificaPrimoMessaggio — link aumento prezzi', () => {
  it('primo o corrente → AUMENTO PREZZI', () => {
    const atteso = { tipo: 'aumento_prezzi', provenienza: PROVENIENZA_AUMENTO_PREZZI };
    expect(classificaPrimoMessaggio({ primoInbound: TESTO_LINK_AUMENTO_PREZZI, inboundCorrente: TESTO_LINK_AUMENTO_PREZZI })).toEqual(atteso);
    expect(classificaPrimoMessaggio({ primoInbound: 'ciao', inboundCorrente: TESTO_LINK_AUMENTO_PREZZI })).toEqual(atteso);
    expect(classificaPrimoMessaggio({ primoInbound: TESTO_LINK_AUMENTO_PREZZI, inboundCorrente: 'Scusa, poi rispondo' })).toEqual(atteso);
    expect(PROVENIENZA_AUMENTO_PREZZI).toBe('AUMENTO PREZZI');
  });

  it('una frase normale resta INBOUND', () => {
    expect(classificaPrimoMessaggio({ primoInbound: 'Quanto costa il corso?', inboundCorrente: 'Quanto costa il corso?' }))
      .toEqual({ tipo: 'inbound', provenienza: 'INBOUND' });
  });
});

describe('notaAumentoPrezziPer — la nota solo per questi lead', () => {
  it('chat adottata come AUMENTO PREZZI (qualunque caso) → nota', () => {
    expect(notaAumentoPrezziPer({ crmFunnel: 'AUMENTO PREZZI', testiInbound: ['ciao'] })).toBe(AUMENTO_PREZZI_CONTEXT_NOTE);
    expect(notaAumentoPrezziPer({ crmFunnel: ' aumento prezzi ', testiInbound: [] })).toBe(AUMENTO_PREZZI_CONTEXT_NOTE);
  });

  it('frase del link in cronologia su una chat di altro funnel → nota', () => {
    expect(notaAumentoPrezziPer({ crmFunnel: 'INBOUND', testiInbound: ['ciao', TESTO_LINK_AUMENTO_PREZZI] })).toBe(AUMENTO_PREZZI_CONTEXT_NOTE);
    expect(chatAumentoPrezzi({ crmFunnel: null, testiInbound: [TESTO_LINK_AUMENTO_PREZZI] })).toBe(true);
  });

  it('tutti gli altri lead → nessuna nota', () => {
    expect(notaAumentoPrezziPer({ crmFunnel: 'INBOUND', testiInbound: ['Quanto costa?', null] })).toBeNull();
    expect(notaAumentoPrezziPer({ crmFunnel: 'BLACK FRIDAY', testiInbound: [TESTO_LINK_BLACK_FRIDAY] })).toBeNull();
    expect(notaAumentoPrezziPer({ crmFunnel: 'PROFESSIONI', testiInbound: [] })).toBeNull();
    expect(notaAumentoPrezziPer({ crmFunnel: null, testiInbound: [] })).toBeNull();
  });

  it('la nota dice la sola cifra consentita e niente prezzi, date o offerte', () => {
    expect(AUMENTO_PREZZI_CONTEXT_NOTE).toContain('circa mille euro a percorso');
    expect(AUMENTO_PREZZI_CONTEXT_NOTE).toContain('consulente in call');
    expect(AUMENTO_PREZZI_CONTEXT_NOTE).not.toMatch(/\d{1,3}\.\d{3}|€|\d+\s*euro/i);
    expect(AUMENTO_PREZZI_CONTEXT_NOTE).not.toMatch(/black friday|vsl|se ti convince/i);
  });
});
