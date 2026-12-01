import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { enrollDatabaseLead, chiaveTelefono, depsDatabase, type DepsDatabase, type ChatDelNumero } from './database-enroll';
import { parseSettingsDatabase, scegliVariante, motivoChatNonRiapribile, FUNNEL_CHAT_DATABASE, EVENTO_DATABASE_APERTURA, type VarianteDatabase, type StatoChatEsistente, quotaPoolSulNumero, ePool3nr, testoApertura3nr, varianteDaTemplateSid, tuttiISidDatabase, databaseContextNote, scegliVariante3nr, testoApertura3nrDomanda, poolAltroNumeroAcceso } from './database-bot';
import { parseTettiNumeri, type StatoQualitaLetto } from './tetti-numeri';
import { giornoRoma } from './qualita-numeri';
import type { StatoFreno } from './freno-database';

const P = 'whatsapp:+393520413199';
const ELIXIR = 'whatsapp:+393522018718';
const N8061 = 'whatsapp:+393520158061';
const N0047 = 'whatsapp:+393522070047';
const SID: Record<VarianteDatabase, string> = { bf: 'HXbf', a: 'HXa', b: 'HXb', c: 'HXc', d: 'HXd' };
/** Giovedi' 12/11/2026 alle 10:00 di Roma: in fascia, Black Friday in corso. */
const ADESSO = Date.parse('2026-11-12T10:00:00+01:00');

type Mondo = {
  settings: unknown;
  nowMs: number;
  chat: ChatDelNumero | null;
  /** Aperture database gia' fatte oggi, per numero. */
  databaseOggi: Record<string, number>;
  /** Aperture dei pool gia' fatte oggi, per numero. */
  poolOggi?: Record<string, number>;
  /** Aperture dei pool di oggi, per numero e bucket. */
  poolOggiBucket?: Record<string, Record<string, number>>;
  conteggioDatabaseRotto?: boolean;
  tetti: Record<string, number> | null;
  aperture: Record<string, number | null>;
  /** numero → SID approvati; assente = tutti. */
  approvati?: Record<string, string[]>;
  senzaCredenziali?: string[];
  prossimaConv: number;
  /** Il numero con cui la chat risulta nata (default: quello chiesto). */
  waNumberAllaNascita?: string;
  invioOk: boolean;
  /** L'update del segno sulla chat fallisce. */
  segnoRotto?: boolean;
  /** Stato della chat esistente (riapertura). */
  stato?: Partial<StatoChatEsistente> | null;
  riaperteOggi?: number;
  /** Stato del cron qualita-numeri; assente = tutti HIGH oggi e nessuna pausa. */
  qualita?: StatoQualitaLetto | null;
  /** Stato del freno della qualita'; assente = spento. */
  freno?: StatoFreno | null;
};

/** Stato qualita' con la lettura di oggi per ogni numero (default HIGH). */
function qualitaOggi(nowMs: number, letture: Record<string, string> = {}, pause: Record<string, unknown> = {}): StatoQualitaLetto {
  const oggi = giornoRoma(new Date(nowMs));
  const storico: Record<string, Record<string, string>> = {};
  for (const n of [ELIXIR, N8061, N0047, P]) storico[n.replace('whatsapp:', '')] = { [oggi]: letture[n] ?? 'HIGH' };
  return { storico, pause };
}
const senzaPrefisso = (n: string) => n.replace('whatsapp:', '');

function mondo(o: Partial<Mondo> = {}) {
  const m: Mondo = {
    settings: { attivo: true },
    nowMs: ADESSO,
    chat: { esiste: false },
    databaseOggi: {},
    tetti: { [P]: 15, [ELIXIR]: 70, [N8061]: 70, [N0047]: 70 },
    aperture: {},
    prossimaConv: 50_000,
    invioOk: true,
    ...o,
  };
  const eventi: { type: string; level: string; payload: any }[] = [];
  const ordine: string[] = [];
  const chiamate = { ordine, creaChat: [] as any[], invia: [] as any[], aggiorna: [] as any[], registra: [] as any[], approvato: [] as [string, string][], leggiSettings: 0, chatDelNumero: 0 };
  const deps: DepsDatabase = {
    nowMs: () => m.nowMs,
    leggiSettings: async () => { chiamate.leggiSettings++; return parseSettingsDatabase(m.settings); },
    freno: async () => (m.freno === undefined ? { attivo: false, dal: null, motivo: null } : m.freno),
    chatDelNumero: async () => { chiamate.chatDelNumero++; return m.chat; },
    statoChat: async () => (m.stato === null ? null : {
      waNumber: N0047, ultimoMessaggioMs: m.nowMs - 40 * 24 * 3600_000, pausata: false, chatGdo: false, lancioInCorso: false,
      botOutcome: 'NON_RISPOSTO', botOutcomeMs: m.nowMs - 40 * 24 * 3600_000, optOut: false, senzaWhatsapp: false, haRisposto: true, ...(m.stato ?? {}),
    }),
    contaRiapertureOggi: async () => m.riaperteOggi ?? 0,
    contaDatabaseOggi: async (numero) => {
      if (m.conteggioDatabaseRotto) return null;
      return numero ? (m.databaseOggi[numero] ?? 0) : Object.values(m.databaseOggi).reduce((a, b) => a + b, 0);
    },
    contaPoolOggi: async (numero, bucket) => {
      const perBucket = (m.poolOggiBucket ?? {})[numero] ?? {};
      if (bucket) return perBucket[bucket] ?? 0;
      return (m.poolOggi ?? {})[numero] ?? Object.values(perBucket).reduce((x, y) => x + y, 0);
    },
    numeri: () => [ELIXIR, N8061, N0047, P],
    tetti: async () => (m.tetti ? parseTettiNumeri(m.tetti) : null),
    statoQualita: async () => (m.qualita === undefined ? qualitaOggi(m.nowMs) : m.qualita),
    apertureOggi: async (numero) => (numero in m.aperture ? m.aperture[numero] : 0),
    credenzialiOk: (numero) => !(m.senzaCredenziali ?? []).includes(numero),
    approvato: async (sid, numero) => {
      chiamate.approvato.push([sid, numero]);
      return m.approvati ? (m.approvati[numero] ?? []).includes(sid) : true;
    },
    creaChat: async (a) => { chiamate.creaChat.push(a); return { conversationId: m.prossimaConv, waNumber: m.waNumberAllaNascita ?? a.mittente }; },
    registraApertura: async (a) => { ordine.push('registra'); chiamate.registra.push(a); },
    invia: async (a) => { ordine.push('invia'); chiamate.invia.push(a); return m.invioOk ? { ok: true, sid: 'SM1' } : { ok: false, error: 'boom' }; },
    aggiornaChat: async (id, patch) => { ordine.push('segno'); chiamate.aggiorna.push({ id, patch }); return !m.segnoRotto; },
    log: async (type, level, payload) => { eventi.push({ type, level, payload }); },
  };
  return { m, deps, eventi, chiamate };
}

const ARGS = { phone: '+393331234567', firstName: 'Giulia Rossi', email: null, crmLeadId: 'lead-1', crmFunnel: 'Database' };
const enroll = (deps: DepsDatabase, args = ARGS) => enrollDatabaseLead({} as never, args, deps);

