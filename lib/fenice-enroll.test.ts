import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./messaging', () => ({
  findOrCreateLeadConversation: vi.fn(async () => ({ leadId: 7, conversationId: 42 })),
  sendTemplateAndLog: vi.fn(async () => ({ ok: true, sid: 'SM_TEST' })),
}));

vi.mock('./lancio-settings', () => ({
  getLancioSettings: vi.fn(async () => ({ attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null, offertaDelMeseLink: null, eventoAt: null, blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0 })),
}));

vi.mock('./spedibilita', () => ({
  spedibileDa: vi.fn(async () => ({ ok: true, sidTradotto: 'HX_TRADOTTO' })),
}));

vi.mock('./scelta-mittente', () => ({
  scegliMittenteNuovo: vi.fn(async () => ({ from: 'whatsapp:+393520413199', secondario: false, scartati: [], motivo: 'nessun_secondario' })),
  sidAperturaMario: vi.fn(() => ['HX_OPEN']),
  chatEsistente: vi.fn(async () => false),
  registraAperturaMario: vi.fn(async () => undefined),
}));

import { apreSopraChatViva, azzeraEsitoPerLeadNuovo, enrollGdoLeadAsPostino, enrollLeadIntoMario, riapreChatFerma, CHAT_FERMA_MS } from './fenice-enroll';
import { findOrCreateLeadConversation, sendTemplateAndLog } from './messaging';
import { getLancioSettings } from './lancio-settings';
import { lancioBenvenutoText } from './lancio-fase';
import { decideAperturaLancio, riassumiOutboundLancio } from './lancio-aperture';
import { openingBody } from './persona';
import { scegliMittenteNuovo, chatEsistente, registraAperturaMario } from './scelta-mittente';
import { spedibileDa } from './spedibilita';

/** Fake del client Supabase: traccia update su conversations ed insert su event_log.
 *  `benvenutiUltimaOra` è il numero che il tetto orario del lancio legge da `messages`.
 *  `guardia` alimenta le due letture di `apreSopraChatViva` dentro `enrollLeadIntoMario`
 *  (la select su conversations e il conteggio degli outbound già partiti). Default: chat
 *  nuova, così la guardia non scatta e i test che non la riguardano restano invariati. */
function makeSupabase(
  benvenutiUltimaOra = 0,
  erroreConteggio = false,
  guardia: {
    convRow?: { ai_owner: string | null; ai_status: string | null; crm_lead_id?: string | null };
    outboundCount?: number;
    /** La select su `conversations` va in errore: "non lo so", non "e' nullo". */
    convErrore?: boolean;
    /** Lo stato del lancio gia' scritto sulla riga, come lo rilegge `enrollLancio`.
     *  Assente = chat mai entrata in nessun lancio. */
    lancioRow?: { lancio_slug: string | null; lancio_fase: string | null; lancio_benvenuto_at?: string | null };
    /** La rilettura dello stato del lancio va in errore: "non lo so", non "non c'e'". */
    lancioErrore?: boolean;
    /** L'ultimo messaggio della chat (la lettura di `riapreChatFerma`). Assente = nessuno. */
    ultimoMessaggioAt?: string;
  } = {},
) {
  const calls = { updates: [] as any[], events: [] as any[], conteggi: 0 };
  const convRow = guardia.convRow ?? { ai_owner: null, ai_status: null, crm_lead_id: null };
  const outboundCount = guardia.outboundCount ?? 0;
  const convErrore = guardia.convErrore === true;
  const supabase: any = {
    from(table: string) {
      if (table === 'conversations') {
        return {
          update(payload: any) {
            calls.updates.push(payload);
            // Catena thenable: il ramo lancio fa anche `.update(...).eq(...).or(...)`.
            const chain: any = { eq: () => chain, or: () => chain, then: (r: any) => r({}) };
            return chain;
          },
          // Due letture sulla stessa select: `single()` è quella della guardia
          // `apreSopraChatViva`, `maybeSingle()` quella della guardia anti-doppione
          // (chat senza un leadId già registrato: lascia passare).
          // Le `maybeSingle()` sulla stessa select sono due e si distinguono dalle
          // colonne chieste: `lancio_slug...` e' la rilettura dello stato del lancio
          // (ri-arruolamento), il resto e' la guardia anti-doppione.
          select(colonne?: string) {
            const chiedeIlLancio = (colonne ?? '').includes('lancio_slug');
            return {
              eq() {
                return {
                  single: async () => (convErrore
                    ? { data: null, error: { message: 'connessione persa' } }
                    : { data: convRow }),
                  maybeSingle: async () => {
                    if (!chiedeIlLancio) return { data: null };
                    if (guardia.lancioErrore) return { data: null, error: { message: 'connessione persa' } };
                    return { data: guardia.lancioRow ?? null };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'messages') {
        // Tre letture diverse sulla stessa tabella: la guardia anti-doppione (righe di
        // questa chat), il conteggio del tetto orario (`head: true` CON finestra `gte`,
        // nessuna riga, un numero su tutte le conversazioni) e il conteggio degli
        // outbound già partiti della guardia `apreSopraChatViva` (`head: true`, senza
        // finestra). Le ultime due si distinguono proprio dal `gte`.
        let ordinata = false;
        const chain: any = {
          eq: () => chain, gte: () => chain, not: () => chain,
          order: () => { ordinata = true; return chain; },
          limit: async () => ({ data: ordinata && guardia.ultimoMessaggioAt ? [{ created_at: guardia.ultimoMessaggioAt }] : [] }),
        };
        return {
          select: (_colonne: string, opzioni?: { head?: boolean }) => {
            if (!opzioni?.head) return chain;
            let conFinestra = false;
            const conteggio: any = {
              eq: () => conteggio,
              gte: () => { conFinestra = true; return conteggio; },
              not: () => conteggio,
              then: (r: any) => {
                if (!conFinestra) return r({ count: outboundCount, error: null });
                calls.conteggi++;
                return r({
                  count: erroreConteggio ? null : benvenutiUltimaOra,
                  error: erroreConteggio ? { message: 'timeout' } : null,
                });
              },
            };
            return conteggio;
          },
        };
      }
      return { insert(payload: any) { calls.events.push(payload); return Promise.resolve({}); } };
    },
  };
  return { supabase, calls };
}

// Niente mock sulla finestra d'invio: si muove l'orologio e si usano le funzioni
// vere. Un booleano finto non avrebbe mai potuto accorgersi che il cron di Vercel
// e' in UTC e la fascia scivola di un'ora al cambio d'ora.
const MEZZOGIORNO = Date.parse('2026-07-15T10:00:00Z'); // 12:00 Rome: dentro entrambe le fasce
const SERA = Date.parse('2026-07-15T20:00:00Z');        // 22:00 Rome: apertura si, touch no
const NOTTE_FONDA = Date.parse('2026-07-15T01:00:00Z'); // 03:00 Rome: nessuno scrive

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(MEZZOGIORNO);
  vi.clearAllMocks();
  vi.stubEnv('FENICE_OPENING_TEMPLATE_SID', 'HX_OPENING');
  vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('mittente di una chat nuova (parco numeri)', () => {
  it('Mario: il numero scelto finisce nella nascita della chat', async () => {
    vi.mocked(scegliMittenteNuovo).mockResolvedValueOnce({ from: 'whatsapp:+393522018718', secondario: true, scartati: [], motivo: 'scelto' });
    await enrollLeadIntoMario(makeSupabase().supabase as never, { phone: '+393331234567', firstName: 'Anna' });
    expect(vi.mocked(findOrCreateLeadConversation).mock.calls[0][2]).toEqual({ mittente: 'whatsapp:+393522018718' });
    expect(vi.mocked(scegliMittenteNuovo).mock.calls[0][1]).toMatchObject({ templateSids: ['HX_OPEN'], chiave: '+393331234567' });
  });

  // Review Focus 3: CRM vecchio.
  it('numeroBot 2 e riscaldamento non forzano piu nessun numero', async () => {
    await enrollLeadIntoMario(makeSupabase().supabase as never, { phone: '+393331234567', numeroBot: 2, riscaldamento: true });
    expect(vi.mocked(findOrCreateLeadConversation).mock.calls[0][2]).toEqual({ mittente: 'whatsapp:+393520413199' });
    expect(vi.mocked(scegliMittenteNuovo)).toHaveBeenCalledTimes(1);
  });

  // PO 06/11/2026: il tetto conta solo le chat che NASCONO per un'apertura di Mario.
  it('chat nata adesso sul numero scelto: scrive la riga che conta il tetto', async () => {
    vi.mocked(registraAperturaMario).mockClear();
    vi.mocked(scegliMittenteNuovo).mockResolvedValueOnce({ from: 'whatsapp:+393520158061', secondario: true, scartati: [], motivo: 'scelto' });
    vi.mocked(chatEsistente).mockResolvedValueOnce(false);
    vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: 42, waNumber: 'whatsapp:+393520158061' });
    await enrollLeadIntoMario(makeSupabase().supabase as never, { phone: '+393331234567', crmLeadId: 'L9' });
    expect(vi.mocked(registraAperturaMario).mock.calls[0][1]).toEqual({ numero: 'whatsapp:+393520158061', conversationId: 42, crmLeadId: 'L9' });
  });

  it('chat che esisteva gia: nessuna riga (non e una apertura nuova)', async () => {
    vi.mocked(registraAperturaMario).mockClear();
    vi.mocked(scegliMittenteNuovo).mockResolvedValueOnce({ from: 'whatsapp:+393520158061', secondario: true, scartati: [], motivo: 'scelto' });
    vi.mocked(chatEsistente).mockResolvedValueOnce(true);
    vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: 42, waNumber: 'whatsapp:+393520158061' });
    await enrollLeadIntoMario(makeSupabase().supabase as never, { phone: '+393331234567', crmLeadId: 'L9' });
    expect(registraAperturaMario).not.toHaveBeenCalled();
  });
});

describe('enrollLeadIntoMario — apertura differita fuori fascia', () => {
  it('in fascia (12:00 Rome) → invio apertura, update conv, event fenice_enroll', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmLeadId: 'crm-1', crmFunnel: 'H',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42, sid: 'SM_TEST' });
    expect(res.deferred ?? false).toBe(false);
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendTemplateAndLog).mock.calls[0].slice(1, 6)).toEqual(
      [42, '+393331234567', 'HX_OPENING', 'Fenice apertura', 'whatsapp:+390000000000'],
    );
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]).toMatchObject({
      ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'crm-1', crm_funnel: 'H',
    });
    expect(calls.updates[0].ai_started_at).toBeTruthy();
    expect(calls.events.some((e) => e.type === 'fenice_enroll')).toBe(true);
    expect(calls.events.some((e) => e.type === 'fenice_enroll_deferred')).toBe(false);
  });

  it('nel cuore della notte (03:00 Rome) → NESSUN invio, update conv comunque, event deferred, deferred:true', async () => {
    vi.setSystemTime(NOTTE_FONDA);
    const { supabase, calls } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmLeadId: 'crm-1', crmFunnel: 'H',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42, deferred: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    // L'update conversazione va fatto comunque: il cron sequence-touches troverà la conv attiva senza outbound.
    expect(calls.updates).toHaveLength(1);
    expect(calls.updates[0]).toMatchObject({
      ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'crm-1', crm_funnel: 'H',
    });
    expect(calls.updates[0].ai_started_at).toBeTruthy();
    const deferredEvt = calls.events.find((e) => e.type === 'fenice_enroll_deferred');
    expect(deferredEvt).toBeTruthy();
    expect(deferredEvt.level).toBe('info');
    expect(deferredEvt.message).toContain('+393331234567');
    expect(calls.events.some((e) => e.type === 'fenice_enroll')).toBe(false);
  });

  // 11/09/2026. Chi lascia il numero alle 22 e' sveglio col telefono in mano e una
  // risposta la aspetta: era la coda peggiore di tutte, 13 ore di attesa mediana.
  it('alle 22:00 di Roma l apertura parte subito, non si differisce al mattino', async () => {
    vi.setSystemTime(SERA);
    const { supabase, calls } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmLeadId: 'crm-1', crmFunnel: 'H',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42 });
    expect(res).not.toHaveProperty('deferred', true);
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(calls.events.some((e) => e.type === 'fenice_enroll_deferred')).toBe(false);
  });

  it('in fascia con invio fallito → ok:false, event send_error (nessuna regressione)', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    vi.mocked(sendTemplateAndLog).mockResolvedValueOnce({ ok: false, error: 'twilio boom' });
    const { supabase, calls } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, { phone: '+393331234567' });

    expect(res.ok).toBe(false);
    expect(res.error).toBe('twilio boom');
    expect(calls.events.some((e) => e.type === 'send_error' && e.level === 'error')).toBe(true);
  });
});

