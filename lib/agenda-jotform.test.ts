import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  calcolaAgendaJotform, campiCambiati, configDaGiorni, differenzeSlot, estraiConfig,
} from './agenda-jotform';
import { GIORNI_CHIUSI_DEFAULT } from './giorni-chiusi';
import { eseguiAgendaJotform, parseInterruttore } from './agenda-jotform-sync';
import type { BookingDays } from './booking-slots';

const gc = GIORNI_CHIUSI_DEFAULT;
// Nessuna chiusura lunga (BOOKING_BLACKOUT): solo festivi e domeniche.
const calc = (isoConOffset: string) => calcolaAgendaJotform(new Date(isoConOffset), gc, []);
const intervals = (s: string) => JSON.parse(s) as { from: string; to: string; days: string[] }[];
const ORE_GIORNO = ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00'];
const ORE_DAY2 = ['09:00', ...ORE_GIORNO];

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('calcolaAgendaJotform: i due giorni del bot', () => {
  it('lunedì 30/11 alle 21:00 → mercoledì 2 e giovedì 3/12', () => {
    const r = calc('2026-11-30T21:00:00+01:00');
    expect([r.days.day1.date, r.days.day2.date]).toEqual(['2026-12-02', '2026-12-03']);
    expect(r.config.startDate).toBe('2026-12-02');
    expect(r.config.endDate).toBe('2026-12-03');
    expect(intervals(r.config.intervals)).toEqual([
      { from: '10:00', to: '22:00', days: ['Wed'] },
      { from: '9:00', to: '22:00', days: ['Thu'] },
    ]);
    expect(JSON.parse(r.config.blockoutDates)).toEqual([{ startDate: '', endDate: '' }]);
    expect(r.slotAttesi).toEqual({ '2026-12-02': ORE_GIORNO, '2026-12-03': ORE_DAY2 });
  });

  it('lunedì 30/11 alle 19:00 → ancora martedì 1 e mercoledì 2', () => {
    const r = calc('2026-11-30T19:00:00+01:00');
    expect([r.days.day1.date, r.days.day2.date]).toEqual(['2026-12-01', '2026-12-02']);
  });

  it('7/12 (sera e mattina) → 9 e 10, l\'8 festivo saltato', () => {
    for (const t of ['2026-12-07T20:01:00+01:00', '2026-12-07T10:00:00+01:00']) {
      const r = calc(t);
      expect([r.days.day1.date, r.days.day2.date]).toEqual(['2026-12-09', '2026-12-10']);
    }
  });

  it('venerdì 4/12 sera → lunedì 7 e mercoledì 9, l\'8 bloccato in mezzo', () => {
    const r = calc('2026-12-04T20:01:00+01:00');
    expect([r.config.startDate, r.config.endDate]).toEqual(['2026-12-07', '2026-12-09']);
    expect(JSON.parse(r.config.blockoutDates)).toEqual([{ startDate: '2026-12-08', endDate: '2026-12-08' }]);
    expect(intervals(r.config.intervals).map((i) => i.days[0])).toEqual(['Mon', 'Wed']);
  });

  it('23/12 alle 10:00 → 24 solo mattina e 28, 25-27 bloccati', () => {
    const r = calc('2026-12-23T10:00:00+01:00');
    expect([r.days.day1.date, r.days.day2.date]).toEqual(['2026-12-24', '2026-12-28']);
    expect(intervals(r.config.intervals)).toEqual([
      { from: '10:00', to: '14:00', days: ['Thu'] },
      { from: '9:00', to: '22:00', days: ['Mon'] },
    ]);
    expect(JSON.parse(r.config.blockoutDates)).toEqual([{ startDate: '2026-12-25', endDate: '2026-12-27' }]);
    expect(r.slotAttesi['2026-12-24']).toEqual(['10:00', '11:00', '12:00', '13:00']);
  });

  it('29/12 sera → 31 solo mattina e 4/1 (1, 2 chiusi, 3 domenica)', () => {
    const r = calc('2026-12-29T20:30:00+01:00');
    expect([r.days.day1.date, r.days.day2.date]).toEqual(['2026-12-31', '2027-01-04']);
    expect(intervals(r.config.intervals)[0]).toEqual({ from: '10:00', to: '14:00', days: ['Thu'] });
  });

  it('31/12 (mattina e sera) → 4 e 5 gennaio', () => {
    for (const t of ['2026-12-31T10:00:00+01:00', '2026-12-31T21:00:00+01:00']) {
      const r = calc(t);
      expect([r.config.startDate, r.config.endDate]).toEqual(['2027-01-04', '2027-01-05']);
      expect(intervals(r.config.intervals).map((i) => i.days[0])).toEqual(['Mon', 'Tue']);
      // rollingDays arriva al 5 gennaio anche guardando il form l'1 gennaio.
      expect(Number(r.config.rollingDays)).toBeGreaterThanOrEqual(6);
    }
  });

  it('5/1 sera → 7 e 8 (il 6 è chiuso ed è «oggi» dopo le 20)', () => {
    const r = calc('2027-01-05T20:01:00+01:00');
    expect([r.config.startDate, r.config.endDate]).toEqual(['2027-01-07', '2027-01-08']);
  });

  it('sabato sera 28/11 → lunedì 30 e martedì 1', () => {
    const r = calc('2026-11-28T20:01:00+01:00');
    expect([r.config.startDate, r.config.endDate]).toEqual(['2026-11-30', '2026-12-01']);
  });

  it('domenica sera 29/11 → martedì 1 e mercoledì 2, come il bot', () => {
    const r = calc('2026-11-29T20:01:00+01:00');
    expect([r.config.startDate, r.config.endDate]).toEqual(['2026-12-01', '2026-12-02']);
  });

  it('domenica sera con BOOKING_DOMENICA_COME_SABATO=true → lunedì e martedì, come il bot', () => {
    vi.stubEnv('BOOKING_DOMENICA_COME_SABATO', 'true');
    const r = calc('2026-11-29T20:01:00+01:00');
    expect([r.config.startDate, r.config.endDate]).toEqual(['2026-11-30', '2026-12-01']);
  });

  it('chiusura lunga che porta day2 sullo stesso giorno della settimana: un intervallo solo, il più stretto', () => {
    const days = {
      day1: { label: '', date: '2026-08-10' }, day2: { label: '', date: '2026-08-17' },
      day1Imminente: true, chiusuraPrimaDiDay1: null, chiusuraDopoDay1: null, festiviScavalcati: [], soloMattina: [],
    } satisfies BookingDays;
    const r = configDaGiorni(days, '2026-08-09');
    expect(intervals(r.config.intervals)).toEqual([{ from: '10:00', to: '22:00', days: ['Mon'] }]);
    expect(JSON.parse(r.config.blockoutDates)).toEqual([{ startDate: '2026-08-11', endDate: '2026-08-16' }]);
    expect(r.slotAttesi['2026-08-17']).toEqual(ORE_GIORNO);
  });
});