beforeEach(() => {
  vi.stubEnv('DATABASE_OPENING_SID_BF', SID.bf);
  vi.stubEnv('DATABASE_OPENING_SID_A', SID.a);
  vi.stubEnv('DATABASE_OPENING_SID_B', SID.b);
  vi.stubEnv('DATABASE_OPENING_SID_C', SID.c);
  vi.stubEnv('DATABASE_OPENING_SID_D', SID.d);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('interruttore spento (default)', () => {
  it.each([
    ['riga assente', undefined],
    ['attivo: false', { attivo: false }],
    ['valore sporco', 'si'],
  ])('%s: nessuna chat, nessun messaggio, il lead resta in coda al CRM', async (_n, settings) => {
    const { deps, chiamate, eventi } = mondo({ settings });
    const r = await enroll(deps);
    expect(r).toEqual({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'spento' });
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
    expect(chiamate.aggiorna).toHaveLength(0);
    expect(chiamate.registra).toHaveLength(0);
    // Spento non legge nemmeno la chat ne' Twilio.
    expect(chiamate.chatDelNumero).toBe(0);
    expect(chiamate.approvato).toHaveLength(0);
    expect(eventi.map((e) => e.type)).toEqual(['database_intake_rifiutato']);
  });
});

describe('apertura', () => {
  it('apre col template database, firma la chat e registra variante e numero', async () => {
    const { deps, chiamate, eventi } = mondo({ prossimaConv: 50_002 });
    const r = await enroll(deps);
    const attesa = scegliVariante(50_002, ['bf', 'a', 'b', 'c', 'd']) as VarianteDatabase;
    expect(r).toMatchObject({ tipo: 'aperto', ok: true, conversationId: 50_002, variante: attesa, numero: ELIXIR });
    expect(chiamate.creaChat[0]).toMatchObject({ phone: ARGS.phone, mittente: ELIXIR });
    expect(chiamate.invia).toHaveLength(1);
    expect(chiamate.invia[0]).toMatchObject({ sid: SID[attesa], from: ELIXIR, nome: 'Giulia', etichetta: `Apertura database ${attesa}` });
    expect(chiamate.invia[0].testo.startsWith('Ciao Giulia, sono Marta di Fenice Academy.')).toBe(true);
    expect(chiamate.aggiorna[0].patch).toMatchObject({
      ai_owner: 'mario', ai_status: 'active', crm_lead_id: 'lead-1', crm_funnel: FUNNEL_CHAT_DATABASE,
    });
    // Conta nel tetto del numero come ogni apertura.
    expect(chiamate.registra[0]).toMatchObject({ numero: ELIXIR, conversationId: 50_002 });
    const ev = eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA);
    expect(ev?.payload).toMatchObject({ conversationId: 50_002, numero: ELIXIR, variante: attesa, sid: SID[attesa], crmLeadId: 'lead-1', inviato: true });
  });

  it('le cinque varianti girano da subito: cinque chat consecutive, cinque varianti', async () => {
    const viste = new Set<string>();
    for (let id = 60_000; id < 60_005; id++) {
      const { deps } = mondo({ prossimaConv: id });
      const r = await enroll(deps);
      if (r.tipo === 'aperto') viste.add(r.variante);
    }
    expect([...viste].sort()).toEqual(['a', 'b', 'bf', 'c', 'd']);
  });

  it('una variante spenta dalla lista non esce piu\'', async () => {
    for (let id = 61_000; id < 61_010; id++) {
      const { deps } = mondo({ prossimaConv: id, settings: { attivo: true, varianti: ['a', 'c'] } });
      const r = await enroll(deps);
      expect(r.tipo === 'aperto' && ['a', 'c'].includes(r.variante)).toBe(true);
    }
  });

  it('dal 1/12/2026 la bf non esce piu\'', async () => {
    for (let id = 62_000; id < 62_010; id++) {
      const { deps } = mondo({ prossimaConv: id, nowMs: Date.parse('2026-12-01T10:00:00+01:00') });
      const r = await enroll(deps);
      expect(r.tipo === 'aperto' && r.variante !== 'bf').toBe(true);
    }
  });

  it('solo le varianti approvate sull\'account del numero', async () => {
    // Sul numero scelto Meta ha approvato solo la b e la d.
    const approvati = { [ELIXIR]: [SID.b, SID.d], [N8061]: [SID.b, SID.d], [N0047]: [SID.b, SID.d], [P]: [SID.b, SID.d] };
    for (let id = 63_000; id < 63_010; id++) {
      const { deps } = mondo({ prossimaConv: id, approvati });
      const r = await enroll(deps);
      expect(r.tipo === 'aperto' && ['b', 'd'].includes(r.variante)).toBe(true);
    }
  });

  it('invio fallito: la chat resta firmata e l\'apertura conta lo stesso nei tetti', async () => {
    const { deps, eventi } = mondo({ invioOk: false });
    const r = await enroll(deps);
    expect(r).toMatchObject({ tipo: 'aperto', ok: false, error: 'boom' });
    expect(eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)?.payload).toMatchObject({ inviato: false });
  });
});

