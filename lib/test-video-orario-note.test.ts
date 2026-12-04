import { describe, it, expect } from 'vitest';
import { notaInviato, notaNonAperto, notaNonInviato, notaNonVisto, notaProgrammato, notaVisto, quandoBreve } from './test-video-orario-note';
import { tipoNota } from './note-dedup';
import { neutralizzaMarcatoreMotivo } from './bot-outcome';

const roma = (s: string) => Date.parse(`${s}:00+01:00`);

describe('note alle Conferme del test video', () => {
  it('testi esatti', () => {
    expect(quandoBreve(roma('2026-12-04T21:00'))).toBe('ven 4/12 alle 21:00');
    expect(notaProgrammato(roma('2026-12-03T21:00'), 'lead')).toBe(
      "🎬 VIDEO PROGRAMMATO — lo riceve gio 3/12 alle 21:00 (all'orario scelto da lui), chiamare dopo le 21:20 per verificare che l'abbia visto");
    expect(notaProgrammato(roma('2026-12-04T08:30'), 'ripiego')).toBe(
      "🎬 VIDEO PROGRAMMATO — lo riceve ven 4/12 alle 08:30 (non ha risposto su quando guardarlo), chiamare dopo le 08:50 per verificare che l'abbia visto");
    expect(notaInviato(roma('2026-12-03T21:00'), roma('2026-12-04T00:00'), false)).toBe(
      "🎬 VIDEO INVIATO — gio 3/12 alle 21:00 (link attivo fino alle 00:00), chiamare dopo le 21:20 per verificare che l'abbia visto");
    expect(notaVisto(roma('2026-12-03T21:07'), 'link')).toBe('✅ VIDEO SÌ — visto alle 21:07 di gio 3/12 (ha aperto il link del video)');
    expect(notaVisto(roma('2026-12-03T21:40'), 'chat', 'fatto!')).toBe('✅ VIDEO SÌ — visto alle 21:40 di gio 3/12 (ha scritto in chat «fatto!»)');
    expect(notaNonAperto(roma('2026-12-04T00:00'))).toBe('❌ VIDEO NO — non aperto: il link è scaduto ven 4/12 alle 00:00 senza essere aperto e non ha scritto FATTO');
    expect(notaNonVisto('non ho tempo di guardarlo')).toBe('❌ VIDEO NO — ha scritto in chat: «non ho tempo di guardarlo»');
    expect(notaNonInviato('finestra_chiusa')).toContain('❌ VIDEO NO — il link del video non si è potuto mandare');
  });

  it('quattro tipi distinti per la regola «una nota per tipo», e il CRM non li riscrive', () => {
    const note = [
      notaProgrammato(roma('2026-12-03T21:00'), 'lead'),
      notaInviato(roma('2026-12-03T21:00'), roma('2026-12-04T00:00'), false),
      notaVisto(roma('2026-12-03T21:07'), 'link'),
      notaNonAperto(roma('2026-12-04T00:00')),
    ];
    expect(note.map(tipoNota)).toEqual(['🎬 VIDEO PROGRAMMATO', '🎬 VIDEO INVIATO', '✅ VIDEO SÌ', '❌ VIDEO NO']);
    for (const n of note) expect(neutralizzaMarcatoreMotivo(n)).toBe(n);
  });
});
