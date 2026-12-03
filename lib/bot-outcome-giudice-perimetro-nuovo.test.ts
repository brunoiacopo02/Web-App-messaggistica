import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const giudica = vi.fn();
const contesto = vi.fn(async (..._a: unknown[]) => ({ messaggi: [], fatti: { adesso: new Date().toISOString(), appuntamentoAt: null } }));
vi.mock('./giudice-disdetta', async (orig) => {
  const vero = await orig<typeof import('./giudice-disdetta')>();
  return {
    ...vero,
    contestoGiudiceDaDb: (...a: unknown[]) => contesto(...a),
    giudicaDisdetta: (...a: unknown[]) => giudica(...a),
  };
});

import { sendOutcome } from './bot-outcome';
import { notaDisdettaConEtichetta, parseModoPerimetroNuovo, ETICHETTA_DA_VERIFICARE } from './giudice-disdetta';
import { noteFingerprint, tipoNota } from './note-dedup';
import { buildLockedNote } from './bot-outcome-rules';

/** Supabase finto: `conversations` dà la riga, `app_settings` il modo (o niente). */
function makeSupabase(convRow: any, modo?: unknown) {
  const calls = { updates: [] as any[], events: [] as any[] };
  const supabase: any = {
    from(table: string) {
      if (table === 'conversations') {
        return {
          select() { return this; },
          eq() { return this; },
          maybeSingle() { return Promise.resolve({ data: convRow }); },
          update(payload: any) { calls.updates.push(payload); return { eq() { return Promise.resolve({}); } }; },
        };
      }
      if (table === 'app_settings') {
        return {
          select() { return this; },
          eq() { return this; },
          maybeSingle() { return Promise.resolve({ data: modo === undefined ? null : { value: modo }, error: null }); },
        };
      }
      const stub: any = {
        insert(payload: any) { calls.events.push(payload); return Promise.resolve({}); },
        select() { return stub; },
        eq() { return stub; },
        gte() { return stub; },
        order() { return stub; },
        limit() { return Promise.resolve({ data: [] }); },
      };
      return stub;
    },
  };
  return { supabase, calls };
}

const fra = (ore: number) => new Date(Date.now() + ore * 3_600_000).toISOString();
const CONV_BOT = () => ({ crm_lead_id: 'b1', bot_outcome: 'APPUNTAMENTO', bot_scheduled_at: fra(20), gdo_appuntamento_at: null });
const CONV_GDO = { crm_lead_id: 'gdo1', bot_outcome: null, bot_scheduled_at: null, gdo_appuntamento_at: '2026-10-29T15:00:00Z' };
const giudizio = (verdetto: string) => ({
  verdetto,
  verdettoModello: verdetto,
  categoria: 'soldi',
  citazione: 'non posso spendere quei soldi, annullate',
  motivo: 'rinuncia per i soldi',
  guardia: [],
  ms: 3000,
  modello: 'claude-opus-5-5',
  token: { input: 2000, output: 200, cacheRead: 1000, cacheWrite: 3500 },
});
const risposta = (corpo: unknown, status = 200) => ({
  ok: status < 300,
  status,
  json: async () => corpo,
  text: async () => JSON.stringify(corpo),
});
const corpoDi = (f: any, i: number) => JSON.parse(f.mock.calls[i][1].body);
const eventoGiudice = (calls: { events: any[] }) => calls.events.find((e) => e.type === 'giudice_disdetta');

