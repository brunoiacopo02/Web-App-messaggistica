import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./fenice-enroll', () => ({
  enrollGdoLeadAsPostino: vi.fn(async () => ({ ok: true, conversationId: 42, sid: 'SM_AGENDA' })),
}));

import { runSendAgenda, handleGdoDeliveryUpdate, DEFAULT_CRM_AGENDA_DELIVERED_URL } from './send-agenda-gdo';
import { enrollGdoLeadAsPostino } from './fenice-enroll';

const PAYLOAD = {
  leadId: 'gdo-1',
  name: 'Mario Rossi',
  phone: '333 123 4567',
  email: 'mario@esempio.it',
  funnel: 'Nome funnel',
  companyId: 'fenice',
  variant: { lavora: true, haFamiglia: false, offertaDelMese: false },
};

/**
 * Fake Supabase: la riga precedente del lead (per la deduplica) e lo stato Twilio del
 * messaggio appena inviato, che cambia nel tempo come farebbero le status callback.
 */
function makeSupabase(
  opts: {
    convPrecedente?: any;
    statusSequence?: (string | null | { status: string | null; code: number | null })[];
    settingsRows?: { key: string; value: unknown }[];
    /** Altre chat legate allo stesso lead CRM (agenda mandata prima a un altro numero). */
    altreChat?: any[];
    /** La chat su cui è appena partita l'agenda, per leggerne l'appuntamento. */
    chatNuova?: any;
  } = {},
) {
  const statusSequence = opts.statusSequence ?? [null];
  let letture = 0;
  const calls = { updates: [] as any[], events: [] as any[], updatesById: [] as { id: unknown; payload: any }[] };

  const supabase: any = {
    from(table: string) {
      if (table === 'app_settings') {
        return {
          select() {
            return { in() { return Promise.resolve({ data: opts.settingsRows ?? [] }); } };
          },
        };
      }
      if (table === 'conversations') {
        return {
          select() {
            const stub: any = {
              eq() { return stub; },
              order() { return stub; },
              limit() { return Promise.resolve({ data: opts.convPrecedente ? [opts.convPrecedente] : [] }); },
              neq() { return Promise.resolve({ data: opts.altreChat ?? [] }); },
              maybeSingle() { return Promise.resolve({ data: opts.chatNuova ?? null }); },
            };
            return stub;
          },
          update(payload: any) {
            calls.updates.push(payload);
            return { eq(_col: string, id: unknown) { calls.updatesById.push({ id, payload }); return Promise.resolve({}); } };
          },
        };
      }
      if (table === 'messages') {
        return {
          select() {
            const stub: any = {
              eq() { return stub; },
              maybeSingle() {
                const s = statusSequence[Math.min(letture++, statusSequence.length - 1)];
                if (s && typeof s === 'object') return Promise.resolve({ data: { twilio_status: s.status, twilio_error_code: s.code } });
                return Promise.resolve({ data: { twilio_status: s, twilio_error_code: null } });
              },
            };
            return stub;
          },
        };
      }
      return { insert(payload: any) { calls.events.push(payload); return Promise.resolve({}); } };
    },
  };
  return { supabase, calls };
}