describe('cron alle 18:01 e 19:01 UTC: un giro alle 20:01 di Roma in ogni stagione', () => {
  const romaHM = (d: Date) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
  // Ora legale: fino al 24/10/2026 e dal 28/03/2027 (cambi nella notte fra sabato e domenica).
  for (const giorno of ['2026-10-24', '2026-10-25', '2026-10-26', '2026-11-30', '2027-03-27', '2027-03-28', '2027-03-29', '2027-07-15']) {
    it(`${giorno}: uno dei due giri cade alle 20:01 di Roma e calcola come il bot dopo le 20`, () => {
      const giri = [18, 19].map((h) => new Date(`${giorno}T${h}:01:00Z`));
      const alle2001 = giri.filter((d) => romaHM(d) === '20:01');
      expect(alle2001).toHaveLength(1);
      // L'altro giro (19:01 o 21:01) dà gli stessi giorni del momento in cui cade: idempotente.
      const sera = calcolaAgendaJotform(alle2001[0], gc, []);
      const domani = new Date(`${giorno}T12:00:00Z`);
      domani.setUTCDate(domani.getUTCDate() + 1);
      const mattinaDopo = calcolaAgendaJotform(new Date(`${domani.toISOString().slice(0, 10)}T08:00:00Z`), gc, []);
      expect(sera.config).toEqual({ ...mattinaDopo.config, rollingDays: sera.config.rollingDays });
    });
  }
});

describe('confronto con il form', () => {
  // Come lo ha restituito il GET della domanda 3 il 30/11/2026.
  const formOggi = {
    type: 'control_appointment',
    intervals: '[{"from":"9:00","to":"22:10","days":["Tue","Wed"]}]',
    blockoutDates: '[{"startDate":"","endDate":""}]',
    startDate: '', endDate: '', rollingDays: '5', minScheduleNotice: '5',
  };

  it('estraiConfig prende solo i campi gestiti e campiCambiati ignora gli spazi nel JSON', () => {
    const prima = estraiConfig(formOggi);
    expect(Object.keys(prima)).toEqual(['intervals', 'startDate', 'endDate', 'blockoutDates', 'rollingDays']);
    const dopo = calc('2026-11-30T21:00:00+01:00').config;
    expect(campiCambiati(prima, dopo)).toEqual(['intervals', 'startDate', 'endDate']);
    expect(campiCambiati({ ...dopo, blockoutDates: '[ {"startDate":"", "endDate":""} ]' }, dopo)).toEqual([]);
  });

  it('differenzeSlot: giorni in più, mancanti, ore diverse; libero/occupato non conta', () => {
    const attesi = { '2026-12-02': ['10:00', '11:00'], '2026-12-03': ['09:00'] };
    expect(differenzeSlot(attesi, { '2026-12-02': { '10:00': true, '11:00': false }, '2026-12-03': { '09:00': true } })).toEqual([]);
    expect(differenzeSlot(attesi, { '2026-12-01': { '10:00': true }, '2026-12-02': { '09:00': true, '10:00': true, '11:00': true } })).toEqual([
      'giorno in più: 2026-12-01', '2026-12-02 in più 09:00', 'giorno mancante: 2026-12-03',
    ]);
  });
});