beforeEach(() => {
  vi.stubEnv('BOT_WEBHOOK_SECRET', 'test-secret');
  giudica.mockReset();
  contesto.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('perimetro nuovo (call fissate dal bot): modo etichetta, il default', () => {
  it('disdetta vera → NESSUNO scarto, una sola NOTA DISDETTA con etichetta, categoria e frase', async () => {
    giudica.mockResolvedValue(giudizio('disdetta_vera'));
    const fetch = vi.fn(async () => risposta({ ok: true, noted: true }));
    vi.stubGlobal('fetch', fetch);
    const conv = CONV_BOT();
    const { supabase, calls } = makeSupabase(conv);
    const args = { outcome: 'DA_SCARTARE' as const, discardReason: 'soldi', leadWords: 'annullate' };
    const res = await sendOutcome(supabase, 9, args);

    expect(res.sent).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const corpo = corpoDi(fetch, 0);
    expect(corpo.outcome).toBe('NOTA');
    expect(corpo.outcome).not.toBe('DISDETTA_VERIFICATA');
    expect(corpo.note.startsWith(`${ETICHETTA_DA_VERIFICARE},`)).toBe(true);
    expect(corpo.note).toContain('soldi / fuori budget');
    expect(corpo.note).toContain('«non posso spendere quei soldi, annullate»');
    expect(corpo.note).toContain('NON è stato scartato');
    // la nota di sempre resta in coda (appuntamento, causa, parole del lead)
    expect(corpo.note).toContain('da annullare');
    expect(corpo.note).toContain('Parole del lead: "annullate"');

    const ev = eventoGiudice(calls).payload;
    expect(ev).toMatchObject({ perimetro: 'nuovo', modo: 'etichetta', crmLeadId: 'b1', conversationId: 9, verdetto: 'disdetta_vera', categoria: 'soldi', scartato: false, etichetta: true, crm: null });
    // il giudice legge la call del bot, non quella di un GDO
    expect(contesto.mock.calls[0][3]).toEqual({ appuntamentoAt: conv.bot_scheduled_at });
    // l'impronta in audit è quella della nota SENZA etichetta (la dedup la riconosce)
    const locked = calls.events.find((e) => e.type === 'bot_outcome_locked').payload;
    expect(locked.note.startsWith(ETICHETTA_DA_VERIFICARE)).toBe(true);
    expect(locked.noteFingerprint).toBe(noteFingerprint(buildLockedNote(args, conv.bot_scheduled_at)));
  });

  for (const v of ['dubbio', 'non_disdetta']) {
    it(`${v} → nota DISDETTA come prima, senza etichetta, verdetto registrato`, async () => {
      giudica.mockResolvedValue(giudizio(v));
      const fetch = vi.fn(async () => risposta({ ok: true, noted: true }));
      vi.stubGlobal('fetch', fetch);
      const { supabase, calls } = makeSupabase(CONV_BOT());
      await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE', discardReason: 'soldi' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(corpoDi(fetch, 0).note.startsWith('DISDETTA — appuntamento di')).toBe(true);
      expect(eventoGiudice(calls).payload).toMatchObject({ perimetro: 'nuovo', verdetto: v, etichetta: false });
    });
  }

  it('errore del giudice → nota come prima, errore in audit', async () => {
    giudica.mockRejectedValue(new Error('Request timed out.'));
    const fetch = vi.fn(async () => risposta({ ok: true, noted: true }));
    vi.stubGlobal('fetch', fetch);
    const { supabase, calls } = makeSupabase(CONV_BOT());
    const res = await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE' });
    expect(res.sent).toBe(true);
    expect(corpoDi(fetch, 0).note.startsWith('DISDETTA — appuntamento di')).toBe(true);
    expect(eventoGiudice(calls).payload).toMatchObject({ perimetro: 'nuovo', errore: expect.stringContaining('timed out') });
  });

  it('app_settings illeggibile → etichetta (mai scarto per sbaglio)', async () => {
    giudica.mockResolvedValue(giudizio('disdetta_vera'));
    const fetch = vi.fn(async () => risposta({ ok: true, noted: true }));
    vi.stubGlobal('fetch', fetch);
    const { supabase } = makeSupabase(CONV_BOT(), 'qualcosa di strano');
    await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(corpoDi(fetch, 0).outcome).toBe('NOTA');
  });

  it('un RICHIAMO (spostamento) sulla call del bot non passa dal giudice delle disdette', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => risposta({ ok: true, noted: true })));
    const { supabase } = makeSupabase(CONV_BOT());
    await sendOutcome(supabase, 9, { outcome: 'RICHIAMO', date: fra(48) });
    expect(giudica).not.toHaveBeenCalled();
  });

  it('call passata da più di 24 ore → giudice non chiamato, nota come prima', async () => {
    const fetch = vi.fn(async () => risposta({ ok: true, noted: true }));
    vi.stubGlobal('fetch', fetch);
    const { supabase, calls } = makeSupabase({ ...CONV_BOT(), bot_scheduled_at: fra(-30) });
    await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE' });
    expect(giudica).not.toHaveBeenCalled();
    expect(eventoGiudice(calls)).toBeUndefined();
  });

  it("GIUDICE_DISDETTE_ENABLED='0' spegne anche il perimetro nuovo", async () => {
    vi.stubEnv('GIUDICE_DISDETTE_ENABLED', '0');
    vi.stubGlobal('fetch', vi.fn(async () => risposta({ ok: true, noted: true })));
    const { supabase } = makeSupabase(CONV_BOT());
    await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE' });
    expect(giudica).not.toHaveBeenCalled();
  });
});

