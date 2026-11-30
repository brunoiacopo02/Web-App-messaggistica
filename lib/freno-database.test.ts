import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  valutaFreno, numeriDelFreno, giorniTuttiHigh, parseSettingsFreno, parseStatoFreno, aggiornaFrenoDatabase,
  FRENO_SPENTO, type StatoFreno,
} from './freno-database';
import { piuGiorni, type Qualita, type StatoQualita, type UltimaLettura } from './qualita-numeri';

const NUMERI = ['+393520158061', '+393520413199', '+393522018718', '+393522070047', '+393522622245', '+393522660042', '+393522782508'];
const OGGI = '2026-12-10';

/** Stato qualita': `giorni[k]` = letture del giorno OGGI-k (numero → qualita'; assente = HIGH). Le ultime = quelle di oggi. */
function stato(giorni: Record<string, Qualita>[]): Pick<StatoQualita, 'storico' | 'ultime'> {
  const storico: Record<string, Record<string, Qualita>> = {};
  const ultime: Record<string, UltimaLettura> = {};
  for (const n of NUMERI) {
    storico[n] = {};
    giorni.forEach((g, k) => { storico[n][piuGiorni(OGGI, -k)] = g[n] ?? 'HIGH'; });
    const q = (giorni[0]?.[n] ?? 'HIGH') as 'HIGH' | 'MEDIUM' | 'LOW';
    ultime[n] = { qualita: q, alle: `${OGGI}T10:00:00Z`, cattiveDiFila: q === 'HIGH' ? 0 : 2 };
  }
  return { storico, ultime };
}
const low = (...idx: number[]) => Object.fromEntries(idx.map((i) => [NUMERI[i], 'LOW' as Qualita]));
const FERMO: StatoFreno = { attivo: true, dal: '2026-12-05', motivo: 'x' };
const valuta = (s: Pick<StatoQualita, 'storico' | 'ultime'>, precedente: StatoFreno = FRENO_SPENTO) =>
  valutaFreno({ oggi: OGGI, numeri: NUMERI, stato: s, precedente });

describe('scatto', () => {
  it('3 numeri LOW: niente fermo', () => {
    const r = valuta(stato([low(0, 1, 2)]));
    expect(r).toMatchObject({ fermo: false, cambio: null });
    expect(r.numeriLow).toHaveLength(3);
  });
  it('4 numeri LOW: fermo, cambio "scattato"', () => {
    const r = valuta(stato([low(0, 1, 2, 3)]));
    expect(r).toMatchObject({ fermo: true, cambio: 'scattato', giorniTuttiHigh: 0 });
    expect(r.numeriLow).toEqual(NUMERI.slice(0, 4));
  });
  it('un LOW conta solo con due letture cattive di fila: 4 LOW di cui uno isolato = niente fermo', () => {
    const s = stato([low(0, 1, 2, 3)]);
    s.ultime![NUMERI[3]] = { ...s.ultime![NUMERI[3]], cattiveDiFila: 1 };
    const r = valuta(s);
    expect(r).toMatchObject({ fermo: false, cambio: null });
    expect(r.numeriLow).toHaveLength(3);
  });
  it('letture_low impostabile: con 1 basta la lettura isolata', () => {
    const s = stato([low(0, 1, 2, 3)]);
    s.ultime![NUMERI[3]] = { ...s.ultime![NUMERI[3]], cattiveDiFila: 1 };
    expect(valutaFreno({ oggi: OGGI, numeri: NUMERI, stato: s, precedente: FRENO_SPENTO, lettureLow: 1 }).fermo).toBe(true);
  });
  it('MEDIUM non conta come LOW', () => {
    const s = stato([{ ...low(0, 1, 2), [NUMERI[3]]: 'MEDIUM' }]);
    expect(valuta(s).fermo).toBe(false);
  });
  it('soglia impostabile', () => {
    expect(valutaFreno({ oggi: OGGI, numeri: NUMERI, stato: stato([low(0, 1)]), precedente: FRENO_SPENTO, sogliaLow: 2 }).fermo).toBe(true);
  });
});