/** Attesa istantanea: il tempo lo fa avanzare `sleep`, i test non aspettano davvero. */
function fakeDeps() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(enrollGdoLeadAsPostino).mockResolvedValue({ ok: true, conversationId: 42, sid: 'SM_AGENDA' });
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('runSendAgenda — i tre stati che vede il GDO', () => {
  it('consegna confermata entro l\'attesa → consegnato', async () => {
    const { supabase, calls } = makeSupabase({ statusSequence: ['queued', 'delivered'] });

    const res = await runSendAgenda(supabase, PAYLOAD, fakeDeps());

    expect(res).toMatchObject({ ok: true, esito: 'consegnato', conversationId: 42 });
    expect(enrollGdoLeadAsPostino).toHaveBeenCalledTimes(1);
    // L'esito definitivo resta sulla riga: è quello che la deduplica ripeterà.
    expect(calls.updates.at(-1)).toMatchObject({ gdo_agenda_esito: 'consegnato' });
    expect(calls.events.some((e) => e.type === 'gdo_agenda_esito')).toBe(true);
  });

  it('telefono spento: nessun delivered entro l\'attesa → inviato, non fallito', async () => {
    const { supabase, calls } = makeSupabase({ statusSequence: ['sent'] });

    const res = await runSendAgenda(supabase, PAYLOAD, fakeDeps());

    expect(res).toMatchObject({ ok: true, esito: 'inviato' });
    expect(calls.updates.at(-1)).toMatchObject({ gdo_agenda_esito: 'inviato' });
  });

  it('Twilio rifiuta l\'invio → fallito, senza aspettare nessuna consegna', async () => {
    vi.mocked(enrollGdoLeadAsPostino).mockResolvedValue({ ok: false, conversationId: 42, error: 'twilio 63024' });
    const { supabase } = makeSupabase({ statusSequence: ['delivered'] });

    const res = await runSendAgenda(supabase, PAYLOAD, fakeDeps());

    expect(res).toMatchObject({ ok: false, esito: 'fallito', error: 'twilio 63024' });
  });

  it('numero senza WhatsApp (63024) → fallito con motivo, anche se lo stato è già tornato a sent', async () => {
    // 31/10, lead da526f13: le callback arrivano fuori ordine e il 'sent' sovrascrive
    // l'undelivered. Il codice d'errore è definitivo: decide lui.
    const { supabase, calls } = makeSupabase({ statusSequence: [{ status: 'sent', code: 63024 }] });

    const res = await runSendAgenda(supabase, PAYLOAD, fakeDeps());

    expect(res).toMatchObject({ ok: true, esito: 'fallito', motivo: 'numero_senza_whatsapp' });
    expect(calls.updates.at(-1)).toMatchObject({ gdo_agenda_esito: 'fallito' });
    expect(calls.events.find((e) => e.type === 'gdo_agenda_esito')?.payload).toMatchObject({ motivo: 'numero_senza_whatsapp', twilioErrorCode: 63024 });
  });

  it('fallito per un altro motivo → nessun motivo nella risposta', async () => {
    const { supabase } = makeSupabase({ statusSequence: [{ status: 'undelivered', code: 63016 }] });

    const res = await runSendAgenda(supabase, PAYLOAD, fakeDeps());

    expect(res.esito).toBe('fallito');
    expect(res.motivo).toBeUndefined();
  });

  it('numero non normalizzabile → fallito subito, nessun invio', async () => {
    const { supabase, calls } = makeSupabase();

    const res = await runSendAgenda(supabase, { ...PAYLOAD, phone: 'non un numero' }, fakeDeps());

    expect(res).toMatchObject({ ok: false, esito: 'fallito', error: 'invalid_phone' });
    expect(enrollGdoLeadAsPostino).not.toHaveBeenCalled();
    expect(calls.events.some((e) => e.type === 'gdo_agenda_skipped' && e.level === 'warn')).toBe(true);
  });

  it('il telefono grezzo del CRM viene normalizzato in E.164 prima dell\'invio', async () => {
    const { supabase } = makeSupabase({ statusSequence: ['delivered'] });

    await runSendAgenda(supabase, PAYLOAD, fakeDeps());

    expect(vi.mocked(enrollGdoLeadAsPostino).mock.calls[0][1]).toMatchObject({
      phone: '+393331234567',
      crmLeadId: 'gdo-1',
      variant: PAYLOAD.variant,
    });
  });
});