describe("perimetro nuovo: l'interruttore", () => {
  it('modo "scarto" da app_settings → DISDETTA_VERIFICATA, il CRM scarta, nessuna nota, chat chiusa', async () => {
    giudica.mockResolvedValue(giudizio('disdetta_vera'));
    const fetch = vi.fn(async () => risposta({ ok: true, discarded: true }));
    vi.stubGlobal('fetch', fetch);
    const { supabase, calls } = makeSupabase(CONV_BOT(), { modo: 'scarto' });
    const res = await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE' });
    expect(res.sent).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(corpoDi(fetch, 0)).toMatchObject({ leadId: 'b1', outcome: 'DISDETTA_VERIFICATA', disdetta: { categoria: 'soldi' } });
    expect(calls.updates).toContainEqual({ ai_status: 'closed' });
    expect(eventoGiudice(calls).payload).toMatchObject({ perimetro: 'nuovo', modo: 'scarto', scartato: true, etichetta: false });
    expect(calls.events.some((e) => e.type === 'bot_outcome_locked')).toBe(false);
  });

  it('modo "scarto" ma il CRM non scarta (già confermato) → nota con etichetta', async () => {
    giudica.mockResolvedValue(giudizio('disdetta_vera'));
    const fetch = vi.fn()
      .mockResolvedValueOnce(risposta({ ok: true, discarded: false, skipped: 'gia_confermato' }))
      .mockResolvedValue(risposta({ ok: true, noted: true }));
    vi.stubGlobal('fetch', fetch);
    const { supabase, calls } = makeSupabase(CONV_BOT(), 'scarto');
    await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(corpoDi(fetch, 1).outcome).toBe('NOTA');
    expect(corpoDi(fetch, 1).note.startsWith(ETICHETTA_DA_VERIFICARE)).toBe(true);
    expect(eventoGiudice(calls).payload).toMatchObject({ modo: 'scarto', scartato: false, etichetta: true, crm: { status: 200 } });
  });

  it('modo "spento" → giudice non chiamato, nota come prima', async () => {
    const fetch = vi.fn(async () => risposta({ ok: true, noted: true }));
    vi.stubGlobal('fetch', fetch);
    const { supabase } = makeSupabase(CONV_BOT(), 'spento');
    await sendOutcome(supabase, 9, { outcome: 'DA_SCARTARE' });
    expect(giudica).not.toHaveBeenCalled();
    expect(corpoDi(fetch, 0).note.startsWith('DISDETTA — appuntamento di')).toBe(true);
  });

  it('env GIUDICE_DISDETTE_NUOVO_MODO=scarto vale se la riga manca', () => {
    expect(parseModoPerimetroNuovo(null, { GIUDICE_DISDETTE_NUOVO_MODO: 'scarto' })).toBe('scarto');
    expect(parseModoPerimetroNuovo(null, {})).toBe('etichetta');
    expect(parseModoPerimetroNuovo('etichetta', { GIUDICE_DISDETTE_NUOVO_MODO: 'scarto' })).toBe('etichetta');
    expect(parseModoPerimetroNuovo({ modo: 'SCARTO' }, {})).toBe('scarto');
    expect(parseModoPerimetroNuovo({ modo: 'boh' }, {})).toBe('etichetta');
    expect(parseModoPerimetroNuovo(42, {})).toBe('etichetta');
  });
});

describe('perimetro vecchio (lead GDO, postino): invariato col perimetro nuovo in qualsiasi modo', () => {
  for (const modo of [undefined, 'etichetta', 'scarto', 'spento']) {
    it(`modo ${modo ?? 'assente'} → disdetta vera scarta in automatico come oggi`, async () => {
      giudica.mockResolvedValue(giudizio('disdetta_vera'));
      const fetch = vi.fn(async () => risposta({ ok: true, discarded: true }));
      vi.stubGlobal('fetch', fetch);
      const { supabase, calls } = makeSupabase(CONV_GDO, modo);
      const res = await sendOutcome(supabase, 7, { outcome: 'DA_SCARTARE' }, { noteOnly: true });
      expect(res.sent).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(corpoDi(fetch, 0).outcome).toBe('DISDETTA_VERIFICATA');
      expect(eventoGiudice(calls).payload).toMatchObject({ perimetro: 'vecchio', scartato: true });
      // il contesto del perimetro vecchio è letto come prima (nessuna call del bot)
      expect(contesto.mock.calls[0][3]).toBeUndefined();
    });
  }
});

describe('notaDisdettaConEtichetta', () => {
  const base = 'DISDETTA — appuntamento di giovedì 4 dicembre alle 15:00 da annullare. Causa: soldi. Parole del lead: "annullate".';
  it('resta una nota di tipo DISDETTA (stesso lucchetto da 2 ore, stessa riga rossa sulla board)', () => {
    const n = notaDisdettaConEtichetta(base, { categoria: 'soldi', citazione: 'non ho i soldi' });
    expect(tipoNota(n)).toBe('DISDETTA');
    expect(/^DISDETTA\b/i.test(n)).toBe(true);
    expect(n).not.toMatch(/motivo\s*:/i);
    expect(n.endsWith('Parole del lead: "annullate".')).toBe(true);
  });
  it('citazione con virgolette doppie non rompe le «Parole del lead»', () => {
    const n = notaDisdettaConEtichetta(base, { categoria: 'altro', citazione: 'dico "basta"' });
    expect(n).toContain("«dico 'basta'»");
  });
});