describe('numero: tutti i numeri attivi, dentro i tetti', () => {
  it('vince il numero con meno aperture database oggi, poi quello con meno aperture', async () => {
    const a = mondo({ databaseOggi: { [ELIXIR]: 2, [N8061]: 1, [N0047]: 1, [P]: 1 }, aperture: { [N8061]: 40, [N0047]: 10, [P]: 12 } });
    expect(await enroll(a.deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
  });

  it('il primario entra nel giro come gli altri', async () => {
    const a = mondo({ databaseOggi: { [ELIXIR]: 1, [N8061]: 1, [N0047]: 1 } });
    expect(await enroll(a.deps)).toMatchObject({ tipo: 'aperto', numero: P });
  });

  it('30 lead si dividono su 4 numeri senza superare 6 a numero... e il resto aspetta', async () => {
    const databaseOggi: Record<string, number> = {};
    let aperti = 0, inAttesa = 0;
    for (let i = 0; i < 30; i++) {
      const { deps } = mondo({ databaseOggi, prossimaConv: 70_000 + i });
      const r = await enroll(deps);
      if (r.tipo === 'aperto') { aperti++; databaseOggi[r.numero] = (databaseOggi[r.numero] ?? 0) + 1; }
      else inAttesa++;
    }
    expect(databaseOggi).toEqual({ [ELIXIR]: 6, [N8061]: 6, [N0047]: 6, [P]: 6 });
    expect(aperti).toBe(24);
    expect(inAttesa).toBe(6);
  });

  it('tetto per numero impostabile', async () => {
    const { deps } = mondo({ settings: { attivo: true, tetto_numero: 2 }, databaseOggi: { [ELIXIR]: 2, [N8061]: 2, [N0047]: 2, [P]: 1 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: P });
  });

  it('un numero a riposo (tetto 0 o assente) non apre', async () => {
    const { deps } = mondo({ tetti: { [N0047]: 70 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
  });

  it('un numero al suo tetto di aperture non apre: nessun trabocco per il database', async () => {
    const { deps, chiamate } = mondo({ aperture: { [ELIXIR]: 70, [N8061]: 70, [N0047]: 70, [P]: 15 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'nessun_numero' });
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
  });

  it('conteggio fallito o credenziali mancanti = numero escluso', async () => {
    const { deps } = mondo({ aperture: { [ELIXIR]: null }, senzaCredenziali: [N8061] });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
  });

  it('nessun template approvato su un numero: si passa al successivo', async () => {
    const { deps } = mondo({ approvati: { [N0047]: [SID.a] } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N0047, variante: 'a' });
  });

  it('nessun template approvato da nessuna parte: nessuna chat, il lead aspetta', async () => {
    const { deps, chiamate } = mondo({ approvati: {} });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'nessun_numero' });
    expect(chiamate.creaChat).toHaveLength(0);
  });
});

describe('tetto giornaliero complessivo', () => {
  it('default 30: il trentunesimo aspetta', async () => {
    const pieno = mondo({ databaseOggi: { [ELIXIR]: 6, [N8061]: 6, [N0047]: 6, [P]: 6, altro: 6 } });
    expect(await enroll(pieno.deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'tetto_giorno' });
    expect(pieno.chiamate.creaChat).toHaveLength(0);
  });

  it('impostabile', async () => {
    const { deps } = mondo({ settings: { attivo: true, tetto_giorno: 3 }, databaseOggi: { [ELIXIR]: 3 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'tetto_giorno' });
  });

  it('fallisce chiuso: conteggio o tetti illeggibili = non si apre', async () => {
    expect(await enroll(mondo({ conteggioDatabaseRotto: true }).deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'conteggio_fallito' });
    expect(await enroll(mondo({ tetti: null }).deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'tetti_illeggibili' });
  });
});

describe('un solo messaggio a persona', () => {
  it('il numero ha gia\' una chat col bot: nessuna apertura, rifiuto definitivo', async () => {
    const { deps, chiamate } = mondo({ chat: { esiste: true, conversationId: 123, crmLeadId: 'lead-vecchio', crmFunnel: 'TELEGRAM' } });
    expect(await enroll(deps)).toEqual({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'chat_esistente', conversationId: 123 });
    expect(chiamate.invia).toHaveLength(0);
    expect(chiamate.aggiorna).toHaveLength(0);
  });

  it('ritento dello stesso intake: duplicato, nessun secondo messaggio', async () => {
    const { deps, chiamate } = mondo({ chat: { esiste: true, conversationId: 123, crmLeadId: 'lead-1', crmFunnel: FUNNEL_CHAT_DATABASE } });
    expect(await enroll(deps)).toEqual({ tipo: 'duplicato', conversationId: 123 });
    expect(chiamate.invia).toHaveLength(0);
  });

  it('lettura della chat fallita: non si apre', async () => {
    const { deps, chiamate } = mondo({ chat: null });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'lettura_chat_fallita' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it('chat nata nel frattempo su un altro numero: nessuna apertura', async () => {
    const { deps, chiamate } = mondo({ waNumberAllaNascita: N8061 });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente' });
    expect(chiamate.invia).toHaveLength(0);
  });
});

describe('fascia e configurazione', () => {
  it('fuori dalla fascia 07-23 non si apre e non si differisce', async () => {
    const { deps, chiamate } = mondo({ nowMs: Date.parse('2026-11-12T23:30:00+01:00') });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'fuori_fascia' });
    expect(chiamate.creaChat).toHaveLength(0);
  });

  it('nessun SID in env: nessuna variante, non si apre', async () => {
    vi.unstubAllEnvs();
    for (const k of ['BF', 'A', 'B', 'C', 'D']) vi.stubEnv(`DATABASE_OPENING_SID_${k}`, '');
    const { deps, chiamate } = mondo();
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'nessuna_variante' });
    expect(chiamate.creaChat).toHaveLength(0);
  });
});

describe("segno sulla chat prima dell'invio (revisione 11/11/2026)", () => {
  it("la chat e' firmata (crm_lead_id, DATABASE BOT, ai_owner) PRIMA dell'apertura", async () => {
    const { deps, chiamate } = mondo();
    await enroll(deps);
    expect(chiamate.ordine).toEqual(['segno', 'registra', 'invia']);
  });

  it("se il segno non si scrive non parte niente e il CRM riprova piu' tardi", async () => {
    const { deps, chiamate } = mondo({ segnoRotto: true });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'segno_non_scritto' });
    expect(chiamate.invia).toHaveLength(0);
    expect(chiamate.registra).toHaveLength(0);
  });
});

describe("numero normalizzato (PO 11/11/2026)", () => {
  it("chiave: ultime 10 cifre, qualunque sia la scrittura", () => {
    expect(chiaveTelefono('+393331234567')).toBe('3331234567');
    expect(chiaveTelefono('333 123 4567')).toBe('3331234567');
    expect(chiaveTelefono('0039 333-1234567')).toBe('3331234567');
    expect(chiaveTelefono('12345')).toBeNull();
  });

  // Finto PostgREST: due schede del bot per la stessa persona, scritte diverse.
  function supa(leadsDb: { id: number; phone_e164: string }[], convs: { id: number; lead_id: number; crm_lead_id: string | null; crm_funnel: string | null }[]) {
    const filtri: string[] = [];
    return {
      filtri,
      from(t: string) {
        if (t === 'leads') {
          const b: any = {
            select: () => b,
            like: (_c: string, pat: string) => { filtri.push(`like ${pat}`); b._rows = leadsDb.filter((l) => l.phone_e164.endsWith(pat.replace('%', ''))); return b; },
            eq: (_c: string, v: string) => { filtri.push(`eq ${v}`); b._rows = leadsDb.filter((l) => l.phone_e164 === v); return b; },
            limit: async () => ({ data: b._rows, error: null }),
          };
          return b;
        }
        const c: any = {
          select: () => c,
          in: (_c: string, ids: number[]) => { c._rows = convs.filter((x) => ids.includes(x.lead_id)); return c; },
          order: () => c,
          limit: async () => ({ data: c._rows, error: null }),
        };
        return c;
      },
    };
  }

  it("la chat esistente si trova anche se la scheda del bot ha il numero scritto in un altro modo", async () => {
    const s = supa([{ id: 7, phone_e164: '+393331234567' }], [{ id: 70, lead_id: 7, crm_lead_id: 'altro', crm_funnel: 'TELEGRAM' }]);
    const r = await depsDatabase(s as never).chatDelNumero('+39 333 1234567');
    expect(s.filtri).toEqual(['like %3331234567']);
    expect(r).toEqual({ esiste: true, conversationId: 70, crmLeadId: 'altro', crmFunnel: 'TELEGRAM' });
  });

  it("fra piu' chat della stessa persona vince quella del giro database (ritento riconoscibile)", async () => {
    const s = supa(
      [{ id: 7, phone_e164: '+393331234567' }, { id: 8, phone_e164: '+3903331234567' }],
      [{ id: 70, lead_id: 7, crm_lead_id: 'altro', crm_funnel: 'TELEGRAM' }, { id: 80, lead_id: 8, crm_lead_id: 'lead-1', crm_funnel: FUNNEL_CHAT_DATABASE }],
    );
    expect(await depsDatabase(s as never).chatDelNumero('+393331234567')).toMatchObject({ conversationId: 80, crmLeadId: 'lead-1' });
  });

  it("nessuna scheda con quelle cifre: nessuna chat", async () => {
    const s = supa([{ id: 7, phone_e164: '+393339999999' }], []);
    expect(await depsDatabase(s as never).chatDelNumero('+393331234567')).toEqual({ esiste: false });
  });
});

describe("fuori tetto e numeri espliciti (PO 11/11/2026: 5 a numero, al di la' del tetto)", () => {
  it('fuori_tetto: un numero sano pieno apre lo stesso, fino a tetto_numero; il primario senza voce no', async () => {
    // Tutti i numeri pieni e il primario senza voce: dentro i tetti nessuno aprirebbe.
    const base = { aperture: { [ELIXIR]: 70, [N8061]: 70, [N0047]: 70 }, tetti: { [ELIXIR]: 70, [N8061]: 70, [N0047]: 70 } };
    expect(await enroll(mondo(base).deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'nessun_numero' });
    const { deps } = mondo({ ...base, settings: { attivo: true, fuori_tetto: true, tetto_numero: 5 } });
    const r = await enroll(deps);
    expect(r).toMatchObject({ tipo: 'aperto' });
    expect(r.tipo === 'aperto' ? r.numero : null).not.toBe(P);
  });

  // Revisione 11/11/2026: `fuori_tetto` vale solo come "oltre il tetto quotidiano di un
  // numero sano". Col codice di prima questi numeri aprivano lo stesso.
  const FUORI = { attivo: true, fuori_tetto: true, tetto_numero: 5 };
  const PIENI = { [ELIXIR]: 70, [N8061]: 70, [N0047]: 70, [P]: 15 };

  it('fuori_tetto non usa un numero a riposo (tetto 0 o assente in tetti_numeri)', async () => {
    const { deps, chiamate } = mondo({ settings: FUORI, tetti: { [ELIXIR]: 0 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'nessun_numero' });
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
  });

  it('fuori_tetto non usa un numero in pausa qualita', async () => {
    const tre = Object.fromEntries([ELIXIR, N8061, P].map((n) => [senzaPrefisso(n), { dal: 'ieri' }]));
    const { deps } = mondo({ settings: FUORI, aperture: PIENI, qualita: qualitaOggi(ADESSO, {}, tre) });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
    const tutti = Object.fromEntries([ELIXIR, N8061, N0047, P].map((n) => [senzaPrefisso(n), true]));
    const x = mondo({ settings: FUORI, aperture: PIENI, qualita: qualitaOggi(ADESSO, {}, tutti) });
    expect(await enroll(x.deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'nessun_numero' });
    expect(x.chiamate.invia).toHaveLength(0);
  });

  it('fuori_tetto non usa un numero non HIGH (MEDIUM, LOW, lettura mancante)', async () => {
    const qualita = qualitaOggi(ADESSO, { [ELIXIR]: 'MEDIUM', [N8061]: 'LOW', [P]: 'UNKNOWN' });
    const { deps } = mondo({ settings: FUORI, aperture: PIENI, qualita });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
    const nessuno = mondo({ settings: FUORI, aperture: PIENI, qualita: { storico: {}, pause: {} } });
    expect(await enroll(nessuno.deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'nessun_numero' });
    expect(nessuno.chiamate.invia).toHaveLength(0);
  });

  it('anche dentro i tetti un numero non HIGH o in pausa non apre; stato illeggibile = nessuno apre', async () => {
    const qualita = qualitaOggi(ADESSO, { [ELIXIR]: 'MEDIUM', [N8061]: 'MEDIUM', [P]: 'LOW' });
    expect(await enroll(mondo({ qualita }).deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
    const rotto = mondo({ qualita: null });
    expect(await enroll(rotto.deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'qualita_illeggibile' });
    expect(rotto.chiamate.creaChat).toHaveLength(0);
  });

  it('fuori_tetto non scavalca tetto_numero', async () => {
    const tutti5 = { [ELIXIR]: 5, [N8061]: 5, [N0047]: 5, [P]: 5 };
    const { deps, chiamate } = mondo({ databaseOggi: tutti5, settings: { attivo: true, fuori_tetto: true, tetto_numero: 5, tetto_giorno: 30 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'nessun_numero' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it('30 lead, 5 a numero sui numeri elencati, anche se tutti pieni di aperture di Mario', async () => {
    const numeri = [ELIXIR, N8061, N0047, P];
    const oggi: Record<string, number> = {};
    let aperti = 0;
    for (let i = 0; i < 30; i++) {
      const { deps } = mondo({
        prossimaConv: 70_000 + i, databaseOggi: { ...oggi }, aperture: { [ELIXIR]: 70, [N8061]: 70, [N0047]: 70, [P]: 15 },
        settings: { attivo: true, fuori_tetto: true, tetto_numero: 5, tetto_giorno: 30, numeri: numeri.map((n) => n.replace('whatsapp:', '')) },
      });
      const r = await enroll(deps);
      if (r.tipo === 'aperto') { aperti++; oggi[r.numero] = (oggi[r.numero] ?? 0) + 1; }
    }
    expect(aperti).toBe(20);
    expect(Object.values(oggi)).toEqual([5, 5, 5, 5]);
  });

  it('numeri: solo quelli elencati; lista vuota = nessun numero', async () => {
    const solo = mondo({ settings: { attivo: true, numeri: ['+393522070047'] } });
    expect(await enroll(solo.deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
    const vuota = mondo({ settings: { attivo: true, numeri: [] } });
    expect(await enroll(vuota.deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'nessun_numero' });
  });

  it('senza le due opzioni tutto come prima', () => {
    expect(parseSettingsDatabase({ attivo: true })).toMatchObject({ fuoriTetto: false, numeri: null });
    expect(parseSettingsDatabase({ attivo: true, fuori_tetto: 'si' }).fuoriTetto).toBe(false);
  });
});

describe("riapertura di una chat ferma: la strada principale per i lead di database (PO 11/11/2026)", () => {
  const VECCHIA = { esiste: true as const, conversationId: 900, crmLeadId: 'lead-vecchio', crmFunnel: 'CORSO 10 ORE' };
  const ACCESO = { attivo: true, giorni_fermo: 14 };
  const GIORNO = 24 * 3600_000;

  it("senza giorni_fermo una chat esistente resta un rifiuto definitivo (come prima)", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'chat_esistente' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("chat ferma da 40 giorni: si riapre SUL SUO numero, un solo messaggio, niente chat nuova", async () => {
    const { deps, chiamate, eventi } = mondo({ chat: VECCHIA, settings: ACCESO });
    const r = await enroll(deps);
    expect(r).toMatchObject({ tipo: 'aperto', ok: true, conversationId: 900, numero: N0047 });
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(1);
    expect(chiamate.invia[0]).toMatchObject({ from: N0047, conversationId: 900 });
    expect(chiamate.ordine).toEqual(['segno', 'registra', 'invia']);
    expect(chiamate.aggiorna[0].patch).toMatchObject({
      crm_lead_id: 'lead-1', crm_funnel: FUNNEL_CHAT_DATABASE, ai_owner: 'mario', ai_status: 'active',
      bot_outcome: null, bot_outcome_at: null, bot_followups_sent: 0, handed_off_at: null,
      // PO 12/11/2026: il marcatore della call vecchia (disdetta o attesa «riscrivo io») non spegne i promemoria di un appuntamento nuovo.
      cancel_requested_at: null,
    });
    expect(chiamate.aggiorna[0].patch.ai_started_at).toBeTruthy();
    expect(eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)?.payload).toMatchObject({ riaperta: true, esitoPrima: 'NON_RISPOSTO', numero: N0047 });
  });

  it("il ritento dello stesso intake dopo la riapertura e' un duplicato: nessun secondo messaggio", async () => {
    const { deps, chiamate } = mondo({ chat: { esiste: true, conversationId: 900, crmLeadId: 'lead-1', crmFunnel: FUNNEL_CHAT_DATABASE }, settings: ACCESO });
    expect(await enroll(deps)).toEqual({ tipo: 'duplicato', conversationId: 900 });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("una chat gia' aperta dal database per un altro lead della stessa persona non si riapre", async () => {
    const { deps, chiamate } = mondo({ chat: { ...VECCHIA, crmFunnel: FUNNEL_CHAT_DATABASE }, settings: ACCESO });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'gia_aperta_dal_database' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("chat viva (ultimo messaggio 5 giorni fa): riprova questo lead piu' avanti, il giro continua", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: ACCESO, stato: { ultimoMessaggioMs: ADESSO - 5 * GIORNO } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'chat_attiva' });
    expect(chiamate.invia).toHaveLength(0);
    expect(chiamate.aggiorna).toHaveLength(0);
  });

  it.each([
    ['opt_out', { optOut: true }],
    ['pausa_manuale', { pausata: true }],
    ['senza_whatsapp', { senzaWhatsapp: true }],
    ['chat_gdo', { chatGdo: true }],
    ['lancio_in_corso', { lancioInCorso: true }],
    ['scartata_dal_bot', { botOutcome: 'DA_SCARTARE' }],
  ])("%s: mai riaperta, rifiuto definitivo", async (dettaglio, stato) => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: ACCESO, stato });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("stato della chat illeggibile: non si apre (fallisce chiuso)", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: ACCESO, stato: null });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'lettura_chat_fallita' });
    expect(chiamate.invia).toHaveLength(0);
  });

  // Revisione 11/11/2026: il numero della chat non disponibile e' un problema di QUESTO
  // lead. `database_chat_attiva` = il CRM salta solo lui (il giro continua) e lo ripropone;
  // col vecchio `database_non_aperto` il CRM fermava tutta la coda.
  const SALTA_SOLO_LUI = { tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'numero_chat_non_disponibile', conversationId: 900 };

  it("il numero della chat e' pieno o fuori dal giro: non si sposta su un altro numero, si salta solo questo lead", async () => {
    const pieno = mondo({ chat: VECCHIA, settings: ACCESO, aperture: { [N0047]: 70 } });
    expect(await enroll(pieno.deps)).toEqual(SALTA_SOLO_LUI);
    expect(pieno.chiamate.invia).toHaveLength(0);
    expect(pieno.chiamate.aggiorna).toHaveLength(0);
    const fuori = mondo({ chat: VECCHIA, settings: { ...ACCESO, numeri: ['393522018718'] } });
    expect(await enroll(fuori.deps)).toEqual(SALTA_SOLO_LUI);
    expect(fuori.chiamate.invia).toHaveLength(0);
    // Con fuori_tetto il numero pieno (ma sano) apre lo stesso.
    const fuoriTetto = mondo({ chat: VECCHIA, settings: { ...ACCESO, fuori_tetto: true }, aperture: { [N0047]: 70 } });
    expect(await enroll(fuoriTetto.deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
  });

  it("riapertura con fuori_tetto: il numero della chat a riposo, in pausa o non HIGH non apre; si salta solo questo lead", async () => {
    const F = { ...ACCESO, fuori_tetto: true };
    const riposo = mondo({ chat: VECCHIA, settings: F, tetti: { [ELIXIR]: 70, [N0047]: 0 } });
    expect(await enroll(riposo.deps)).toEqual(SALTA_SOLO_LUI);
    const pausa = mondo({ chat: VECCHIA, settings: F, qualita: qualitaOggi(ADESSO, {}, { [senzaPrefisso(N0047)]: true }) });
    expect(await enroll(pausa.deps)).toEqual(SALTA_SOLO_LUI);
    const medium = mondo({ chat: VECCHIA, settings: F, qualita: qualitaOggi(ADESSO, { [N0047]: 'MEDIUM' }) });
    expect(await enroll(medium.deps)).toEqual(SALTA_SOLO_LUI);
    for (const x of [riposo, pausa, medium]) {
      expect(x.chiamate.invia).toHaveLength(0);
      expect(x.chiamate.aggiorna).toHaveLength(0);
      expect(x.chiamate.registra).toHaveLength(0);
    }
  });

  it("quota delle riaperture piena: questo lead aspetta, il giro continua; le chat nuove non contano", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: { ...ACCESO, riaperture_max_giorno: 10 }, riaperteOggi: 10 });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'tetto_riaperture' });
    expect(chiamate.invia).toHaveLength(0);
    const nuova = mondo({ settings: { ...ACCESO, riaperture_max_giorno: 10 }, riaperteOggi: 10 });
    expect(await enroll(nuova.deps)).toMatchObject({ tipo: 'aperto' });
  });

  it("varianti_riapertura: sulle chat riaperte solo le varianti scelte", async () => {
    for (let id = 0; id < 5; id++) {
      const { deps } = mondo({ chat: { ...VECCHIA, conversationId: 900 + id }, settings: { ...ACCESO, varianti_riapertura: ['a'] } });
      expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', variante: 'a' });
    }
  });

  it("solo_chi_ha_risposto: la chat di chi non ci ha mai scritto non si riapre", async () => {
    const no = mondo({ chat: VECCHIA, settings: { ...ACCESO, solo_chi_ha_risposto: true }, stato: { haRisposto: false } });
    expect(await enroll(no.deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'mai_risposto' });
    expect(no.chiamate.invia).toHaveLength(0);
    const si = mondo({ chat: VECCHIA, settings: { ...ACCESO, solo_chi_ha_risposto: true }, stato: { haRisposto: true } });
    expect(await enroll(si.deps)).toMatchObject({ tipo: 'aperto' });
    // Senza l'opzione la chat senza risposta si riapre (scelta di Bruno).
    const senza = mondo({ chat: VECCHIA, settings: ACCESO, stato: { haRisposto: false } });
    expect(await enroll(senza.deps)).toMatchObject({ tipo: 'aperto' });
  });

  it("regola pura: un APPUNTAMENTO del bot recente tiene la chat viva; vecchio no", () => {
    const s = {
      waNumber: N0047, ultimoMessaggioMs: ADESSO - 40 * GIORNO, pausata: false, chatGdo: false, lancioInCorso: false,
      botOutcome: 'APPUNTAMENTO', botOutcomeMs: ADESSO - 3 * GIORNO, optOut: false, senzaWhatsapp: false, haRisposto: false,
    };
    expect(motivoChatNonRiapribile(s, { nowMs: ADESSO, giorni: 14 })).toBe('chat_attiva');
    expect(motivoChatNonRiapribile({ ...s, botOutcomeMs: ADESSO - 40 * GIORNO }, { nowMs: ADESSO, giorni: 14 })).toBeNull();
  });

  it("impostazioni: giorni_fermo, riaperture_max_giorno, varianti_riapertura; assenti = come prima", () => {
    expect(parseSettingsDatabase({ attivo: true })).toMatchObject({ riprendiChatDopoGiorni: null, riapertureMaxGiorno: null, variantiRiapertura: null });
    expect(parseSettingsDatabase({ attivo: true, giorni_fermo: 14, riaperture_max_giorno: 10, varianti_riapertura: ['A', 'x'] }))
      .toMatchObject({ riprendiChatDopoGiorni: 14, riapertureMaxGiorno: 10, variantiRiapertura: ['a'] });
    expect(parseSettingsDatabase({ attivo: true, giorni_fermo: 0 }).riprendiChatDopoGiorni).toBeNull();
  });
});

describe("riapri_tutti: scrivere a tutti (PO 12/11/2026)", () => {
  const VECCHIA = { esiste: true as const, conversationId: 900, crmLeadId: 'lead-vecchio', crmFunnel: 'CORSO 10 ORE' };
  const TUTTI = { attivo: true, giorni_fermo: 7, riapri_tutti: true };

  it("assente = come prima; si legge solo il true esplicito", () => {
    expect(parseSettingsDatabase({ attivo: true }).riapriTutti).toBe(false);
    expect(parseSettingsDatabase({ attivo: true, riapri_tutti: 'true' }).riapriTutti).toBe(false);
    expect(parseSettingsDatabase(TUTTI).riapriTutti).toBe(true);
  });

  it.each([
    ['in pausa', { pausata: true }],
    ['di un GDO', { chatGdo: true }],
    ['del lancio rimasta a meta', { lancioInCorso: true }],
    ['scartata dal bot', { botOutcome: 'DA_SCARTARE' }],
  ])("chat %s: si riapre, e si toglie cio' che terrebbe Marta zitta", async (_n, stato) => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: TUTTI, stato });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', ok: true, conversationId: 900, numero: N0047, riaperta: true });
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(1);
    const patch = chiamate.aggiorna[0].patch;
    expect(patch).toMatchObject({ ai_paused_at: null, gdo_agenda_at: null, ai_status: 'active', crm_funnel: FUNNEL_CHAT_DATABASE });
    expect('lancio_fase' in patch).toBe((stato as Partial<StatoChatEsistente>).lancioInCorso === true);
    // Il numero della chat puo' aprire: resta li', `wa_number` non si tocca.
    expect('wa_number' in patch).toBe(false);
  });

  it.each([
    ['opt_out', { optOut: true }],
    ['senza_whatsapp', { senzaWhatsapp: true }],
    ['gia_apertura_bf', { giaAperturaBf: true }],
  ])("%s: resta fuori per sempre anche con riapri_tutti", async (dettaglio, stato) => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: TUTTI, stato });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio });
    expect(chiamate.invia).toHaveLength(0);
    expect(chiamate.aggiorna).toHaveLength(0);
  });

  it("apertura Black Friday gia' ricevuta: fuori anche senza riapri_tutti (mai due volte)", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: { attivo: true, giorni_fermo: 7 }, stato: { giaAperturaBf: true } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'gia_apertura_bf' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("chat viva (ha scritto 3 giorni fa): non si forza, si riprova piu' avanti", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: TUTTI, stato: { pausata: true, ultimoMessaggioMs: ADESSO - 3 * 24 * 3600_000 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'chat_attiva' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it.each([
    ['a riposo (nessun tetto)', { tetti: { [ELIXIR]: 70, [N8061]: 70 } }],
    ['non HIGH', { qualita: qualitaOggi(ADESSO, { [N0047]: 'LOW' }) }],
    ['pieno', { aperture: { [N0047]: 70 } }],
  ])("numero della chat %s: l'apertura parte da un numero del giro e la chat lo segue", async (_n, extra) => {
    const { deps, chiamate, eventi } = mondo({ chat: VECCHIA, settings: TUTTI, ...extra });
    const r = await enroll(deps);
    expect(r).toMatchObject({ tipo: 'aperto', ok: true, conversationId: 900, numero: ELIXIR });
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.invia[0]).toMatchObject({ from: ELIXIR, conversationId: 900 });
    expect(chiamate.aggiorna[0].patch).toMatchObject({ wa_number: ELIXIR });
    expect(chiamate.registra[0]).toMatchObject({ numero: ELIXIR });
    expect(eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)?.payload).toMatchObject({ riaperta: true, numero: ELIXIR, numeroPrima: N0047 });
  });

  it("chat senza numero: parte dal numero meno carico del giro", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: TUTTI, stato: { waNumber: null }, databaseOggi: { [ELIXIR]: 2 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N8061 });
    expect(chiamate.aggiorna[0].patch).toMatchObject({ wa_number: N8061 });
  });

  it("il numero della chat ha gia' il suo scaglione database: si passa al prossimo (carico diviso)", async () => {
    const { deps } = mondo({ chat: VECCHIA, settings: { ...TUTTI, tetto_numero: 3 }, databaseOggi: { [N0047]: 3, [ELIXIR]: 1 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N8061 });
  });

  it("nessun numero puo' aprire: non adesso per tutti (il CRM ferma il giro), niente scritto", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: TUTTI, tetti: {} });
    expect(await enroll(deps)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'nessun_numero' });
    expect(chiamate.aggiorna).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
  });

  it("le regole pure: con `tutti` pausa/GDO/lancio/scarto non fermano, il resto si'", () => {
    const s: StatoChatEsistente = {
      waNumber: N0047, ultimoMessaggioMs: ADESSO - 40 * 24 * 3600_000, pausata: true, chatGdo: true, lancioInCorso: true,
      botOutcome: 'DA_SCARTARE', botOutcomeMs: ADESSO - 40 * 24 * 3600_000, optOut: false, senzaWhatsapp: false, haRisposto: false,
    };
    expect(motivoChatNonRiapribile(s, { nowMs: ADESSO, giorni: 7 })).toBe('pausa_manuale');
    expect(motivoChatNonRiapribile(s, { nowMs: ADESSO, giorni: 7, tutti: true })).toBeNull();
    expect(motivoChatNonRiapribile({ ...s, optOut: true }, { nowMs: ADESSO, giorni: 7, tutti: true })).toBe('opt_out');
    expect(motivoChatNonRiapribile({ ...s, giaAperturaBf: true }, { nowMs: ADESSO, giorni: 7, tutti: true })).toBe('gia_apertura_bf');
    expect(motivoChatNonRiapribile(s, { nowMs: ADESSO, giorni: 7, tutti: true, soloChiHaRisposto: true })).toBe('mai_risposto');
  });
});