describe('runSendAgenda — deduplica a 15 minuti', () => {
  const ORA = Date.parse('2026-07-29T10:00:00Z');
  const minutiFa = (m: number) => new Date(ORA - m * 60_000).toISOString();
  const conOrologio = () => {
    let t = ORA;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  it('secondo click sullo stesso lead entro 15 minuti → niente re-invio, stesso esito di prima', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: minutiFa(3), gdo_agenda_esito: 'consegnato' },
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res).toMatchObject({ ok: true, esito: 'consegnato', deduplicato: true, conversationId: 42 });
    expect(enrollGdoLeadAsPostino).not.toHaveBeenCalled();
    expect(calls.events.some((e) => e.type === 'gdo_agenda_dedup')).toBe(true);
  });

  it('dopo un fallimento vero il GDO può ritentare subito', async () => {
    const { supabase } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: minutiFa(3), gdo_agenda_esito: 'fallito' },
      statusSequence: ['delivered'],
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res).toMatchObject({ ok: true, esito: 'consegnato' });
    expect(enrollGdoLeadAsPostino).toHaveBeenCalledTimes(1);
  });

  it('oltre i 15 minuti l\'agenda si rimanda', async () => {
    const { supabase } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: minutiFa(16), gdo_agenda_esito: 'consegnato' },
      statusSequence: ['delivered'],
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res.deduplicato ?? false).toBe(false);
    expect(enrollGdoLeadAsPostino).toHaveBeenCalledTimes(1);
  });

  it('lead mai visto → nessuna deduplica', async () => {
    const { supabase } = makeSupabase({ statusSequence: ['delivered'] });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res.deduplicato ?? false).toBe(false);
    expect(enrollGdoLeadAsPostino).toHaveBeenCalledTimes(1);
  });
});

describe('runSendAgenda — agenda su un altro numero (titolare 01/12/2026)', () => {
  const ORA = Date.parse('2026-12-01T16:10:00Z');
  const minutiFa = (m: number) => new Date(ORA - m * 60_000).toISOString();
  const conOrologio = () => {
    let t = ORA;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  it("entro 15 minuti ma su un numero diverso → l'agenda parte, niente deduplica", async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: { id: 37495, gdo_agenda_at: minutiFa(3), gdo_agenda_esito: 'inviato', leads: { phone_e164: '+393515395878' } },
      statusSequence: ['delivered'],
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res.deduplicato ?? false).toBe(false);
    expect(res).toMatchObject({ ok: true, esito: 'consegnato', conversationId: 42 });
    expect(enrollGdoLeadAsPostino).toHaveBeenCalledTimes(1);
    expect(calls.events.some((e) => e.type === 'gdo_agenda_dedup')).toBe(false);
  });

  it('entro 15 minuti sullo stesso numero → resta la deduplica', async () => {
    const { supabase } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: minutiFa(3), gdo_agenda_esito: 'inviato', leads: { phone_e164: '+393331234567' } },
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res).toMatchObject({ ok: true, deduplicato: true, conversationId: 42 });
    expect(enrollGdoLeadAsPostino).not.toHaveBeenCalled();
  });

  it('la chat nuova diventa quella del lead: appuntamento copiato, chat vecchia staccata', async () => {
    const { supabase, calls } = makeSupabase({
      statusSequence: ['delivered'],
      altreChat: [{ id: 37495, gdo_appuntamento_at: '2026-12-02T14:00:00Z', gdo_appuntamento_set_at: '2026-12-01T16:05:17Z', bot_followups_sent: 0 }],
      chatNuova: { gdo_appuntamento_at: null },
    });

    await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(calls.updatesById).toContainEqual({ id: 42, payload: { gdo_appuntamento_at: '2026-12-02T14:00:00Z', gdo_appuntamento_set_at: '2026-12-01T16:05:17Z' } });
    expect(calls.updatesById).toContainEqual({
      id: 37495,
      payload: { crm_lead_id: null, gdo_appuntamento_at: null, gdo_appuntamento_set_at: null, bot_followups_sent: 1 },
    });
    expect(calls.events.find((e) => e.type === 'gdo_agenda_chat_spostata')?.payload).toMatchObject({ conversationId: 42, appuntamentoCopiato: '2026-12-02T14:00:00Z' });
  });

  it('la chat nuova ha già un appuntamento → non si sovrascrive, la vecchia si stacca lo stesso', async () => {
    const { supabase, calls } = makeSupabase({
      statusSequence: ['delivered'],
      altreChat: [{ id: 37495, gdo_appuntamento_at: '2026-12-02T14:00:00Z', gdo_appuntamento_set_at: '2026-12-01T16:05:17Z', bot_followups_sent: 2 }],
      chatNuova: { gdo_appuntamento_at: '2026-12-03T09:00:00Z' },
    });

    await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(calls.updatesById.some((u) => u.id === 42 && 'gdo_appuntamento_at' in u.payload)).toBe(false);
    expect(calls.updatesById).toContainEqual({
      id: 37495,
      payload: { crm_lead_id: null, gdo_appuntamento_at: null, gdo_appuntamento_set_at: null, bot_followups_sent: 2 },
    });
  });

  it('agenda fallita sul numero nuovo → la chat vecchia resta del lead', async () => {
    const { supabase, calls } = makeSupabase({
      statusSequence: [{ status: 'undelivered', code: 63024 }],
      altreChat: [{ id: 37495, gdo_appuntamento_at: '2026-12-02T14:00:00Z', gdo_appuntamento_set_at: null, bot_followups_sent: 0 }],
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res.esito).toBe('fallito');
    expect(calls.updatesById.some((u) => u.id === 37495)).toBe(false);
    expect(calls.events.some((e) => e.type === 'gdo_agenda_chat_spostata')).toBe(false);
  });

  it("nessun'altra chat legata → niente da spostare", async () => {
    const { supabase, calls } = makeSupabase({ statusSequence: ['delivered'] });

    await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(calls.events.some((e) => e.type === 'gdo_agenda_chat_spostata')).toBe(false);
  });
});