describe('isteresi e rientro', () => {
  it('il fermo resta il giorno dopo con 3 LOW', () => {
    const r = valuta(stato([low(0, 1, 2), low(0, 1, 2, 3)]), FERMO);
    expect(r).toMatchObject({ fermo: true, cambio: null });
  });
  it('resta con 3 giorni tutti HIGH', () => {
    const r = valuta(stato([{}, {}, {}, low(0, 1, 2, 3)]), FERMO);
    expect(r).toMatchObject({ fermo: true, cambio: null, giorniTuttiHigh: 3 });
  });
  it('rientra al 4o giorno tutti HIGH', () => {
    const r = valuta(stato([{}, {}, {}, {}, low(0, 1, 2, 3)]), FERMO);
    expect(r).toMatchObject({ fermo: false, cambio: 'rientrato', giorniTuttiHigh: 4 });
  });
  it('un MEDIUM interrompe la serie degli HIGH', () => {
    const r = valuta(stato([{}, {}, { [NUMERI[5]]: 'MEDIUM' }, {}, {}, {}]), FERMO);
    expect(r).toMatchObject({ fermo: true, giorniTuttiHigh: 2 });
  });
  it('un giorno senza lettura interrompe la serie', () => {
    const s = stato([{}, {}, {}, {}]);
    delete s.storico[NUMERI[2]][piuGiorni(OGGI, -1)];
    expect(valuta(s, FERMO)).toMatchObject({ fermo: true, giorniTuttiHigh: 1 });
  });
  it('giorni di rientro impostabili', () => {
    const r = valutaFreno({ oggi: OGGI, numeri: NUMERI, stato: stato([{}, {}]), precedente: FERMO, giorniHigh: 2 });
    expect(r.cambio).toBe('rientrato');
  });
  it('senza fermo, tutti HIGH: niente cambio', () => {
    expect(valuta(stato([{}, {}, {}, {}, {}]))).toMatchObject({ fermo: false, cambio: null, giorniTuttiHigh: 5 });
  });
  it('nessun numero: niente serie, niente fermo', () => {
    expect(giorniTuttiHigh({}, [], OGGI)).toBe(0);
  });
});

describe('numeri che contano', () => {
  const tetti = Object.fromEntries(NUMERI.map((n) => [`whatsapp:${n}`, 100000]));
  it('tutti quelli con tetto > 0, 0042 compreso', () => {
    expect(numeriDelFreno({ primario: `whatsapp:${NUMERI[1]}`, secondari: NUMERI.filter((_, i) => i !== 1).map((n) => `whatsapp:${n}`), tetti, pause: {} }).sort())
      .toEqual([...NUMERI].sort());
  });
  it('un numero fermato dal cron (pausa, tetto 0) conta ancora; il primario uscito anche; uno a 0 a mano no', () => {
    const t = { ...tetti, [`whatsapp:${NUMERI[0]}`]: 0, [`whatsapp:${NUMERI[4]}`]: 0 };
    delete (t as Record<string, number>)[`whatsapp:${NUMERI[1]}`];
    const r = numeriDelFreno({
      primario: NUMERI[1], secondari: NUMERI.filter((_, i) => i !== 1), tetti: t,
      pause: { [NUMERI[0]]: { fino: OGGI, tettoPrima: 100000, dal: OGGI } },
    });
    expect(r).toContain(NUMERI[0]);
    expect(r).toContain(NUMERI[1]);
    expect(r).not.toContain(NUMERI[4]);
  });
});

describe('impostazioni', () => {
  it('default 4 e 4, rete accesa', () => {
    expect(parseSettingsFreno({ attivo: true })).toEqual({ disattivato: false, sogliaLow: 4, giorniHigh: 4, lettureLow: 2 });
    expect(parseSettingsFreno(null)).toEqual({ disattivato: false, sogliaLow: 4, giorniHigh: 4, lettureLow: 2 });
  });
  it('valori letti, sporchi = default', () => {
    expect(parseSettingsFreno({ freno: { disattivato: true, soglia_low: 3, giorni_high: '5', letture_low: 3 } })).toEqual({ disattivato: true, sogliaLow: 3, giorniHigh: 5, lettureLow: 3 });
    expect(parseSettingsFreno({ freno: { disattivato: 'si', soglia_low: -1, giorni_high: 'tanti', letture_low: 0 } })).toEqual({ disattivato: false, sogliaLow: 4, giorniHigh: 4, lettureLow: 2 });
  });
  it('stato assente o sporco = spento', () => {
    expect(parseStatoFreno(undefined).attivo).toBe(false);
    expect(parseStatoFreno({ attivo: 'true' }).attivo).toBe(false);
    expect(parseStatoFreno({ attivo: true, dal: OGGI }).attivo).toBe(true);
  });
});