describe("pool del CRM: DB_2026_09 al bot (PO 30/11/2026)", () => {
  const VECCHIA = { esiste: true as const, conversationId: 900, crmLeadId: 'lead-vecchio', crmFunnel: 'CORSO 10 ORE' };
  const MARKETING = { attivo: true, giorni_fermo: 7, riapri_tutti: true, tetto_giorno: 50, tetto_numero: 11 };
  const POOL = { ...MARKETING, pool_per_numero: 5 };
  const ARGS_POOL = { ...ARGS, pool: 'DB_2026_09' };

  it("impostazioni: pool_per_numero, pool_numeri, pool_varianti; assenti = pool spento", () => {
    expect(parseSettingsDatabase(MARKETING)).toMatchObject({ poolPerNumero: 0, poolNumeri: null, poolVarianti: null });
    expect(parseSettingsDatabase({ ...POOL, pool_numeri: ['+39 352 0158061'], pool_varianti: ['A', 'zz'] }))
      .toMatchObject({ poolPerNumero: 5, poolNumeri: ['393520158061'], poolVarianti: ['a'] });
    expect(parseSettingsDatabase({ ...POOL, pool_per_numero: -1 }).poolPerNumero).toBe(0);
  });

  it("pool spento (pool_per_numero assente): non si apre, nessuna scrittura", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: MARKETING });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'pool_spento' });
    expect(chiamate.aggiorna).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
  });

  it("la chat si cerca come chat del pool (quella in cui la persona ha risposto per ultima)", async () => {
    const { deps } = mondo({ chat: VECCHIA, settings: POOL });
    const spia = vi.spyOn(deps, 'chatDelNumero');
    await enroll(deps, ARGS_POOL);
    expect(spia).toHaveBeenCalledWith(ARGS.phone, { pool: true });
    await enroll(deps);
    expect(spia).toHaveBeenLastCalledWith(ARGS.phone, undefined);
  });

  it("apre dal numero della chat, segna il pool nell'evento e NON guarda i tetti del marketing", async () => {
    // Marketing pieno: 50 aperture oggi, 11 per ogni numero, quota riaperture a zero.
    const pieno = { [ELIXIR]: 11, [N8061]: 11, [N0047]: 11, [P]: 17 };
    const { deps, chiamate, eventi } = mondo({ chat: VECCHIA, settings: { ...POOL, riaperture_max_giorno: 0 }, databaseOggi: pieno });
    const r = await enroll(deps, ARGS_POOL);
    expect(r).toMatchObject({ tipo: 'aperto', ok: true, conversationId: 900, numero: N0047, riaperta: true });
    expect(chiamate.creaChat).toHaveLength(0);
    const patch = chiamate.aggiorna[0].patch;
    expect(patch).toMatchObject({ crm_funnel: FUNNEL_CHAT_DATABASE, crm_lead_id: 'lead-1' });
    expect('wa_number' in patch).toBe(false);
    expect(eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)?.payload).toMatchObject({ pool: 'DB_2026_09', riaperta: true, numero: N0047 });
  });

  it("il marketing resta com'era: le aperture del pool non gli tolgono posto, e il suo evento non ha `pool`", async () => {
    const { deps, eventi } = mondo({ chat: VECCHIA, settings: POOL, poolOggi: { [ELIXIR]: 5, [N8061]: 5, [N0047]: 5, [P]: 5 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: N0047 });
    expect('pool' in eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)!.payload).toBe(false);
    const pieno = mondo({ chat: VECCHIA, settings: POOL, databaseOggi: { [ELIXIR]: 20, [N8061]: 20, [N0047]: 10 } });
    expect(await enroll(pieno.deps)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'tetto_giorno' });
  });

  it.each([
    ['pieno per il pool', { poolOggi: { [N0047]: 5 } }],
    ['non HIGH', { qualita: qualitaOggi(ADESSO, { [N0047]: 'MEDIUM' }) }],
    ['a riposo', { tetti: { [ELIXIR]: 70, [N8061]: 70 } }],
    ['fuori da pool_numeri', { settings: { ...POOL, pool_numeri: [ELIXIR] } }],
  ])("numero della chat %s: non adesso SOLO per questo lead, mai un altro numero, wa_number intatto", async (_n, extra) => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: POOL, ...extra });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'numero_chat_non_disponibile' });
    expect(chiamate.aggiorna).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
  });

  it("per il marketing con riapri_tutti la chat segue ancora un altro numero (come prima)", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: POOL, databaseOggi: { [N0047]: 11 } });
    expect(await enroll(deps)).toMatchObject({ tipo: 'aperto', numero: ELIXIR });
    expect(chiamate.aggiorna[0].patch).toMatchObject({ wa_number: ELIXIR });
  });

  it.each([
    ['pausa_manuale', { pausata: true }],
    ['chat_gdo', { chatGdo: true }],
    ['scartata_dal_bot', { botOutcome: 'DA_SCARTARE' }],
  ])("%s: per il pool riapri_tutti non vale, rifiuto", async (dettaglio, stato) => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: POOL, stato });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("una chat gia' aperta dal database: rifiuto con il suo dettaglio (la persona la lavora gia' il bot)", async () => {
    const { deps } = mondo({ chat: { esiste: true, conversationId: 901, crmLeadId: 'altro', crmFunnel: FUNNEL_CHAT_DATABASE }, settings: POOL });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'gia_aperta_dal_database' });
  });

  it("varianti: pool_varianti, poi varianti_riapertura", async () => {
    for (let id = 0; id < 5; id++) {
      const a = mondo({ chat: { ...VECCHIA, conversationId: 900 + id }, settings: { ...POOL, pool_varianti: ['a'], varianti_riapertura: ['b'] } });
      expect(await enroll(a.deps, ARGS_POOL)).toMatchObject({ tipo: 'aperto', variante: 'a' });
      const b = mondo({ chat: { ...VECCHIA, conversationId: 900 + id }, settings: { ...POOL, varianti_riapertura: ['b'] } });
      expect(await enroll(b.deps, ARGS_POOL)).toMatchObject({ tipo: 'aperto', variante: 'b' });
    }
  });

  it("solo chi aveva risposto, anche senza solo_chi_ha_risposto nelle impostazioni", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: POOL, stato: { haRisposto: false } });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'mai_risposto' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it.each([
    ['opt_out', { optOut: true }],
    ['senza_whatsapp', { senzaWhatsapp: true }],
  ])("%s: fuori anche dal pool", async (dettaglio, stato) => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: POOL, stato });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("chat viva: si riprova piu' avanti", async () => {
    const { deps } = mondo({ chat: VECCHIA, settings: POOL, stato: { ultimoMessaggioMs: ADESSO - 2 * 24 * 3600_000 } });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva' });
  });

  it("nessuna chat col bot: niente apertura a freddo, rifiuto definitivo", async () => {
    const { deps, chiamate } = mondo({ chat: { esiste: false }, settings: POOL });
    expect(await enroll(deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'pool_senza_chat' });
    expect(chiamate.creaChat).toHaveLength(0);
  });

  it("fuori fascia: vale anche per il pool", async () => {
    const notte = mondo({ chat: VECCHIA, settings: POOL, nowMs: Date.parse('2026-11-12T23:30:00+01:00') });
    expect(await enroll(notte.deps, ARGS_POOL)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'fuori_fascia' });
  });
});

