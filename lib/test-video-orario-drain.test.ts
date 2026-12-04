/* eslint-disable @typescript-eslint/no-explicit-any -- fake del client Supabase, come in fenice-autoreply.test.ts */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./mario', () => ({ generateMarioReply: vi.fn(), GDO_CONTEXT_NOTE: 'CONTESTO-GDO' }));
vi.mock('./twilio', () => ({ sendFreeText: vi.fn(async () => ({ sid: 'SM_fake', status: 'queued' })) }));
vi.mock('./bot-report', () => ({ generateBotReport: vi.fn(async () => ({})) }));
vi.mock('./ore-occupate', async (orig) => ({
  ...(await orig<typeof import('./ore-occupate')>()),
  leggiOreOccupate: vi.fn(async () => null),
}));
vi.mock('./bot-outcome', () => ({
  sendOutcome: vi.fn(async () => ({ sent: true })),
  inviaNotaAlCrm: vi.fn(async () => ({ sent: true })),
  registraEsitoSenzaLeadId: vi.fn(async () => ({ decisione: 'registrato', chiudi: true })),
}));
vi.mock('./lancio-turno', () => ({ eseguiTurnoLancio: vi.fn(async () => 'active') }));
vi.mock('./lancio-settings', () => ({
  getLancioSettings: vi.fn(async () => ({
    attivo: false, pulsanteAttivo: false, zoomLink: null,
    videoLiveLink: null, offertaDelMeseLink: null,
    eventoAt: '2026-10-05T21:00:00+02:00', blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0,
  })),
}));
vi.mock('./black-friday', async (orig) => ({
  ...(await orig<typeof import('./black-friday')>()),
  leggiSettingsBlackFriday: vi.fn(async () => ({ scadenza: null, posti: null })),
}));
vi.mock('./offerta-bf-evergreen', async (orig) => ({
  ...(await orig<typeof import('./offerta-bf-evergreen')>()),
  leggiSettingsOffertaBfEvergreen: vi.fn(async () => ({ interruttore: null, scadenza: null, posti: null })),
}));

import { drainMarioReplies } from './fenice-autoreply';
import { generateMarioReply } from './mario';
import { inviaNotaAlCrm } from './bot-outcome';
import { computeBookingDays } from './booking-slots';
import { romeOffset } from './rome-time';
import { braccioVideo, testoDomanda } from './test-video-orario';
import { _azzeraCacheTestVideo } from './test-video-orario-io';

const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
const ADESSO = new Date('2026-12-03T17:00:00Z'); // giovedì 3/12, 18:00 a Roma

function domaniAlle15(): string {
  const { day1 } = computeBookingDays(new Date(), []);
  return `${day1.date}T15:00:00${romeOffset(new Date(`${day1.date}T12:00:00Z`))}`;
}

function bloccoConferma(): string {
  return [
    'Perfetto, allora ci siamo: la tua videochiamata è *domani alle 15:00*. A quell\'ora devi essere libero, col telefono o il computer',
    '*Ti chiama Noemi, una nostra collega, domani in mattinata, dalle 9, prima della videochiamata* da un numero di cellulare. Sono 5-10 minuti e serve a confermare la videochiamata.',
    `*Prima della videochiamata guarda questo video*, dura 20 minuti 👉 ${VIDEO}`,
    'Dentro ci sono le professioni, i percorsi e i prezzi, così in call partiamo dal tuo caso. Quando riesci a vederlo, stasera o domani?',
    'poi scrivimi FATTO qui quando l\'hai visto, così lo segno',
  ].join('\n');
}

/** Il primo id >= da che l'hash mette in quel braccio. */
function idNelBraccio(braccio: 'test' | 'controllo', da = 70000): number {
  let id = da;
  while (braccioVideo(id, 50) !== braccio) id++;
  return id;
}

type Riga = Record<string, unknown> & { id: number };
type Msg = { direction: string; body: string; template_sid: string | null; created_at: string; id?: number };

/**
 * Fake Supabase per il drain, con le colonne del test video: le update condizionate
 * (`.is(col, null)`) si applicano davvero alla riga, cosi' assegnazione e prenotazioni
 * si comportano come su Postgres. `ordine` registra in sequenza scritture e messaggi.
 */