describe('runSendAgenda — il CRM aspetta al massimo 10 secondi', () => {
  it('l\'attesa della consegna non supera gli 8 secondi dall\'inizio della richiesta', async () => {
    let t = 0;
    const deps = { now: () => t, sleep: async (ms: number) => { t += ms; } };
    // L'invio a Twilio consuma già 2 secondi prima che si inizi ad attendere.
    vi.mocked(enrollGdoLeadAsPostino).mockImplementation(async () => {
      t += 2_000;
      return { ok: true, conversationId: 42, sid: 'SM_AGENDA' };
    });
    const { supabase } = makeSupabase({ statusSequence: ['sent'] });

    const res = await runSendAgenda(supabase, PAYLOAD, deps);

    expect(res.esito).toBe('inviato');
    expect(t).toBeLessThanOrEqual(8_000);
  });
});

describe('runSendAgenda — correzione della variante entro la finestra di deduplica', () => {
  const ORA = Date.parse('2026-07-29T10:00:00Z');
  const conOrologio = () => {
    let t = ORA;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };
  const treMinutiFa = new Date(ORA - 3 * 60_000).toISOString();
  const BX = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
  const DX = 'https://lp.feniceacademy.it/vsl-conferenza-dx';

  it('stessa variante → deduplica secca, niente da correggere', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: treMinutiFa, gdo_agenda_esito: 'consegnato', gdo_video_url: BX, gdo_video_sent_at: null },
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res).toMatchObject({ deduplicato: true, varianteAggiornata: false });
    expect(calls.updates).toHaveLength(0);
  });

  // A cavallo del cambio link (titolare 28/11/2026) la colonna può avere il vecchio
  // conferenza-bx: è la stessa variante del nuovo, non una correzione del GDO.
  it('vecchio link della stessa variante in colonna → deduplica secca, nessuna falsa correzione', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: treMinutiFa, gdo_agenda_esito: 'consegnato', gdo_video_url: 'https://corso.feniceacademy.it/conferenza-bx', gdo_video_sent_at: new Date(ORA - 60_000).toISOString() },
    });

    const res = await runSendAgenda(supabase, PAYLOAD, conOrologio());

    expect(res).toMatchObject({ deduplicato: true, varianteAggiornata: false });
    expect(calls.updates).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'gdo_variante_tardiva')).toBe(false);
  });

  // Il GDO sbaglia lavora/famiglia e corregge subito: l'agenda NON si rimanda (il lead
  // riceverebbe due volte lo stesso testo) ma il video che partirà dev'essere quello giusto.
  it('variante corretta prima che il video parta → si aggiorna il video, non si rimanda l\'agenda', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: treMinutiFa, gdo_agenda_esito: 'consegnato', gdo_video_url: BX, gdo_video_sent_at: null },
    });

    const res = await runSendAgenda(
      supabase,
      { ...PAYLOAD, variant: { lavora: true, haFamiglia: true, offertaDelMese: false } },
      conOrologio(),
    );

    expect(res).toMatchObject({ ok: true, deduplicato: true, varianteAggiornata: true, esito: 'consegnato' });
    expect(enrollGdoLeadAsPostino).not.toHaveBeenCalled();
    expect(calls.updates.at(-1)).toMatchObject({ gdo_video_url: DX });
    expect(calls.events.some((e) => e.type === 'gdo_variante_corretta')).toBe(true);
  });

  it('variante corretta troppo tardi, video già partito → lo dice al GDO invece di fingere', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: { id: 42, gdo_agenda_at: treMinutiFa, gdo_agenda_esito: 'consegnato', gdo_video_url: BX, gdo_video_sent_at: new Date(ORA - 60_000).toISOString() },
    });

    const res = await runSendAgenda(
      supabase,
      { ...PAYLOAD, variant: { lavora: true, haFamiglia: true, offertaDelMese: false } },
      conOrologio(),
    );

    expect(res).toMatchObject({ deduplicato: true, varianteAggiornata: false, videoGiaInviato: true });
    // Il video sbagliato è già dal lead: non si riscrive la colonna come se nulla fosse.
    expect(calls.updates).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'gdo_variante_tardiva' && e.level === 'warn')).toBe(true);
  });
});

