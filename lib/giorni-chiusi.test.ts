import { afterEach, describe, expect, it } from 'vitest';
import {
  GIORNI_CHIUSI_DEFAULT, ULTIMA_ORA_MATTINA, _resetGiorniChiusi, aggiornaGiorniChiusi,
  giorniChiusiCorrenti, parseGiorniChiusi,
} from './giorni-chiusi';
import { AGENDA_NON_AGGIORNATA, bookingSlotsContext, computeBookingDays } from './booking-slots';
import { checkDataAppuntamento } from './bot-outcome-rules';
import { giorniSpostamento, motivoDataNonValida } from './gdo-spostamento';
import { bloccoOreDistribuite } from './ore-occupate';

// Ore 10 di Roma (inverno, +01:00) del giorno dato.
const alle10 = (iso: string) => new Date(`${iso}T10:00:00+01:00`);
const giorni = (iso: string) => {
  const { day1, day2 } = computeBookingDays(alle10(iso), []);
  return [day1.date, day2.date];
};

afterEach(() => _resetGiorniChiusi());

describe('festivi di dicembre 2026 (titolare 30/11/2026)', () => {
  it('il 31/12 dà il 4 e il 5 gennaio (1/1 festa, 2/1 chiuso, 3/1 domenica)', () => {
    expect(giorni('2026-12-31')).toEqual(['2027-01-04', '2027-01-05']);
  });

  it('il 23/12 dà il 24 (solo mattina) e il 28', () => {
    const d = computeBookingDays(alle10('2026-12-23'), []);
    expect([d.day1.date, d.day2.date]).toEqual(['2026-12-24', '2026-12-28']);
    expect(d.soloMattina).toEqual(['2026-12-24']);
    expect(d.festiviScavalcati.map((f) => f.date)).toEqual(['2026-12-25', '2026-12-26']);
  });

  it('il 7/12 dà il 9 e il 10', () => {
    expect(giorni('2026-12-07')).toEqual(['2026-12-09', '2026-12-10']);
  });

  it('dopo le 20 del 31/12 resta 4 e 5 gennaio', () => {
    const { day1, day2 } = computeBookingDays(new Date('2026-12-31T21:00:00+01:00'), []);
    expect([day1.date, day2.date]).toEqual(['2027-01-04', '2027-01-05']);
  });

  it('il 2/1 e gli altri festivi non si propongono mai, da nessun giorno', () => {
    for (let g = new Date('2026-12-01T12:00:00Z'); g < new Date('2027-01-10T12:00:00Z'); g.setUTCDate(g.getUTCDate() + 1)) {
      for (const ora of ['T10:00:00+01:00', 'T21:30:00+01:00']) {
        const { day1, day2 } = computeBookingDays(new Date(`${g.toISOString().slice(0, 10)}${ora}`), []);
        for (const d of [day1.date, day2.date]) {
          expect(GIORNI_CHIUSI_DEFAULT.chiusi).not.toContain(d);
          expect(new Date(`${d}T12:00:00Z`).getUTCDay()).not.toBe(0);
        }
      }
    }
  });

  it('fuori dalle feste non cambia niente', () => {
    expect(giorni('2026-12-02')).toEqual(['2026-12-03', '2026-12-04']);
    const d = computeBookingDays(alle10('2026-12-02'), []);
    expect(d.festiviScavalcati).toEqual([]);
    expect(d.soloMattina).toEqual([]);
  });
});

describe('guardia sulla data', () => {
  const now = alle10('2026-12-23').getTime();
  const finestra = ['2026-12-24', '2026-12-28'];

  it('il 24 pomeriggio viene rifiutato, la mattina passa (ultimo slot alle 13)', () => {
    expect(ULTIMA_ORA_MATTINA).toBe(13);
    expect(checkDataAppuntamento('2026-12-24T15:00:00+01:00', now, [], finestra)).toEqual({ ok: false, motivo: 'solo_mattina' });
    expect(checkDataAppuntamento('2026-12-24T13:30:00+01:00', now, [], finestra)).toEqual({ ok: false, motivo: 'solo_mattina' });
    expect(checkDataAppuntamento('2026-12-24T11:00:00+01:00', now, [], finestra)).toEqual({ ok: true });
    expect(checkDataAppuntamento('2026-12-24T13:00:00+01:00', now, [], finestra)).toEqual({ ok: true });
  });

  it('un festivo è giorno chiuso anche se il modello lo aveva nella finestra', () => {
    expect(checkDataAppuntamento('2026-12-25T11:00:00+01:00', now, [], ['2026-12-25'])).toEqual({ ok: false, motivo: 'giorno_chiuso' });
    expect(checkDataAppuntamento('2027-01-02T11:00:00+01:00', alle10('2026-12-31').getTime(), [])).toEqual({ ok: false, motivo: 'giorno_chiuso' });
  });

  it('senza giorni del turno la finestra ricalcolata salta i festivi', () => {
    expect(checkDataAppuntamento('2027-01-04T18:00:00+01:00', alle10('2026-12-31').getTime(), [])).toEqual({ ok: true });
  });
});