function fakeDb(riga: Riga, messaggi: Msg[], config: unknown) {
  let prossimo = 1;
  const rows: Msg[] = messaggi.map((m) => ({ ...m, id: prossimo++ }));
  const calls = { events: [] as any[], messageInserts: [] as any[], convUpdates: [] as any[], videoLink: [] as any[], ordine: [] as string[] };

  const generico = (dati: () => unknown) => {
    const stub: any = {
      eq() { return stub; }, is() { return stub; }, in() { return stub; }, not() { return stub; }, or() { return stub; },
      gte() { return stub; }, lte() { return stub; }, gt() { return stub; }, order() { return stub; }, limit() { return stub; },
      contains() { return stub; }, select() { return stub; },
      maybeSingle: async () => ({ data: null, error: null }),
      single: async () => ({ data: null, error: null }),
      then(resolve: any) { resolve({ data: dati(), error: null }); },
    };
    return stub;
  };

  const supabase: any = {
    from(table: string) {
      if (table === 'conversations') {
        return {
          select() {
            const stub: any = {
              eq() { return stub; }, is() { return stub; }, in() { return stub; },
              maybeSingle: async () => ({ data: { ai_status: 'active', ai_owner: 'mario', ...riga }, error: null }),
              then(resolve: any) { resolve({ data: [{ ...riga }], error: null }); },
            };
            return stub;
          },
          update(payload: any) {
            if (payload.ai_lock_at && !('ai_status' in payload)) {
              const stub: any = {
                eq() { return stub; }, is() { return stub; }, or() { return stub; }, select() { return stub; },
                single: () => Promise.resolve({ data: riga }),
              };
              return stub;
            }
            const condNull: string[] = [];
            let applicata = false;
            const applica = () => {
              if (applicata) return;
              applicata = true;
              const ok = condNull.every((c) => riga[c] === null || riga[c] === undefined);
              if (ok) {
                Object.assign(riga, payload);
                calls.convUpdates.push(payload);
                for (const k of Object.keys(payload)) if (k.startsWith('video_test')) calls.ordine.push(`conv:${k}`);
              }
              return ok;
            };
            const stub: any = {
              eq() { return stub; },
              is(col: string, val: unknown) { if (val === null) condNull.push(col); return stub; },
              or() { return stub; },
              select() {
                return { then(resolve: any) { const ok = applica(); resolve({ data: ok ? [{ ...riga }] : [], error: null }); } };
              },
              then(resolve: any) { applica(); resolve({ data: [{ id: riga.id }], error: null }); },
            };
            return stub;
          },
        };
      }
      if (table === 'messages') {
        return {
          select() {
            const filtri: ((r: Msg) => boolean)[] = [];
            const stub: any = {
              eq(col: string, val: unknown) { if (col === 'direction') filtri.push((r) => r.direction === val); return stub; },
              order() { return stub; }, limit() { return stub; }, gte() { return stub; },
              gt(_c: string, val: any) { filtri.push((r) => r.created_at > String(val)); return stub; },
              maybeSingle: async () => ({ data: null, error: null }),
              then(resolve: any) { resolve({ data: rows.filter((r) => filtri.every((f) => f(r))) }); },
            };
            return stub;
          },
          insert(payload: any) {
            rows.push({ direction: payload.direction ?? 'out', body: payload.body, template_sid: null, created_at: new Date().toISOString(), id: prossimo++ });
            calls.messageInserts.push(payload);
            calls.ordine.push(`msg:${String(payload.body).slice(0, 30)}`);
            return Promise.resolve({ data: null });
          },
        };
      }
      if (table === 'app_settings') {
        const stub: any = generico(() => []);
        stub.maybeSingle = async () => ({ data: config === undefined ? null : { value: config }, error: null });
        return stub;
      }
      if (table === 'video_link') {
        return {
          ...generico(() => calls.videoLink),
          insert(payload: any) { calls.videoLink.push(payload); calls.ordine.push('video_link'); return Promise.resolve({ data: null, error: null }); },
        };
      }
      return {
        ...generico(() => []),
        select() {
          const cerca: Record<string, unknown> = {};
          const stub: any = generico(() => calls.events
            .filter((e) => e.type === cerca.type && Object.entries((cerca.payload ?? {}) as Record<string, unknown>).every(([k, v]) => (e.payload ?? {})[k] === v))
            .map((e, i) => ({ id: i + 1, payload: e.payload, created_at: new Date().toISOString() })));
          stub.eq = (col: string, val: unknown) => { cerca[col] = val; return stub; };
          stub.contains = (_c: string, val: Record<string, unknown>) => { cerca.payload = val; return stub; };
          return stub;
        },
        insert(payload: any) { calls.events.push(payload); calls.ordine.push(`evento:${payload.type}`); return Promise.resolve({ data: null }); },
      };
    },
  };
  return { supabase, calls };
}