describe('parseInterruttore', () => {
  it('acceso solo con attivo === true', () => {
    expect(parseInterruttore({ attivo: true })).toEqual({ attivo: true });
    expect(parseInterruttore('{"attivo":true}')).toEqual({ attivo: true });
    for (const v of [null, undefined, {}, { attivo: 'true' }, { attivo: false }, 'x', []]) expect(parseInterruttore(v)).toEqual({ attivo: false });
  });
});

describe('eseguiAgendaJotform (fetch finto)', () => {
  const KEY = 'chiave-segreta-test';
  const now = new Date('2026-11-30T20:01:00+01:00');
  const atteso = calcolaAgendaJotform(now, gc, []);

  function finto(opts: { campo: Record<string, string>; slotDopo?: Record<string, Record<string, boolean>>; ignoraScrittura?: boolean }) {
    let campo = { type: 'control_appointment', ...opts.campo };
    const scritture: Record<string, string>[] = [];
    const slotDi = () =>
      opts.slotDopo ?? Object.fromEntries(Object.entries(atteso.slotAttesi).map(([d, ore]) => [d, Object.fromEntries(ore.map((o) => [o, true]))]));
    const f = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const ok = (content: unknown) => new Response(JSON.stringify({ responseCode: 200, content }), { status: 200 });
      if (u.includes('get-appointments')) return ok(slotDi());
      if (init?.method === 'POST') {
        const p = new URLSearchParams(String(init.body));
        const scritto: Record<string, string> = {};
        for (const [k, v] of p) scritto[k.slice('question['.length, -1)] = v;
        scritture.push(scritto);
        if (!opts.ignoraScrittura) campo = { ...campo, ...scritto };
        return ok(null);
      }
      return ok(campo);
    });
    return { f: f as unknown as typeof fetch, scritture, get campo() { return campo; } };
  }

  const formIeri = {
    intervals: '[{"from":"9:00","to":"22:10","days":["Tue","Wed"]}]',
    blockoutDates: '[{"startDate":"","endDate":""}]', startDate: '', endDate: '', rollingDays: '5',
  };

  it('spento: dice cosa farebbe e non scrive', async () => {
    const j = finto({ campo: formIeri });
    const e = await eseguiAgendaJotform({ apiKey: KEY, now, gc, scrivi: false, ranges: [], fetchFn: j.f });
    expect(e.stato).toBe('farei');
    expect(e.giorni).toEqual(['2026-12-02', '2026-12-03']);
    expect(j.scritture).toHaveLength(0);
  });

  it('acceso: scrive solo i campi che cambiano, rilegge e controlla gli slot', async () => {
    const j = finto({ campo: formIeri });
    const e = await eseguiAgendaJotform({ apiKey: KEY, now, gc, scrivi: true, ranges: [], fetchFn: j.f });
    expect(e.stato).toBe('aggiornata');
    expect(j.scritture).toHaveLength(1);
    expect(Object.keys(j.scritture[0]).sort()).toEqual(['endDate', 'intervals', 'startDate']);
    // Secondo giro: già giusto, niente scrittura.
    const e2 = await eseguiAgendaJotform({ apiKey: KEY, now, gc, scrivi: true, ranges: [], fetchFn: finto({ campo: j.campo }).f });
    expect(e2.stato).toBe('invariata');
  });

  it('se gli slot dopo la scrittura non tornano rimette com\'era', async () => {
    const j = finto({ campo: formIeri, slotDopo: { '2026-12-01': { '09:00': true } } });
    const e = await eseguiAgendaJotform({ apiKey: KEY, now, gc, scrivi: true, ranges: [], fetchFn: j.f });
    expect(e.stato).toBe('errore');
    expect(e.ripristinata).toBe(true);
    expect(j.scritture).toHaveLength(2);
    expect(j.scritture[1]).toEqual({ intervals: formIeri.intervals, startDate: '', endDate: '' });
  });

  it('JotForm che non prende i valori → errore e ripristino', async () => {
    const j = finto({ campo: formIeri, ignoraScrittura: true });
    const e = await eseguiAgendaJotform({ apiKey: KEY, now, gc, scrivi: true, ranges: [], fetchFn: j.f });
    expect(e.stato).toBe('errore');
    expect(e.errore).toContain('campi non presi');
  });

  it('errore HTTP: niente chiave nel risultato', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ responseCode: 401, message: 'You\'re not authorized' }), { status: 401 }));
    const e = await eseguiAgendaJotform({ apiKey: KEY, now, gc, scrivi: true, ranges: [], fetchFn: f as unknown as typeof fetch });
    expect(e.stato).toBe('errore');
    expect(JSON.stringify(e)).not.toContain(KEY);
  });
});