describe('enrollLeadIntoMario — selezione apertura per-funnel A/B (NEW_OPENING_ENABLED)', () => {
  function stubOpeningSids() {
    vi.stubEnv('OPENING_SID_C1', 'HX_C1');
    vi.stubEnv('OPENING_SID_C2', 'HX_C2');
    vi.stubEnv('OPENING_SID_C3', 'HX_C3');
    vi.stubEnv('OPENING_SID_C4', 'HX_C4');
    vi.stubEnv('OPENING_SID_T1', 'HX_T1');
    vi.stubEnv('OPENING_SID_T2', 'HX_T2');
    vi.stubEnv('OPENING_SID_T3', 'HX_T3');
    vi.stubEnv('OPENING_SID_T4', 'HX_T4');
    vi.stubEnv('OPENING_SID_J1', 'HX_J1');
    vi.stubEnv('OPENING_SID_J2', 'HX_J2');
    vi.stubEnv('OPENING_SID_J3', 'HX_J3');
    vi.stubEnv('OPENING_SID_J4', 'HX_J4');
  }

  beforeEach(() => {
    vi.setSystemTime(MEZZOGIORNO);
  });

  it('flag on, CORSO 10 ORE, conv pari (42) → OPENING_SID_C2, variables {1:nome}, body variante 2', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    stubOpeningSids();
    const { supabase, calls } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42 });
    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call.slice(1, 6)).toEqual(
      [42, '+393331234567', 'HX_C2', 'Apertura OPENING_SID_C2', 'whatsapp:+390000000000'],
    );
    expect(call[6]).toEqual({ '1': 'Anna' });
    expect(call[7]).toBe(openingBody('corso10', 2, 'Anna'));
    expect(calls.events.some((e) => e.type === 'opening_config_error')).toBe(false);
  });

  it('flag on, conv id 43 (43 mod 4 = 3) → variante 3 → OPENING_SID_C3', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    stubOpeningSids();
    vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: 43 } as never);
    const { supabase } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE',
    });

    expect(res.conversationId).toBe(43);
    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call[3]).toBe('HX_C3');
    expect(call[4]).toBe('Apertura OPENING_SID_C3');
    expect(call[7]).toBe(openingBody('corso10', 3, 'Anna'));
  });

  it('senza i SID dichiarati l A/B resta a due vie: conv 43 prende C1 (Marta), non il legacy', async () => {
    // Lo stato reale della produzione al 07/08: solo le varianti 1 e 2 hanno un template.
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    vi.stubEnv('OPENING_SID_C1', 'HX_C1');
    vi.stubEnv('OPENING_SID_C2', 'HX_C2');
    vi.stubEnv('OPENING_SID_C3', '');
    vi.stubEnv('OPENING_SID_C4', '');
    vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: 43 } as never);
    const { supabase, calls } = makeSupabase();

    await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE',
    });

    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call[3]).toBe('HX_C1'); // 43 dispari → variante 1, la regola storica
    expect(call[4]).toBe('Apertura OPENING_SID_C1');
    expect(call[7]).toBe(openingBody('corso10', 1, 'Anna'));
    expect(calls.events.some((e) => e.type === 'opening_config_error')).toBe(false);
  });

  it('senza i SID dichiarati nessun lead cade sull apertura legacy di Mario', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    vi.stubEnv('OPENING_SID_C1', 'HX_C1');
    vi.stubEnv('OPENING_SID_C2', 'HX_C2');
    vi.stubEnv('OPENING_SID_C3', '');
    vi.stubEnv('OPENING_SID_C4', '');

    for (const id of [40, 41, 42, 43]) {
      vi.mocked(sendTemplateAndLog).mockClear();
      vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: id } as never);
      const { supabase } = makeSupabase();
      await enrollLeadIntoMario(supabase, {
        phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE',
      });
      const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
      expect(['HX_C1', 'HX_C2']).toContain(call[3]);
    }
  });

  it('flag on, TELEGRAM → SID T*, JOB SIMULATOR → SID J*', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    stubOpeningSids();
    const { supabase } = makeSupabase();

    await enrollLeadIntoMario(supabase, { phone: '+393331234567', firstName: 'Anna', crmFunnel: 'TELEGRAM' });
    await enrollLeadIntoMario(supabase, { phone: '+393331234567', firstName: 'Anna', crmFunnel: 'JOB SIMULATOR' });

    const calls = vi.mocked(sendTemplateAndLog).mock.calls;
    expect(calls[0][3]).toBe('HX_T2'); // conv 42 → variante 2
    expect(calls[0][7]).toBe(openingBody('telegram', 2, 'Anna'));
    expect(calls[1][3]).toBe('HX_J2');
    expect(calls[1][7]).toBe(openingBody('jobsim', 2, 'Anna'));
  });

  it('flag on senza nome → variables {1: a te}', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    stubOpeningSids();
    const { supabase } = makeSupabase();

    await enrollLeadIntoMario(supabase, { phone: '+393331234567', crmFunnel: 'CORSO 10 ORE' });

    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call[6]).toEqual({ '1': 'a te' });
    expect(call[7]).toBe(openingBody('corso10', 2, null));
  });

  it('il CRM manda nome e cognome → nel template va solo il nome', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    stubOpeningSids();
    const { supabase } = makeSupabase();

    await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'ANNA BIANCHI', crmFunnel: 'CORSO 10 ORE',
    });

    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call[6]).toEqual({ '1': 'Anna' });
    expect(call[7]).toContain('Ciao Anna,');
    expect(call[7]).not.toContain('BIANCHI');
  });

  it('apertura legacy: nome e cognome → solo il nome anche nel template vecchio', async () => {
    const { supabase } = makeSupabase();

    await enrollLeadIntoMario(supabase, { phone: '+393331234567', firstName: 'mario rossi' });

    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call[6]).toEqual({ '3': 'Mario' });
    expect(call[7]).toContain('Buongiorno Mario,');
  });

  it('flag on ma SID env mancante → fallback INTERO al legacy + event opening_config_error (una volta)', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    // Nessuna OPENING_SID_* stubbata: la selezione non trova il SID.
    const { supabase, calls } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42, sid: 'SM_TEST' });
    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    // Ramo legacy identico: template Mario, label e variables legacy ({'3': nome}).
    expect(call.slice(1, 6)).toEqual(
      [42, '+393331234567', 'HX_OPENING', 'Fenice apertura', 'whatsapp:+390000000000'],
    );
    expect(call[6]).toEqual({ '3': 'Anna' });
    const cfgErrs = calls.events.filter((e) => e.type === 'opening_config_error');
    expect(cfgErrs).toHaveLength(1);
    expect(cfgErrs[0].level).toBe('error');
    expect(calls.events.some((e) => e.type === 'fenice_enroll')).toBe(true);
  });

  it('flag off → ramo legacy identico anche con le OPENING_SID_* configurate', async () => {
    // NEW_OPENING_ENABLED non impostata (o !== "1")
    stubOpeningSids();
    const { supabase, calls } = makeSupabase();

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42, sid: 'SM_TEST' });
    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call.slice(1, 6)).toEqual(
      [42, '+393331234567', 'HX_OPENING', 'Fenice apertura', 'whatsapp:+390000000000'],
    );
    expect(call[6]).toEqual({ '3': 'Anna' });
    expect(calls.events.some((e) => e.type === 'opening_config_error')).toBe(false);
  });
});

describe('enrollLeadIntoMario — lead PROFESSIONI dalla campagna brochure su AC (PO 10/11/2026)', () => {
  it('apertura neutra legacy anche con NEW_OPENING_ENABLED, mai quella del Telegram', async () => {
    vi.stubEnv('NEW_OPENING_ENABLED', '1');
    vi.stubEnv('OPENING_SID_T1', 'HX_T1');
    vi.stubEnv('OPENING_SID_T2', 'HX_T2');
    vi.stubEnv('OPENING_SID_C1', 'HX_C1');
    vi.stubEnv('OPENING_SID_C2', 'HX_C2');
    const { supabase, calls } = makeSupabase();
    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Ana Padilla', crmFunnel: 'PROFESSIONI', crmLeadId: 'L1', professione: 'social_media_manager',
    });
    expect(res).toMatchObject({ ok: true, conversationId: 42 });
    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call[3]).toBe('HX_OPENING');
    expect(call[4]).toBe('Fenice apertura');
    // Il numero si sceglie fra quelli che spediscono il neutro, coi tetti di sempre.
    const sm = vi.mocked(scegliMittenteNuovo).mock.calls[0][1];
    expect(sm.templateSids).toEqual(['HX_OPENING']);
    expect(sm.senzaTettiSoloHigh).toBe(false);
    // Il corso del CRM finisce sulla chat: la scheda giusta parte alla prima risposta.
    expect(calls.updates.some((u) => u.professione === 'social_media_manager' && u.crm_funnel === 'PROFESSIONI')).toBe(true);
  });
  it('senza corso dal CRM la chat non scrive professione (Mario lo chiede)', async () => {
    const { supabase, calls } = makeSupabase();
    await enrollLeadIntoMario(supabase, { phone: '+393331234567', firstName: 'Giulia', crmFunnel: 'PROFESSIONI', crmLeadId: 'L2' });
    expect(calls.updates.some((u) => 'professione' in u)).toBe(false);
  });
});