describe('freno della qualita (titolare 30/11/2026)', () => {
  const FERMO: StatoFreno = { attivo: true, dal: '2026-11-12', motivo: '4 numeri LOW su 7' };
  it.each([
    ['marketing', ARGS],
    ['pool', { ...ARGS, pool: 'DB_2026_09' }],
    ['pool 3NR', { ...ARGS, pool: 'DB_3NR_2026_10' }],
  ])('fermo attivo: %s non aperto (freno_qualita), niente chat, niente Twilio', async (_n, args) => {
    const { deps, chiamate, eventi } = mondo({ freno: FERMO, settings: { attivo: true, pool_per_numero: 5 } });
    const r = await enroll(deps, args);
    expect(r).toEqual({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'freno_qualita' });
    expect(chiamate.chatDelNumero).toBe(0);
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
    expect(chiamate.approvato).toHaveLength(0);
    expect(eventi[0].payload).toMatchObject({ dettaglio: 'freno_qualita', frenoDal: '2026-11-12' });
  });
  it('fermo spento: si apre come sempre', async () => {
    const { deps } = mondo({ freno: { attivo: false, dal: null, motivo: null } });
    expect((await enroll(deps)).tipo).toBe('aperto');
  });
  it('freno illeggibile: non si apre (fallisce chiuso)', async () => {
    const { deps, chiamate } = mondo({ freno: null });
    expect(await enroll(deps)).toEqual({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'freno_illeggibile' });
    expect(chiamate.invia).toHaveLength(0);
  });
  it('interruttore `freno.disattivato`: il fermo non si applica', async () => {
    const { deps } = mondo({ freno: FERMO, settings: { attivo: true, freno: { disattivato: true } } });
    expect((await enroll(deps)).tipo).toBe('aperto');
  });
  it('database spento: resta `spento` anche col fermo', async () => {
    const { deps } = mondo({ freno: FERMO, settings: { attivo: false } });
    expect(await enroll(deps)).toMatchObject({ dettaglio: 'spento' });
  });
});