describe('runSendAgenda — l\'offerta del mese viene dalle impostazioni', () => {
  const OFFERTA = 'https://corso.feniceacademy.it/webdev-offerta';
  const righeOfferta = [{ key: 'offerta_del_mese_link', value: OFFERTA }];

  it('offerta del mese con link impostato: il video dell\'arruolamento è quello impostato', async () => {
    const { supabase } = makeSupabase({ settingsRows: righeOfferta });

    await runSendAgenda(
      supabase,
      { ...PAYLOAD, variant: { lavora: false, haFamiglia: false, offertaDelMese: true } },
      fakeDeps(),
    );

    expect(vi.mocked(enrollGdoLeadAsPostino).mock.calls.at(-1)![1]).toMatchObject({ gdoVideoUrl: OFFERTA });
  });

  it('offerta del mese senza link: l\'agenda parte, il video è null e resta un avviso', async () => {
    const { supabase, calls } = makeSupabase();

    const res = await runSendAgenda(
      supabase,
      { ...PAYLOAD, variant: { lavora: true, haFamiglia: false, offertaDelMese: true } },
      fakeDeps(),
    );

    expect(res.ok).toBe(true);
    expect(vi.mocked(enrollGdoLeadAsPostino).mock.calls.at(-1)![1].gdoVideoUrl).toBeNull();
    expect(calls.events.some((e) => e.type === 'offerta_del_mese_link_mancante' && e.level === 'warn')).toBe(true);
  });

  it('correzione della variante entro la finestra: il video corretto viene dalle impostazioni', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: {
        id: 42,
        gdo_agenda_at: new Date(Date.now() - 3 * 60_000).toISOString(),
        gdo_agenda_esito: 'consegnato',
        gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
        gdo_video_sent_at: null,
      },
      settingsRows: righeOfferta,
    });

    const res = await runSendAgenda(supabase, {
      ...PAYLOAD,
      variant: { lavora: true, haFamiglia: false, offertaDelMese: true },
    });

    expect(res.deduplicato).toBe(true);
    expect(res.varianteAggiornata).toBe(true);
    expect(calls.updates.some((u) => u.gdo_video_url === OFFERTA)).toBe(true);
  });

  // Idempotenza: il GDO riclicca "Offerta del mese" sullo stesso lead. L'agenda non si
  // rimanda e il video resta quello già scritto: niente secondo invio, niente update.
  it('seconda agenda con la stessa offerta entro la finestra: deduplica secca', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: {
        id: 42,
        gdo_agenda_at: new Date(Date.now() - 3 * 60_000).toISOString(),
        gdo_agenda_esito: 'consegnato',
        gdo_video_url: OFFERTA,
        gdo_video_sent_at: null,
      },
      settingsRows: righeOfferta,
    });

    const res = await runSendAgenda(supabase, {
      ...PAYLOAD,
      variant: { lavora: true, haFamiglia: false, offertaDelMese: true },
    });

    expect(res).toMatchObject({ deduplicato: true, varianteAggiornata: false });
    expect(enrollGdoLeadAsPostino).not.toHaveBeenCalled();
    expect(calls.updates).toHaveLength(0);
  });

  it('offerta senza link su un lead già arruolato: niente correzione, il video vecchio resta', async () => {
    const { supabase, calls } = makeSupabase({
      convPrecedente: {
        id: 42,
        gdo_agenda_at: new Date(Date.now() - 3 * 60_000).toISOString(),
        gdo_agenda_esito: 'consegnato',
        gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
        gdo_video_sent_at: null,
      },
    });

    const res = await runSendAgenda(supabase, {
      ...PAYLOAD,
      variant: { lavora: true, haFamiglia: false, offertaDelMese: true },
    });

    expect(res).toMatchObject({ deduplicato: true, varianteAggiornata: false });
    expect(calls.updates).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'gdo_agenda_dedup')).toBe(true);
  });

  it('le quattro varianti classiche non leggono niente dalle impostazioni', async () => {
    const { supabase } = makeSupabase({ settingsRows: righeOfferta });

    await runSendAgenda(
      supabase,
      { ...PAYLOAD, variant: { lavora: true, haFamiglia: true, offertaDelMese: false } },
      fakeDeps(),
    );

    expect(vi.mocked(enrollGdoLeadAsPostino).mock.calls.at(-1)![1]).toMatchObject({
      gdoVideoUrl: 'https://lp.feniceacademy.it/vsl-conferenza-dx',
    });
  });
});