describe('enrollGdoLeadAsPostino — arruolamento in modalità postino', () => {
  const PAYLOAD = {
    phone: '+393331234567',
    name: 'MARIO ROSSI',
    email: 'mario@esempio.it',
    crmLeadId: 'gdo-1',
    crmFunnel: 'Nome funnel',
    variant: { lavora: true, haFamiglia: false, offertaDelMese: false },
  };

  beforeEach(() => {
    vi.stubEnv('AGENDA_GDO_TEMPLATE_SID', 'HX_AGENDA_GDO');
  });

  it('manda il template agenda dal numero Fenice, col solo nome proprio', async () => {
    const { supabase } = makeSupabase();

    const res = await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    expect(res).toMatchObject({ ok: true, conversationId: 42, sid: 'SM_TEST' });
    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call.slice(1, 6)).toEqual(
      [42, '+393331234567', 'HX_AGENDA_GDO', 'Agenda GDO', 'whatsapp:+390000000000'],
    );
    expect(call[6]).toEqual({ '1': 'Mario' });
    expect(call[7]).toContain('il mio collega');
  });

  it('fuori fascia invia comunque: il GDO è al telefono col lead', async () => {
    vi.setSystemTime(NOTTE_FONDA);
    const { supabase, calls } = makeSupabase();

    const res = await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    expect(res.ok).toBe(true);
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(calls.events.some((e) => e.type === 'fenice_enroll_deferred')).toBe(false);
  });

  it('marca la conversazione come postino: modalità, video della variante, esito iniziale', async () => {
    const { supabase, calls } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    // Il secondo update toglie l'eventuale fermo del pool del lancio (PO 07/10/2026).
    expect(calls.updates).toHaveLength(2);
    expect(calls.updates[1]).toEqual({ ai_paused_at: null, handed_off_at: null, handed_off_reason: null });
    expect(calls.updates[0]).toMatchObject({
      ai_owner: 'mario',
      ai_status: 'active',
      crm_lead_id: 'gdo-1',
      crm_funnel: 'Nome funnel',
      gdo_agenda_esito: 'inviato',
      gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: null,
    });
    expect(calls.updates[0].gdo_agenda_at).toBeTruthy();
    expect(calls.updates[0].ai_started_at).toBeTruthy();
  });

  it('ri-arruolamento: video, contatore dei solleciti e conferma ripartono; Noemi no', async () => {
    // Il GDO sposta l'appuntamento e ri-arruola. Senza l'azzeramento, un lead già
    // passato dal flusso resterebbe a followups 2 con la conferma del video vecchia:
    // decideGdoVideoFollowup direbbe 'none' per sempre e non riceverebbe più nulla.
    const { supabase, calls } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    expect(calls.updates[0]).toMatchObject({
      gdo_video_sent_at: null,
      gdo_video_followups_sent: 0,
      gdo_video_watched_at: null,
    });
    // Chi è Noemi si spiega una volta per lead, non a ogni appuntamento.
    expect('gdo_noemi_reminded_at' in calls.updates[0]).toBe(false);
  });

  // Il video dell'offerta del mese è un'impostazione (`offerta_del_mese_link`), non più
  // il Black Summer: chi chiama risolve il link e lo passa qui. Senza link non parte
  // nessun video — meglio niente che un video vecchio spacciato per l'offerta del mese.
  it('offerta del mese senza link risolto dal chiamante → nessun video, mai il Black Summer', async () => {
    const { supabase, calls } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, {
      ...PAYLOAD,
      variant: { lavora: true, haFamiglia: true, offertaDelMese: true },
    });

    expect(calls.updates[0].gdo_video_url).toBeNull();
  });

  it('il video passato dal chiamante vince sul calcolo dalla variante', async () => {
    const { supabase, calls } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, {
      ...PAYLOAD,
      variant: { lavora: true, haFamiglia: true, offertaDelMese: true },
      gdoVideoUrl: 'https://corso.feniceacademy.it/webdev-offerta',
    });

    expect(calls.updates[0].gdo_video_url).toBe('https://corso.feniceacademy.it/webdev-offerta');
  });

  it('senza `gdoVideoUrl` le quattro varianti classiche restano quelle di sempre', async () => {
    const { supabase, calls } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, {
      ...PAYLOAD,
      variant: { lavora: true, haFamiglia: true, offertaDelMese: false },
    });

    expect(calls.updates[0].gdo_video_url).toBe('https://lp.feniceacademy.it/vsl-conferenza-dx');
  });

  it('invio fallito → ok:false, esito fallito sulla riga (il GDO può ritentare), event send_error', async () => {
    vi.mocked(sendTemplateAndLog).mockResolvedValueOnce({ ok: false, error: 'twilio 63024' });
    const { supabase, calls } = makeSupabase();

    const res = await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    expect(res).toMatchObject({ ok: false, error: 'twilio 63024' });
    expect(calls.updates[0].gdo_agenda_esito).toBe('fallito');
    expect(calls.events.some((e) => e.type === 'send_error' && e.level === 'error')).toBe(true);
  });

  // 24/09/2026: l'agenda partiva dal numero storico ma la chat restava sul numero
  // nuovo. Il lead rispondeva al numero storico, il video usciva dal nuovo e Twilio lo
  // respingeva (63016, finestra chiusa su quella coppia): 16 lead senza video in 3
  // giorni. La chat segue l'agenda: da qui in poi il video, le risposte e i solleciti
  // partono dal numero da cui il lead ha appena ricevuto il link.
  it('una chat nata sul numero nuovo passa al numero storico, e lo scrive nel registro', async () => {
    vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({
      leadId: 7, conversationId: 42, waNumber: 'whatsapp:+391111111111',
    });
    const { supabase, calls } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    expect(vi.mocked(sendTemplateAndLog).mock.calls[0][5]).toBe('whatsapp:+390000000000');
    expect(calls.updates[0].wa_number).toBe('whatsapp:+390000000000');
    const evento = calls.events.find((e) => e.type === 'gdo_agenda_chat_su_numero_storico');
    expect(evento?.payload).toMatchObject({ conversationId: 42, da: 'whatsapp:+391111111111', a: 'whatsapp:+390000000000' });
  });

  // PO 17/11/2026, confermato 26/11/2026: l'agenda parte dal numero su cui il lead ha
  // gia' la chat col bot, e la chat resta li' (video, solleciti e risposte da quel numero).
  describe('agenda dal numero della chat (PO 26/11/2026)', () => {
    const ALTRO = 'whatsapp:+391111111111';
    beforeEach(() => { vi.stubEnv('BOT_NUMERI_SECONDARI', ALTRO); });

    it('chat su un altro numero del bot, agenda spedibile da li: parte da li e la chat resta li', async () => {
      vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: 42, waNumber: ALTRO });
      const { supabase, calls } = makeSupabase();

      const res = await enrollGdoLeadAsPostino(supabase, PAYLOAD);

      expect(res.ok).toBe(true);
      const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
      expect(call[5]).toBe(ALTRO);
      // Il testo si legge dal template che parte davvero (v4 sull'account dello 0047).
      expect(call[7]).toBeUndefined();
      expect(calls.updates[0].wa_number).toBe(ALTRO);
      expect(calls.events.some((e) => e.type === 'gdo_agenda_dal_numero_della_chat')).toBe(true);
      expect(calls.events.some((e) => e.type === 'gdo_agenda_chat_su_numero_storico')).toBe(false);
      expect(vi.mocked(spedibileDa).mock.calls.at(-1)).toEqual(['HX_AGENDA_GDO', ALTRO]);
    });

    it('agenda NON spedibile dal numero della chat: parte dal numero storico e la chat ci passa', async () => {
      vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: 42, waNumber: ALTRO });
      vi.mocked(spedibileDa).mockResolvedValueOnce({ ok: false, motivo: 'template_bloccato', sidTradotto: 'X', errore: 'no' } as never);
      const { supabase, calls } = makeSupabase();

      await enrollGdoLeadAsPostino(supabase, PAYLOAD);

      expect(vi.mocked(sendTemplateAndLog).mock.calls[0][5]).toBe('whatsapp:+390000000000');
      expect(vi.mocked(sendTemplateAndLog).mock.calls[0][7]).toContain('il mio collega');
      expect(calls.updates[0].wa_number).toBe('whatsapp:+390000000000');
      expect(calls.events.some((e) => e.type === 'gdo_agenda_numero_chat_non_spedibile')).toBe(true);
      expect(calls.events.some((e) => e.type === 'gdo_agenda_chat_su_numero_storico')).toBe(true);
    });

    it('chat nuova (nasce sul numero storico): agenda dal numero storico, nessuna verifica', async () => {
      vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({ leadId: 7, conversationId: 42, waNumber: 'whatsapp:+390000000000' });
      vi.mocked(spedibileDa).mockClear();
      const { supabase, calls } = makeSupabase();

      await enrollGdoLeadAsPostino(supabase, PAYLOAD);

      expect(vi.mocked(sendTemplateAndLog).mock.calls[0][5]).toBe('whatsapp:+390000000000');
      expect(calls.updates[0].wa_number).toBe('whatsapp:+390000000000');
      expect(spedibileDa).not.toHaveBeenCalled();
    });
  });

  it('una chat gia sul numero storico non genera nessun evento di spostamento', async () => {
    vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce({
      leadId: 7, conversationId: 42, waNumber: 'whatsapp:+390000000000',
    });
    const { supabase, calls } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    expect(calls.updates[0].wa_number).toBe('whatsapp:+390000000000');
    expect(calls.events.some((e) => e.type === 'gdo_agenda_chat_su_numero_storico')).toBe(false);
  });

  it('una chat che nasce adesso nasce gia sul numero storico, senza sorteggio', async () => {
    const { supabase } = makeSupabase();

    await enrollGdoLeadAsPostino(supabase, PAYLOAD);

    expect(vi.mocked(findOrCreateLeadConversation).mock.calls[0][2]).toEqual({ mittente: 'whatsapp:+390000000000' });
  });

  it('template agenda non configurato → errore esplicito, nessun invio', async () => {
    vi.stubEnv('AGENDA_GDO_TEMPLATE_SID', '');
    const { supabase } = makeSupabase();

    await expect(enrollGdoLeadAsPostino(supabase, PAYLOAD)).rejects.toThrow(/AGENDA_GDO_TEMPLATE_SID/);
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });
});

/**
 * Fake Supabase che sa anche leggere: serve alla guardia anti-doppione, che prima di
 * inviare guarda il crm_lead_id della conv e se un outbound è già partito di recente.
 */
function makeSupabaseLeggibile(opts: { crmLeadId?: string | null; outboundRecenti?: number; /** Righe in uscita recenti FALLITE (senza `twilio_sid`): il `.not('twilio_sid','is',null)` della guardia le scarta. */ outboundFalliti?: number; lastInboundAt?: string | null; benvenutiUltimaOra?: number; /** Esito gia' scritto sulla chat (lead di prima). */ botOutcome?: string | null; /** Lo stato del lancio gia' scritto sulla riga (ri-arruolamento). */ lancioRow?: { lancio_slug: string | null; lancio_fase: string | null; lancio_benvenuto_at?: string | null }; /** Stato della chat e ultimo messaggio (per `riapreChatFerma`). */ aiStatus?: string | null; ultimoMessaggioAt?: string; aiPausedAt?: string | null }) {
  const calls = { updates: [] as any[], events: [] as any[] };
  const supabase: any = {
    from(table: string) {
      if (table === 'conversations') {
        return {
          update(payload: any) {
            calls.updates.push(payload);
            const chain: any = { eq: () => chain, or: () => chain, then: (r: any) => r({}) };
            return chain;
          },
          select(colonne?: string) {
            const riga = { ai_owner: null, ai_status: opts.aiStatus ?? null, crm_lead_id: opts.crmLeadId ?? null, last_inbound_at: opts.lastInboundAt ?? null, bot_outcome: opts.botOutcome ?? null, ai_paused_at: opts.aiPausedAt ?? null };
            // `single()` è la lettura della guardia `apreSopraChatViva`: qui la chat non
            // è di Mario, quindi quella guardia non scatta e resta in scena l'anti-doppione.
            // La `maybeSingle()` che chiede `lancio_slug` è invece la rilettura dello
            // stato del lancio dentro `enrollLancio`.
            const lancio = (colonne ?? '').includes('lancio_slug');
            return { eq() { return { single: async () => ({ data: riga }), maybeSingle: async () => ({ data: lancio ? (opts.lancioRow ?? null) : riga }) }; } };
          },
        };
      }
      if (table === 'messages') {
        const partiti = Array.from({ length: opts.outboundRecenti ?? 0 }, (_, i) => ({ id: i, twilio_sid: `SM${i}` }));
        const falliti = Array.from({ length: opts.outboundFalliti ?? 0 }, (_, i) => ({ id: 100 + i, twilio_sid: null }));
        let soloPartiti = false;
        let ordinata = false;
        const chain: any = {
          eq: () => chain, gte: () => chain,
          order: () => { ordinata = true; return chain; },
          not: (col: string, op: string, val: unknown) => { if (col === 'twilio_sid' && op === 'is' && val === null) soloPartiti = true; return chain; },
          limit: async () => {
            if (ordinata) return { data: opts.ultimoMessaggioAt ? [{ created_at: opts.ultimoMessaggioAt }] : [] };
            return { data: soloPartiti ? partiti : [...partiti, ...falliti] };
          },
        };
        const conteggio: any = {
          eq: () => conteggio, gte: () => conteggio, not: () => conteggio,
          then: (r: any) => r({ count: opts.benvenutiUltimaOra ?? 0, error: null }),
        };
        return { select: (_c: string, opzioni?: { head?: boolean }) => (opzioni?.head ? conteggio : chain) };
      }
      return { insert(payload: any) { calls.events.push(payload); return Promise.resolve({}); } };
    },
  };
  return { supabase, calls };
}

describe('enrollLeadIntoMario — guardia anti-doppione sui ritenti del CRM', () => {
  it('stesso crmLeadId con apertura già partita → non reinvia, dice duplicato', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-1', outboundRecenti: 1 });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000001', crmLeadId: 'LEAD-1' });
    expect(res).toMatchObject({ ok: true, conversationId: 42, duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });

  it('due leadId diversi della stessa persona a poche ore → una sola apertura', async () => {
    // Il CRM tiene più lead per lo stesso numero (1.708 gruppi con presenze diverse) e
    // noi deduplichiamo la chat per numero: in un blast i due leadId cadono nella stessa
    // conversazione. La guardia guarda la CHAT, non il leadId, o quella persona sente
    // due "ciao" di fila.
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-VECCHIO', outboundRecenti: 1 });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000002', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ ok: true, duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });

  it('persona ricorrente con ultimo contatto vecchio → l apertura parte', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-VECCHIO', outboundRecenti: 0 });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000002', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ ok: true });
    expect(res).not.toHaveProperty('duplicato');
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
  });

  it('stesso crmLeadId ma nessun outbound recente → l apertura parte', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-1', outboundRecenti: 0 });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000003', crmLeadId: 'LEAD-1' });
    expect(res).toMatchObject({ ok: true });
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
  });

  it('chat viva: il lead ha risposto 3 giorni fa → nessuna apertura da capo', async () => {
    // 25 delle 46 conversazioni ripushate il 09/09 erano così: gente che stava parlando
    // col bot e si è sentita ridire "ciao". L'ultimo outbound era vecchio, quindi il solo
    // controllo sugli invii non bastava.
    vi.setSystemTime(MEZZOGIORNO);
    const treGiorniFa = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-1', outboundRecenti: 0, lastInboundAt: treGiorniFa });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000005', crmLeadId: 'LEAD-2' });
    expect(res).toMatchObject({ ok: true, duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });

  it('lead muto da mesi → l apertura parte', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const dueMesiFa = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-1', outboundRecenti: 0, lastInboundAt: dueMesiFa });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000006', crmLeadId: 'LEAD-2' });
    expect(res).not.toHaveProperty('duplicato');
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
  });

  it('riga in uscita recente ma FALLITA (senza SID) → l apertura parte: il lead non ha ricevuto niente', async () => {
    // 17/09/2026: 53 chat sul numero nuovo con la sola riga `failed` del presidio
    // UTILITY_ONLY. La guardia le contava come "apertura recente" e riapri-mute
    // dichiarava 53 aperture partite a ogni giro senza mandarne una.
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-1', outboundRecenti: 0, outboundFalliti: 1 });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000007', crmLeadId: 'LEAD-1' });
    expect(res).not.toHaveProperty('duplicato');
    expect(res).toMatchObject({ ok: true, sid: 'SM_TEST' });
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
  });

  it('riga fallita E riga partita nelle ultime 12 ore → resta duplicato', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-1', outboundRecenti: 1, outboundFalliti: 1 });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000008', crmLeadId: 'LEAD-1' });
    expect(res).toMatchObject({ ok: true, duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });

  it('senza crmLeadId (arruolamento non CRM) la guardia non si attiva', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabaseLeggibile({ crmLeadId: null, outboundRecenti: 1 });
    await enrollLeadIntoMario(supabase, { phone: '+393330000004' });
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
  });
});