describe("pool 3NR: quota composta e apertura dedicata (titolare 30/11/2026)", () => {
  const VECCHIA = { esiste: true as const, conversationId: 900, crmLeadId: 'lead-vecchio', crmFunnel: 'CORSO 10 ORE' };
  const QUOTE = { DB_2026_09: 3, DB_3NR_2026_10: 2 };
  const BASE = { attivo: true, giorni_fermo: 7, riapri_tutti: true, tetto_giorno: 50, tetto_numero: 11, pool_per_numero: 5 };
  const ACCESO = { ...BASE, pool_quote: QUOTE, pool_3nr_attivo: true };
  const SETT = { ...ARGS, pool: 'DB_2026_09' };
  const TRE = { ...ARGS, pool: 'DB_3NR_2026_10' };
  const SID3 = 'HX3nr';
  beforeEach(() => { vi.stubEnv('DATABASE_OPENING_SID_3NR', SID3); });

  it("impostazioni: pool_quote e pool_3nr_attivo; quota del numero con e senza 3NR pronto", () => {
    const s = parseSettingsDatabase(ACCESO);
    expect(s).toMatchObject({ poolQuote: QUOTE, pool3nrAttivo: true });
    expect(parseSettingsDatabase(BASE)).toMatchObject({ poolQuote: null, pool3nrAttivo: false });
    expect(quotaPoolSulNumero(s, 'DB_2026_09', true)).toEqual({ quota: 3, totale: 5 });
    expect(quotaPoolSulNumero(s, 'DB_3NR_2026_10', true)).toEqual({ quota: 2, totale: 5 });
    // 3NR non pronto su quel numero: settembre si prende tutto.
    expect(quotaPoolSulNumero(s, 'DB_2026_09', false)).toEqual({ quota: 5, totale: 5 });
    expect(quotaPoolSulNumero(s, 'DB_3NR_2026_10', false)).toEqual({ quota: 0, totale: 5 });
    // Senza pool_quote: come prima, e il 3NR resta a zero.
    const vecchio = parseSettingsDatabase(BASE);
    expect(quotaPoolSulNumero(vecchio, 'DB_2026_09', true)).toEqual({ quota: 5, totale: 5 });
    expect(quotaPoolSulNumero(vecchio, 'DB_3NR_2026_10', true)).toEqual({ quota: 0, totale: 5 });
    expect(ePool3nr('DB_3NR_2026_10')).toBe(true);
    expect(ePool3nr('DB_2026_09')).toBe(false);
  });

  it.each([
    ['interruttore spento', { ...BASE, pool_quote: QUOTE }, SID3],
    ['SID assente', ACCESO, ''],
  ])("3NR con %s: non adesso, nessuna scrittura", async (_n, settings, sid) => {
    vi.stubEnv('DATABASE_OPENING_SID_3NR', sid);
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'pool_3nr_spento' });
    expect(chiamate.aggiorna).toHaveLength(0);
    expect(chiamate.invia).toHaveLength(0);
  });

  it("3NR con chat: riapre dal suo numero con il SOLO template dedicato, anche chat del GDO, in pausa e mai risposto", async () => {
    const { deps, chiamate, eventi } = mondo({
      chat: VECCHIA, settings: ACCESO, stato: { chatGdo: true, haRisposto: false, pausata: true },
    });
    const r = await enroll(deps, TRE);
    expect(r).toMatchObject({ tipo: 'aperto', ok: true, variante: '3nr', numero: N0047, riaperta: true });
    expect(chiamate.invia[0]).toMatchObject({ sid: SID3, etichetta: 'Apertura database 3nr' });
    expect(chiamate.invia[0].testo).toBe(testoApertura3nr('Giulia'));
    expect(chiamate.aggiorna[0].patch).toMatchObject({ gdo_agenda_at: null, ai_paused_at: null });
    expect('wa_number' in chiamate.aggiorna[0].patch).toBe(false);
    expect(eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)?.payload).toMatchObject({ pool: 'DB_3NR_2026_10', variante: '3nr', sid: SID3 });
  });

  it("3NR: opt-out e numero senza WhatsApp restano fuori", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: ACCESO, stato: { optOut: true } });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio: 'opt_out' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("3NR senza chat: chat nuova sul numero HIGH meno carico (fra quelli con il 3NR approvato)", async () => {
    const { deps, chiamate } = mondo({
      chat: { esiste: false }, settings: ACCESO,
      poolOggiBucket: { [ELIXIR]: { DB_2026_09: 2 }, [N8061]: { DB_3NR_2026_10: 1 } },
      qualita: qualitaOggi(ADESSO, { [N0047]: 'MEDIUM' }),
      approvati: { [ELIXIR]: [SID3], [N8061]: [SID3], [N0047]: [SID3], [P]: [] },
    });
    const r = await enroll(deps, TRE);
    expect(r).toMatchObject({ tipo: 'aperto', variante: '3nr', numero: N8061 });
    expect(chiamate.creaChat[0]).toMatchObject({ mittente: N8061 });
  });

  it("3NR: template non approvato sull'account del numero della chat = non adesso solo per lui", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: ACCESO, approvati: { [N0047]: [SID.a] } });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'numero_chat_non_disponibile' });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("3NR senza chat e nessun account approvato: non adesso per tutti", async () => {
    const { deps } = mondo({ chat: { esiste: false }, settings: ACCESO, approvati: {} });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_non_aperto', dettaglio: 'nessun_numero' });
  });

  it("3NR: la sua quota di 2 sul numero", async () => {
    const { deps } = mondo({ chat: VECCHIA, settings: ACCESO, poolOggiBucket: { [N0047]: { DB_3NR_2026_10: 2 } } });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'numero_chat_non_disponibile' });
  });

  it("settembre: 3 quando il 3NR e' pronto sul numero, 5 quando non lo e'", async () => {
    const pronto = mondo({ chat: VECCHIA, settings: ACCESO, poolOggiBucket: { [N0047]: { DB_2026_09: 3 } } });
    expect(await enroll(pronto.deps, SETT)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'numero_chat_non_disponibile' });
    const nonApprovato = mondo({
      chat: VECCHIA, settings: ACCESO, poolOggiBucket: { [N0047]: { DB_2026_09: 3 } }, approvati: { [N0047]: [SID.a, SID.b, SID.c, SID.d] },
    });
    expect(await enroll(nonApprovato.deps, SETT)).toMatchObject({ tipo: 'aperto', numero: N0047 });
    const spento = mondo({ chat: VECCHIA, settings: { ...ACCESO, pool_3nr_attivo: false }, poolOggiBucket: { [N0047]: { DB_2026_09: 4 } } });
    const r = await enroll(spento.deps, SETT);
    expect(r).toMatchObject({ tipo: 'aperto' });
    expect((r as { variante: string }).variante).not.toBe('3nr');
    const pieno = mondo({ chat: VECCHIA, settings: { ...ACCESO, pool_3nr_attivo: false }, poolOggiBucket: { [N0047]: { DB_2026_09: 5 } } });
    expect(await enroll(pieno.deps, SETT)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'numero_chat_non_disponibile' });
  });

  it("il totale resta 5 anche se il 3NR si accende dopo che settembre ha fatto 5", async () => {
    const { deps } = mondo({ chat: VECCHIA, settings: ACCESO, poolOggiBucket: { [N0047]: { DB_2026_09: 5 } } });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'numero_chat_non_disponibile' });
  });

  it("settembre senza pool_quote: resta come oggi (5 a numero, varianti del pool, nessuna verifica 3NR)", async () => {
    const { deps, chiamate } = mondo({ chat: VECCHIA, settings: { ...BASE, pool_varianti: ['a'] }, poolOggi: { [N0047]: 4 } });
    expect(await enroll(deps, SETT)).toMatchObject({ tipo: 'aperto', variante: 'a' });
    expect(chiamate.approvato.some(([sid]) => sid === SID3)).toBe(false);
  });

  it("nota per Marta e congedo riconoscono la variante 3nr", () => {
    expect(varianteDaTemplateSid(SID3)).toBe('3nr');
    expect(tuttiISidDatabase()).toContain(SID3);
    expect(databaseContextNote({ variante: '3nr', offertaBfNelPrompt: false })).toMatch(/APPUNTAMENTO MANCATO/);
  });
});