describe('spostamento', () => {
  it('toglie i festivi e il 24 pomeriggio', () => {
    expect(giorniSpostamento(alle10('2026-12-23'), [])).toEqual(['2026-12-24']);
    const callVecchia = '2026-12-23T18:00:00+01:00';
    expect(motivoDataNonValida('2026-12-24T17:00:00+01:00', callVecchia, alle10('2026-12-23').getTime(), [])).toBe('solo_mattina');
    expect(motivoDataNonValida('2026-12-25T11:00:00+01:00', callVecchia, alle10('2026-12-23').getTime(), [])).toBe('giorno_chiuso');
    expect(motivoDataNonValida('2026-12-24T11:00:00+01:00', callVecchia, alle10('2026-12-23').getTime(), [])).toBeNull();
  });
});

describe('prompt di Mario', () => {
  it('il 23/12: solo mattina sul 24, i festivi e la nota sull agenda', () => {
    const t = bookingSlotsContext(alle10('2026-12-23'), { ranges: [] });
    expect(t).toContain('giovedì 24/12/2026, SOLO LA MATTINA, dalle 10:00 alle 13:00');
    expect(t).toContain('lunedì 28/12/2026, dalle 10:00 alle 21:00');
    expect(t).toContain('GIORNI CHIUSI: venerdì 25/12/2026, sabato 26/12/2026');
    expect(t).toContain(AGENDA_NON_AGGIORNATA);
    expect(t).not.toContain('ferragosto');
  });

  it('fuori dalle feste il blocco non ha la nota', () => {
    const t = bookingSlotsContext(alle10('2026-12-02'), { ranges: [] });
    expect(t).not.toContain('GIORNI CHIUSI');
    expect(t).not.toContain(AGENDA_NON_AGGIORNATA);
  });

  it('le ore da proporre del 24 sono solo della mattina', () => {
    const b = bloccoOreDistribuite(
      [{ label: 'giovedì 24/12/2026', date: '2026-12-24' }],
      { soglia: 3, giorni: { '2026-12-24': { '18': 9 } } },
      ['2026-12-24'],
    );
    expect(b).toContain('giovedì 24/12/2026 (solo la mattina): la mattina');
    expect(b).not.toContain('il pomeriggio 1');
    expect(b).not.toContain('Già piene');
  });
});

describe('app_settings.giorni_chiusi', () => {
  it('parsa il dato e rifiuta una data scritta male', () => {
    expect(parseGiorniChiusi({ chiusi: ['2027-04-06'], solo_mattina: [] })).toEqual({ chiusi: ['2027-04-06'], solo_mattina: [] });
    expect(parseGiorniChiusi({ chiusi: ['2027-02-30'] })).toBeNull();
    expect(parseGiorniChiusi({ altro: 1 })).toBeNull();
    expect(parseGiorniChiusi('{"chiusi":[],"solo_mattina":[]}')).toEqual({ chiusi: [], solo_mattina: [] });
  });

  const finta = (value: unknown, error: unknown = null) => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: value === undefined ? null : { value }, error }) }) }) }),
  }) as never;

  it('il valore letto vale per il calcolo; scritto male o assente resta il default', async () => {
    await aggiornaGiorniChiusi(finta({ chiusi: [], solo_mattina: [] }), 1);
    expect(giorni('2026-12-07')).toEqual(['2026-12-08', '2026-12-09']);
    _resetGiorniChiusi();
    await aggiornaGiorniChiusi(finta({ chiusi: 'boh' }), 1);
    expect(giorniChiusiCorrenti()).toBe(GIORNI_CHIUSI_DEFAULT);
    _resetGiorniChiusi();
    await aggiornaGiorniChiusi(finta(undefined), 1);
    expect(giorniChiusiCorrenti()).toBe(GIORNI_CHIUSI_DEFAULT);
  });
});