describe('enrollLeadIntoMario — ramo lancio (B1)', () => {
  const LANCIO = { slug: 'webdev-2026-10', ingresso: 'lista' as const };
  const ARGS = { phone: '+393331234567', firstName: 'ANNA BIANCHI', crmLeadId: 'crm-L1', crmFunnel: 'Lancio Web Dev AI', lancio: LANCIO };

  beforeEach(() => {
    vi.setSystemTime(MEZZOGIORNO);
    vi.stubEnv('LANCIO_WELCOME_TEMPLATE_SID', 'HX_LANCIO_WELCOME');
    vi.stubEnv('NEW_OPENING_ENABLED', '1'); // anche col flag A/B acceso il lancio non passa dalle aperture C/T/J
    vi.mocked(getLancioSettings).mockResolvedValue({ attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null, offertaDelMeseLink: null, eventoAt: null, blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0 });
  });

  it("manda il template di benvenuto del lancio, non un'apertura di Mario/Marta", async () => {
    const { supabase, calls } = makeSupabase();
    const res = await enrollLeadIntoMario(supabase, ARGS);
    expect(res).toMatchObject({ ok: true, conversationId: 42, sid: 'SM_TEST' });
    const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
    expect(call.slice(1, 6)).toEqual([42, '+393331234567', 'HX_LANCIO_WELCOME', 'Lancio benvenuto', 'whatsapp:+390000000000']);
    expect(call[6]).toEqual({ '1': 'Anna' });
    expect(call[7]).toBe(lancioBenvenutoText('ANNA BIANCHI'));
    expect(calls.events.some((e) => e.type === 'opening_config_error')).toBe(false);
  });

  it("scrive lancio_slug, lancio_fase=attesa, lancio_ingresso e l'evento lancio_intake", async () => {
    const { supabase, calls } = makeSupabase();
    await enrollLeadIntoMario(supabase, ARGS);
    expect(calls.updates[0]).toMatchObject({
      ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'crm-L1', crm_funnel: 'Lancio Web Dev AI',
      lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_ingresso: 'lista',
    });
    const evt = calls.events.find((e) => e.type === 'lancio_intake');
    expect(evt).toBeTruthy();
    expect(evt.payload).toMatchObject({ crmLeadId: 'crm-L1', conversationId: 42, slug: 'webdev-2026-10', ingresso: 'lista', ok: true });
  });

  // Una chat gia' adottata dal webhook porta il suo `crm_funnel` (il TELEGRAM dedotto
  // dal primo messaggio del lead). L'intake del lancio che non manda il funnel non deve
  // cancellarlo: stessa regola del ramo normale di `enrollLeadIntoMario`.
  it('un intake del lancio senza funnel non cancella il TELEGRAM dedotto dal webhook', async () => {
    const { supabase, calls } = makeSupabase();
    const { crmFunnel: _ignorato, ...senzaFunnel } = ARGS;

    await enrollLeadIntoMario(supabase, senzaFunnel);

    // `crm_funnel` non compare in NESSUNA delle patch: il valore sulla riga resta quello.
    expect(calls.updates.length).toBeGreaterThan(0);
    for (const u of calls.updates) expect('crm_funnel' in u).toBe(false);
    expect(calls.updates[0]).toMatchObject({ lancio_slug: 'webdev-2026-10' });
  });

  it('benvenuto partito: timbra lancio_benvenuto_at, il lucchetto letto dal cron', async () => {
    const { supabase, calls } = makeSupabase();
    await enrollLeadIntoMario(supabase, ARGS);
    expect(calls.updates[0].lancio_benvenuto_at).toEqual(expect.any(String));
  });

  it('benvenuto NON partito: nessun timbro, o il cron non ci riproverebbe mai', async () => {
    vi.mocked(sendTemplateAndLog).mockResolvedValueOnce({ ok: false, error: 'twilio boom' });
    const { supabase, calls } = makeSupabase();
    await enrollLeadIntoMario(supabase, ARGS);
    expect(calls.updates[0].lancio_benvenuto_at).toBeNull(); // null, non assente: all'ingresso il timbro del giro precedente si azzera
  });

  it('differito (lancio spento): nessun timbro, il cron lo prende in carico', async () => {
    vi.mocked(getLancioSettings).mockResolvedValueOnce({ attivo: false } as never);
    const { supabase, calls } = makeSupabase();
    await enrollLeadIntoMario(supabase, ARGS);
    expect(calls.updates[0].lancio_benvenuto_at).toBeNull(); // null, non assente: all'ingresso il timbro del giro precedente si azzera
  });

  it('con lancio_attivo spento prende in carico ma NON manda: differita, la riprende il cron lancio', async () => {
    vi.mocked(getLancioSettings).mockResolvedValueOnce({ attivo: false, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null, offertaDelMeseLink: null, eventoAt: null, blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0 });
    const { supabase, calls } = makeSupabase();
    const res = await enrollLeadIntoMario(supabase, ARGS);
    expect(res).toMatchObject({ ok: true, conversationId: 42, deferred: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.updates[0]).toMatchObject({ lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa' });
    expect(calls.events.find((e) => e.type === 'lancio_intake').payload.differita).toBe('lancio_spento');
    expect(calls.events.some((e) => e.type === 'fenice_enroll_deferred')).toBe(false);
  });

  it("nel cuore della notte e' differita per fascia, come le aperture", async () => {
    vi.setSystemTime(NOTTE_FONDA);
    const { supabase, calls } = makeSupabase();
    const res = await enrollLeadIntoMario(supabase, ARGS);
    expect(res.deferred).toBe(true);
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.events.find((e) => e.type === 'lancio_intake').payload.differita).toBe('fuori_fascia');
  });

  it('conversazione viva (ha scritto 3 giorni fa): niente secondo benvenuto, ma lancio_* valorizzati e duplicato:true', async () => {
    const treGiorniFa = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const { supabase, calls } = makeSupabaseLeggibile({ crmLeadId: 'crm-VECCHIO', outboundRecenti: 0, lastInboundAt: treGiorniFa });
    const res = await enrollLeadIntoMario(supabase, ARGS);
    expect(res).toMatchObject({ ok: true, conversationId: 42, duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.updates[0]).toMatchObject({
      lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_ingresso: 'lista', crm_lead_id: 'crm-L1', ai_owner: 'mario',
    });
    expect('ai_started_at' in calls.updates[0]).toBe(false); // la cronologia della chat viva non si azzera
    expect(calls.events.find((e) => e.type === 'lancio_intake').payload).toMatchObject({ duplicato: true, motivo: 'conversazione_viva' });
  });

  // Ruling del controller (ritrovamento B5 #2): su una chat riusata l'esito del giro
  // precedente resta scritto sulla riga. Senza azzerarlo, la restituzione di fine lancio
  // (NON_RISPOSTO) verrebbe declassata a NOTA sul lead sbagliato da resolveOutcomeAction.
  it("azzera l'esito del giro precedente sulla chat riusata (ramo normale e ramo duplicato)", async () => {
    const { supabase, calls } = makeSupabase();
    await enrollLeadIntoMario(supabase, ARGS);
    expect(calls.updates[0]).toMatchObject({ bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null });

    const treGiorniFa = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const viva = makeSupabaseLeggibile({ crmLeadId: 'crm-VECCHIO', outboundRecenti: 0, lastInboundAt: treGiorniFa });
    await enrollLeadIntoMario(viva.supabase, ARGS);
    expect(viva.calls.updates[0]).toMatchObject({ bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null });
  });

  // Bug visto dal vivo il 19/09/2026. `lancioFields` portava `lancio_fase: 'attesa'` e
  // `bot_outcome: null` e veniva scritto anche su una chat che nel lancio c'era gia': la
  // conv 3292 era in `link_inviato` (link Zoom della prova generale del 17/09) e un
  // intake delle 12:49 l'ha riportata ad 'attesa', senza lasciare un evento. Lo stesso
  // colpo su un `posto_bloccato` la sera della live la farebbe restituire al pool il 7
  // ottobre come "non ha mai risposto", su uno che aveva gia' detto di si'.
  describe("ri-arruolamento di una chat gia' nel lancio", () => {
    const GIA_DENTRO = {
      lancio_slug: 'webdev-2026-10',
      lancio_fase: 'posto_bloccato',
      lancio_benvenuto_at: '2026-09-17T14:52:45.356Z',
    };

    it("chat mai entrata in un lancio: si inizializza come sempre (fase attesa, esito azzerato)", async () => {
      const { supabase, calls } = makeSupabase();
      await enrollLeadIntoMario(supabase, ARGS);
      expect(calls.updates[0]).toMatchObject({
        lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_ingresso: 'lista',
        bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null,
      });
      expect(calls.events.some((e) => e.type === 'lancio_riarruolamento_ignorato')).toBe(false);
    });

    it("gia' in questo lancio: nessuna update tocca fase, ingresso o esito", async () => {
      const { supabase, calls } = makeSupabase(0, false, { lancioRow: GIA_DENTRO });
      await enrollLeadIntoMario(supabase, ARGS);
      expect(calls.updates.length).toBeGreaterThan(0);
      // Il campo non deve comparire affatto: scriverci sopra il valore di partenza
      // sarebbe comunque una riscrittura alla cieca di quello che la chat ha gia' fatto.
      const scritti = calls.updates.flatMap((u) => Object.keys(u));
      expect(scritti.filter((k) => ['lancio_fase', 'lancio_ingresso', 'bot_outcome', 'bot_outcome_at', 'bot_scheduled_at'].includes(k))).toEqual([]);
    });

    it("gia' in questo lancio: resta l'evento lancio_riarruolamento_ignorato con la fase preservata", async () => {
      const { supabase, calls } = makeSupabase(0, false, { lancioRow: GIA_DENTRO });
      await enrollLeadIntoMario(supabase, ARGS);
      const evt = calls.events.find((e) => e.type === 'lancio_riarruolamento_ignorato');
      expect(evt).toBeTruthy();
      expect(evt.level).toBe('info');
      expect(evt.payload).toMatchObject({
        conversationId: 42, crmLeadId: 'crm-L1', slug: 'webdev-2026-10', ingresso: 'lista',
        fasePreservata: 'posto_bloccato',
      });
    });

    // Cautela: la condizione e' sull'UGUAGLIANZA dello slug. Una chat del lancio vecchio
    // che entra in un lancio nuovo deve ripartire da capo, o si porterebbe dietro la
    // fase e l'esito di un lancio che non c'entra piu' niente.
    it('chat di un lancio DIVERSO: si reinizializza da capo', async () => {
      const { supabase, calls } = makeSupabase(0, false, {
        lancioRow: { lancio_slug: 'webdev-2026-04', lancio_fase: 'scelta_fatta', lancio_benvenuto_at: '2026-04-02T09:00:00.000Z' },
      });
      await enrollLeadIntoMario(supabase, ARGS);
      expect(calls.updates[0]).toMatchObject({
        lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_ingresso: 'lista', bot_outcome: null,
      });
      expect(calls.events.some((e) => e.type === 'lancio_riarruolamento_ignorato')).toBe(false);
    });

    it("gia' in questo lancio: l'anagrafica e il lead del CRM si aggiornano comunque", async () => {
      const { supabase, calls } = makeSupabase(0, false, { lancioRow: GIA_DENTRO });
      await enrollLeadIntoMario(supabase, ARGS);
      expect(calls.updates[0]).toMatchObject({
        ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'crm-L1', crm_funnel: 'Lancio Web Dev AI',
        lancio_slug: 'webdev-2026-10',
      });
      expect(vi.mocked(findOrCreateLeadConversation).mock.calls[0][1]).toMatchObject({ phone: '+393331234567', firstName: 'ANNA BIANCHI' });
    });

    it("gia' in questo lancio e gia' timbrata: il benvenuto del 17/09 resta l'ancora", async () => {
      const { supabase, calls } = makeSupabase(0, false, { lancioRow: GIA_DENTRO });
      await enrollLeadIntoMario(supabase, ARGS);
      for (const u of calls.updates) expect('lancio_benvenuto_at' in u).toBe(false);
    });

    it("gia' in questo lancio ma senza timbro: il benvenuto partito si timbra", async () => {
      const { supabase, calls } = makeSupabase(0, false, {
        lancioRow: { lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_benvenuto_at: null },
      });
      await enrollLeadIntoMario(supabase, ARGS);
      expect(calls.updates[0].lancio_benvenuto_at).toEqual(expect.any(String));
    });

    // Il caso della conv 3292: chat viva, quindi ramo duplicato. Prima di questa
    // correzione era proprio qui che la fase tornava ad 'attesa'.
    it('chat viva e gia nel lancio: duplicato, nessun benvenuto e fase intatta', async () => {
      const treGiorniFa = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      const { supabase, calls } = makeSupabaseLeggibile({
        crmLeadId: 'crm-VECCHIO', outboundRecenti: 0, lastInboundAt: treGiorniFa,
        lancioRow: { lancio_slug: 'webdev-2026-10', lancio_fase: 'link_inviato', lancio_benvenuto_at: '2026-09-17T14:52:45.356Z' },
      });
      const res = await enrollLeadIntoMario(supabase, ARGS);
      expect(res).toMatchObject({ ok: true, duplicato: true });
      expect(sendTemplateAndLog).not.toHaveBeenCalled();
      expect(calls.updates[0]).toMatchObject({ lancio_slug: 'webdev-2026-10', crm_lead_id: 'crm-L1' });
      expect('lancio_fase' in calls.updates[0]).toBe(false);
      expect('bot_outcome' in calls.updates[0]).toBe(false);
      expect(calls.events.find((e) => e.type === 'lancio_riarruolamento_ignorato').payload.fasePreservata).toBe('link_inviato');
    });

    // Decisione del PO (19/09): "se uno dice no e poi si registra per il lancio deve
    // ripartire". Iscriversi di nuovo e' un atto nuovo di interesse — e' tornato sulla
    // pagina e ha rilasciato il numero — e vale piu' del no di prima.
    describe('fase terminale: riparte da capo', () => {
      const CHIUSO = { lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso', lancio_benvenuto_at: '2026-09-15T08:00:00.000Z' };
      const RESTITUITO = { lancio_slug: 'webdev-2026-10', lancio_fase: 'restituito', lancio_benvenuto_at: '2026-09-15T08:00:00.000Z' };

      it("chat 'chiuso': torna ad attesa, con ingresso ed esito riscritti", async () => {
        const { supabase, calls } = makeSupabase(0, false, { lancioRow: CHIUSO });
        await enrollLeadIntoMario(supabase, ARGS);
        expect(calls.updates[0]).toMatchObject({
          lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_ingresso: 'lista',
          bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null,
        });
        expect(calls.events.some((e) => e.type === 'lancio_riarruolamento_ignorato')).toBe(false);
      });

      it("chat 'restituito': riparte anche lei, il lead e' tornato da noi", async () => {
        const { supabase, calls } = makeSupabase(0, false, { lancioRow: RESTITUITO });
        await enrollLeadIntoMario(supabase, ARGS);
        expect(calls.updates[0]).toMatchObject({ lancio_fase: 'attesa', lancio_ingresso: 'lista' });
      });

      it("evento lancio_riarruolamento_ripartito con la fase da cui e' ripartito", async () => {
        const { supabase, calls } = makeSupabase(0, false, { lancioRow: CHIUSO });
        await enrollLeadIntoMario(supabase, ARGS);
        const evt = calls.events.find((e) => e.type === 'lancio_riarruolamento_ripartito');
        expect(evt).toBeTruthy();
        expect(evt.level).toBe('info');
        expect(evt.payload).toMatchObject({
          conversationId: 42, crmLeadId: 'crm-L1', slug: 'webdev-2026-10', ingresso: 'lista',
          fasePrecedente: 'chiuso', benvenutoAtPrecedente: '2026-09-15T08:00:00.000Z',
        });
        // Le due storie restano distinte nel log: protetto a meta' strada ≠ ripartito.
        expect(calls.events.some((e) => e.type === 'lancio_riarruolamento_ignorato')).toBe(false);
      });

      // Senza questo azzeramento la ripartenza e' finta: `lancio-aperture` pesca
      // `lancio_fase='attesa' AND lancio_benvenuto_at IS NULL`, e col timbro vecchio la
      // chat tornerebbe in 'attesa' ma muta.
      it('il benvenuto differito riparte: il timbro del giro precedente si azzera', async () => {
        vi.mocked(getLancioSettings).mockResolvedValueOnce({ attivo: false } as never);
        const { supabase, calls } = makeSupabase(0, false, { lancioRow: CHIUSO });
        const res = await enrollLeadIntoMario(supabase, ARGS);
        expect(res.deferred).toBe(true);
        expect(calls.updates[0]).toMatchObject({ lancio_fase: 'attesa', lancio_benvenuto_at: null });
      });

      it('se invece il benvenuto parte subito, il timbro e di adesso', async () => {
        const { supabase, calls } = makeSupabase(0, false, { lancioRow: CHIUSO });
        await enrollLeadIntoMario(supabase, ARGS);
        expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
        expect(calls.updates[0].lancio_benvenuto_at).toEqual(expect.any(String));
      });

      // Il giro completo, con la decisione VERA del cron: chat chiusa → ri-arruolata e
      // differita → la riga che ne esce e' candidata per `lancio-aperture` (fase attesa,
      // timbro nullo, ai_status active) e il cron la manda.
      it("giro completo: dopo la ripartenza il cron delle aperture la manda", async () => {
        vi.mocked(getLancioSettings).mockResolvedValueOnce({ attivo: false } as never);
        const { supabase, calls } = makeSupabase(0, false, { lancioRow: CHIUSO });
        await enrollLeadIntoMario(supabase, ARGS);
        const riga = calls.updates[0];
        // I filtri della query dei candidati, uno per uno.
        expect(riga.lancio_slug).toBe('webdev-2026-10');
        expect(riga.lancio_fase).toBe('attesa');
        expect(riga.lancio_benvenuto_at).toBeNull();
        expect(riga.ai_status).toBe('active');
        // E la decisione del cron sulla riga cosi' com'e'.
        expect(decideAperturaLancio({
          nowMs: Date.now(),
          attivo: true,
          fase: riga.lancio_fase,
          benvenutoAt: riga.lancio_benvenuto_at,
          benvenutiRiusciti: 0, benvenutiFalliti: 0,
          ultimoOutboundMs: null, ultimoInboundMs: null,
        })).toBe('invia');
      });

      // Il pezzo che rendeva finta la ripartenza differita: `decideAperturaLancio` conta
      // i benvenuti riusciti, e chi riparte da `chiuso` quel benvenuto l'aveva avuto.
      // Adesso il conteggio parte dall'ingresso nel giro corrente (`lancio_intake` piu'
      // recente, che questo stesso arruolamento ha appena riscritto), quindi il benvenuto
      // della vita precedente non blocca piu' niente. Qui si monta il giro vero: le
      // righe in uscita della chat + l'ancora, e la decisione del cron.
      it('il benvenuto della vita precedente non blocca la ripartenza differita', async () => {
        vi.mocked(getLancioSettings).mockResolvedValueOnce({ attivo: false } as never);
        const { supabase, calls } = makeSupabase(0, false, { lancioRow: CHIUSO });
        await enrollLeadIntoMario(supabase, ARGS);
        const riga = calls.updates[0];
        const ingressoMs = Date.now(); // l'evento lancio_intake di questo arruolamento
        const riassunto = riassumiOutboundLancio(
          // Il benvenuto della vita precedente, due settimane prima di questo intake.
          [{ template_sid: 'HX_LANCIO_WELCOME', twilio_status: 'delivered', twilio_error_code: null, created_at: new Date(ingressoMs - 14 * 24 * 3600_000).toISOString() }],
          'HX_LANCIO_WELCOME',
          ingressoMs,
        );
        expect(riassunto.benvenutiRiusciti).toBe(0);
        expect(decideAperturaLancio({
          nowMs: ingressoMs + 24 * 3600_000, // il giorno dopo, stessa ora: in fascia e fuori dalle 12h
          attivo: true,
          fase: riga.lancio_fase,
          benvenutoAt: riga.lancio_benvenuto_at,
          ...riassunto,
          ultimoInboundMs: null,
        })).toBe('invia');
      });

      // E la rete non si e' allentata: su una chat normale il benvenuto viene DOPO
      // l'ingresso, quindi conta e il cron continua a saltarla.
      it('su una chat normale il benvenuto gia\\u2019 partito continua a fermare il cron', () => {
        const ingressoMs = Date.parse('2026-09-19T12:00:00Z');
        const riassunto = riassumiOutboundLancio(
          [{ template_sid: 'HX_LANCIO_WELCOME', twilio_status: 'delivered', twilio_error_code: null, created_at: '2026-09-19T12:01:00Z' }],
          'HX_LANCIO_WELCOME',
          ingressoMs,
        );
        expect(riassunto.benvenutiRiusciti).toBe(1);
        expect(decideAperturaLancio({
          nowMs: ingressoMs + 13 * 3600_000,
          attivo: true, fase: 'attesa', benvenutoAt: null,
          ...riassunto, ultimoInboundMs: null,
        })).toBe('salta');
      });
    });

    // "Non lo so" non e' "non c'e'": con la rilettura fallita si ricade sul
    // comportamento di sempre, ma la riga warn dice che il reset e' ancora possibile.
    it('stato del lancio illeggibile: si inizializza come sempre, con un warn', async () => {
      const { supabase, calls } = makeSupabase(0, false, { lancioErrore: true });
      await enrollLeadIntoMario(supabase, ARGS);
      expect(calls.updates[0]).toMatchObject({ lancio_fase: 'attesa' });
      const evt = calls.events.find((e) => e.type === 'lancio_stato_non_letto');
      expect(evt).toBeTruthy();
      expect(evt.level).toBe('warn');
    });
  });

  it('template non configurato → errore esplicito, nessun invio', async () => {
    vi.stubEnv('LANCIO_WELCOME_TEMPLATE_SID', '');
    const { supabase } = makeSupabase();
    await expect(enrollLeadIntoMario(supabase, ARGS)).rejects.toThrow(/LANCIO_WELCOME_TEMPLATE_SID/);
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });

  it("invio fallito → ok:false, event send_error e lancio_intake con l'errore", async () => {
    vi.mocked(sendTemplateAndLog).mockResolvedValueOnce({ ok: false, error: 'template bloccato: categoria MARKETING con UTILITY_ONLY attivo' });
    const { supabase, calls } = makeSupabase();
    const res = await enrollLeadIntoMario(supabase, ARGS);
    expect(res.ok).toBe(false);
    expect(calls.events.some((e) => e.type === 'send_error' && e.level === 'error')).toBe(true);
    expect(calls.events.find((e) => e.type === 'lancio_intake').payload.ok).toBe(false);
  });

  // Il benvenuto approvato UTILITY il 20/09 (`fenice_lancio_benvenuto_v2`) ha DUE
  // variabili: nome e link della live. Quante ne vuole lo dice il template, non questo
  // codice — così la env si scambia (e si torna indietro) senza toccare niente.
  describe('benvenuto a due variabili (il link della live)', () => {
    /** Il SID vero del v2: senza credenziali Twilio il conteggio arriva dalla rete di
     *  sicurezza di `lancio-benvenuto.ts`, che è esattamente il caso da coprire. */
    const V2 = 'HXcf2f16a2afbdafda977f188507599566';
    const ZOOM = 'https://us06web.zoom.us/j/89845223337';
    const impostazioni = (zoomLink: string | null) => {
      vi.mocked(getLancioSettings).mockResolvedValue({
        attivo: true, pulsanteAttivo: false, zoomLink, videoLiveLink: null, offertaDelMeseLink: null,
        eventoAt: null, blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0,
      });
    };

    it('col link configurato manda nome E link, e la riga messages porta il testo del v2', async () => {
      vi.stubEnv('LANCIO_WELCOME_TEMPLATE_SID', V2);
      impostazioni(ZOOM);
      const { supabase } = makeSupabase();
      const res = await enrollLeadIntoMario(supabase, ARGS);

      expect(res).toMatchObject({ ok: true, sid: 'SM_TEST' });
      const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
      expect(call[3]).toBe(V2);
      expect(call[6]).toEqual({ '1': 'Anna', '2': ZOOM });
      // Il corpo è quello del template approvato, coi segnaposto risolti: i pannelli
      // devono mostrare quello che il lead ha ricevuto davvero, non il testo del v1.
      expect(call[7]).toMatch(/^Ciao Anna, confermo la tua iscrizione alla live Web Developer AI/);
      expect(call[7]).toContain(ZOOM);
      expect(call[7]).not.toContain('{{');
    });

    // Il caso che non deve succedere: 342 persone con un buco al posto del link.
    it('senza link NON manda: evento error, lead preso in carico, nessun timbro', async () => {
      vi.stubEnv('LANCIO_WELCOME_TEMPLATE_SID', V2);
      impostazioni(null);
      const { supabase, calls } = makeSupabase();
      const res = await enrollLeadIntoMario(supabase, ARGS);

      expect(res).toMatchObject({ ok: true, conversationId: 42, deferred: true });
      expect(sendTemplateAndLog).not.toHaveBeenCalled();
      const evt = calls.events.find((e) => e.type === 'lancio_benvenuto_senza_link');
      expect(evt.level).toBe('error');
      expect(evt.payload).toMatchObject({ conversationId: 42, motivo: 'link_mancante', templateSid: V2, variabili: 2 });
      // Senza timbro il cron `lancio-aperture` lo riprende appena il link c'è.
      expect(calls.updates[0].lancio_benvenuto_at).toBeNull();
      expect(calls.events.find((e) => e.type === 'lancio_intake').payload)
        .toMatchObject({ differita: 'benvenuto_non_componibile', motivo: 'link_mancante' });
    });

    // Il ritorno indietro: rimessa la env vecchia, il comportamento è quello di sempre.
    it('template a una variabile: il link non entra, nemmeno se configurato', async () => {
      impostazioni(ZOOM); // il SID resta 'HX_LANCIO_WELCOME' del beforeEach
      const { supabase } = makeSupabase();
      const res = await enrollLeadIntoMario(supabase, ARGS);

      expect(res).toMatchObject({ ok: true, sid: 'SM_TEST' });
      const call = vi.mocked(sendTemplateAndLog).mock.calls[0];
      expect(call[6]).toEqual({ '1': 'Anna' });
      expect(call[7]).toBe(lancioBenvenutoText('ANNA BIANCHI'));
    });
  });

  // Spec §11.3. Il 15/09 il numero ha incassato 7.882 intake in un giorno ed è uscito a
  // qualità LOW: il benvenuto realtime, senza tetto, rifarebbe lo stesso picco.
  describe('tetto orario dei benvenuti (LANCIO_WELCOME_MAX_PER_HOUR)', () => {
    it('sotto il tetto il benvenuto parte come sempre', async () => {
      vi.stubEnv('LANCIO_WELCOME_MAX_PER_HOUR', '200');
      const { supabase, calls } = makeSupabase(199);
      const res = await enrollLeadIntoMario(supabase, ARGS);
      expect(res).toMatchObject({ ok: true, sid: 'SM_TEST' });
      expect(res.deferred ?? false).toBe(false);
      expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
      expect(calls.conteggi).toBe(1); // una sola query di conteggio per intake
    });

    it('al tetto NON manda: presa in carico, differita tetto_orario, nessun timbro', async () => {
      vi.stubEnv('LANCIO_WELCOME_MAX_PER_HOUR', '200');
      const { supabase, calls } = makeSupabase(200);
      const res = await enrollLeadIntoMario(supabase, ARGS);

      expect(res).toMatchObject({ ok: true, conversationId: 42, deferred: true });
      expect(sendTemplateAndLog).not.toHaveBeenCalled();
      // Stessi campi del caso `lancio_attivo=0`: il lead entra nel flusso lancio e il
      // cron `lancio-aperture` lo trova come candidato.
      expect(calls.updates).toHaveLength(1);
      expect(calls.updates[0]).toMatchObject({
        ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'crm-L1',
        lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_ingresso: 'lista',
      });
      expect(calls.updates[0].lancio_benvenuto_at).toBeNull(); // null, non assente: all'ingresso il timbro del giro precedente si azzera
      const evt = calls.events.find((e) => e.type === 'lancio_intake');
      expect(evt.payload).toMatchObject({ differita: 'tetto_orario', inviatiUltimaOra: 200, cap: 200 });
      expect(calls.events.some((e) => e.type === 'send_error')).toBe(false);
    });

    it('env spazzatura → tetto di default 200: a 199 parte, a 200 si differisce', async () => {
      vi.stubEnv('LANCIO_WELCOME_MAX_PER_HOUR', 'duecento');
      const sotto = makeSupabase(199);
      await enrollLeadIntoMario(sotto.supabase, ARGS);
      expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);

      const sopra = makeSupabase(200);
      const res = await enrollLeadIntoMario(sopra.supabase, ARGS);
      expect(res.deferred).toBe(true);
      expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
      expect(sopra.calls.events.find((e) => e.type === 'lancio_intake').payload)
        .toMatchObject({ differita: 'tetto_orario', cap: 200 });
    });

    // Fail CLOSED (ruling della review T13): un conteggio che non si legge NON è una
    // licenza di mandare. Il cron ripassa ogni 15 minuti, quindi il prezzo di differire
    // è un ritardo; quello di mandare alla cieca mentre il DB è in affanno è il picco.
    it('conteggio illeggibile: si differisce lo stesso, con il motivo scritto', async () => {
      const { supabase, calls } = makeSupabase(0, true);
      const res = await enrollLeadIntoMario(supabase, ARGS);

      expect(res).toMatchObject({ ok: true, conversationId: 42, deferred: true });
      expect(sendTemplateAndLog).not.toHaveBeenCalled();
      expect(calls.updates[0].lancio_benvenuto_at).toBeNull(); // null, non assente: all'ingresso il timbro del giro precedente si azzera
      expect(calls.updates[0]).toMatchObject({ lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa' });
      expect(calls.events.find((e) => e.type === 'lancio_intake').payload)
        .toMatchObject({ differita: 'tetto_orario', motivo: 'conteggio_fallito', cap: 200 });
      expect(calls.events.some((e) => e.type === 'lancio_tetto_non_letto')).toBe(true);
    });

    it('col lancio spento il tetto non si conta nemmeno: quella query non serve', async () => {
      vi.mocked(getLancioSettings).mockResolvedValueOnce({ attivo: false } as never);
      const { supabase, calls } = makeSupabase(500);
      const res = await enrollLeadIntoMario(supabase, ARGS);
      expect(res.deferred).toBe(true);
      expect(calls.conteggi).toBe(0);
      expect(calls.events.find((e) => e.type === 'lancio_intake').payload.differita).toBe('lancio_spento');
    });

    it('il tetto non tocca le aperture di Mario: quelle non passano da qui', async () => {
      vi.stubEnv('LANCIO_WELCOME_MAX_PER_HOUR', '1');
      const { supabase, calls } = makeSupabase(999);
      await enrollLeadIntoMario(supabase, { phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE' });
      expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
      expect(calls.conteggi).toBe(0);
    });
  });

  // ── Quota di riscaldamento del numero nuovo (delibera PO 19/09) ───────────────────
  // Vale SOLO sui benvenuti del lancio, e SOLO sulla prima apertura: il numero si sceglie
  // qui e vive in `conversations.wa_number`.
  describe('mittente del benvenuto: la quota verso il numero nuovo', () => {
    const SECONDO = 'whatsapp:+393522070047';
    const impostazioni = (quotaSecondario: number, sender: 'principale' | 'secondario' = 'principale') =>
      vi.mocked(getLancioSettings).mockResolvedValue({
        attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null,
        offertaDelMeseLink: null, eventoAt: null, blastPerimetro: 'tutti', sender, quotaSecondario,
      });
    /** Il numero passato a `sendTemplateAndLog`. */
    const mittenteUsato = () => vi.mocked(sendTemplateAndLog).mock.calls[0][5];
    /** Il numero scritto in `conversations.wa_number` alla nascita della chat. */
    const mittenteAllaNascita = () =>
      (vi.mocked(findOrCreateLeadConversation).mock.calls[0][2] as { mittente?: string | null })?.mittente;

    beforeEach(() => {
      // `mittenteDiConversazione` (codice vero, non mockato) riconosce un numero come
      // "del bot" solo se e' fra quelli in env: senza questa stub SECONDO non e'
      // `eNumeroDelBot` e l'invio ricadrebbe sul primario anche a scelta fatta.
      vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE_2', SECONDO);
      // Come la funzione vera: il numero scelto alla nascita finisce in `wa_number`, ed
      // e' da li' che ogni invio successivo lo rilegge.
      vi.mocked(findOrCreateLeadConversation).mockImplementation(
        async (_s: unknown, _i: unknown, nascita?: { mittente?: string | null }) =>
          ({ leadId: 7, conversationId: 42, waNumber: nascita?.mittente ?? null }) as never,
      );
      // Chi sceglie il secondario ora e' `scegliMittenteNuovo` (Task 5): il default vince
      // quando la quota/il sender chiedono davvero un secondario, i singoli test lo
      // sovrascrivono per i casi di ripiego.
      vi.mocked(scegliMittenteNuovo).mockResolvedValue({ from: SECONDO, secondario: true, scartati: [], motivo: 'scelto' });
    });

    it('quota 0: tutti dal numero storico, come prima (scegliMittenteNuovo non si chiama nemmeno)', async () => {
      impostazioni(0);
      const { supabase } = makeSupabase();
      await enrollLeadIntoMario(supabase, ARGS);
      expect(mittenteAllaNascita()).toBe('whatsapp:+390000000000');
      expect(mittenteUsato()).toBe('whatsapp:+390000000000');
      expect(scegliMittenteNuovo).not.toHaveBeenCalled();
    });

    it('quota 100: la chat nasce sul numero che sceglie scegliMittenteNuovo', async () => {
      impostazioni(100);
      const { supabase } = makeSupabase();
      await enrollLeadIntoMario(supabase, ARGS);
      expect(mittenteAllaNascita()).toBe(SECONDO);
      expect(mittenteUsato()).toBe(SECONDO);
      expect(vi.mocked(scegliMittenteNuovo).mock.calls[0][1]).toMatchObject({ ignoraTetti: false });
    });

    it('quota 100 ma scegliMittenteNuovo non trova candidati: numero storico', async () => {
      impostazioni(100);
      vi.mocked(scegliMittenteNuovo).mockResolvedValueOnce(
        { from: 'whatsapp:+390000000000', secondario: false, scartati: [], motivo: 'nessun_candidato' },
      );
      const { supabase } = makeSupabase();
      await enrollLeadIntoMario(supabase, ARGS);
      expect(mittenteUsato()).toBe('whatsapp:+390000000000');
    });

    it('lancio_sender=secondario manda tutto dal numero nuovo, e ignora i tetti', async () => {
      impostazioni(0, 'secondario');
      const { supabase } = makeSupabase();
      await enrollLeadIntoMario(supabase, ARGS);
      expect(mittenteUsato()).toBe(SECONDO);
      expect(vi.mocked(scegliMittenteNuovo).mock.calls[0][1]).toMatchObject({ ignoraTetti: true });
    });

    // La regola che non si tocca: il numero di una chat si sceglie alla nascita e non
    // cambia piu'. Qui la conversazione esiste gia' ed e' nata sul numero storico.
    it('chat che esiste gia: resta sul suo numero anche con la quota al 100%', async () => {
      impostazioni(100);
      vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce(
        { leadId: 7, conversationId: 42, waNumber: 'whatsapp:+390000000000' } as never,
      );
      const { supabase } = makeSupabase();
      await enrollLeadIntoMario(supabase, ARGS);
      expect(mittenteUsato()).toBe('whatsapp:+390000000000');
    });

    it('chat nata sul numero nuovo: ci resta anche con la quota a zero', async () => {
      impostazioni(0);
      vi.mocked(findOrCreateLeadConversation).mockResolvedValueOnce(
        { leadId: 7, conversationId: 42, waNumber: SECONDO } as never,
      );
      const { supabase } = makeSupabase();
      await enrollLeadIntoMario(supabase, ARGS);
      expect(mittenteUsato()).toBe(SECONDO);
    });
  });

  it('senza campo lancio il flusso di sempre non cambia (nessuna lettura delle impostazioni)', async () => {
    const { supabase } = makeSupabase();
    await enrollLeadIntoMario(supabase, { phone: '+393331234567', firstName: 'Anna', crmFunnel: 'CORSO 10 ORE' });
    expect(getLancioSettings).not.toHaveBeenCalled();
    expect(vi.mocked(sendTemplateAndLog).mock.calls[0][3]).not.toBe('HX_LANCIO_WELCOME');
  });
});


// --- B2 "lead che scrivono per primi": la guardia che non ricopre una chat gia' avviata.
// I test del branch usavano un mock su `./sequence`; qui si muove l'orologio come fa
// tutto il resto del file (`inOpeningWindow` vero, scelta di main).
describe("enrollLeadIntoMario — guardia chat gia' avviata (apreSopraChatViva)", () => {
  it('chat viva (mario/active, outbound partito) → nessun invio, aperturaSaltata:true, patch solo campi valorizzati', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, {
      convRow: { ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'crm-1' }, outboundCount: 1,
    });

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmLeadId: 'crm-1', crmFunnel: 'H',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42, aperturaSaltata: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.updates).toHaveLength(1);
    // Solo i campi valorizzati: niente crm_lead_id/crm_funnel a null, niente ai_owner/ai_status/ai_started_at.
    expect(calls.updates[0]).toEqual({ crm_lead_id: 'crm-1', crm_funnel: 'H' });
    expect(calls.events.some((e) => e.type === 'apertura_saltata_chat_in_corso')).toBe(true);
  });

  it('chat viva fuori fascia → vince la guardia, non il ramo differito: aperturaSaltata:true, niente deferred', async () => {
    vi.setSystemTime(NOTTE_FONDA);
    const { supabase, calls } = makeSupabase(0, false, {
      convRow: { ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'crm-1' }, outboundCount: 1,
    });

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmLeadId: 'crm-1', crmFunnel: 'H',
    });

    expect(res).toMatchObject({ ok: true, conversationId: 42, aperturaSaltata: true });
    expect(res.deferred).toBeUndefined();
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.events.some((e) => e.type === 'fenice_enroll_deferred')).toBe(false);
  });

  // Il caso vero: il bot adotta e fissa la call, il CRM legge la lista giorni dopo,
  // crea il lead e manda l'intake. Senza la guardia l'apertura "le tue 10 ore
  // gratuite" arrivava a chi ha gia' la call in agenda, e l'update la riportava ad
  // 'active' facendole perdere il lucchetto sull'appuntamento.
  it("adottato con l'appuntamento gia' preso (booked) → l'apertura non parte", async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, {
      convRow: { ai_owner: 'mario', ai_status: 'booked', crm_lead_id: null }, outboundCount: 1,
    });

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', crmLeadId: 'crm-9', crmFunnel: 'TELEGRAM',
    });

    expect(res).toMatchObject({ ok: true, aperturaSaltata: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    // Nessun ai_status/ai_started_at riscritto: l'appuntamento tiene il suo lucchetto.
    expect(calls.updates[0]).toEqual({ crm_lead_id: 'crm-9', crm_funnel: 'TELEGRAM' });
  });

  // Se la riga della conversazione non si riesce a leggere, `crm_lead_id` arriverebbe
  // come nullo e la guardia scatterebbe su un lead del CRM che col bot non ha mai
  // parlato: preso in carico sulla carta e muto nei fatti. Nel dubbio si apre.
  it("select su conversations fallita: l'apertura parte lo stesso", async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, { convErrore: true, outboundCount: 3 });

    const res = await enrollLeadIntoMario(supabase, {
      phone: '+393331234567', firstName: 'Anna', crmLeadId: 'crm-1', crmFunnel: 'H',
    });

    expect(res.aperturaSaltata).toBeUndefined();
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(calls.updates[0]).toMatchObject({ ai_owner: 'mario', ai_status: 'active' });
    expect(calls.events.some((e) => e.type === 'apertura_saltata_chat_in_corso')).toBe(false);
  });

  it('un intake senza funnel non cancella il TELEGRAM dedotto dal webhook', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase();

    await enrollLeadIntoMario(supabase, { phone: '+393331234567', crmLeadId: 'crm-9' });

    // Ramo normale, non guardia: `crm_funnel` non compare affatto nella patch.
    expect('crm_funnel' in calls.updates[0]).toBe(false);
    expect(calls.updates[0]).toMatchObject({ crm_lead_id: 'crm-9' });
  });
});