describe("pool 3NR: test A/B con l'apertura a domanda aperta e nota per Marta (titolare 30/11/2026)", () => {
  const VECCHIA = { esiste: true as const, conversationId: 900, crmLeadId: 'lead-vecchio', crmFunnel: 'CORSO 10 ORE' };
  const ACCESO = {
    attivo: true, giorni_fermo: 7, riapri_tutti: true, tetto_giorno: 50, tetto_numero: 11, pool_per_numero: 5,
    pool_quote: { DB_2026_09: 3, DB_3NR_2026_10: 2 }, pool_3nr_attivo: true,
  };
  const TRE = { ...ARGS, pool: 'DB_3NR_2026_10' };
  const SID3 = 'HX3nr';
  const SIDQ = 'HX3nrDomanda';
  const TUTTI = [ELIXIR, N8061, N0047, P];
  beforeEach(() => {
    vi.stubEnv('DATABASE_OPENING_SID_3NR', SID3);
    vi.stubEnv('DATABASE_OPENING_SID_3NR_DOMANDA', SIDQ);
  });

  it("scelta stabile per chat, meta' e meta'; senza domanda pronta sempre 3nr", () => {
    expect(scegliVariante3nr(900, true)).toBe('3nr');
    expect(scegliVariante3nr(901, true)).toBe('3nr_domanda');
    expect(scegliVariante3nr(901, false)).toBe('3nr');
  });

  it("domanda approvata su tutti i numeri: le chat dispari la ricevono, col suo SID e testo, e l'evento lo registra", async () => {
    const { deps, chiamate, eventi } = mondo({ chat: { ...VECCHIA, conversationId: 901 }, settings: ACCESO });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'aperto', variante: '3nr_domanda' });
    expect(chiamate.invia[0]).toMatchObject({ sid: SIDQ, etichetta: 'Apertura database 3nr_domanda' });
    expect(chiamate.invia[0].testo).toBe(testoApertura3nrDomanda('Giulia'));
    expect(eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)?.payload).toMatchObject({ variante: '3nr_domanda', sid: SIDQ });
    const pari = mondo({ chat: VECCHIA, settings: ACCESO });
    expect(await enroll(pari.deps, TRE)).toMatchObject({ tipo: 'aperto', variante: '3nr' });
    expect(pari.chiamate.invia[0]).toMatchObject({ sid: SID3 });
  });

  it("domanda non approvata anche su un solo numero del pool: parte solo la v1", async () => {
    const approvati = Object.fromEntries(TUTTI.map((n) => [n, n === ELIXIR ? [SID3] : [SID3, SIDQ]]));
    const { deps, chiamate } = mondo({ chat: { ...VECCHIA, conversationId: 901 }, settings: ACCESO, approvati });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'aperto', variante: '3nr' });
    expect(chiamate.invia[0]).toMatchObject({ sid: SID3 });
  });

  it("senza env della domanda: solo la v1", async () => {
    vi.stubEnv('DATABASE_OPENING_SID_3NR_DOMANDA', '');
    const { deps } = mondo({ chat: { ...VECCHIA, conversationId: 901 }, settings: ACCESO });
    expect(await enroll(deps, TRE)).toMatchObject({ tipo: 'aperto', variante: '3nr' });
  });

  it("la domanda si riconosce dal SID (nota e congedo) ed e' nello sblocco MARKETING", () => {
    expect(varianteDaTemplateSid(SIDQ)).toBe('3nr_domanda');
    expect(tuttiISidDatabase()).toEqual(expect.arrayContaining([SID3, SIDQ]));
  });

  it("nota per Marta: riprende la conversazione e la qualifica anche dopo un pulsante, stavolta ci teniamo, mai colpe", () => {
    for (const variante of ['3nr', '3nr_domanda'] as const) {
      const nota = databaseContextNote({ variante, offertaBfNelPrompt: false });
      expect(nota).toMatch(/RIPRENDI LA CONVERSAZIONE PRIMA DI FISSARE/);
      expect(nota).toMatch(/qualifica breve come da manuale/);
      expect(nota).toMatch(/stavolta ci teniamo che si svolga/);
      expect(nota).toMatch(/MAI colpevolizzarla/);
      expect(nota).toMatch(/mai \"se ti va\"/);
    }
    expect(databaseContextNote({ variante: '3nr', offertaBfNelPrompt: false })).toMatch(/Fissiamone uno nuovo.*NON fissare subito/);
    expect(databaseContextNote({ variante: '3nr_domanda', offertaBfNelPrompt: false })).toMatch(/parti dalla sua risposta/);
  });
});