/** Supabase finto: app_settings in memoria, event_log in un array. */
function supaFinto(righe: Record<string, unknown>) {
  const eventi: { type: string; payload: unknown }[] = [];
  const supa = {
    from: (t: string) => ({
      select: () => ({ in: async (_c: string, keys: string[]) => ({ data: keys.filter((k) => k in righe).map((key) => ({ key, value: righe[key] })), error: null }) }),
      upsert: async (r: { key: string; value: unknown }) => { righe[r.key] = r.value; return { error: null }; },
      insert: async (r: { type: string; payload: unknown }) => { if (t === 'event_log') eventi.push(r); return { error: null }; },
    }),
  };
  return { supa: supa as never, righe, eventi };
}

describe('aggiornaFrenoDatabase (cron qualita-numeri)', () => {
  const tetti = Object.fromEntries(NUMERI.map((n) => [`whatsapp:${n}`, 100000]));
  const base = { oggi: OGGI, adesso: new Date(`${OGGI}T10:00:00Z`), tetti, primario: NUMERI[1], secondari: NUMERI.filter((_, i) => i !== 1) };
  it('scatta: scrive database_freno e l\'evento database_freno_scattato', async () => {
    const f = supaFinto({ database_bot: { attivo: true } });
    const r = await aggiornaFrenoDatabase(f.supa, { ...base, stato: { ...stato([low(0, 1, 2, 3)]), pause: {} } as StatoQualita });
    expect(r).toMatchObject({ fermo: true, cambio: 'scattato' });
    expect(f.righe.database_freno).toMatchObject({ attivo: true, dal: OGGI });
    expect(f.eventi.map((e) => e.type)).toEqual(['database_freno_scattato']);
  });
  it('nessun cambio: nessuna scrittura, nessun evento', async () => {
    const f = supaFinto({ database_bot: { attivo: true }, database_freno: FERMO });
    await aggiornaFrenoDatabase(f.supa, { ...base, stato: { ...stato([low(0, 1, 2)]), pause: {} } as StatoQualita });
    expect(f.righe.database_freno).toBe(FERMO);
    expect(f.eventi).toHaveLength(0);
  });
  it('rientra: database_freno spento e l\'evento database_freno_rientrato', async () => {
    const f = supaFinto({ database_bot: { attivo: true }, database_freno: FERMO });
    await aggiornaFrenoDatabase(f.supa, { ...base, stato: { ...stato([{}, {}, {}, {}]), pause: {} } as StatoQualita });
    expect(f.righe.database_freno).toMatchObject({ attivo: false, rientratoIl: OGGI });
    expect(f.eventi.map((e) => e.type)).toEqual(['database_freno_rientrato']);
  });
});

describe('perimetro: il freno ferma solo le aperture database', () => {
  // Chat aperte, risposte, agende, evergreen e Black Friday non passano da qui: l'unico
  // a leggere il fermo e' l'arruolamento database; l'unico a scriverlo il cron della qualita'.
  it('solo database-enroll e qualita-numeri usano il freno', () => {
    const radice = join(__dirname, '..');
    const trovati: string[] = [];
    const visita = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) { if (f !== 'node_modules' && !f.startsWith('.')) visita(p); continue; }
        if (!/\.tsx?$/.test(f) || /\.test\.tsx?$/.test(f) || f === 'freno-database.ts') continue;
        if (/from '[^']*freno-database'|'database_freno'/.test(readFileSync(p, 'utf8'))) trovati.push(relative(radice, p).replace(/\\/g, '/'));
      }
    };
    visita(join(radice, 'lib'));
    visita(join(radice, 'app'));
    expect(trovati.sort()).toEqual(['lib/database-enroll.ts', 'lib/qualita-numeri.ts']);
  });
});