describe('apreSopraChatViva', () => {
  const viva = { aiOwner: 'mario', aiStatus: 'active', crmLeadId: 'crm-1', haOutboundPartito: true };
  it('vero: Mario sta già parlando con questa persona', () => {
    expect(apreSopraChatViva(viva)).toBe(true);
  });
  // 'replying' è il lock del drain, non uno stato a parte: una chat che sta
  // rispondendo è viva quanto una 'active' (vedi shouldAutoReply).
  it("vero anche su 'replying': il drain sta rispondendo in questo momento", () => {
    expect(apreSopraChatViva({ ...viva, aiStatus: 'replying' })).toBe(true);
  });
  it('falso su una chat nuova', () => {
    expect(apreSopraChatViva({ aiOwner: null, aiStatus: null, crmLeadId: null, haOutboundPartito: false })).toBe(false);
  });
  // Il caso di riapri-mute: abbiamo PROVATO a mandare l'apertura e non è mai partita.
  // Se la guardia scattasse qui, quelle conversazioni resterebbero mute per sempre.
  it('falso se un invio è stato tentato ma non è mai partito', () => {
    expect(apreSopraChatViva({ ...viva, haOutboundPartito: false })).toBe(false);
  });
  // Un lead del CRM chiuso e ri-arruolato: e' il caso legittimo, l'apertura parte.
  it('falso su una chat del CRM chiusa o passata a una persona', () => {
    expect(apreSopraChatViva({ ...viva, aiStatus: 'closed' })).toBe(false);
    expect(apreSopraChatViva({ ...viva, aiStatus: 'handed_off' })).toBe(false);
  });
  it('falso se la chat non è di Mario', () => {
    expect(apreSopraChatViva({ ...viva, aiOwner: null })).toBe(false);
  });

  // Adottato = nessun leadId del CRM e un nostro messaggio gia' partito. La lista di
  // /api/bot/lead-entranti li manda al CRM anche da booked/closed/handed_off, e
  // l'intake arriva giorni dopo: l'apertura non deve partire in nessuno di quegli stati.
  const adottato = { aiOwner: 'mario', aiStatus: 'active', crmLeadId: null, haOutboundPartito: true };
  it("vero su un adottato che ha gia' l'appuntamento in agenda (booked)", () => {
    expect(apreSopraChatViva({ ...adottato, aiStatus: 'booked' })).toBe(true);
  });
  it('vero su un adottato passato a una persona (handed_off)', () => {
    expect(apreSopraChatViva({ ...adottato, aiStatus: 'handed_off' })).toBe(true);
  });
  it('vero su un adottato chiuso con un esito (closed)', () => {
    expect(apreSopraChatViva({ ...adottato, aiStatus: 'closed' })).toBe(true);
  });
  // La regola vale solo per chi ha gia' visto un nostro messaggio: senza outbound
  // partito resta il caso di riapri-mute, dove l'apertura non e' mai uscita.
  it("falso su un adottato a cui non e' mai partito niente", () => {
    expect(apreSopraChatViva({ ...adottato, haOutboundPartito: false })).toBe(false);
  });
});