const CONFIG_ON = { attivo: true, percentuale: 50, scadenza_ore: 3, fino_al: '2026-12-31' };
const inviati = (calls: { messageInserts: { body: string }[] }) => calls.messageInserts.map((m) => m.body);

describe('test video all\'orario scelto — turno dell\'appuntamento fissato dal bot', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ADESSO);
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'segreto');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(inviaNotaAlCrm).mockClear();
    _azzeraCacheTestVideo();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function turnoAppuntamento(id: number, config: unknown) {
    const riga: Riga = { id, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase, calls } = fakeDb(riga, [
      { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-12-03T16:00:00Z' },
      { direction: 'in', body: 'Noemi', template_sid: null, created_at: '2026-12-03T16:59:00Z' },
    ], config);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: bloccoConferma(),
      appointmentFixed: true, passToHuman: false, videoWatched: false,
      outcome: 'APPUNTAMENTO', scheduledAt: domaniAlle15(),
    });
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    return { riga, calls };
  }

  it('test spento: bolle di oggi, nessun braccio', async () => {
    const { calls, riga } = await turnoAppuntamento(idNelBraccio('test'), undefined);
    expect(inviati(calls).some((b) => b.includes(VIDEO))).toBe(true);
    expect(inviati(calls).some((b) => /\bFATTO\b/.test(b))).toBe(true);
    expect(calls.events.some((e) => String(e.type).startsWith('video_test'))).toBe(false);
    expect(riga.video_test_braccio).toBeUndefined();
  }, 30_000);

  it('braccio controllo: bolle IDENTICHE a test spento, braccio registrato', async () => {
    const id = idNelBraccio('controllo');
    const spento = await turnoAppuntamento(id, undefined);
    _azzeraCacheTestVideo();
    vi.mocked(generateMarioReply).mockReset();
    const acceso = await turnoAppuntamento(id, CONFIG_ON);
    expect(inviati(acceso.calls)).toEqual(inviati(spento.calls));
    expect(acceso.riga.video_test_braccio).toBe('controllo');
    expect(acceso.riga.video_test_link).toBe(VIDEO);
    const ev = acceso.calls.events.find((e) => e.type === 'video_test_braccio');
    expect(ev?.payload).toMatchObject({ braccio: 'controllo', crmLeadId: 'crm1', link: VIDEO });
    expect(acceso.riga.video_test_domanda_at).toBeUndefined();
  }, 60_000);

  it('braccio test: braccio scritto PRIMA dei messaggi; niente link, la domanda al posto del video', async () => {
    const { calls, riga } = await turnoAppuntamento(idNelBraccio('test'), CONFIG_ON);
    const b = inviati(calls);
    expect(b.join('\n')).not.toContain('feniceacademy');
    expect(b.join('\n')).not.toMatch(/\bFATTO\b/);
    expect(b.some((x) => x.includes('Ti chiama Noemi'))).toBe(true);
    expect(b[b.length - 1]).toBe(testoDomanda(3));
    expect(riga.video_test_braccio).toBe('test');
    expect(riga.video_test_domanda_at).toBeTruthy();
    const primoMsg = calls.ordine.findIndex((o) => o.startsWith('msg:'));
    expect(calls.ordine.indexOf('conv:video_test_braccio')).toBeGreaterThanOrEqual(0);
    expect(calls.ordine.indexOf('conv:video_test_braccio')).toBeLessThan(primoMsg);
    expect(calls.ordine.indexOf('evento:video_test_braccio')).toBeLessThan(primoMsg);
  }, 30_000);

  it('lead del GDO (postino): mai nel test', async () => {
    const id = idNelBraccio('test');
    const riga: Riga = { id, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null, gdo_agenda_at: '2026-12-03T10:00:00Z', gdo_video_url: VIDEO };
    const { supabase, calls } = fakeDb(riga, [
      { direction: 'out', body: 'agenda', template_sid: null, created_at: '2026-12-03T10:00:00Z' },
      { direction: 'in', body: 'ok grazie', template_sid: null, created_at: '2026-12-03T16:59:00Z' },
    ], CONFIG_ON);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto!', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    expect(riga.video_test_braccio).toBeUndefined();
    expect(calls.events.some((e) => String(e.type).startsWith('video_test'))).toBe(false);
    expect(vi.mocked(inviaNotaAlCrm)).not.toHaveBeenCalled();
  }, 30_000);
});