describe('handleGdoDeliveryUpdate — l\'inviato che poi arriva davvero', () => {
  const AGENDA_SID = 'HX_AGENDA_GDO';

  /** Fake Supabase per il percorso delle status callback di Twilio. */
  function makeDeliverySupabase(opts: { msg?: any; conv?: any } = {}) {
    const calls = { updates: [] as any[], events: [] as any[] };
    const supabase: any = {
      from(table: string) {
        if (table === 'messages') {
          return {
            select() {
              const stub: any = { eq() { return stub; }, maybeSingle: () => Promise.resolve({ data: opts.msg ?? null }) };
              return stub;
            },
          };
        }
        if (table === 'conversations') {
          return {
            select() {
              const stub: any = { eq() { return stub; }, maybeSingle: () => Promise.resolve({ data: opts.conv ?? null }) };
              return stub;
            },
            update(payload: any) { calls.updates.push(payload); return { eq() { return Promise.resolve({}); } }; },
          };
        }
        return { insert(payload: any) { calls.events.push(payload); return Promise.resolve({}); } };
      },
    };
    return { supabase, calls };
  }

  const MSG = { conversation_id: 42, template_sid: AGENDA_SID };
  const CONV = { id: 42, crm_lead_id: 'gdo-1', gdo_agenda_esito: 'inviato' };

  beforeEach(() => {
    vi.stubEnv('AGENDA_GDO_TEMPLATE_SID', AGENDA_SID);
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'test-secret');
    vi.stubEnv('CRM_AGENDA_DELIVERED_URL', 'https://crm.example/api/bot/agenda-delivered');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => '' })));
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('agenda finita in inviato che arriva → esito a consegnato e avviso firmato al CRM', async () => {
    const { supabase, calls } = makeDeliverySupabase({ msg: MSG, conv: CONV });

    const res = await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'delivered' });

    expect(res).toMatchObject({ updated: true, notified: true });
    expect(calls.updates).toEqual([{ gdo_agenda_esito: 'consegnato' }]);
    const [url, init] = (globalThis.fetch as any).mock.calls[0];
    expect(url).toBe('https://crm.example/api/bot/agenda-delivered');
    expect(init.headers['x-bot-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(JSON.parse(init.body)).toMatchObject({ leadId: 'gdo-1', esito: 'consegnato', sid: 'SM1' });
    expect(calls.events.some((e) => e.type === 'gdo_agenda_consegna_tardiva')).toBe(true);
  });

  it('anche la lettura vale come consegna', async () => {
    const { supabase } = makeDeliverySupabase({ msg: MSG, conv: CONV });
    expect(await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'read' })).toMatchObject({ updated: true });
  });

  it('stato intermedio → non si annuncia niente', async () => {
    const { supabase, calls } = makeDeliverySupabase({ msg: MSG, conv: CONV });

    const res = await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'sent' });

    expect(res).toMatchObject({ updated: false });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(calls.updates).toHaveLength(0);
  });

  it('esito già consegnato → nessun secondo avviso (le callback di Twilio si ripetono)', async () => {
    const { supabase, calls } = makeDeliverySupabase({ msg: MSG, conv: { ...CONV, gdo_agenda_esito: 'consegnato' } });

    const res = await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'read' });

    expect(res).toMatchObject({ updated: false });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(calls.updates).toHaveLength(0);
  });

  it('messaggio che non è l\'agenda GDO → non ci riguarda', async () => {
    const { supabase } = makeDeliverySupabase({ msg: { conversation_id: 42, template_sid: 'HX_ALTRO' }, conv: CONV });
    expect(await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'delivered' })).toMatchObject({ updated: false });
  });

  it('messaggio sconosciuto → nessun errore, nessuna azione', async () => {
    const { supabase } = makeDeliverySupabase({ msg: null, conv: null });
    expect(await handleGdoDeliveryUpdate(supabase, { sid: 'ignoto', status: 'delivered' })).toMatchObject({ updated: false });
  });

  // Questo test diceva il contrario fino al 07/08: senza env, nessuna chiamata. E'
  // esattamente cio' che e' successo in produzione — l'endpoint del CRM, online dal 30
  // luglio, ha ricevuto ZERO chiamate perche' CRM_AGENDA_DELIVERED_URL non e' mai stata
  // configurata su Vercel, e 63 agende su 316 sono rimaste "inviato" per sempre col
  // reinvio bloccato. Una env dimenticata non deve poter zittire un canale.
  it('senza CRM_AGENDA_DELIVERED_URL l\'avviso parte lo stesso, sull\'URL di default', async () => {
    vi.stubEnv('CRM_AGENDA_DELIVERED_URL', '');
    const { supabase, calls } = makeDeliverySupabase({ msg: MSG, conv: CONV });

    const res = await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'delivered' });

    expect(res).toMatchObject({ updated: true, notified: true });
    expect(calls.updates).toEqual([{ gdo_agenda_esito: 'consegnato' }]);
    const [url, init] = (globalThis.fetch as any).mock.calls[0];
    expect(url).toBe(DEFAULT_CRM_AGENDA_DELIVERED_URL);
    expect(init.headers['x-bot-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(JSON.parse(init.body)).toMatchObject({ leadId: 'gdo-1', esito: 'consegnato', sid: 'SM1' });
  });

  it('l\'env, se c\'e\', vince sul default', async () => {
    const { supabase } = makeDeliverySupabase({ msg: MSG, conv: CONV });
    await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'delivered' });
    expect((globalThis.fetch as any).mock.calls[0][0]).toBe('https://crm.example/api/bot/agenda-delivered');
  });

  it('senza segreto HMAC non si manda niente in chiaro', async () => {
    vi.stubEnv('BOT_WEBHOOK_SECRET', '');
    const { supabase, calls } = makeDeliverySupabase({ msg: MSG, conv: CONV });

    const res = await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'delivered' });

    expect(res).toMatchObject({ updated: true, notified: false });
    expect(calls.updates).toEqual([{ gdo_agenda_esito: 'consegnato' }]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('CRM irraggiungibile: il nostro esito resta corretto e l\'errore resta scritto', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('rete'); }));
    const { supabase, calls } = makeDeliverySupabase({ msg: MSG, conv: CONV });

    const res = await handleGdoDeliveryUpdate(supabase, { sid: 'SM1', status: 'delivered' });

    expect(res).toMatchObject({ updated: true, notified: false });
    expect(calls.updates).toEqual([{ gdo_agenda_esito: 'consegnato' }]);
    expect(calls.events.some((e) => e.type === 'gdo_agenda_notifica_fallita' && e.level === 'error')).toBe(true);
  });
});