// Decisione PO del 25/09: dopo la live (evento + 100') nessun benvenuto del lancio. Chi
// si iscrive dopo lo prende Mario standard: apertura di Mario, chat nel lancio in fase
// `chiuso` col marcatore che fa usare al drain la nota della registrazione.
describe('enrollLeadIntoMario — ramo lancio dopo la live (PO 25/09)', () => {
  const LANCIO = { slug: 'webdev-2026-10', ingresso: 'lista' as const };
  const ARGS = { phone: '+393331234567', firstName: 'ANNA', crmLeadId: 'crm-L1', crmFunnel: 'Lancio Web Dev AI', lancio: LANCIO };
  const EVENTO = '2026-10-05T21:00:00+02:00';

  beforeEach(() => {
    vi.stubEnv('LANCIO_WELCOME_TEMPLATE_SID', 'HX_LANCIO_WELCOME');
    vi.stubEnv('NEW_OPENING_ENABLED', '');
    vi.mocked(getLancioSettings).mockResolvedValue({ attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null, offertaDelMeseLink: null, eventoAt: EVENTO, blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0 });
  });

  it('durante la live (21:30 del 5) il benvenuto parte come sempre', async () => {
    vi.setSystemTime(Date.parse('2026-10-05T21:30:00+02:00'));
    const { supabase } = makeSupabase();
    await enrollLeadIntoMario(supabase, ARGS);
    expect(vi.mocked(sendTemplateAndLog).mock.calls[0][3]).toBe('HX_LANCIO_WELCOME');
  });

  it('il 6 mattina: niente benvenuto, apertura di Mario, chat del lancio in fase chiuso col marcatore', async () => {
    vi.setSystemTime(Date.parse('2026-10-06T10:00:00+02:00'));
    const { supabase, calls } = makeSupabase();
    const res = await enrollLeadIntoMario(supabase, ARGS);
    expect(res.ok).toBe(true);
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendTemplateAndLog).mock.calls[0][3]).toBe('HX_OPENING');
    const lancio = calls.updates.find((u) => u.lancio_fase === 'chiuso');
    expect(lancio).toMatchObject({ lancio_slug: 'webdev-2026-10', lancio_ingresso: 'lista', lancio_benvenuto_at: null, bot_outcome: null });
    expect(lancio.lancio_info).toMatchObject({ mario_dopo_notte: { da: 'iscritto_dopo_live' } });
    expect(calls.updates.some((u) => u.lancio_fase === 'attesa')).toBe(false);
    expect(calls.events.find((e) => e.type === 'lancio_intake').payload).toMatchObject({ dopoLive: true, aMario: true });
  });

  it('vale anche a lancio spento: da qui non parte nessun messaggio del lancio', async () => {
    vi.setSystemTime(Date.parse('2026-10-06T10:00:00+02:00'));
    vi.mocked(getLancioSettings).mockResolvedValue({ attivo: false, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null, offertaDelMeseLink: null, eventoAt: EVENTO, blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0 });
    const { supabase } = makeSupabase();
    await enrollLeadIntoMario(supabase, ARGS);
    expect(vi.mocked(sendTemplateAndLog).mock.calls[0][3]).toBe('HX_OPENING');
  });

  it('gia nel lancio a meta strada (posto bloccato): nessun messaggio, fase intatta', async () => {
    vi.setSystemTime(Date.parse('2026-10-06T10:00:00+02:00'));
    const { supabase, calls } = makeSupabase(0, false, {
      lancioRow: { lancio_slug: 'webdev-2026-10', lancio_fase: 'posto_bloccato', lancio_benvenuto_at: '2026-09-30T10:00:00Z' },
    });
    const res = await enrollLeadIntoMario(supabase, ARGS);
    expect(res).toMatchObject({ ok: true, duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.updates.some((u) => 'lancio_fase' in u)).toBe(false);
  });

  it('gia nel lancio ma ancora in coda senza benvenuto: passa a Mario anche lui', async () => {
    vi.setSystemTime(Date.parse('2026-10-06T10:00:00+02:00'));
    const { supabase, calls } = makeSupabase(0, false, {
      lancioRow: { lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', lancio_benvenuto_at: null },
    });
    await enrollLeadIntoMario(supabase, ARGS);
    expect(vi.mocked(sendTemplateAndLog).mock.calls[0][3]).toBe('HX_OPENING');
    const lancio = calls.updates.find((u) => u.lancio_fase === 'chiuso');
    // L'ingresso di allora resta: non si riscrive.
    expect('lancio_ingresso' in lancio).toBe(false);
  });
});