describe('test video all\'orario scelto — turni dopo la domanda (braccio test)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ADESSO);
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'segreto');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(inviaNotaAlCrm).mockClear();
    _azzeraCacheTestVideo();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const call = '2026-12-05T18:00:00+01:00';
  function chatInDomanda(rispostaLead: string) {
    const id = idNelBraccio('test');
    const riga: Riga = {
      id, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: 'APPUNTAMENTO', bot_scheduled_at: call,
      video_test_braccio: 'test', video_test_link: VIDEO, video_test_domanda_at: '2026-12-03T16:50:00Z',
      video_test_invio_at: null, video_test_inviato_at: null,
    };
    return { id, ...fakeDb(riga, [
      { direction: 'out', body: testoDomanda(3), template_sid: null, created_at: '2026-12-03T16:50:00Z' },
      { direction: 'in', body: rispostaLead, template_sid: null, created_at: '2026-12-03T16:59:00Z' },
    ], CONFIG_ON), riga };
  }

  it('"stasera alle 21": invio programmato e conferma con l\'orario', async () => {
    const { id, supabase, calls, riga } = chatInDomanda('stasera alle 21');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: '', appointmentFixed: false, passToHuman: false, videoWatched: false,
      videoQuando: { iso: '2026-12-03T21:00:00+01:00' },
    } as any);
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    expect(inviati(calls)).toEqual(['Perfetto, te lo mando *oggi alle 21:00*. Da lì hai 3 ore per guardarlo, poi il link scade.']);
    expect(Date.parse(String(riga.video_test_invio_at))).toBe(Date.parse('2026-12-03T21:00:00+01:00'));
    expect(riga.video_test_invio_origine).toBe('lead');
    expect(riga.video_test_inviato_at).toBeNull();
    // Le Conferme sanno a che ora arriva e quando chiamare.
    const note = vi.mocked(inviaNotaAlCrm).mock.calls.map((c) => c[3]);
    expect(note).toEqual(["🎬 VIDEO PROGRAMMATO — lo riceve gio 3/12 alle 21:00 (all'orario scelto da lui), chiamare dopo le 21:20 per verificare che l'abbia visto"]);
    // Il modello ha ricevuto la nota del test.
    const opts = vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string };
    expect(opts.contextNote).toContain('VIDEO PRIMA DELLA CALL');
  }, 30_000);

  it('"adesso": link a scadenza subito, con FATTO; niente link grezzo', async () => {
    const { id, supabase, calls, riga } = chatInDomanda('mandalo adesso');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Eccolo!', appointmentFixed: false, passToHuman: false, videoWatched: false, videoQuando: 'subito',
    } as any);
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    const b = inviati(calls);
    expect(b[0]).toBe('Eccolo!');
    expect(b[1]).toMatch(/\/video\/[A-Za-z0-9]{12} *$/);
    expect(b[2]).toContain('fino alle 21:00');
    expect(b.join('\n')).not.toContain('feniceacademy');
    expect(calls.videoLink).toHaveLength(1);
    expect(calls.videoLink[0]).toMatchObject({ destinazione: VIDEO, conversation_id: id });
    expect(Date.parse(calls.videoLink[0].scade_at) - Date.parse(calls.videoLink[0].creato_at)).toBe(3 * 3600_000);
    expect(riga.video_test_inviato_at).toBeTruthy();
    expect(vi.mocked(inviaNotaAlCrm).mock.calls.map((c) => c[3])).toEqual([
      "🎬 VIDEO INVIATO — gio 3/12 alle 18:00 (link attivo fino alle 21:00), chiamare dopo le 18:20 per verificare che l'abbia visto",
    ]);
  }, 30_000);

  it('il modello scrive lui il conferenza: parte il link a scadenza al suo posto', async () => {
    const { id, supabase, calls } = chatInDomanda('ok mandamelo');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: `Eccolo 👉 ${VIDEO}`, appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    const b = inviati(calls);
    expect(b.join('\n')).not.toContain('feniceacademy');
    expect(b[0]).toMatch(/^Eccolo 👉 https:\/\/\S+\/video\/[A-Za-z0-9]{12}$/);
    expect(b.some((x) => /\bFATTO\b/.test(x))).toBe(true);
  }, 30_000);

  it('nessun quando nel messaggio: nessuna bolla in piu\', nessun invio (ci pensa il ripiego)', async () => {
    const { id, supabase, calls, riga } = chatInDomanda('ma quanto costa?');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Dai 1.000 ai 3.000 euro, in call vedete il tuo caso.', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    expect(inviati(calls)).toEqual(['Dai 1.000 ai 3.000 euro, in call vedete il tuo caso.']);
    expect(riga.video_test_invio_at).toBeNull();
    expect(calls.videoLink).toHaveLength(0);
  }, 30_000);

  it('arriva un\'agenda GDO dopo il fissaggio: il test video tace (niente nota, niente link)', async () => {
    const { id, supabase, calls, riga } = chatInDomanda('adesso');
    riga.gdo_agenda_at = '2026-12-03T16:55:00Z';
    riga.gdo_video_url = VIDEO;
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ok!', appointmentFixed: false, passToHuman: false, videoWatched: false, videoQuando: 'subito',
    } as any);
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    const opts = vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string };
    expect(opts.contextNote ?? '').not.toContain('VIDEO PRIMA DELLA CALL');
    expect(calls.videoLink).toHaveLength(0);
    expect(riga.video_test_inviato_at).toBeNull();
    expect(calls.events.some((e) => String(e.type).startsWith('video_test'))).toBe(false);
  }, 30_000);

  it("dopo l'invio il lead scrive FATTO: «✅ VIDEO SÌ» alle Conferme, una volta sola", async () => {
    const { id, supabase, riga } = chatInDomanda('fatto');
    riga.video_test_inviato_at = '2026-12-03T16:00:00Z';
    riga.video_test_invio_at = '2026-12-03T16:00:00Z';
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Grazie!', appointmentFixed: false, passToHuman: false, videoWatched: true,
    });
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    expect(vi.mocked(inviaNotaAlCrm).mock.calls.map((c) => c[3])).toEqual(['✅ VIDEO SÌ — visto alle 18:00 di gio 3/12 (ha scritto in chat «fatto»)']);
  }, 30_000);

  it("il lead dice che non lo guarderà: «❌ VIDEO NO» con la sua frase", async () => {
    const { id, supabase } = chatInDomanda('il video non lo guardo, non ho tempo');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Capito, in call ti spieghiamo tutto noi.', appointmentFixed: false, passToHuman: false, videoWatched: false,
      videoNo: 'il video non lo guardo, non ho tempo',
    } as any);
    await drainMarioReplies(supabase, id, '+391234567890', () => 0);
    expect(vi.mocked(inviaNotaAlCrm).mock.calls.map((c) => c[3])).toEqual(['❌ VIDEO NO — ha scritto in chat: «il video non lo guardo, non ho tempo»']);
  }, 30_000);
});