describe("pool da un altro numero: prova fino al 5/12/2026 (titolare 01/12/2026)", () => {
  const VECCHIA = { esiste: true as const, conversationId: 900, crmLeadId: 'lead-vecchio', crmFunnel: 'CORSO 10 ORE' };
  const N0042 = 'whatsapp:+393520000042';
  const FINO = '2026-12-05T23:59:59+01:00';
  const PROVA = {
    attivo: true, giorni_fermo: 7, riapri_tutti: true, tetto_giorno: 50, tetto_numero: 11, pool_per_numero: 5,
    pool_quote: { DB_2026_09: 3, DB_3NR_2026_10: 2 }, pool_3nr_attivo: true,
    pool_numeri: [ELIXIR, N8061, N0047, P], pool_altro_numero_fino: FINO,
  };
  const SETT = { ...ARGS, pool: 'DB_2026_09' };
  const TRE = { ...ARGS, pool: 'DB_3NR_2026_10' };
  const SID3 = 'HX3nr';
  const IL_3 = Date.parse('2026-12-03T10:00:00+01:00');
  beforeEach(() => { vi.stubEnv('DATABASE_OPENING_SID_3NR', SID3); });
  const conNumeri = (deps: DepsDatabase) => { deps.numeri = () => [ELIXIR, N8061, N0047, P, N0042]; return deps; };

  it("impostazioni: la data si legge, assente o sporca = spenta, e la prova vale fino alla scadenza", () => {
    const s = parseSettingsDatabase(PROVA);
    expect(s.poolAltroNumeroFinoMs).toBe(Date.parse(FINO));
    expect(poolAltroNumeroAcceso(s, IL_3)).toBe(true);
    expect(poolAltroNumeroAcceso(s, Date.parse('2026-12-06T00:00:01+01:00'))).toBe(false);
    expect(parseSettingsDatabase({ ...PROVA, pool_altro_numero_fino: 'boh' }).poolAltroNumeroFinoMs).toBeNull();
    expect(parseSettingsDatabase({ attivo: true }).poolAltroNumeroFinoMs).toBeNull();
  });

  it("numero della chat pieno per il bucket: apre dal numero HIGH meno carico, la chat passa li' e l'evento lo segna", async () => {
    const { deps, chiamate, eventi } = mondo({
      nowMs: IL_3, chat: VECCHIA, settings: PROVA,
      poolOggiBucket: { [N0047]: { DB_2026_09: 3 }, [ELIXIR]: { DB_2026_09: 2 }, [N8061]: { DB_2026_09: 1 }, [P]: { DB_2026_09: 3, DB_3NR_2026_10: 2 } },
    });
    const r = await enroll(conNumeri(deps), SETT);
    expect(r).toMatchObject({ tipo: 'aperto', ok: true, conversationId: 900, numero: N8061, riaperta: true });
    expect(chiamate.creaChat).toHaveLength(0);
    expect(chiamate.aggiorna[0].patch).toMatchObject({ wa_number: N8061, crm_funnel: FUNNEL_CHAT_DATABASE });
    expect(chiamate.invia[0]).toMatchObject({ from: N8061 });
    expect(eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)?.payload)
      .toMatchObject({ pool: 'DB_2026_09', numero: N8061, numeroDiverso: true, numeroPrima: N0047 });
  });

  it("numero della chat libero: resta il suo anche se un altro e' meno carico", async () => {
    const { deps, chiamate, eventi } = mondo({
      nowMs: IL_3, chat: VECCHIA, settings: PROVA, poolOggiBucket: { [N0047]: { DB_2026_09: 2 } },
    });
    expect(await enroll(conNumeri(deps), SETT)).toMatchObject({ tipo: 'aperto', numero: N0047 });
    expect('wa_number' in chiamate.aggiorna[0].patch).toBe(false);
    expect('numeroDiverso' in eventi.find((e) => e.type === EVENTO_DATABASE_APERTURA)!.payload).toBe(false);
  });

  it("numero della chat non HIGH: parte da un altro numero", async () => {
    const { deps } = mondo({ nowMs: IL_3, chat: VECCHIA, settings: PROVA, qualita: qualitaOggi(IL_3, { [N0047]: 'MEDIUM' }) });
    const r = await enroll(conNumeri(deps), SETT);
    expect(r).toMatchObject({ tipo: 'aperto' });
    expect((r as { numero: string }).numero).not.toBe(N0047);
  });

  it("numero della chat a riposo: parte da un altro numero", async () => {
    const { deps } = mondo({ nowMs: IL_3, chat: VECCHIA, settings: PROVA, tetti: { [ELIXIR]: 70, [N8061]: 70, [P]: 15 } });
    const r = await enroll(conNumeri(deps), SETT);
    expect(r).toMatchObject({ tipo: 'aperto' });
    expect((r as { numero: string }).numero).not.toBe(N0047);
  });

  it("numero della chat fuori da pool_numeri: parte da uno dei numeri del pool", async () => {
    const { deps } = mondo({ nowMs: IL_3, chat: VECCHIA, settings: { ...PROVA, pool_numeri: [ELIXIR] } });
    expect(await enroll(conNumeri(deps), SETT)).toMatchObject({ tipo: 'aperto', numero: ELIXIR });
  });

  it("lo 0042 mai: fuori da pool_numeri, anche se e' il meno carico e gli altri sono pieni", async () => {
    const pieni = { [N0047]: { DB_2026_09: 3 }, [ELIXIR]: { DB_2026_09: 3 }, [N8061]: { DB_2026_09: 3 }, [P]: { DB_2026_09: 3 } };
    const { deps, chiamate } = mondo({ nowMs: IL_3, chat: VECCHIA, settings: PROVA, poolOggiBucket: pieni });
    expect(await enroll(conNumeri(deps), SETT)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'numero_chat_non_disponibile' });
    expect(chiamate.invia).toHaveLength(0);
    expect(chiamate.aggiorna).toHaveLength(0);
    expect(chiamate.approvato.some(([, n]) => n === N0042)).toBe(false);
    const libero = mondo({ nowMs: IL_3, chat: VECCHIA, settings: PROVA, poolOggiBucket: { [N0047]: { DB_2026_09: 3 } } });
    const r = await enroll(conNumeri(libero.deps), SETT);
    expect(r).toMatchObject({ tipo: 'aperto' });
    expect((r as { numero: string }).numero).not.toBe(N0042);
  });

  it("quota per bucket: un 3NR con la chat piena va dove c'e' posto per il 3NR, col template 3NR approvato su quel numero", async () => {
    const { deps, chiamate } = mondo({
      nowMs: IL_3, chat: VECCHIA, settings: PROVA,
      poolOggiBucket: { [N0047]: { DB_3NR_2026_10: 2 }, [ELIXIR]: { DB_3NR_2026_10: 2 }, [N8061]: { DB_2026_09: 3, DB_3NR_2026_10: 1 } },
      approvati: { [N0047]: [SID3], [ELIXIR]: [SID3], [N8061]: [SID3], [P]: [] },
    });
    const r = await enroll(conNumeri(deps), TRE);
    expect(r).toMatchObject({ tipo: 'aperto', variante: '3nr', numero: N8061 });
    expect(chiamate.invia[0]).toMatchObject({ sid: SID3, from: N8061 });
    expect(chiamate.aggiorna[0].patch).toMatchObject({ wa_number: N8061 });
  });

  it("dopo la scadenza (o senza la chiave): torna il solo numero della chat", async () => {
    const pieno = { [N0047]: { DB_2026_09: 3 } };
    const dopo = mondo({ nowMs: Date.parse('2026-12-07T10:00:00+01:00'), chat: VECCHIA, settings: PROVA, poolOggiBucket: pieno });
    expect(await enroll(conNumeri(dopo.deps), SETT)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'numero_chat_non_disponibile' });
    const { pool_altro_numero_fino: _scaduta, ...senza } = PROVA;
    const senzaChiave = mondo({ nowMs: IL_3, chat: VECCHIA, settings: senza, poolOggiBucket: pieno });
    expect(await enroll(conNumeri(senzaChiave.deps), SETT)).toMatchObject({ tipo: 'rifiuto', dettaglio: 'numero_chat_non_disponibile' });
    expect(senzaChiave.chiamate.invia).toHaveLength(0);
  });

  it.each([
    ['pausa_manuale', { pausata: true }],
    ['chat_gdo', { chatGdo: true }],
    ['opt_out', { optOut: true }],
    ['senza_whatsapp', { senzaWhatsapp: true }],
  ])("le regole della chat del pool restano: %s = rifiuto anche nella prova", async (dettaglio, stato) => {
    const { deps, chiamate } = mondo({ nowMs: IL_3, chat: VECCHIA, settings: PROVA, stato, poolOggiBucket: { [N0047]: { DB_2026_09: 3 } } });
    expect(await enroll(conNumeri(deps), SETT)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_esistente', dettaglio });
    expect(chiamate.invia).toHaveLength(0);
  });

  it("chat viva: si riprova piu' avanti anche nella prova", async () => {
    const { deps } = mondo({ nowMs: IL_3, chat: VECCHIA, settings: PROVA, stato: { ultimoMessaggioMs: IL_3 - 2 * 24 * 3600_000 } });
    expect(await enroll(conNumeri(deps), SETT)).toMatchObject({ tipo: 'rifiuto', motivo: 'database_chat_attiva', dettaglio: 'chat_attiva' });
  });

  it("il marketing non cambia: la chiave vale solo per il pool", async () => {
    const { deps } = mondo({ nowMs: IL_3, chat: VECCHIA, settings: { ...PROVA, riapri_tutti: false }, databaseOggi: { [N0047]: 11 } });
    expect(await enroll(conNumeri(deps))).toMatchObject({ tipo: 'rifiuto', dettaglio: 'numero_chat_non_disponibile' });
  });
});