describe('azzeraEsitoPerLeadNuovo — lead reimportato su una chat vecchia', () => {
  it('leadId nuovo su chat con esito di un altro lead → si azzera', () => {
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'OLD', crmLeadIdNuovo: 'NEW', botOutcome: 'NON_RISPOSTO' })).toBe(true);
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'OLD', crmLeadIdNuovo: 'NEW', botOutcome: 'INTERROTTO' })).toBe(true);
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'OLD', crmLeadIdNuovo: 'NEW', botOutcome: 'DA_SCARTARE' })).toBe(true);
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'OLD', crmLeadIdNuovo: 'NEW', botOutcome: 'RICHIAMO' })).toBe(true);
  });
  it('APPUNTAMENTO e\' terminale: mai azzerato', () => {
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'OLD', crmLeadIdNuovo: 'NEW', botOutcome: 'APPUNTAMENTO' })).toBe(false);
  });
  it('stesso leadId (ritento del CRM) → l\'esito resta', () => {
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'L1', crmLeadIdNuovo: 'L1', botOutcome: 'NON_RISPOSTO' })).toBe(false);
  });
  it('senza esito, senza leadId nuovo o su chat mai legata al CRM → niente', () => {
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'OLD', crmLeadIdNuovo: 'NEW', botOutcome: null })).toBe(false);
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: 'OLD', crmLeadIdNuovo: null, botOutcome: 'NON_RISPOSTO' })).toBe(false);
    expect(azzeraEsitoPerLeadNuovo({ crmLeadIdPrima: null, crmLeadIdNuovo: 'NEW', botOutcome: 'NON_RISPOSTO' })).toBe(false);
  });
});

describe('enrollLeadIntoMario — reimport con leadId nuovo sulla stessa chat', () => {
  const chatVecchia = (bot_outcome: string | null, ai_status: string | null = 'closed') =>
    ({ convRow: { ai_owner: 'mario', ai_status, crm_lead_id: 'LEAD-VECCHIO', bot_outcome } as never, outboundCount: 1 });

  it('in fascia: l\'update porta il leadId nuovo e azzera esito, data e appuntamento', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, chatVecchia('NON_RISPOSTO'));
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000101', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ ok: true });
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(calls.updates.at(-1)).toMatchObject({
      crm_lead_id: 'LEAD-NUOVO', ai_status: 'active', bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null,
    });
  });

  it('nel cuore della notte (differita): azzera lo stesso', async () => {
    vi.setSystemTime(NOTTE_FONDA);
    const { supabase, calls } = makeSupabase(0, false, chatVecchia('INTERROTTO'));
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000102', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ deferred: true });
    expect(calls.updates.at(-1)).toMatchObject({ crm_lead_id: 'LEAD-NUOVO', bot_outcome: null });
  });

  it('chat viva (apertura saltata): il leadId nuovo arriva con l\'esito azzerato', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, chatVecchia('NON_RISPOSTO', 'active'));
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000103', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ aperturaSaltata: true });
    expect(calls.updates.at(-1)).toMatchObject({ crm_lead_id: 'LEAD-NUOVO', bot_outcome: null, bot_outcome_at: null });
  });

  it('APPUNTAMENTO sulla chat: nessun update tocca l\'esito', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, chatVecchia('APPUNTAMENTO'));
    await enrollLeadIntoMario(supabase, { phone: '+393330000104', crmLeadId: 'LEAD-NUOVO' });
    for (const u of calls.updates) {
      expect(u).not.toHaveProperty('bot_outcome');
      expect(u).not.toHaveProperty('bot_scheduled_at');
    }
  });

  it('stesso leadId: nessun update tocca l\'esito', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false,
      { convRow: { ai_owner: 'mario', ai_status: 'closed', crm_lead_id: 'LEAD-1', bot_outcome: 'NON_RISPOSTO' } as never, outboundCount: 1 });
    await enrollLeadIntoMario(supabase, { phone: '+393330000105', crmLeadId: 'LEAD-1' });
    for (const u of calls.updates) expect(u).not.toHaveProperty('bot_outcome');
  });

  it('lettura della chat fallita: nel dubbio non si azzera niente', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, { ...chatVecchia('NON_RISPOSTO'), convErrore: true });
    await enrollLeadIntoMario(supabase, { phone: '+393330000106', crmLeadId: 'LEAD-NUOVO' });
    for (const u of calls.updates) expect(u).not.toHaveProperty('bot_outcome');
  });
});

describe('enrollLeadIntoMario — apertura doppia fermata con un leadId nuovo', () => {
  it('la chat passa al lead nuovo anche se l apertura non riparte', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-VECCHIO', outboundRecenti: 1 });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000201', crmLeadId: 'LEAD-NUOVO', crmFunnel: 'CORSO 10 ORE' });
    expect(res).toMatchObject({ ok: true, duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.updates).toEqual([{ crm_lead_id: 'LEAD-NUOVO', crm_funnel: 'CORSO 10 ORE' }]);
    expect(calls.events.at(-1).payload).toMatchObject({ leadIdPrecedente: 'LEAD-VECCHIO', esitoAzzerato: false });
  });

  it('chat con l esito del lead di prima: esito azzerato e chat riaperta se chiusa', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const treGiorniFa = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const { supabase, calls } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-VECCHIO', lastInboundAt: treGiorniFa, botOutcome: 'INTERROTTO' });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000202', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ duplicato: true });
    expect(calls.updates[0]).toEqual({ crm_lead_id: 'LEAD-NUOVO', bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null });
    expect(calls.updates[1]).toEqual({ ai_status: 'active' });
  });

  it('APPUNTAMENTO sulla chat (PO 10/11/2026): il leadId NON passa, il lead nuovo e rifiutato', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-VECCHIO', outboundRecenti: 1, botOutcome: 'APPUNTAMENTO' });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000203', crmLeadId: 'LEAD-NUOVO' });
    expect(res.rifiuto).toMatchObject({ motivo: 'chat_con_appuntamento', leadIdAppuntamento: 'LEAD-VECCHIO' });
    expect(calls.updates).toEqual([]);
  });

  it('stesso leadId (ritento vero): nessuna scrittura sulla chat', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabaseLeggibile({ crmLeadId: 'LEAD-1', outboundRecenti: 1, botOutcome: 'NON_RISPOSTO' });
    await enrollLeadIntoMario(supabase, { phone: '+393330000204', crmLeadId: 'LEAD-1' });
    expect(calls.updates).toEqual([]);
  });
});

describe('riapreChatFerma — chat ferma con un lead nuovo (30/10/2026)', () => {
  const NOW = Date.parse('2026-10-30T10:00:00Z');
  const base = {
    crmLeadIdPrima: 'LEAD-VECCHIO', crmLeadIdNuovo: 'LEAD-NUOVO', aiStatus: 'active', botOutcome: null,
    aiPausedAt: null, callGdoFutura: false, lancio: false, ultimoMessaggioMs: NOW - 35 * 24 * 3600_000, nowMs: NOW,
  };

  it('chat active zitta da settimane, lead nuovo → riparte', () => {
    expect(riapreChatFerma(base)).toBe(true);
  });
  it('chat chiusa con INTERROTTO e lead nuovo → riparte', () => {
    expect(riapreChatFerma({ ...base, aiStatus: 'closed', botOutcome: 'INTERROTTO', ultimoMessaggioMs: NOW - 6 * 24 * 3600_000 })).toBe(true);
  });
  it('ultimo messaggio dentro le 96h → no (chi parla non sente "ciao" da capo)', () => {
    expect(riapreChatFerma({ ...base, ultimoMessaggioMs: NOW - CHAT_FERMA_MS + 60_000 })).toBe(false);
  });
  it('stesso leadId, leadId mancante o lettura fallita → no', () => {
    expect(riapreChatFerma({ ...base, crmLeadIdNuovo: 'LEAD-VECCHIO' })).toBe(false);
    expect(riapreChatFerma({ ...base, crmLeadIdPrima: null })).toBe(false);
    expect(riapreChatFerma({ ...base, crmLeadIdPrima: undefined })).toBe(false);
    expect(riapreChatFerma({ ...base, crmLeadIdNuovo: null })).toBe(false);
    expect(riapreChatFerma({ ...base, ultimoMessaggioMs: null })).toBe(false);
  });
  it('APPUNTAMENTO, booked, handed_off, fermo manuale, GDO, lancio → no', () => {
    expect(riapreChatFerma({ ...base, botOutcome: 'APPUNTAMENTO', aiStatus: 'closed' })).toBe(false);
    expect(riapreChatFerma({ ...base, aiStatus: 'booked' })).toBe(false);
    expect(riapreChatFerma({ ...base, aiStatus: 'handed_off' })).toBe(false);
    expect(riapreChatFerma({ ...base, aiPausedAt: '2026-10-01T00:00:00Z' })).toBe(false);
    expect(riapreChatFerma({ ...base, callGdoFutura: true })).toBe(false);
    expect(riapreChatFerma({ ...base, lancio: true })).toBe(false);
  });
});

describe('enrollLeadIntoMario — chat ferma da oltre 96h con un lead nuovo (buchi A e B)', () => {
  const settimaneFa = () => new Date(Date.now() - 35 * 24 * 3600_000).toISOString();

  it('A: chat active ferma (es. 17134) → niente apertura_saltata, apertura al lead nuovo e chat ripresa', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, {
      convRow: { ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'LEAD-VECCHIO' },
      outboundCount: 5, ultimoMessaggioAt: settimaneFa(),
    });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000301', crmLeadId: 'LEAD-NUOVO' });
    expect(res).not.toHaveProperty('aperturaSaltata');
    expect(res).not.toHaveProperty('duplicato');
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(calls.updates.at(-1)).toMatchObject({ crm_lead_id: 'LEAD-NUOVO', ai_status: 'active', ai_owner: 'mario' });
    expect(calls.updates.at(-1).ai_started_at).toBe(new Date(MEZZOGIORNO).toISOString());
    const tipi = calls.events.map((e: any) => e.type);
    expect(tipi).toContain('fenice_enroll_chat_ferma_ripresa');
    expect(tipi).not.toContain('apertura_saltata_chat_in_corso');
  });

  it('A: vecchia chat postino di un GDO (agenda di settembre, call passata) → riparte anche lei', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, {
      convRow: { ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'LEAD-VECCHIO', gdo_appuntamento_at: '2026-06-30T16:00:00Z' } as never,
      outboundCount: 3, ultimoMessaggioAt: settimaneFa(),
    });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000306', crmLeadId: 'LEAD-NUOVO' });
    expect(res).not.toHaveProperty('aperturaSaltata');
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(calls.updates.at(-1)).toMatchObject({ gdo_agenda_at: null, crm_lead_id: 'LEAD-NUOVO' });
  });

  it('A: call del GDO ancora da fare → nessuna ripresa, apertura saltata come prima', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase } = makeSupabase(0, false, {
      convRow: { ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'LEAD-VECCHIO', gdo_appuntamento_at: '2026-07-20T16:00:00Z' } as never,
      outboundCount: 3, ultimoMessaggioAt: settimaneFa(),
    });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000307', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ aperturaSaltata: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });

  it('A: stessa chat ma con un messaggio di 2 giorni fa → resta apertura_saltata come prima', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const { supabase, calls } = makeSupabase(0, false, {
      convRow: { ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'LEAD-VECCHIO' },
      outboundCount: 5, ultimoMessaggioAt: new Date(Date.now() - 2 * 24 * 3600_000).toISOString(),
    });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000302', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ aperturaSaltata: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    expect(calls.events.map((e: any) => e.type)).toContain('apertura_saltata_chat_in_corso');
  });

  it('B: chat CHIUSA con INTERROTTO, lead che aveva scritto 6 giorni fa (es. 28178) → niente duplicato, esito azzerato e apertura', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const seiGiorniFa = new Date(Date.now() - 6 * 24 * 3600_000).toISOString();
    const { supabase, calls } = makeSupabaseLeggibile({
      crmLeadId: 'LEAD-VECCHIO', aiStatus: 'closed', botOutcome: 'INTERROTTO',
      lastInboundAt: seiGiorniFa, ultimoMessaggioAt: seiGiorniFa,
    });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000303', crmLeadId: 'LEAD-NUOVO' });
    expect(res).not.toHaveProperty('duplicato');
    expect(sendTemplateAndLog).toHaveBeenCalledTimes(1);
    expect(calls.updates.at(-1)).toMatchObject({
      crm_lead_id: 'LEAD-NUOVO', ai_status: 'active', bot_outcome: null, bot_outcome_at: null, bot_scheduled_at: null,
    });
    expect(calls.events.map((e: any) => e.type)).not.toContain('fenice_enroll_duplicato');
  });

  it('B: chat chiusa con APPUNTAMENTO di un altro lead → rifiuto (PO 10/11/2026), esito intatto', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const seiGiorniFa = new Date(Date.now() - 6 * 24 * 3600_000).toISOString();
    const { supabase, calls } = makeSupabaseLeggibile({
      crmLeadId: 'LEAD-VECCHIO', aiStatus: 'closed', botOutcome: 'APPUNTAMENTO',
      lastInboundAt: seiGiorniFa, ultimoMessaggioAt: seiGiorniFa,
    });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000304', crmLeadId: 'LEAD-NUOVO' });
    expect(res.rifiuto?.motivo).toBe('chat_con_appuntamento');
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
    for (const u of calls.updates) expect(u).not.toHaveProperty('bot_outcome');
  });

  it('fermo manuale sulla chat → nessuna ripresa', async () => {
    vi.setSystemTime(MEZZOGIORNO);
    const seiGiorniFa = new Date(Date.now() - 6 * 24 * 3600_000).toISOString();
    const { supabase } = makeSupabaseLeggibile({
      crmLeadId: 'LEAD-VECCHIO', aiStatus: 'closed', botOutcome: 'INTERROTTO',
      lastInboundAt: seiGiorniFa, ultimoMessaggioAt: seiGiorniFa, aiPausedAt: '2026-07-01T00:00:00Z',
    });
    const res = await enrollLeadIntoMario(supabase, { phone: '+393330000305', crmLeadId: 'LEAD-NUOVO' });
    expect(res).toMatchObject({ duplicato: true });
    expect(sendTemplateAndLog).not.toHaveBeenCalled();
  });
});
