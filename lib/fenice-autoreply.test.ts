import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { shouldAutoReply, shouldReopen, revocaCongedoLancio, shouldAdoptInbound, nextUnansweredInboundIndex, lastIsUnansweredInbound, isOrphanedReplyingLock, REPLYING_ORPHAN_MS, canSendOutcome, drainMarioReplies, isLockStale, LOCK_TTL_MS, shouldSendGdoVideo, martaSidsFromEnv, isSoloPresaDAtto, serveRedrive } from './fenice-autoreply';

vi.mock('./mario', () => ({ generateMarioReply: vi.fn(), GDO_CONTEXT_NOTE: 'CONTESTO-GDO' }));
vi.mock('./twilio', () => ({ sendFreeText: vi.fn(async () => ({ sid: 'SM_fake', status: 'queued' })) }));
vi.mock('./bot-report', () => ({ generateBotReport: vi.fn(async () => ({})) }));
// Le ore occupate vengono dal CRM con una fetch: qui niente CRM, Mario va senza il blocco.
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
// Il link della live sta in `app_settings`: qui vale il valore di default, i test che
// servono il caso "link assente" lo sovrascrivono con `mockResolvedValueOnce`.
vi.mock('./lancio-settings', () => ({
  getLancioSettings: vi.fn(async () => ({
    attivo: true, pulsanteAttivo: false, zoomLink: null,
    videoLiveLink: 'https://corso.feniceacademy.it/live-webdev-2026', offertaDelMeseLink: null,
    eventoAt: '2026-10-05T21:00:00+02:00', blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0,
  })),
}));

// Scadenza e posti del Black Friday stanno in `app_settings`: qui il default e' "chiavi assenti".
vi.mock('./black-friday', async (orig) => ({
  ...(await orig<typeof import('./black-friday')>()),
  leggiSettingsBlackFriday: vi.fn(async () => ({ scadenza: null, posti: null })),
}));

// Offerta BF ai lead evergreen (PO 10/11/2026): interruttore in `app_settings`, qui spento
// di default; i test del blocco dedicato lo accendono.
vi.mock('./offerta-bf-evergreen', async (orig) => ({
  ...(await orig<typeof import('./offerta-bf-evergreen')>()),
  leggiSettingsOffertaBfEvergreen: vi.fn(async () => ({ interruttore: null, scadenza: null, posti: null })),
}));

import { generateMarioReply, GDO_CONTEXT_NOTE } from './mario';
import { leggiSettingsOffertaBfEvergreen } from './offerta-bf-evergreen';
import { leggiOreOccupate } from './ore-occupate';
import { sendOutcome, inviaNotaAlCrm, registraEsitoSenzaLeadId } from './bot-outcome';
import { NOTA_VIDEO, NOTA_NOEMI } from './gdo-context-note';
import { OPENING_ENV_KEYS, personaForConversation, notaNomeMarta } from './persona';
import { eseguiTurnoLancio } from './lancio-turno';
import { getLancioSettings } from './lancio-settings';
import { TESTO_POSTO_BLOCCATO } from './lancio-fase';
import { NOTA_PRIMO_CONTATTO } from './primo-contatto-note';
import { NOTA_LANCIO_NIENTE_PASSAGGIO } from './lancio-followup';
import { sendFreeText } from './twilio';
import { gdoVideoText } from './gdo-agenda';
import { DOMANDA_1, DOMANDA_2 } from './gdo-warmup';
import { TESTO_DATA_DA_VERIFICARE } from './bot-outcome-rules';
import { computeBookingDays } from './booking-slots';
import { romeOffset } from './rome-time';
import { giorniSpostamento, TESTO_SPOSTAMENTO_NON_FATTO, TESTO_SPOSTAMENTO_PASSATO_AI_COLLEGHI } from './gdo-spostamento';

/** Il primo giorno prenotabile da adesso, alle 15:00 ora di Roma: una data che la
 *  guardia accetta qualunque giorno girino i test. */
function domaniAlle15(): string {
  const { day1 } = computeBookingDays(new Date(), []);
  return `${day1.date}T15:00:00${romeOffset(new Date(`${day1.date}T12:00:00Z`))}`;
}

describe('shouldAutoReply', () => {
  const ok = { toMatchesFenice: true, autoReplyOn: true, aiOwner: 'mario', aiStatus: 'active' };
  it('vero quando tutte le condizioni valgono (active)', () => {
    expect(shouldAutoReply(ok)).toBe(true);
  });
  it('vero anche se sta già rispondendo (replying) — il lock serializza', () => {
    expect(shouldAutoReply({ ...ok, aiStatus: 'replying' })).toBe(true);
  });
  it('falso se il numero non è Fenice', () => {
    expect(shouldAutoReply({ ...ok, toMatchesFenice: false })).toBe(false);
  });
  it('falso se lo switch è spento', () => {
    expect(shouldAutoReply({ ...ok, autoReplyOn: false })).toBe(false);
  });
  it('falso se non è gestita da Mario', () => {
    expect(shouldAutoReply({ ...ok, aiOwner: null })).toBe(false);
  });
  it('falso se handed_off o booked', () => {
    expect(shouldAutoReply({ ...ok, aiStatus: 'handed_off' })).toBe(false);
    expect(shouldAutoReply({ ...ok, aiStatus: 'booked' })).toBe(false);
  });
});

describe('nextUnansweredInboundIndex', () => {
  it('nessun messaggio -> -1', () => {
    expect(nextUnansweredInboundIndex([])).toBe(-1);
  });
  it('solo outbound (apertura) -> -1', () => {
    expect(nextUnansweredInboundIndex([{ direction: 'out', body: 'ciao' }])).toBe(-1);
  });
  it('primo inbound dopo l ultimo outbound', () => {
    const rows = [
      { direction: 'out', body: 'apertura' },
      { direction: 'in', body: 'msg1' },
      { direction: 'in', body: 'msg2' },
    ];
    expect(nextUnansweredInboundIndex(rows)).toBe(1);
  });
  it('tutti gli inbound già risposti -> -1', () => {
    const rows = [
      { direction: 'out', body: 'apertura' },
      { direction: 'in', body: 'msg1' },
      { direction: 'out', body: 'risposta1' },
    ];
    expect(nextUnansweredInboundIndex(rows)).toBe(-1);
  });
  it('inbound nuovo dopo una risposta', () => {
    const rows = [
      { direction: 'in', body: 'msg1' },
      { direction: 'out', body: 'risposta1' },
      { direction: 'in', body: 'msg2' },
    ];
    expect(nextUnansweredInboundIndex(rows)).toBe(2);
  });
});

describe('lastIsUnansweredInbound', () => {
  it('(a) ultimo messaggio inbound dopo un outbound → true', () => {
    const rows = [
      { direction: 'out', body: 'apertura' },
      { direction: 'in', body: 'risposta lead' },
    ];
    expect(lastIsUnansweredInbound(rows)).toBe(true);
  });
  it('(b) ultimo messaggio outbound → false', () => {
    const rows = [
      { direction: 'out', body: 'apertura' },
      { direction: 'in', body: 'msg1' },
      { direction: 'out', body: 'risposta bot' },
    ];
    expect(lastIsUnansweredInbound(rows)).toBe(false);
  });
  it('(c) array vuoto → false', () => {
    expect(lastIsUnansweredInbound([])).toBe(false);
  });
  it('(d) solo inbound senza outbound → true', () => {
    const rows = [
      { direction: 'in', body: 'primo messaggio lead' },
    ];
    expect(lastIsUnansweredInbound(rows)).toBe(true);
  });
});

describe('isOrphanedReplyingLock', () => {
  const NOW = 1_000_000_000_000; // ms epoch, arbitrary fixed point
  const OLD = NOW - REPLYING_ORPHAN_MS - 1; // >10 min ago → orfano
  const RECENT = NOW - REPLYING_ORPHAN_MS + 1; // <10 min ago → in corso

  it('(a) status active → false', () => {
    expect(isOrphanedReplyingLock('active', OLD, NOW)).toBe(false);
  });
  it('(b) replying + inbound recente (<10min) → false', () => {
    expect(isOrphanedReplyingLock('replying', RECENT, NOW)).toBe(false);
  });
  it('(c) replying + inbound vecchio (>10min) → true', () => {
    expect(isOrphanedReplyingLock('replying', OLD, NOW)).toBe(true);
  });
  it('(d) replying + lastInboundAtMs null → false', () => {
    expect(isOrphanedReplyingLock('replying', null, NOW)).toBe(false);
  });
});

describe('serveRedrive: il re-drive e una rete, non un ciclo', () => {
  const now = Date.UTC(2026, 7, 7, 12, 0, 0);
  const MAX = 5 * 86400_000;
  const h = (n: number) => now - n * 3600_000;

  it('inbound nuovo mai re-drivato: si parte', () => {
    expect(serveRedrive({ ultimoInboundMs: h(1), ultimoDrainMs: null, nowMs: now, maxMs: MAX })).toBe(true);
  });

  it('stesso inbound gia re-drivato: non si ripete — e il loop orario di conv 3728', () => {
    // Il drain e girato DOPO l'inbound e non ha prodotto testo visibile: nessuna riga
    // outbound, quindi lastIsUnansweredInbound resta vero. Senza questa guardia lo
    // stesso esito ripartirebbe ogni ora per cinque giorni.
    expect(serveRedrive({ ultimoInboundMs: h(3), ultimoDrainMs: h(2), nowMs: now, maxMs: MAX })).toBe(false);
  });

  it('inbound piu recente dell ultimo drain: si riparte', () => {
    expect(serveRedrive({ ultimoInboundMs: h(1), ultimoDrainMs: h(3), nowMs: now, maxMs: MAX })).toBe(true);
  });

  it('drain esattamente contemporaneo all inbound: gia gestito', () => {
    expect(serveRedrive({ ultimoInboundMs: h(2), ultimoDrainMs: h(2), nowMs: now, maxMs: MAX })).toBe(false);
  });

  it('inbound piu vecchio del tetto: il lead e perso, si va alla classificazione', () => {
    expect(serveRedrive({ ultimoInboundMs: now - 6 * 86400_000, ultimoDrainMs: null, nowMs: now, maxMs: MAX })).toBe(false);
  });
});

describe('isLockStale: un lucchetto vecchio non blocca il bot per sempre', () => {
  const now = Date.UTC(2026, 6, 27, 12, 0, 0);

  it('nessun lucchetto: non e stale, e proprio libero', () => {
    expect(isLockStale(null, now)).toBe(false);
  });

  it('lucchetto preso adesso: non e stale', () => {
    expect(isLockStale(new Date(now - 1000).toISOString(), now)).toBe(false);
  });

  it('lucchetto di 9 minuti fa: non e ancora stale', () => {
    expect(isLockStale(new Date(now - 9 * 60_000).toISOString(), now)).toBe(false);
  });

  it('lucchetto di 11 minuti fa: e stale e va forzato', () => {
    expect(isLockStale(new Date(now - 11 * 60_000).toISOString(), now)).toBe(true);
  });

  it('rispetta un TTL passato esplicitamente', () => {
    expect(isLockStale(new Date(now - 2 * 60_000).toISOString(), now, 60_000)).toBe(true);
  });

  it('una data illeggibile e trattata come stale, non come lucchetto eterno', () => {
    expect(isLockStale('non-una-data', now)).toBe(true);
  });

  it('LOCK_TTL_MS e 10 minuti', () => {
    expect(LOCK_TTL_MS).toBe(10 * 60_000);
  });
});

describe('shouldReopen', () => {
  it('riapre una conversazione chiusa dopo l esito', () => {
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'closed' })).toBe(true);
  });

  it('NON riapre una conversazione booked: resta booked (shouldAutoReply non la riprende, ai_status è anche lucchetto)', () => {
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'booked' })).toBe(false);
  });

  it('NON riapre una conversazione presa in carico da un umano', () => {
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'handed_off' })).toBe(false);
  });

  it('non tocca le conversazioni già vive', () => {
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'active' })).toBe(false);
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'replying' })).toBe(false);
  });

  it('non riapre conversazioni non arruolate nel bot', () => {
    expect(shouldReopen({ aiOwner: null, aiStatus: 'closed' })).toBe(false);
    expect(shouldReopen({ aiOwner: 'umano', aiStatus: 'booked' })).toBe(false);
  });

  it('non riapre se aiStatus è null', () => {
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: null })).toBe(false);
  });

  // Il lead del lancio che ha detto "non mi interessa" si e' sentito rispondere "non ti
  // scrivo piu' per questo evento". Se riscrive, riaprire lo rimetterebbe in mano al bot
  // subito dopo quella promessa: a questo serve il marcatore durevole in `lancio_info`.
  it('NON riapre una chat del lancio gia congedata', () => {
    expect(shouldReopen({
      aiOwner: 'mario', aiStatus: 'closed',
      lancioSlug: 'webdev-2026-10', lancioInfo: { congedo_at: '2026-09-21T10:00:00Z' },
    })).toBe(false);
  });

  it('una chat del lancio senza congedo si riapre come sempre, e il marcatore da solo non basta', () => {
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'closed', lancioSlug: 'webdev-2026-10', lancioInfo: null })).toBe(true);
    // Senza `lancio_slug` non e' una chat del lancio: il marcatore non c'entra.
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'closed', lancioInfo: { congedo_at: '2026-09-21T10:00:00Z' } })).toBe(true);
  });

  // Task 3 (piano 2026-10-01): il webhook scioglie il congedo PRIMA di chiamare
  // shouldReopen, togliendo `congedo_at` e lasciando `congedo_revocato_at`.
  it('a congedo sciolto la chat del lancio si riapre', () => {
    expect(shouldReopen({
      aiOwner: 'mario', aiStatus: 'closed',
      lancioSlug: 'webdev-2026-10', lancioFase: 'chiuso', lancioInfo: { congedo_revocato_at: '2026-10-01T10:00:00Z' },
    })).toBe(true);
  });
});

describe('revocaCongedoLancio — chi riscrive dopo il congedo', () => {
  const base = {
    aiOwner: 'mario', aiStatus: 'closed', aiPausedAt: null, handedOffAt: null,
    lancioSlug: 'webdev-2026-10', lancioFase: 'chiuso', lancioInfo: { congedo_at: '2026-09-30T10:00:00Z' },
  };
  it('scioglie su una domanda (conv 22484, 21596)', () => {
    expect(revocaCongedoLancio({ ...base, testo: 'Vorrei sapere del percorso' })).toBe(true);
    expect(revocaCongedoLancio({ ...base, testo: 'È possibile avere una registrazione? O ci sarà una altra data per lo meno?' })).toBe(true);
    // Congedo con lo scarto ancora da ritentare: chat 'active', fase non terminale.
    expect(revocaCongedoLancio({ ...base, aiStatus: 'active', lancioFase: 'attesa', testo: 'Vorrei sapere del percorso' })).toBe(true);
  });
  it('non scioglie su cortesia o protesta', () => {
    for (const testo of ['Grazie', '👍', 'Vergognatevi', 'Ok buona serata']) {
      expect(revocaCongedoLancio({ ...base, testo }), testo).toBe(false);
    }
  });
  it('mai col fermo, con una persona, su un restituito, fuori dal lancio, senza congedo o a turno in volo', () => {
    const t = 'Vorrei sapere del percorso';
    expect(revocaCongedoLancio({ ...base, aiPausedAt: '2026-10-01T09:00:00Z', testo: t })).toBe(false);
    expect(revocaCongedoLancio({ ...base, handedOffAt: '2026-10-01T09:00:00Z', testo: t })).toBe(false);
    expect(revocaCongedoLancio({ ...base, aiStatus: 'handed_off', testo: t })).toBe(false);
    expect(revocaCongedoLancio({ ...base, aiStatus: 'replying', testo: t })).toBe(false);
    expect(revocaCongedoLancio({ ...base, lancioFase: 'restituito', testo: t })).toBe(false);
    expect(revocaCongedoLancio({ ...base, lancioSlug: null, testo: t })).toBe(false);
    expect(revocaCongedoLancio({ ...base, aiOwner: null, testo: t })).toBe(false);
    expect(revocaCongedoLancio({ ...base, lancioInfo: null, testo: t })).toBe(false);
  });
});

describe('canSendOutcome', () => {
  it('consente l esito su una conversazione CRM non ancora esitata', () => {
    expect(canSendOutcome({ crmLeadId: 'crm1', aiStatus: 'active' })).toBe(true);
  });

  it('non invia nulla senza lead CRM', () => {
    expect(canSendOutcome({ crmLeadId: null, aiStatus: 'active' })).toBe(false);
  });

  it('continua a bloccare su booked, che è un problema diverso', () => {
    expect(canSendOutcome({ crmLeadId: 'crm1', aiStatus: 'booked' })).toBe(false);
  });
});

describe('martaSidsFromEnv — aperture dichiarate', () => {
  it('riconosce tutti e 12 i SID di apertura', () => {
    const env = Object.fromEntries(
      OPENING_ENV_KEYS.map((k, i) => [k, `SID_${i}`]),
    ) as NodeJS.ProcessEnv;
    const sids = martaSidsFromEnv(env);
    for (let i = 0; i < OPENING_ENV_KEYS.length; i++) expect(sids.has(`SID_${i}`)).toBe(true);
    expect(sids.size).toBe(12);
  });

  it('una conversazione aperta con C3 prosegue come Marta', () => {
    const env = { OPENING_SID_C3: 'HXdichiarata' } as unknown as NodeJS.ProcessEnv;
    const sids = martaSidsFromEnv(env);
    expect(
      personaForConversation(
        [{ direction: 'out', template_sid: 'HXdichiarata' }, { direction: 'in', template_sid: null }],
        sids,
      ),
    ).toBe('marta');
  });

  it('env assenti ⇒ set vuoto (nessuna regressione)', () => {
    expect(martaSidsFromEnv({} as NodeJS.ProcessEnv).size).toBe(0);
  });
});

type ClaimedRow = {
  id: number;
  ai_started_at: string | null;
  crm_lead_id: string | null;
  bot_outcome: string | null;
  bot_scheduled_at?: string | null;
  gdo_agenda_at?: string | null;
  gdo_video_url?: string | null;
  gdo_video_sent_at?: string | null;
  gdo_video_watched_at?: string | null;
  gdo_video_followups_sent?: number | null;
  gdo_noemi_reminded_at?: string | null;
  gdo_appuntamento_at?: string | null;
  gdo_recap_for_at?: string | null;
  gdo_recap_sent_at?: string | null;
  gdo_warmup_step?: number | null;
  cancel_requested_at?: string | null;
  lancio_slug?: string | null;
  lancio_fase?: string | null;
  lancio_info?: unknown;
  /** Le colonne che il ramo del lancio rilegge fra un giro e l'altro. */
  ai_status?: string | null;
  ai_owner?: string | null;
  ai_paused_at?: string | null;
  leads?: { first_name?: string | null } | null;
  professione?: string | null;
  scheda_inviata_at?: string | null;
  crm_funnel?: string | null;
  /** Il numero della chat: il drain lo rilegge prima di rispondere. */
  wa_number?: string | null;
};
type FakeMsgRow = { direction: string; body: string; template_sid: string | null; created_at: string; id?: number };

/** Microsecondi da un timestamp ISO, come li confronta Postgres (Date di JS si ferma ai ms). */
function microDi(iso: string): bigint {
  const m = /^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/.exec(iso);
  if (!m) return BigInt(Date.parse(iso)) * BigInt(1000);
  const base = BigInt(Date.parse(`${m[1]}${m[3]}`));
  const frazione = BigInt(((m[2] ?? '') + '000000').slice(0, 6));
  return base * BigInt(1000) + frazione;
}

/**
 * Fake del client Supabase per drainMarioReplies: simula il claim CAS sul lucchetto
 * dedicato (`ai_lock_at`, ammesso solo su ai_status='active'), la history messaggi e
 * traccia gli insert su event_log/messages, l'update finale su ai_status e il
 * rilascio del lucchetto.
 */
function makeDrainSupabase(claimedRow: ClaimedRow, initialRows: FakeMsgRow[]) {
  let prossimoId = 1;
  const messagesRows: FakeMsgRow[] = initialRows.map((r) => ({ ...r, id: r.id ?? prossimoId++ }));
  prossimoId = Math.max(prossimoId, ...messagesRows.map((r) => (r.id ?? 0) + 1));
  const calls = { events: [] as any[], finalStatusWrites: [] as string[], messageInserts: [] as any[], lockReleases: [] as any[], convUpdates: [] as any[] };

  const supabase: any = {
    from(table: string) {
      if (table === 'conversations') {
        return {
          // La rilettura della riga fra un giro e l'altro del lancio: torna la fixture
          // VIVA, cosi' un turno che sposta la fase la sposta anche per il giro dopo.
          select() {
            const stub: any = {
              eq() { return stub; },
              maybeSingle: async () => ({
                data: {
                  crm_lead_id: claimedRow.crm_lead_id,
                  ai_status: claimedRow.ai_status ?? 'active',
                  ai_owner: claimedRow.ai_owner ?? 'mario',
                  ai_paused_at: claimedRow.ai_paused_at ?? null,
                  lancio_slug: claimedRow.lancio_slug ?? null,
                  lancio_fase: claimedRow.lancio_fase ?? null,
                  lancio_info: claimedRow.lancio_info ?? null,
                  wa_number: claimedRow.wa_number ?? null,
                },
                error: null,
              }),
            };
            return stub;
          },
          update(payload: any) {
            // Claim: valorizza solo il lucchetto, ai_status non viene toccato.
            if (payload.ai_lock_at && !('ai_status' in payload)) {
              let filterStatus: string | null = null;
              const stub: any = {
                eq(col: string, val: string) { if (col === 'ai_status') filterStatus = val; return stub; },
                is() { return stub; },
                or() { return stub; },
                select() { return stub; },
                single() { return Promise.resolve({ data: filterStatus === 'active' ? claimedRow : null }); },
              };
              return stub;
            }
            calls.convUpdates.push(payload);
            if ('ai_status' in payload) {
              calls.finalStatusWrites.push(payload.ai_status);
              // null = rilasciato; qualunque altro valore sarebbe un lucchetto lasciato appeso.
              calls.lockReleases.push(payload.ai_lock_at);
            }
            // Qui la conversazione non è mai in pausa né contesa: il rilascio finale
            // trova sempre la sua riga (una riga tornata = CAS riuscito).
            const stub: any = {
              eq() { return stub; },
              is() { return stub; },
              // Il claim del recap (`claimRecap`): qui riesce sempre.
              or() { return stub; },
              select() { return stub; },
              then(resolve: any) { resolve({ data: [{ id: claimedRow.id }] }); },
            };
            return stub;
          },
        };
      }
      if (table === 'messages') {
        return {
          select() {
            // `gt` e `eq('direction')` filtrano davvero: e' la query "il lead scrive ancora?".
            // created_at si confronta in microsecondi, come fa Postgres.
            const filtri: ((r: FakeMsgRow) => boolean)[] = [];
            const stub: any = {
              eq(col: string, val: unknown) { if (col === 'direction') filtri.push((r) => r.direction === val); return stub; },
              order() { return stub; },
              limit() { return stub; },
              gte() { return stub; },
              gt(col: string, val: any) {
                filtri.push((r) => col === 'created_at'
                  ? microDi(r.created_at) > microDi(String(val))
                  : Number((r as any)[col]) > Number(val));
                return stub;
              },
              then(resolve: any) { resolve({ data: messagesRows.filter((r) => filtri.every((f) => f(r))) }); },
            };
            return stub;
          },
          insert(payload: any) {
            messagesRows.push({ direction: payload.direction ?? 'out', body: payload.body, template_sid: null, created_at: new Date().toISOString(), id: prossimoId++ });
            calls.messageInserts.push(payload);
            return Promise.resolve({ data: null });
          },
        };
      }
      // event_log: l'insert e' quello che i test guardano; la select serve ad
      // `alertUnaVolta` (un alert gia' scritto per questa chat non si ripete).
      return {
        select() {
          const cerca: Record<string, unknown> = {};
          const stub: any = {
            eq(col: string, val: unknown) { cerca[col] = val; return stub; },
            contains(_col: string, val: Record<string, unknown>) { cerca.payload = val; return stub; },
            limit() { return stub; },
            order() { return stub; },
            then(resolve: any) {
              const payload = (cerca.payload ?? {}) as Record<string, unknown>;
              const conv = cerca['payload->>conversationId'];
              const prior = calls.events.filter((e) =>
                e.type === cerca.type
                && (conv === undefined || String((e.payload ?? {}).conversationId) === conv)
                && Object.entries(payload).every(([k, v]) => (e.payload ?? {})[k] === v));
              // Le letture "l'ultimo prima" (order desc) vedono l'evento piu' recente per primo.
              // Un evento spinto dal test con il suo `created_at` lo conserva (chat 32173).
              const righe = prior.map((e, i) => ({ id: i + 1, payload: e.payload, created_at: (e as { created_at?: string }).created_at ?? new Date().toISOString() })).reverse();
              resolve({ data: righe, error: null });
            },
          };
          return stub;
        },
        insert(payload: any) { calls.events.push(payload); return Promise.resolve({ data: null }); },
      };
    },
  };

  // `messagesRows` esce di proposito: e' l'unico modo per simulare un messaggio del lead
  // arrivato MENTRE il turno era in corso (il turno vero dura 5-20 secondi).
  // La riga viva: i test la muovono per simulare quello che il turno scrive a DB.
  supabase.__row = claimedRow;
  return { supabase, calls, messagesRows };
}

describe('drainMarioReplies — guardia canSendOutcome dal vivo', () => {
  const OPENING: FakeMsgRow = { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-01T10:00:00Z' };

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  // Scenario reale e raggiungibile: bot_outcome='APPUNTAMENTO' già persistito (l'esito
  // è stato inviato con successo, ai_status='closed'). shouldReopen riapre 'closed'->
  // 'active' su un nuovo inbound (es. richiesta di spostare), drainMarioReplies claima
  // 'active' con un nuovo esito CRM: canSendOutcome ora lascia passare l'invio, che
  // sendOutcome traduce in una NOTA (non un duplicato di APPUNTAMENTO).
  it('conversazione riaperta con bot_outcome=APPUNTAMENTO già persistito: sendOutcome viene chiamata (diventa una NOTA)', async () => {
    const claimedRow: ClaimedRow = { id: 42, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: 'APPUNTAMENTO' };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'posso spostare l appuntamento a venerdì?', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Certo, controllo l agenda e ti confermo il nuovo orario.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'APPUNTAMENTO', scheduledAt: '2026-07-28T10:00:00+02:00',
    });

    await drainMarioReplies(supabase, 42, '+391234567890', () => 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(calls.finalStatusWrites).toEqual(['closed']); // sendOutcome mock risolve { sent: true }
  });

  // Caso reale conv 3401 (lead Nayha, 30/07): il bot capisce che l'appuntamento c'è
  // ma non ne estrae la data, quindi nessun esito parte. Prima finiva su 'booked' —
  // che è terminale e non claimabile — e il bot restava muto per sempre: il lead ha
  // scritto altre due volte, compreso un dubbio personale, senza mai una risposta.
  // 'booked' protegge un appuntamento REGISTRATO; qui non c'è nulla da proteggere.
  it('appuntamento intuito ma senza data: la conversazione resta viva, non si congela su booked', async () => {
    const claimedRow: ClaimedRow = { id: 3401, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'Ma ho scelto 31/7 alle 15. Va bene così?', template_sid: null, created_at: '2026-07-30T12:08:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, allora ci siamo.',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
      // niente outcome: la data non è stata parsata
    });

    await drainMarioReplies(supabase, 3401, '+391234567890', () => 0);

    expect(calls.finalStatusWrites).toEqual(['active']);
    // L'allarme resta: serve comunque che qualcuno se ne accorga.
    expect(calls.events.map((e) => e.type)).toContain('booked_without_outcome');
  });

  it('conversazione active con nuovo esito CRM legittimo: sendOutcome viene chiamata normalmente (controllo di non-regressione)', async () => {
    const claimedRow: ClaimedRow = { id: 43, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'richiamatemi la prossima settimana', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene, ti richiamiamo la prossima settimana.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'RICHIAMO', scheduledAt: '2026-08-03T10:00:00+02:00',
    });

    await drainMarioReplies(supabase, 43, '+391234567890', () => 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(calls.finalStatusWrites).toEqual(['closed']); // sendOutcome mock risolve { sent: true }
  });

  // La nota non e partita perche era gia partita: l'esito e terminale lo stesso, la
  // riga non deve restare 'active' in attesa che il cron la richiuda fino a un'ora dopo.
  it('nota duplicata: la conversazione viene comunque chiusa, non lasciata active', async () => {
    vi.mocked(sendOutcome).mockResolvedValueOnce({ sent: false, error: 'note_duplicate' });
    const claimedRow: ClaimedRow = { id: 44, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: 'APPUNTAMENTO' };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'non ce la faccio piu, lasciamo stare', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Mi dispiace, mi segno tutto e ti ricontatta una collega.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'DA_SCARTARE', discardReason: 'ci ha ripensato',
    });

    await drainMarioReplies(supabase, 44, '+391234567890', () => 0);

    expect(calls.finalStatusWrites).toEqual(['closed']);
  });

  it('esito CRM davvero fallito: la conversazione resta active e ritentabile', async () => {
    vi.mocked(sendOutcome).mockResolvedValueOnce({ sent: false, error: 'http_500' });
    const claimedRow: ClaimedRow = { id: 45, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'richiamatemi la prossima settimana', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene, ti richiamiamo.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'RICHIAMO', scheduledAt: '2026-08-03T10:00:00+02:00',
    });

    await drainMarioReplies(supabase, 45, '+391234567890', () => 0);

    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  // Task 7: un RICHIAMO senza una data utilizzabile parte come NOTA ma la
  // conversazione non è esitata — sendOutcome lo segnala con keepOpen:true e il
  // drain non deve chiuderla: il bot deve poter ancora chiedere al lead quando.
  it('sendOutcome torna keepOpen:true (richiamo senza data utilizzabile): la conversazione resta active', async () => {
    vi.mocked(sendOutcome).mockResolvedValueOnce({ sent: true, keepOpen: true });
    const claimedRow: ClaimedRow = { id: 46, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'richiamatemi più avanti, non saprei dire quando', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene, ci risentiamo più avanti.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'RICHIAMO', note: 'più avanti, non saprei dire quando',
    });

    await drainMarioReplies(supabase, 46, '+391234567890', () => 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  // Gemello del test sopra: senza questo, un finalStatus bloccato erroneamente su
  // 'active' per ogni esito passerebbe comunque l'intera suite.
  it('sendOutcome torna sent:true senza keepOpen (esito normale): la conversazione si chiude', async () => {
    vi.mocked(sendOutcome).mockResolvedValueOnce({ sent: true });
    const claimedRow: ClaimedRow = { id: 47, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'richiamatemi la prossima settimana', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene, ti richiamiamo la prossima settimana.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'RICHIAMO', scheduledAt: '2026-08-03T10:00:00+02:00',
    });

    await drainMarioReplies(supabase, 47, '+391234567890', () => 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(calls.finalStatusWrites).toEqual(['closed']);
  });

  it("la risposta di Mario viene registrata con sender 'bot'", async () => {
    const claimedRow: ClaimedRow = { id: 45, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'mi interessa, come funziona?', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te lo spiego in due parole.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 45, '+391234567890', () => 0);

    expect(calls.messageInserts.length).toBeGreaterThan(0);
    expect(calls.messageInserts.every((m) => m.sender === 'bot')).toBe(true);
  });

  it('la conferma di visione del video finisce anche su gdo_video_watched_at', async () => {
    const claimedRow: ClaimedRow = { id: 60, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'FATTO, visto tutto', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, me lo segno.',
      appointmentFixed: false, passToHuman: false, videoWatched: true,
    });

    await drainMarioReplies(supabase, 60, '+391234567890', () => 0);

    expect(calls.convUpdates.some((u) => typeof u.gdo_video_watched_at === 'string')).toBe(true);
  });
});

describe('drainMarioReplies — il lucchetto viene sempre rilasciato', () => {
  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  // Se il drain finisse senza azzerare ai_lock_at, la conversazione resterebbe
  // bloccata fino allo scadere del TTL: dieci minuti di silenzio del bot.
  it('a fine turno ai_lock_at torna null insieme allo stato finale', async () => {
    const claimedRow: ClaimedRow = { id: 77, ai_started_at: null, crm_lead_id: null, bot_outcome: null };
    const rows: FakeMsgRow[] = [
      { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-01T10:00:00Z' },
      { direction: 'in', body: 'ciao', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ciao! Come va?',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 77, '+391234567890', () => 0);

    expect(calls.lockReleases.length).toBeGreaterThan(0);
    expect(calls.lockReleases.every((v: any) => v === null)).toBe(true);
  });

  // Un secondo drain concorrente non deve poter entrare: il claim passa solo se
  // ai_status e 'active', quindi il fake restituisce null e la funzione esce subito.
  it('se il claim non passa, non tocca nulla', async () => {
    const claimedRow: ClaimedRow = { id: 78, ai_started_at: null, crm_lead_id: null, bot_outcome: null };
    const { supabase, calls } = makeDrainSupabase(claimedRow, []);
    // Nessun messaggio e claim che fallisce: la history non viene nemmeno caricata.
    const originale = supabase.from;
    supabase.from = (t: string) => {
      if (t !== 'conversations') return originale(t);
      return { update: () => ({
        eq(col: string, val: string) { return this; },
        is() { return this; },
        or() { return this; },
        select() { return this; },
        single() { return Promise.resolve({ data: null }); },
      }) };
    };

    await drainMarioReplies(supabase, 78, '+391234567890', () => 0);

    expect(calls.finalStatusWrites).toEqual([]);
    expect(vi.mocked(generateMarioReply)).not.toHaveBeenCalled();
  });
});

describe('drainMarioReplies — link Fenice inventati dal modello', () => {
  const OPENING: FakeMsgRow = { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-01T10:00:00Z' };

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('registra a warn un link Fenice fuori dalla lista ufficiale, senza bloccare l invio', async () => {
    const claimedRow: ClaimedRow = { id: 60, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'mandami il video', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Eccolo https://corso.feniceacademy.it/conferenza-zx',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 60, '+391234567890', () => 0);

    const evento = calls.events.find((e: { type: string }) => e.type === 'unknown_fenice_link');
    expect(evento).toBeDefined();
    expect(evento.level).toBe('warn');
    expect(evento.payload).toMatchObject({ conversationId: 60, links: ['https://corso.feniceacademy.it/conferenza-zx'] });
    // Segnale diagnostico, non un filtro: il messaggio parte comunque.
    expect(calls.messageInserts).toHaveLength(1);
  });

  it('non registra nulla quando i link sono quelli ufficiali', async () => {
    const claimedRow: ClaimedRow = { id: 61, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'mandami il video', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Eccolo https://corso.feniceacademy.it/conferenza-bx',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 61, '+391234567890', () => 0);

    expect(calls.events.some((e: { type: string }) => e.type === 'unknown_fenice_link')).toBe(false);
  });
});

describe('drainMarioReplies — il blocco conferma si completa solo nel turno del video', () => {
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-dx';
  const OPENING: FakeMsgRow = { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-01T10:00:00Z' };

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  // Caso reale: il blocco a 4 passaggi e gia uscito, sendOutcome ha chiuso la conv, il
  // lead ha risposto "lunedi alle 13", shouldReopen l'ha riportata ad 'active' e il
  // modello riconferma ri-emettendo il tag appuntamento. Senza guardia il lead si
  // vedrebbe arrivare il passaggio FATTO una seconda volta, staccato da ogni video.
  it('non ripete il passaggio FATTO quando il video e gia uscito in un turno precedente', async () => {
    const claimedRow: ClaimedRow = { id: 50, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: 'APPUNTAMENTO' };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'out', body: `Sono 20 minuti, guardalo qui ${VIDEO}`, template_sid: null, created_at: '2026-07-25T09:00:00Z' },
      { direction: 'in', body: 'lunedì alle 13', template_sid: null, created_at: '2026-07-25T09:05:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, confermato, ci vediamo lunedì alle 13',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 50, '+391234567890', () => 0);

    const inviati = calls.messageInserts.map((m: { body: string }) => m.body);
    expect(inviati).toEqual(['Perfetto, confermato, ci vediamo lunedì alle 13']);
    expect(inviati.join(' ')).not.toContain('FATTO');
    expect(calls.events.some((e: { type: string }) => e.type === 'confirmation_block_patched')).toBe(false);
  });

  // Il turno che manda davvero il video: la patch DEVE applicarsi.
  it('completa il blocco nel turno in cui il video esce per la prima volta', async () => {
    const claimedRow: ClaimedRow = { id: 51, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body: 'Noemi', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: `Perfetto, allora ci siamo\nNoemi ti chiama prima della call\n${VIDEO}`,
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 51, '+391234567890', () => 0);

    const inviati = calls.messageInserts.map((m: { body: string }) => m.body);
    expect(inviati.join(' ')).toContain('FATTO');
    expect(calls.events.some((e: { type: string }) => e.type === 'confirmation_block_patched')).toBe(true);
    // Timeout largo: il drain mette una pausa "umana" (fino a 3s) fra una bolla e
    // l'altra e qui le bolle sono quattro.
  }, 20_000);
});

describe('shouldSendGdoVideo', () => {
  const base = { gdoAgendaAt: '2026-07-29T10:00:00Z', gdoVideoUrl: 'https://lp.feniceacademy.it/vsl-conferenza-bx', gdoVideoSentAt: null };

  it('lead del GDO che ha appena risposto e non ha ancora il video → sì', () => {
    expect(shouldSendGdoVideo(base)).toBe(true);
  });
  it('video già mandato → no, tocca a Mario rispondere', () => {
    expect(shouldSendGdoVideo({ ...base, gdoVideoSentAt: '2026-07-29T10:05:00Z' })).toBe(false);
  });
  it('conversazione normale (non postino) → no', () => {
    expect(shouldSendGdoVideo({ ...base, gdoAgendaAt: null })).toBe(false);
  });
  it('modalità postino senza link video → no (si segnala, non si inventa un link)', () => {
    expect(shouldSendGdoVideo({ ...base, gdoVideoUrl: null })).toBe(false);
  });
});

describe('isSoloPresaDAtto', () => {
  it('le prese d\'atto secche sono tali', () => {
    for (const t of ['ok', 'OK', 'ok!', 'va bene', 'perfetto', 'grazie', 'grazie mille', 'ricevuto', 'certo', 'si', 'sì', 'ciao', 'buongiorno', '👍']) {
      expect(isSoloPresaDAtto(t)).toBe(true);
    }
  });

  it('una domanda non è mai una presa d\'atto', () => {
    for (const t of ['ok?', 'ma quando?', 'e la call?', 'ok ma a che ora è?']) {
      expect(isSoloPresaDAtto(t)).toBe(false);
    }
  });

  it('una richiesta di spostare non è mai una presa d\'atto', () => {
    for (const t of [
      'scusa ma devo spostare',
      'non ce la faccio più, annulliamo',
      'possiamo rimandare a settimana prossima',
      'guarda mi è uscito un imprevisto di lavoro',
    ]) {
      expect(isSoloPresaDAtto(t)).toBe(false);
    }
  });

  it('un messaggio con contenuto vero non è una presa d\'atto', () => {
    expect(isSoloPresaDAtto('ok va bene grazie mille per tutto quanto')).toBe(false);
  });

  it('un messaggio vuoto o un media senza testo: nessuna domanda a cui rispondere', () => {
    expect(isSoloPresaDAtto('')).toBe(true);
    expect(isSoloPresaDAtto('   ')).toBe(true);
    expect(isSoloPresaDAtto(null)).toBe(true);
  });
});

describe('drainMarioReplies — modalità postino (lead dei GDO)', () => {
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
  const AGENDA: FakeMsgRow = { direction: 'out', body: 'Ciao Mario, sono Marta... il mio collega...', template_sid: 'HX_AGENDA_GDO', created_at: '2026-07-29T10:00:00Z' };
  const RISPOSTA: FakeMsgRow = { direction: 'in', body: 'ok', template_sid: null, created_at: '2026-07-29T10:02:00Z' };

  const postino = (over: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 90, ai_started_at: null, crm_lead_id: 'gdo1', bot_outcome: null,
    gdo_agenda_at: '2026-07-29T10:00:00Z', gdo_video_url: VIDEO, gdo_video_sent_at: null,
    ...over,
  });

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('la prima risposta del lead riceve IL VIDEO, non una risposta del modello', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, RISPOSTA]);

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    // Il video È la risposta a quel messaggio, non si aggiunge a un'altra.
    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toContain(VIDEO);
    expect(calls.messageInserts[0].body).toContain('FATTO');
    expect(calls.events.some((e: any) => e.type === 'gdo_video_sent')).toBe(true);
  });

  // Chat arruolata prima del cambio link (titolare 28/11/2026): in colonna c'è il vecchio
  // conferenza-bx, al lead parte il nuovo vsl-conferenza-bx (stesso video).
  it('vecchio link in gdo_video_url: al lead parte il nuovo corrispondente', async () => {
    const vecchio = 'https://corso.feniceacademy.it/conferenza-bx';
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_url: vecchio }), [AGENDA, RISPOSTA]);

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toContain('https://lp.feniceacademy.it/vsl-conferenza-bx');
    expect(calls.messageInserts[0].body).not.toContain(vecchio);
  });

  it('segna il video come inviato, così non riparte al messaggio dopo', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, RISPOSTA]);

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    const marcato = calls.convUpdates.find((u: any) => u.gdo_video_sent_at);
    expect(marcato).toBeTruthy();
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  it('dal secondo messaggio in poi risponde Mario, sapendo che l’appuntamento c’è già', async () => {
    const rows: FakeMsgRow[] = [
      AGENDA, RISPOSTA,
      { direction: 'out', body: `ecco il video ${VIDEO}`, template_sid: null, created_at: '2026-07-29T10:03:00Z' },
      { direction: 'in', body: 'ma quanto costa?', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }), rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te lo spiega il tutor in call 🙂',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    // L'agenda l'ha firmata Marta: il lead non deve vedersi rispondere da un altro nome.
    // Il video è stato mandato ma non ancora confermato: la nota deve portare anche il
    // promemoria video vero e proprio, non solo il testo base — altrimenti uno scambio
    // fra gdoVideoSentAt e gdoVideoWatchedAt nel call-site passerebbe inosservato.
    expect(vi.mocked(generateMarioReply).mock.calls[0][1]).toMatchObject({
      contextNote: expect.stringContaining(GDO_CONTEXT_NOTE),
      personaName: 'Marta',
    });
    expect(vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote).toContain(NOTA_VIDEO);
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Te lo spiega il tutor in call 🙂']);
  });

  // Il video dell'offerta del mese arriva da `offerta_del_mese_link`: è un link
  // ufficiale deciso dal pannello, che però NON sta nella whitelist statica. Senza
  // dirlo al sanitizzatore ogni offerta del mese finirebbe a log come "link inventato
  // dal modello", e il vero rumore si perderebbe in mezzo a quello finto.
  it('il video dell\'offerta del mese non è un link inventato, pur non essendo in whitelist', async () => {
    const OFFERTA = 'https://corso.feniceacademy.it/webdev-offerta';
    const rows: FakeMsgRow[] = [
      AGENDA, RISPOSTA,
      { direction: 'in', body: 'ma quanto costa?', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_url: OFFERTA }), rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te lo spiega il tutor in call 🙂',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.messageInserts.some((m: any) => m.body.includes(OFFERTA))).toBe(true);
    expect(calls.events.some((e: { type: string }) => e.type === 'unknown_fenice_link')).toBe(false);
  });

  // Ruling: il video dell'offerta vale come video anche per il blocco di conferma. Senza
  // passarlo, il turno in cui l'appuntamento si fissa E il video esce finirebbe con
  // `missingVideoLink` (niente passaggio FATTO, warn a log) solo perché quel link non è
  // nella whitelist statica: il lead non saprebbe più come confermare di averlo visto.
  it('offerta del mese + appuntamento fissato nello stesso turno: il passaggio FATTO c\'è e nessun warn', async () => {
    const OFFERTA = 'https://corso.feniceacademy.it/webdev-offerta';
    // Un solo inbound, ed è una domanda: il video esce INSIEME alla risposta, nello
    // stesso turno in cui l'appuntamento si fissa — il caso del ruling.
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'possiamo fare lunedì alle 13?', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_url: OFFERTA }), rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, confermato lunedì alle 13',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    const inviati = calls.messageInserts.map((m: any) => m.body);
    expect(inviati.some((b: string) => b.includes(OFFERTA))).toBe(true);
    expect(inviati.some((b: string) => /\bFATTO\b/.test(b))).toBe(true);
    const patch = calls.events.find((e: any) => e.type === 'confirmation_block_patched');
    expect(patch?.payload?.missingVideoLink ?? false).toBe(false);
    expect(patch?.level ?? 'info').toBe('info');
  });

  it('video già confermato: la nota non ripete il promemoria video (smaschera uno scambio sent/watched)', async () => {
    const rows: FakeMsgRow[] = [
      AGENDA, RISPOSTA,
      { direction: 'out', body: `ecco il video ${VIDEO}`, template_sid: null, created_at: '2026-07-29T10:03:00Z' },
      { direction: 'in', body: 'ma quanto costa?', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase } = makeDrainSupabase(
      postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z', gdo_video_watched_at: '2026-07-29T10:05:00Z' }),
      rows,
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te lo spiega il tutor in call 🙂',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote).not.toContain(NOTA_VIDEO);
  });

  it('un esito del modello diventa una NOTA e non chiude la conversazione: il lead è del GDO', async () => {
    const rows: FakeMsgRow[] = [
      AGENDA, RISPOSTA,
      { direction: 'out', body: `ecco il video ${VIDEO}`, template_sid: null, created_at: '2026-07-29T10:03:00Z' },
      { direction: 'in', body: 'non ce la faccio più, lasciamo stare', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }), rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Mi dispiace, mi segno tutto e ti ricontatta una collega.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'DA_SCARTARE', discardReason: 'ci ha ripensato',
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][3]).toEqual({ noteOnly: true });
    // Niente chiusura: il bot resta il canale del GDO su questa chat.
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  it('un appuntamento riconfermato non congela la conversazione su booked', async () => {
    const rows: FakeMsgRow[] = [
      AGENDA, RISPOSTA,
      { direction: 'out', body: `ecco il video ${VIDEO}`, template_sid: null, created_at: '2026-07-29T10:03:00Z' },
      { direction: 'in', body: 'confermo giovedì alle 15', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }), rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, confermato 🙂',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    // 'booked' non è claimabile: il postino resterebbe muto ai messaggi successivi.
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  it('se il lead chiede una persona il passaggio umano funziona come sempre', async () => {
    const rows: FakeMsgRow[] = [
      AGENDA, RISPOSTA,
      { direction: 'out', body: `ecco il video ${VIDEO}`, template_sid: null, created_at: '2026-07-29T10:03:00Z' },
      { direction: 'in', body: 'voglio parlare con una persona', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }), rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Certo, ti faccio ricontattare da una collega.',
      appointmentFixed: false, passToHuman: true, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.finalStatusWrites).toEqual(['handed_off']);
  });

  // Prima del 06/08 il tag [PASSAGGIO_UMANO] impostava solo ai_status='handed_off' e
  // la richiesta del lead non usciva mai dal nostro database: 6 casi solo fra i 338
  // lead che il CRM ci ha segnalato come fermi.
  describe('la richiesta di parlare con una persona arriva al CRM', () => {
    const rowsRichiesta: FakeMsgRow[] = [
      { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-29T10:00:00Z' },
      { direction: 'in', body: 'voglio parlare con una persona', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];

    it('su lead CRM: CONTATTO_UMANO con le parole del lead, poi handed_off', async () => {
      const claimedRow: ClaimedRow = { id: 91, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
      const { supabase, calls } = makeDrainSupabase(claimedRow, rowsRichiesta);
      vi.mocked(generateMarioReply).mockResolvedValueOnce({
        visibleReply: 'Certo, ti metto subito in contatto con un mio collega.',
        appointmentFixed: false, passToHuman: true, videoWatched: false,
      });

      await drainMarioReplies(supabase, 91, '+391234567890', () => 0);

      expect(vi.mocked(sendOutcome)).toHaveBeenCalledTimes(1);
      const args = vi.mocked(sendOutcome).mock.calls[0][2];
      expect(args.outcome).toBe('CONTATTO_UMANO');
      // Le parole del lead, non una parafrasi del modello.
      expect(args.note).toBe('voglio parlare con una persona');
      expect(calls.finalStatusWrites).toEqual(['handed_off']);
    });

    it('su lead NON CRM: nessuna chiamata al CRM, solo handed_off', async () => {
      const claimedRow: ClaimedRow = { id: 92, ai_started_at: null, crm_lead_id: null, bot_outcome: null };
      const { supabase, calls } = makeDrainSupabase(claimedRow, rowsRichiesta);
      vi.mocked(generateMarioReply).mockResolvedValueOnce({
        visibleReply: 'Ti passo un collega.',
        appointmentFixed: false, passToHuman: true, videoWatched: false,
      });

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      expect(vi.mocked(sendOutcome)).not.toHaveBeenCalled();
      expect(calls.finalStatusWrites).toEqual(['handed_off']);
    });

    it('un CRM che risponde male non tiene il bot incollato a una chat che deve prendere una persona', async () => {
      const claimedRow: ClaimedRow = { id: 93, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
      const { supabase, calls } = makeDrainSupabase(claimedRow, rowsRichiesta);
      vi.mocked(sendOutcome).mockResolvedValueOnce({ sent: false, error: 'http_500' });
      vi.mocked(generateMarioReply).mockResolvedValueOnce({
        visibleReply: 'Ti passo un collega.',
        appointmentFixed: false, passToHuman: true, videoWatched: false,
      });

      await drainMarioReplies(supabase, 93, '+391234567890', () => 0);

      expect(calls.finalStatusWrites).toEqual(['handed_off']);
      expect(calls.events.some((e: { type: string }) => e.type === 'contatto_umano_non_segnalato')).toBe(true);
    });
  });

  it('marca gdo_noemi_reminded_at solo se la risposta nomina davvero Noemi', async () => {
    const claimedRow: ClaimedRow = {
      id: 61, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
      // Un sollecito è già partito: la nota di Noemi è dovuta (serveNoemi in
      // gdo-context-note.ts), così la contextNote la porta davvero e non solo
      // il testo base — copre il mapping followupsSent nel call-site.
      gdo_video_followups_sent: 1,
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'sì l\'ho visto', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto. Ti ricordo che prima della call ti chiama Noemi, sono 5-10 minuti.',
      appointmentFixed: false, passToHuman: false, videoWatched: true,
    });

    await drainMarioReplies(supabase, 61, '+391234567890', () => 0);

    expect(vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote).toContain(NOTA_NOEMI);
    expect(calls.convUpdates.some((u) => typeof u.gdo_noemi_reminded_at === 'string')).toBe(true);
  });

  it('non marca Noemi se il modello non l\'ha nominata', async () => {
    const claimedRow: ClaimedRow = {
      id: 62, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'ok grazie', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Figurati, a presto.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 62, '+391234567890', () => 0);

    expect(calls.convUpdates.some((u) => 'gdo_noemi_reminded_at' in u)).toBe(false);
  });

  it('il lead conferma il video prima di qualunque sollecito: si rigenera per infilarci Noemi e si manda SOLO quella risposta', async () => {
    const claimedRow: ClaimedRow = {
      id: 63, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
      // gdo_video_followups_sent resta a 0 (default): il lead risponde prima che
      // parta il primo sollecito. Senza la rigenerazione, serveNoemi non
      // scatterebbe mai per questo lead, da nessuno dei due canali.
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'l\'ho visto tutto', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply)
      .mockResolvedValueOnce({
        visibleReply: 'Perfetto, ottimo.',
        appointmentFixed: false, passToHuman: false, videoWatched: true,
      })
      .mockResolvedValueOnce({
        visibleReply: 'Perfetto! Ti ricordo che prima della call ti chiama Noemi, sono 5-10 minuti.',
        appointmentFixed: false, passToHuman: false, videoWatched: false,
      });

    await drainMarioReplies(supabase, 63, '+391234567890', () => 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(2);
    expect(vi.mocked(generateMarioReply).mock.calls[1][1]?.contextNote).toContain(NOTA_NOEMI);
    // Una bolla sola al lead: quella del secondo giro, non la somma dei due.
    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toBe('Perfetto! Ti ricordo che prima della call ti chiama Noemi, sono 5-10 minuti.');
    expect(calls.convUpdates.some((u) => typeof u.gdo_video_watched_at === 'string')).toBe(true);
    expect(calls.convUpdates.some((u) => typeof u.gdo_noemi_reminded_at === 'string')).toBe(true);
  });

  it('Noemi è già stata spiegata: la conferma del video non fa scattare una seconda chiamata al modello', async () => {
    const claimedRow: ClaimedRow = {
      id: 64, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
      gdo_noemi_reminded_at: '2026-08-01T16:00:00Z',
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'l\'ho visto tutto', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, ottimo.',
      appointmentFixed: false, passToHuman: false, videoWatched: true,
    });

    await drainMarioReplies(supabase, 64, '+391234567890', () => 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toBe('Perfetto, ottimo.');
    expect(calls.convUpdates.some((u) => typeof u.gdo_video_watched_at === 'string')).toBe(true);
  });

  it('video visto E esito nello stesso turno: nessuna rigenerazione, vince la risposta all\'esito', async () => {
    // "L'ho visto, ma voglio annullare": la NOTA_NOEMI del secondo giro ("diglielo
    // adesso") sostituirebbe la risposta giusta con un promemoria della preselezione,
    // mentre al CRM parte la nota di disdetta.
    const claimedRow: ClaimedRow = {
      id: 67, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
      gdo_video_followups_sent: 1,
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'l\'ho visto ma voglio annullare tutto', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene, avviso il collega e annullo.',
      appointmentFixed: false, passToHuman: false, videoWatched: true,
      outcome: 'INTERROTTO', note: 'il lead vuole annullare',
    });

    await drainMarioReplies(supabase, 67, '+391234567890', () => 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toBe('Va bene, avviso il collega e annullo.');
    expect(calls.convUpdates.some((u) => typeof u.gdo_noemi_reminded_at === 'string')).toBe(false);
  });

  it('video visto E passaggio umano nello stesso turno: nessuna rigenerazione', async () => {
    const claimedRow: ClaimedRow = {
      id: 68, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
      gdo_video_followups_sent: 1,
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'l\'ho visto, ma voglio parlare con una persona', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Certo, ti faccio ricontattare da una collega.',
      appointmentFixed: false, passToHuman: true, videoWatched: true,
    });

    await drainMarioReplies(supabase, 68, '+391234567890', () => 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    expect(calls.finalStatusWrites).toEqual(['handed_off']);
    expect(calls.convUpdates.some((u) => typeof u.gdo_noemi_reminded_at === 'string')).toBe(false);
  });

  it('la rigenerazione per Noemi fallisce con un eccezione: si manda comunque la prima risposta, nessuna perdita', async () => {
    const claimedRow: ClaimedRow = {
      id: 65, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'l\'ho visto tutto', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply)
      .mockResolvedValueOnce({
        visibleReply: 'Perfetto, ottimo.',
        appointmentFixed: false, passToHuman: false, videoWatched: true,
      })
      .mockRejectedValueOnce(new Error('529 overloaded'));

    await drainMarioReplies(supabase, 65, '+391234567890', () => 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(2);
    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toBe('Perfetto, ottimo.');
    expect(calls.convUpdates.some((u) => typeof u.gdo_video_watched_at === 'string')).toBe(true);
    expect(calls.events.some((e: { type: string }) => e.type === 'gdo_noemi_regen_failed')).toBe(true);
  });

  it('la rigenerazione per Noemi torna una risposta vuota: si manda comunque la prima', async () => {
    const claimedRow: ClaimedRow = {
      id: 66, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null,
      gdo_agenda_at: '2026-08-01T14:00:00Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx',
      gdo_video_sent_at: '2026-08-01T15:00:00Z',
    };
    const rows: FakeMsgRow[] = [
      AGENDA,
      { direction: 'in', body: 'l\'ho visto tutto', template_sid: null, created_at: '2026-08-01T18:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply)
      .mockResolvedValueOnce({
        visibleReply: 'Perfetto, ottimo.',
        appointmentFixed: false, passToHuman: false, videoWatched: true,
      })
      .mockResolvedValueOnce({
        visibleReply: '   ',
        appointmentFixed: false, passToHuman: false, videoWatched: false,
      });

    await drainMarioReplies(supabase, 66, '+391234567890', () => 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(2);
    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toBe('Perfetto, ottimo.');
    expect(calls.convUpdates.some((u) => typeof u.gdo_video_watched_at === 'string')).toBe(true);
  });

  it('modalità postino senza link video: lo segnala e lascia rispondere Mario, niente silenzio', async () => {
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_url: null }), [AGENDA, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ciao! Ti mando tutto tra poco.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.events.some((e: any) => e.type === 'gdo_video_missing' && e.level === 'error')).toBe(true);
    expect(generateMarioReply).toHaveBeenCalledTimes(1);
  });

  it('una conversazione normale non è toccata: nessun video, risposta del modello senza contesto GDO', async () => {
    const rows: FakeMsgRow[] = [
      { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-01T10:00:00Z' },
      { direction: 'in', body: 'ciao', template_sid: null, created_at: '2026-07-25T09:00:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(
      { id: 91, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null },
      rows,
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ciao! Come va?', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    // Prima della fine del Black Friday: dal 1/12 ogni chat non BF ha la nota «scaduta».
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T10:00:00Z'));
    try {
      await drainMarioReplies(supabase, 91, '+391234567890', () => 0);
    } finally {
      vi.useRealTimers();
    }

    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote).toBeUndefined();
    expect(calls.events.some((e: any) => e.type === 'gdo_video_sent')).toBe(false);
  });

  it('se il lead chiede di spostare, il modello risponde E il video esce in coda', async () => {
    const DISDETTA: FakeMsgRow = {
      direction: 'in', body: 'scusa ma mi è uscito un imprevisto, possiamo spostare?',
      template_sid: null, created_at: '2026-07-29T10:02:00Z',
    };
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, DISDETTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'eh ci sta, capita\nsentiti intanto con Noemi, sono cinque minuti',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    // Il lead riceve una risposta alla SUA domanda: prima moriva lì (conv 3647, 3661, 3676, 3704).
    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    const corpi = calls.messageInserts.map((m) => m.body);
    expect(corpi.some((b: string) => b.includes('Noemi'))).toBe(true);
    // Il video esce comunque, come ultima bolla.
    expect(corpi.at(-1)).toContain(VIDEO);
    expect(calls.convUpdates.some((u) => Boolean(u.gdo_video_sent_at))).toBe(true);
    expect(calls.events.some((e: { type: string }) => e.type === 'gdo_video_sent')).toBe(true);
    // Timeout largo: il drain mette una pausa "umana" (fino a 3s) fra una bolla e
    // l'altra e qui le bolle sono tre (due di testo più il video in coda).
  }, 20_000);

  it('la nota di contesto dice al modello che il video sta uscendo adesso', async () => {
    const DOMANDA: FakeMsgRow = {
      direction: 'in', body: 'ma quanto dura la call?', template_sid: null, created_at: '2026-07-29T10:02:00Z',
    };
    const { supabase } = makeDrainSupabase(postino(), [AGENDA, DOMANDA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'trenta quaranta minuti',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    const nota = vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote ?? '';
    expect(nota).toContain('IL VIDEO ESCE ORA');
    expect(nota).not.toContain(NOTA_VIDEO);
  });

  it('una presa d\'atto secca continua a ricevere solo il video', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, RISPOSTA]);

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).toContain(VIDEO);
  });

  it('video già inviato: nessuna bolla col link in coda alla risposta', async () => {
    const rows: FakeMsgRow[] = [
      AGENDA, RISPOSTA,
      { direction: 'out', body: `ecco il video ${VIDEO}`, template_sid: null, created_at: '2026-07-29T10:03:00Z' },
      { direction: 'in', body: 'posso spostare?', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }), rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'eh ci sta, sentiti con Noemi',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.messageInserts[0].body).not.toContain(VIDEO);
  });

  // Il modello si dimentica [VIDEO_VISTO] nel 40% dei casi: qui non lo emette mai.
  const senzaTag = (visibleReply: string) => ({
    visibleReply, appointmentFixed: false, passToHuman: false, videoWatched: false,
  });
  const VIDEO_USCITO: FakeMsgRow = {
    direction: 'out', body: `ecco il video ${VIDEO}`, template_sid: null, created_at: '2026-07-29T10:03:00Z',
  };
  const dopoIlVideo = (body: string): FakeMsgRow => ({
    direction: 'in', body, template_sid: null, created_at: '2026-07-29T18:00:00Z',
  });

  it('"fatto" vale come conferma anche senza il tag del modello', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }),
      [AGENDA, RISPOSTA, VIDEO_USCITO, dopoIlVideo('fatto')],
    );
    // Il turno può rigenerare per infilare il promemoria di Noemi: due risposte pronte.
    vi.mocked(generateMarioReply).mockResolvedValue(senzaTag('perfetto, allora ci siamo'));

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.convUpdates.some((u) => typeof u.gdo_video_watched_at === 'string')).toBe(true);
    const ev = calls.events.find((e: { type: string }) => e.type === 'video_watched');
    expect(ev).toBeTruthy();
    expect(ev.payload.daTag).toBe(false);
  });

  it('"lo guardo stasera" non è una conferma', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }),
      [AGENDA, RISPOSTA, VIDEO_USCITO, dopoIlVideo('lo guardo stasera')],
    );
    vi.mocked(generateMarioReply).mockResolvedValue(senzaTag('ok perfetto'));

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.convUpdates.some((u) => 'gdo_video_watched_at' in u)).toBe(false);
  });

  it('senza nessun video mai uscito, "fatto" non conferma niente', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_video_url: null }),
      [AGENDA, dopoIlVideo('fatto')],
    );
    vi.mocked(generateMarioReply).mockResolvedValue(senzaTag('dimmi pure'));

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    expect(calls.convUpdates.some((u) => 'gdo_video_watched_at' in u)).toBe(false);
  });

  it('il tag del modello resta la via principale e continua a funzionare', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_video_sent_at: '2026-07-29T10:03:00Z' }),
      [AGENDA, RISPOSTA, VIDEO_USCITO, dopoIlVideo('👍')],
    );
    vi.mocked(generateMarioReply).mockResolvedValue({
      visibleReply: 'grande', appointmentFixed: false, passToHuman: false, videoWatched: true,
    });

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0);

    const ev = calls.events.find((e: { type: string }) => e.type === 'video_watched');
    expect(ev.payload.daTag).toBe(true);
  });
});

/**
 * Fake Supabase con STATO: la riga conversations vive davvero, così si può
 * osservare chi la riscrive e quando. Serve per il fermo manuale — dove il punto
 * non è "cosa scrive il drain" ma "cosa NON deve riscrivere se nel frattempo la
 * chat è passata a un umano o il lucchetto è di un altro processo".
 */
type FakeConvRow = {
  id: number;
  ai_status: string;
  ai_lock_at: string | null;
  ai_paused_at: string | null;
  ai_started_at?: string | null;
  crm_lead_id?: string | null;
  gdo_agenda_at?: string | null;
  gdo_video_url?: string | null;
  gdo_video_sent_at?: string | null;
};

function makeStatefulDrainSupabase(row: FakeConvRow, initialRows: FakeMsgRow[]) {
  const conv: any = { ...row };
  const messagesRows = [...initialRows];
  const calls = { events: [] as any[], convUpdates: [] as any[], messageInserts: [] as any[] };

  function updateChain(payload: any) {
    const eqs: [string, any][] = [];
    const iss: [string, any][] = [];
    let lockDeveEsserLibero = false;

    function matches(): boolean {
      for (const [col, val] of eqs) if (conv[col] !== val) return false;
      for (const [col, val] of iss) if ((conv[col] ?? null) !== val) return false;
      // `.or('ai_lock_at.is.null,ai_lock_at.lt.<cutoff>')` del claim: qui basta
      // il caso "libero", i lucchetti scaduti hanno un test loro (isLockStale).
      if (lockDeveEsserLibero && conv.ai_lock_at !== null) return false;
      return true;
    }
    function run(): any[] {
      if (!matches()) return [];
      calls.convUpdates.push(payload);
      Object.assign(conv, payload);
      return [conv];
    }

    const stub: any = {
      eq(col: string, val: any) { eqs.push([col, val]); return stub; },
      is(col: string, val: any) { iss.push([col, val]); return stub; },
      or(expr: string) { lockDeveEsserLibero = expr.includes('ai_lock_at.is.null'); return stub; },
      select() { return stub; },
      single() { return Promise.resolve({ data: run()[0] ?? null }); },
      then(resolve: any) { resolve({ data: run() }); },
    };
    return stub;
  }

  const supabase: any = {
    from(table: string) {
      if (table === 'conversations') return { update: updateChain };
      if (table === 'messages') {
        return {
          select() {
            const stub: any = {
              eq() { return stub; }, order() { return stub; }, limit() { return stub; }, gte() { return stub; },
              then(resolve: any) { resolve({ data: messagesRows }); },
            };
            return stub;
          },
          insert(payload: any) {
            messagesRows.push({ direction: 'out', body: payload.body, template_sid: null, created_at: new Date().toISOString() });
            calls.messageInserts.push(payload);
            return Promise.resolve({ data: null });
          },
        };
      }
      return { insert(payload: any) { calls.events.push(payload); return Promise.resolve({ data: null }); } };
    },
  };

  return { supabase, calls, conv };
}

// Prima di questo, un secondo numero dato dal lead in chat moriva lì: il bot
// rispondeva "lo segno, avviso Noemi" e non lo segnava nessuno. [NOTA|...] fa
// arrivare davvero la nota alle Conferme, senza mai chiudere la conversazione:
// non è un esito.
describe('il secondo recapito del lead arriva al CRM come NOTA, senza chiudere la conversazione', () => {
  // Recapito alternativo per una chiamata che il lead GIÀ aspetta: qui la nota basta,
  // la telefonata è già assegnata a qualcuno. Non è il caso del lead che CHIEDE di
  // essere chiamato — quello vuole anche [PASSAGGIO_UMANO], e ha il suo test sotto.
  const rows: FakeMsgRow[] = [
    { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-29T10:00:00Z' },
    { direction: 'in', body: 'per la chiamata di Noemi meglio il 3924538096, l\'altro numero ce l\'ho spento', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
  ];

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'shh');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(inviaNotaAlCrm).mockReset();
    vi.mocked(inviaNotaAlCrm).mockResolvedValue({ sent: true });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('invia la nota al CRM e la conversazione resta viva (non è un esito)', async () => {
    const claimedRow: ClaimedRow = { id: 95, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, lo passo a chi ti chiama.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      notaCrm: 'Secondo recapito del lead: 3924538096',
    });

    await drainMarioReplies(supabase, 95, '+391234567890', () => 0);

    expect(inviaNotaAlCrm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inviaNotaAlCrm).mock.calls[0]).toEqual([
      supabase, 95, 'crm1', 'Secondo recapito del lead: 3924538096', undefined, 'shh',
    ]);
    // Il messaggio al lead è partito una sola volta, il tag non ci resta dentro.
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Perfetto, lo passo a chi ti chiama.']);
    // Non è un esito: nessuna chiamata a sendOutcome, la conversazione resta active.
    expect(sendOutcome).not.toHaveBeenCalled();
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  it('lead non-CRM (nessun crm_lead_id): non tenta l\'invio', async () => {
    const claimedRow: ClaimedRow = { id: 96, ai_started_at: null, crm_lead_id: null, bot_outcome: null };
    const { supabase } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, lo passo a chi ti chiama.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      notaCrm: 'Secondo recapito del lead: 3924538096',
    });

    await drainMarioReplies(supabase, 96, '+391234567890', () => 0);

    expect(inviaNotaAlCrm).not.toHaveBeenCalled();
  });

  it('un invio fallito non manda in errore il turno: il messaggio al lead resta partito', async () => {
    const claimedRow: ClaimedRow = { id: 97, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(inviaNotaAlCrm).mockRejectedValueOnce(new Error('rete giù'));
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, lo passo a chi ti chiama.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      notaCrm: 'Secondo recapito del lead: 3924538096',
    });

    await drainMarioReplies(supabase, 97, '+391234567890', () => 0);

    expect(calls.messageInserts).toHaveLength(1);
    expect(calls.events.some((e: any) => e.type === 'nota_secondo_recapito_non_inviata')).toBe(true);
    // L'eccezione non è arrivata al catch del drain: al retry non rimanderebbe la
    // stessa risposta al lead una seconda volta.
    expect(calls.events.some((e: any) => e.type === 'fenice_ai_error')).toBe(false);
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  it('la risposta del CRM diversa da 2xx si logga ma non blocca il turno', async () => {
    const claimedRow: ClaimedRow = { id: 98, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(inviaNotaAlCrm).mockResolvedValueOnce({ sent: false, status: 500, error: 'http_500' });
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, lo passo a chi ti chiama.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      notaCrm: 'Secondo recapito del lead: 3924538096',
    });

    await drainMarioReplies(supabase, 98, '+391234567890', () => 0);

    expect(calls.events.some((e: any) => e.type === 'nota_secondo_recapito_non_inviata')).toBe(true);
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  it('senza BOT_WEBHOOK_SECRET non tenta l\'invio e lo logga', async () => {
    vi.stubEnv('BOT_WEBHOOK_SECRET', '');
    const claimedRow: ClaimedRow = { id: 99, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, lo passo a chi ti chiama.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      notaCrm: 'Secondo recapito del lead: 3924538096',
    });

    await drainMarioReplies(supabase, 99, '+391234567890', () => 0);

    expect(inviaNotaAlCrm).not.toHaveBeenCalled();
    expect(calls.events.some((e: any) => e.type === 'nota_secondo_recapito_non_inviata')).toBe(true);
  });

  it('senza il tag notaCrm non chiama mai il CRM per la nota', async () => {
    const claimedRow: ClaimedRow = { id: 100, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Certo, dimmi pure.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 100, '+391234567890', () => 0);

    expect(inviaNotaAlCrm).not.toHaveBeenCalled();
  });

  // Il finding di review (round 1): il vincolo "una NOTA non impedisce un esito
  // successivo nello stesso turno" era verificato solo a livello di parsing
  // (mario.test.ts, coesistenza dei due tag nel testo) e per ispezione del codice
  // (nessun break/return prima di `if (result.outcome)`). Qui la prova end-to-end:
  // il modello emette [NOTA|...] insieme a un [ESITO:...] nello stesso turno, ed
  // entrambi i canali devono partire nello stesso drain.
  it('nota ed esito nello stesso turno: partono entrambi (la nota non blocca l\'esito)', async () => {
    const claimedRow: ClaimedRow = { id: 101, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene, allora non se ne parla più.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      notaCrm: 'Secondo recapito del lead: 3924538096',
      outcome: 'DA_SCARTARE', discardReason: 'non interessato',
    });

    await drainMarioReplies(supabase, 101, '+391234567890', () => 0);

    expect(inviaNotaAlCrm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inviaNotaAlCrm).mock.calls[0]).toEqual([
      supabase, 101, 'crm1', 'Secondo recapito del lead: 3924538096', undefined, 'shh',
    ]);
    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({
      outcome: 'DA_SCARTARE', discardReason: 'non interessato',
    });
    // L'esito chiude la conversazione come farebbe senza la nota: la nota non ha
    // deviato o interrotto il percorso normale dell'esito.
    expect(calls.finalStatusWrites).toEqual(['closed']);
  });
});

// Il lead che CHIEDE di essere chiamato e lascia un numero non è il caso sopra: la
// [NOTA|...] da sola non cambia lo stato del lead e non assegna la telefonata a
// nessuno, quindi al lead si risponde "lo passo a chi ti chiama" e poi non lo chiama
// nessuno. Il prompt ora ordina i due tag insieme; qui si verifica che il drain li
// porti davvero fino in fondo tutti e due.
describe('il lead chiede di essere chiamato e lascia un numero: nota E passaggio a una persona', () => {
  const rows: FakeMsgRow[] = [
    { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-29T10:00:00Z' },
    { direction: 'in', body: 'puoi farmi chiamare su questo numero, 3924538096', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
  ];

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'shh');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(inviaNotaAlCrm).mockReset();
    vi.mocked(inviaNotaAlCrm).mockResolvedValue({ sent: true });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('partono entrambi: il numero a chi telefona, la richiesta a una persona', async () => {
    const claimedRow: ClaimedRow = { id: 102, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ti faccio richiamare da una collega su quel numero.',
      appointmentFixed: false, passToHuman: true, videoWatched: false,
      notaCrm: 'Secondo recapito del lead: 3924538096, sue parole: "puoi farmi chiamare su questo numero, 3924538096"',
    });

    await drainMarioReplies(supabase, 102, '+391234567890', () => 0);

    // Il numero arriva a chi telefona...
    expect(inviaNotaAlCrm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inviaNotaAlCrm).mock.calls[0][3]).toContain('3924538096');
    // ...e la telefonata viene assegnata davvero a una persona.
    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'CONTATTO_UMANO' });
    expect(calls.finalStatusWrites).toEqual(['handed_off']);
    // Nessun tag tecnico nella bolla che riceve il lead.
    expect(calls.messageInserts.map((m: any) => m.body).join(' ')).not.toContain('[NOTA');
  });
});

// I due giorni prenotabili che il modello ha visto in questo turno devono arrivare fino
// alla guardia sulla data, altrimenti dopo le 20:00 la finestra ruota e la call appena
// promessa in chat viene scartata: al lead "ci vediamo domani", al CRM "appuntamento
// non fissato", e non lo chiama nessuno.
describe('la finestra vista dal modello viaggia fino all\'esito', () => {
  const rows: FakeMsgRow[] = [
    { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-29T10:00:00Z' },
    { direction: 'in', body: 'va bene domani alle 20', template_sid: null, created_at: '2026-07-29T10:10:00Z' },
  ];

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('passa a sendOutcome i giorni che il prompt di quel turno mostrava', async () => {
    const claimedRow: ClaimedRow = { id: 103, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, ci sentiamo domani alle 20.',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
      outcome: 'APPUNTAMENTO', scheduledAt: '2026-09-11T20:00:00+02:00',
      bookingDays: ['2026-09-11', '2026-09-12'],
    });

    await drainMarioReplies(supabase, 103, '+391234567890', () => 0);

    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({
      outcome: 'APPUNTAMENTO',
      date: '2026-09-11T20:00:00+02:00',
      bookingDays: ['2026-09-11', '2026-09-12'],
    });
  });

  it('senza i giorni (chiamante che non li conosce) l\'esito parte lo stesso: la guardia ricalcola', async () => {
    const claimedRow: ClaimedRow = { id: 104, ai_started_at: null, crm_lead_id: 'crm1', bot_outcome: null };
    const { supabase } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto.',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
      outcome: 'APPUNTAMENTO', scheduledAt: '2026-09-11T20:00:00+02:00',
    });

    await drainMarioReplies(supabase, 104, '+391234567890', () => 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2].bookingDays).toBeUndefined();
  });
});

describe('fermo manuale del bot su una singola chat', () => {
  const OPENING: FakeMsgRow = { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-07-01T10:00:00Z' };
  const INBOUND: FakeMsgRow = { direction: 'in', body: 'ciao', template_sid: null, created_at: '2026-08-01T09:00:00Z' };

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('shouldAutoReply: una conversazione in pausa non riceve risposte, anche se attiva', () => {
    const attiva = { toMatchesFenice: true, autoReplyOn: true, aiOwner: 'mario', aiStatus: 'active', aiPausedAt: null };
    expect(shouldAutoReply(attiva)).toBe(true);
    expect(shouldAutoReply({ ...attiva, aiPausedAt: '2026-08-01T12:00:00Z' })).toBe(false);
  });

  it('shouldReopen: una conversazione in pausa non si riapre al nuovo messaggio del lead', () => {
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'closed', aiPausedAt: null })).toBe(true);
    expect(shouldReopen({ aiOwner: 'mario', aiStatus: 'closed', aiPausedAt: '2026-08-01T12:00:00Z' })).toBe(false);
  });

  it('il drain non claima nemmeno una conversazione già in pausa', async () => {
    const { supabase, calls, conv } = makeStatefulDrainSupabase(
      { id: 100, ai_status: 'active', ai_lock_at: null, ai_paused_at: '2026-08-01T12:00:00Z', ai_started_at: null, crm_lead_id: 'crm1' },
      [OPENING, INBOUND],
    );

    await drainMarioReplies(supabase, 100, '+391234567890', () => 0);

    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(calls.messageInserts).toEqual([]);
    expect(conv.ai_lock_at).toBeNull(); // nessun lucchetto preso
  });

  // Il bug del 1/08/2026: il `finally` riscriveva ai_status senza guardare se il
  // lucchetto fosse ancora suo, quindi un fermo deciso a metà turno spariva e il
  // bot ripartiva al messaggio successivo.
  it('un fermo deciso MENTRE il drain risponde non viene sovrascritto dal rilascio finale', async () => {
    const { supabase, conv } = makeStatefulDrainSupabase(
      { id: 101, ai_status: 'active', ai_lock_at: null, ai_paused_at: null, ai_started_at: null, crm_lead_id: 'crm1' },
      [OPENING, INBOUND],
    );
    vi.mocked(generateMarioReply).mockImplementationOnce(async () => {
      // Un umano preme "ferma il bot" mentre il modello sta generando.
      conv.ai_paused_at = '2026-08-01T12:30:00Z';
      conv.ai_status = 'handed_off';
      return { visibleReply: 'Ciao!', appointmentFixed: false, passToHuman: false, videoWatched: false };
    });

    await drainMarioReplies(supabase, 101, '+391234567890', () => 0);

    expect(conv.ai_status).toBe('handed_off'); // NON riportato ad 'active'
    expect(conv.ai_paused_at).toBe('2026-08-01T12:30:00Z');
    expect(conv.ai_lock_at).toBeNull(); // il lucchetto va comunque rilasciato
  });

  it('se un altro processo ha scavalcato il lucchetto, il rilascio non gli ruba lo stato', async () => {
    const { supabase, conv } = makeStatefulDrainSupabase(
      { id: 102, ai_status: 'active', ai_lock_at: null, ai_paused_at: null, ai_started_at: null, crm_lead_id: 'crm1' },
      [OPENING, INBOUND],
    );
    vi.mocked(generateMarioReply).mockImplementationOnce(async () => {
      // Lucchetto considerato scaduto e riclaimato da un altro drain, che nel
      // frattempo ha pure fissato l'appuntamento.
      conv.ai_lock_at = '2026-08-01T12:31:00Z';
      conv.ai_status = 'booked';
      return { visibleReply: 'Ciao!', appointmentFixed: false, passToHuman: false, videoWatched: false };
    });

    await drainMarioReplies(supabase, 102, '+391234567890', () => 0);

    expect(conv.ai_status).toBe('booked');
    expect(conv.ai_lock_at).toBe('2026-08-01T12:31:00Z'); // il lucchetto altrui resta
  });
});

describe('drainMarioReplies — aggancio del turno lancio', () => {
  const WELCOME: FakeMsgRow = { direction: 'out', body: 'benvenuto lancio', template_sid: 'HX_W', created_at: '2026-09-20T10:00:00Z' };
  const SI: FakeMsgRow = { direction: 'in', body: 'si', template_sid: null, created_at: '2026-09-20T10:05:00Z' };

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(eseguiTurnoLancio).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('con un lancio in corso il round lo fa eseguiTurnoLancio: Mario non viene interpellato', async () => {
    const { supabase, calls } = makeDrainSupabase(
      { id: 42, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L1', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa', leads: { first_name: 'Anna' } },
      [WELCOME, SI],
    );
    await drainMarioReplies(supabase, 42, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[0][1]).toMatchObject({
      conversationId: 42, phone: '+393331234567', crmLeadId: 'crm-L1', fase: 'attesa', nome: 'Anna', inboundBody: 'si',
    });
    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  it('lo stato finale è quello che il turno lancio restituisce', async () => {
    vi.mocked(eseguiTurnoLancio).mockResolvedValueOnce('closed');
    const { supabase, calls } = makeDrainSupabase(
      { id: 43, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L2', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa' },
      [WELCOME, { ...SI, body: 'no' }],
    );
    await drainMarioReplies(supabase, 43, '+393331234567', () => 0);
    expect(calls.finalStatusWrites).toEqual(['closed']);
  });

  it('lancio chiuso: torna Mario di sempre', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({ visibleReply: 'ciao', appointmentFixed: false, passToHuman: false, videoWatched: false } as any);
    const { supabase } = makeDrainSupabase(
      { id: 44, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L3', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso' },
      [WELCOME, SI],
    );
    await drainMarioReplies(supabase, 44, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).not.toHaveBeenCalled();
    expect(generateMarioReply).toHaveBeenCalledTimes(1);
  });

  // Le fasi del B4 passano dallo stesso ramo: `lancio_info` (le risposte del
  // riscaldamento) e `created_at` delle righe devono arrivare al turno, o il post-pitch
  // ricomincia da capo a ogni messaggio e il taglio al lancio non sa dove tagliare.
  it.each(['link_inviato', 'post_pitch', 'scelta_fatta'])('fase %s: il ramo lancio scavalca Mario e passa lancio_info e created_at', async (fase) => {
    const info = { risposte: ['studio informatica'], slotsMostratiAt: null };
    const { supabase, calls } = makeDrainSupabase(
      { id: 45, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L5', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: fase, lancio_info: info, leads: { first_name: 'Anna' } },
      [WELCOME, { ...SI, body: 'qual è il codice?' }],
    );
    await drainMarioReplies(supabase, 45, '+393331234567', () => 0);
    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
    const input = vi.mocked(eseguiTurnoLancio).mock.calls[0][1];
    expect(input).toMatchObject({ conversationId: 45, fase, lancioInfo: info, inboundBody: 'qual è il codice?' });
    expect(input.rows[1]).toMatchObject({ direction: 'in', created_at: SI.created_at });
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  // Il lead scrive "ok", il turno parte, e mentre gira (modello + CRM + Twilio) scrive
  // "alle 10". La bolla del turno viene scritta DOPO, alla fine: in cronologia il secondo
  // messaggio resta sotto la bolla, e il criterio "primo inbound dopo l'ultimo outbound"
  // non lo vede proprio. Prima il drain usciva col `break` e nessuno gli rispondeva: la
  // traccia `fenice_ai_reply` viene scritta a turno finito, quindi per il re-drive quel
  // messaggio risultava gia' gestito.
  it('un inbound arrivato DURANTE il turno, PRIMA della bolla, fa un secondo giro', async () => {
    const { supabase, calls, messagesRows } = makeDrainSupabase(
      { id: 47, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L7', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'post_pitch', leads: { first_name: 'Anna' } },
      [WELCOME, { ...SI, body: 'ok', created_at: '2026-10-05T22:40:00Z' }],
    );
    vi.mocked(eseguiTurnoLancio)
      .mockImplementationOnce(async () => {
        // L'ordine vero: il lead scrive mentre il turno gira, la bolla esce dopo.
        messagesRows.push({ direction: 'in', body: 'alle 10', template_sid: null, created_at: '2026-10-05T22:40:05Z' });
        messagesRows.push({ direction: 'out', body: 'Quando ti chiamiamo?', template_sid: null, created_at: '2026-10-05T22:40:08Z' });
        return 'active';
      })
      .mockImplementationOnce(async () => {
        messagesRows.push({ direction: 'out', body: 'Perfetto, alle 10.', template_sid: null, created_at: '2026-10-05T22:40:20Z' });
        return 'active';
      });
    await drainMarioReplies(supabase, 47, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(2);
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[0][1].inboundBody).toBe('ok');
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[1][1].inboundBody).toBe('alle 10');
    // Il secondo giro non rilavora l'"ok": quel messaggio e' stato consumato dal primo
    // turno e non torna mai come messaggio da gestire.
    expect(vi.mocked(eseguiTurnoLancio).mock.calls.filter((c) => c[1].inboundBody === 'ok')).toHaveLength(1);
    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  // L'altro ordine (il lead scrive DOPO la bolla) deve continuare a funzionare: e' il
  // caso che il criterio vecchio vedeva, e che non va perso.
  it('un inbound arrivato DOPO la bolla fa comunque un secondo giro', async () => {
    const { supabase, messagesRows } = makeDrainSupabase(
      { id: 50, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L10', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'post_pitch' },
      [WELCOME, { ...SI, body: 'ok', created_at: '2026-10-05T22:40:00Z' }],
    );
    vi.mocked(eseguiTurnoLancio)
      .mockImplementationOnce(async () => {
        messagesRows.push({ direction: 'out', body: 'Quando ti chiamiamo?', template_sid: null, created_at: '2026-10-05T22:40:08Z' });
        messagesRows.push({ direction: 'in', body: 'alle 10', template_sid: null, created_at: '2026-10-05T22:40:11Z' });
        return 'active';
      })
      .mockImplementationOnce(async () => 'active');
    await drainMarioReplies(supabase, 50, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(2);
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[1][1].inboundBody).toBe('alle 10');
  });

  // Il lead che scrive a raffica: tre giri e ci si ferma, anche se continua.
  it('al massimo 3 turni di lancio per drain', async () => {
    const { supabase, messagesRows } = makeDrainSupabase(
      { id: 51, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L11', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'post_pitch' },
      [WELCOME, { ...SI, body: 'ok', created_at: '2026-10-05T22:40:00Z' }],
    );
    let n = 0;
    vi.mocked(eseguiTurnoLancio).mockImplementation(async () => {
      n += 1;
      messagesRows.push({ direction: 'in', body: 'ancora ' + n, template_sid: null, created_at: '2026-10-05T22:4' + n + ':00Z' });
      messagesRows.push({ direction: 'out', body: 'ok', template_sid: null, created_at: '2026-10-05T22:4' + n + ':05Z' });
      return 'active';
    });
    await drainMarioReplies(supabase, 51, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(3);
    vi.mocked(eseguiTurnoLancio).mockReset();
    vi.mocked(eseguiTurnoLancio).mockResolvedValue('active');
  });

  // Il caso vero del B1: il lead scrive "si", e mentre il turno gira scrive "si si".
  // Il primo giro manda "posto bloccato" e porta la fase a `posto_bloccato`; il secondo
  // giro DEVE vedere la fase nuova, altrimenti il ramo `gia_bloccato` non scatta e il
  // lead si prende due volte lo stesso messaggio.
  it('il secondo giro rilegge la fase: niente "posto bloccato" due volte', async () => {
    const { supabase, calls, messagesRows } = makeDrainSupabase(
      { id: 52, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L12', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa' },
      [WELCOME, { ...SI, body: 'sì', created_at: '2026-10-01T10:00:00Z' }],
    );
    // Stand-in del turno vero: si comporta come `decideLancioTurno` sulle due fasi —
    // da 'attesa' manda il testo fisso e sposta la fase, da 'posto_bloccato' tace.
    vi.mocked(eseguiTurnoLancio).mockImplementation(async (_supa: any, i: any) => {
      if (i.fase === 'attesa') {
        messagesRows.push({ direction: 'in', body: 'sì sì', template_sid: null, created_at: '2026-10-01T10:00:05Z' });
        await supabase.from('messages').insert({ conversation_id: 52, direction: 'out', body: TESTO_POSTO_BLOCCATO });
        await supabase.from('event_log').insert({ type: 'lancio_posto_bloccato', payload: { conversationId: 52 }, message: 'posto bloccato', level: 'info' });
        (supabase as any).__row.lancio_fase = 'posto_bloccato';
      }
      return 'active';
    });
    await drainMarioReplies(supabase, 52, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(2);
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[0][1].fase).toBe('attesa');
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[1][1]).toMatchObject({ fase: 'posto_bloccato', inboundBody: 'sì sì' });
    expect(calls.messageInserts.filter((m) => m.body === TESTO_POSTO_BLOCCATO)).toHaveLength(1);
    expect(calls.events.filter((e) => e.type === 'lancio_posto_bloccato')).toHaveLength(1);
    vi.mocked(eseguiTurnoLancio).mockReset();
    vi.mocked(eseguiTurnoLancio).mockResolvedValue('active');
  });

  // Fase terminale scritta dal primo giro (congedo accettato dal CRM): anche se il turno
  // ha restituito 'active' — il congedo da ritentare lo fa — non si riscrive al lead.
  it('se il primo giro porta la fase fuori dal lancio, il secondo non parte', async () => {
    const { supabase, calls, messagesRows } = makeDrainSupabase(
      { id: 53, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L13', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa' },
      [WELCOME, { ...SI, body: 'non mi interessa', created_at: '2026-10-01T10:00:00Z' }],
    );
    vi.mocked(eseguiTurnoLancio).mockImplementationOnce(async () => {
      messagesRows.push({ direction: 'in', body: 'anzi aspetta', template_sid: null, created_at: '2026-10-01T10:00:05Z' });
      (supabase as any).__row.lancio_fase = 'chiuso';
      return 'active';
    });
    await drainMarioReplies(supabase, 53, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
    expect(calls.events.find((e) => e.type === 'lancio_giro_interrotto')).toMatchObject({ payload: { motivo: 'fase_chiuso' } });
  });

  // Un umano prende in mano la chat mentre il turno gira: il bot non ci torna sopra.
  it('chat passata a un umano durante il turno: nessun secondo giro', async () => {
    const { supabase, calls, messagesRows } = makeDrainSupabase(
      { id: 54, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L14', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'post_pitch' },
      [WELCOME, { ...SI, body: 'ok', created_at: '2026-10-01T10:00:00Z' }],
    );
    vi.mocked(eseguiTurnoLancio).mockImplementationOnce(async () => {
      messagesRows.push({ direction: 'in', body: 'ancora una cosa', template_sid: null, created_at: '2026-10-01T10:00:05Z' });
      (supabase as any).__row.ai_paused_at = '2026-10-01T10:00:06Z';
      return 'active';
    });
    await drainMarioReplies(supabase, 54, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
    expect(calls.events.find((e) => e.type === 'lancio_giro_interrotto')).toMatchObject({ payload: { motivo: 'chat_di_un_umano' } });
  });

  it('nessun messaggio nuovo durante il turno: un giro solo, il drain non rilavora lo stesso inbound', async () => {
    const { supabase } = makeDrainSupabase(
      { id: 48, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L8', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'link_inviato' },
      [WELCOME, SI],
    );
    // Il turno tace (fuori orario, solo media): l'inbound resta scoperto, ma e' lo STESSO.
    vi.mocked(eseguiTurnoLancio).mockResolvedValue('active');
    await drainMarioReplies(supabase, 48, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
  });

  it('un turno che chiude (congedo) non fa un secondo giro, nemmeno con un messaggio nuovo', async () => {
    const { supabase, messagesRows } = makeDrainSupabase(
      { id: 49, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L9', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'post_pitch' },
      [WELCOME, { ...SI, body: 'non mi interessa', created_at: '2026-10-05T22:40:00Z' }],
    );
    vi.mocked(eseguiTurnoLancio).mockImplementationOnce(async () => {
      messagesRows.push({ direction: 'in', body: 'anzi aspetta', template_sid: null, created_at: '2026-10-05T22:40:05Z' });
      messagesRows.push({ direction: 'out', body: 'Nessun problema!', template_sid: null, created_at: '2026-10-05T22:40:08Z' });
      return 'closed';
    });
    await drainMarioReplies(supabase, 49, '+393331234567', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
  });

  it('senza lancio_info sulla conversazione il turno riceve null, non undefined', async () => {
    const { supabase } = makeDrainSupabase(
      { id: 46, ai_started_at: '2026-09-20T09:00:00Z', crm_lead_id: 'crm-L6', bot_outcome: null, gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null,
        lancio_slug: 'webdev-2026-10', lancio_fase: 'post_pitch' },
      [WELCOME, SI],
    );
    await drainMarioReplies(supabase, 46, '+393331234567', () => 0);
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[0][1].lancioInfo).toBeNull();
  });
});

describe('drainMarioReplies — un claim fallito non e un silenzio', () => {
  /** Finto minimo: il claim risponde con l'errore dato, tutto il resto raccoglie. */
  function supabaseClaimKo(error: { message: string; code?: string } | null) {
    const eventi: any[] = [];
    const supabase: any = {
      from(table: string) {
        if (table === 'conversations') {
          return {
            update() {
              const q: any = {
                eq: () => q, is: () => q, or: () => q, select: () => q,
                single: () => Promise.resolve({ data: null, error }),
              };
              return q;
            },
          };
        }
        return { insert: (p: any) => { eventi.push(p); return Promise.resolve({ data: null }); } };
      },
    };
    return { supabase, eventi };
  }

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  // Le colonne `lancio_*` sono entrate in questa select: con la migrazione non applicata
  // il claim torna `data: null` come una conversazione non claimabile, e il bot tacerebbe
  // per TUTTI senza una riga di log.
  it('colonna sconosciuta (42703): riga event_log di errore e console.error, senza lanciare', async () => {
    const spia = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { supabase, eventi } = supabaseClaimKo({
      message: 'column conversations.lancio_slug does not exist', code: '42703',
    });
    await expect(drainMarioReplies(supabase, 77, '+393331234567', () => 0)).resolves.toBeUndefined();
    const riga = eventi.find((e) => e.type === 'fenice_ai_claim_error');
    expect(riga).toMatchObject({ level: 'error', payload: { conversationId: 77, code: '42703' } });
    expect(spia).toHaveBeenCalled();
    expect(generateMarioReply).not.toHaveBeenCalled();
  });

  it('PGRST116 (nessuna riga) resta muto: e il caso normale di una conv gia claimata', async () => {
    const { supabase, eventi } = supabaseClaimKo({ message: 'no rows', code: 'PGRST116' });
    await drainMarioReplies(supabase, 78, '+393331234567', () => 0);
    expect(eventi.map((e) => e.type)).not.toContain('fenice_ai_claim_error');
  });
});

describe('shouldAdoptInbound', () => {
  const ok = {
    toMatchesFenice: true,
    adoptionOn: true,
    autoReplyOn: true,
    aiOwner: null,
    aiPausedAt: null,
    handedOffAt: null,
    hasOutbound: false,
  };
  it('vero: il lead ha scritto per primo e la chat non è di nessuno', () => {
    expect(shouldAdoptInbound(ok)).toBe(true);
  });
  it('falso se il numero non è quello di Fenice', () => {
    expect(shouldAdoptInbound({ ...ok, toMatchesFenice: false })).toBe(false);
  });
  it('falso a interruttore spento', () => {
    expect(shouldAdoptInbound({ ...ok, adoptionOn: false })).toBe(false);
  });
  // Il kill-switch del pannello lo si spegne durante un incidente: adottare senza
  // poter rispondere lascia quella chat fuori da tutte le reti di recupero.
  it('falso col bot generale spento dal pannello: non si adotta chi non si può servire', () => {
    expect(shouldAdoptInbound({ ...ok, autoReplyOn: false })).toBe(false);
  });
  it('falso se la chat è già di qualcuno', () => {
    expect(shouldAdoptInbound({ ...ok, aiOwner: 'mario' })).toBe(false);
  });
  it('falso col fermo manuale o con la chat passata a una persona', () => {
    expect(shouldAdoptInbound({ ...ok, aiPausedAt: '2026-09-04T10:00:00Z' })).toBe(false);
    expect(shouldAdoptInbound({ ...ok, handedOffAt: '2026-09-04T10:00:00Z' })).toBe(false);
  });
  // Il caso che conta di più: una chat di campagna ha ai_owner nullo e un outbound
  // partito. Adottarla vorrebbe dire mettere il bot sopra 2.680 conversazioni.
  it('falso se un messaggio nostro è già partito (campagne, invii a mano)', () => {
    expect(shouldAdoptInbound({ ...ok, hasOutbound: true })).toBe(false);
  });
  it('con il pulsante del webinar una chat con outbound in passato si adotta lo stesso', () => {
    expect(shouldAdoptInbound({ ...ok, hasOutbound: true, lancioPulsante: true })).toBe(true);
  });
  it('il pulsante non scavalca gli altri veti: bot spento, pausa, passata a una persona, chat di Mario', () => {
    expect(shouldAdoptInbound({ ...ok, lancioPulsante: true, autoReplyOn: false })).toBe(false);
    expect(shouldAdoptInbound({ ...ok, lancioPulsante: true, adoptionOn: false })).toBe(false);
    expect(shouldAdoptInbound({ ...ok, lancioPulsante: true, aiPausedAt: '2026-10-05T20:00:00Z' })).toBe(false);
    expect(shouldAdoptInbound({ ...ok, lancioPulsante: true, handedOffAt: '2026-10-05T20:00:00Z' })).toBe(false);
    expect(shouldAdoptInbound({ ...ok, lancioPulsante: true, aiOwner: 'mario' })).toBe(false);
  });
});

// Un lead adottato dal webhook non ha `crm_lead_id`: il CRM non lo conosce ancora e
// l'esito non ha dove andare. Le DECISIONI (declassamento, guardia sulla data, richiamo
// senza data) vivono in `registraEsitoSenzaLeadId`, accanto a `sendOutcome`, e hanno i
// loro test in `lib/bot-outcome.test.ts`: qui si verifica il collegamento.
describe('drainMarioReplies — esito di un lead che il CRM non conosce', () => {
  const OPENING: FakeMsgRow = { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-09-01T10:00:00Z' };

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(registraEsitoSenzaLeadId).mockClear();
    vi.mocked(registraEsitoSenzaLeadId).mockResolvedValue({ decisione: 'registrato', chiudi: true });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  type Risposta = Awaited<ReturnType<typeof generateMarioReply>>;
  function conEsito(claimedRow: ClaimedRow, body: string, reply: Risposta) {
    const rows: FakeMsgRow[] = [
      OPENING,
      { direction: 'in', body, template_sid: null, created_at: '2026-09-04T09:00:00Z' },
    ];
    const fake = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply);
    return fake;
  }

  it("l'esito passa dalle decisioni condivise, non dalla rete, e porta con se' l'appuntamento gia' in piedi", async () => {
    const claimedRow: ClaimedRow = {
      id: 7246, ai_started_at: null, crm_lead_id: null,
      bot_outcome: 'APPUNTAMENTO', bot_scheduled_at: '2026-09-08T15:00:00+02:00',
    };
    const { supabase } = conEsito(claimedRow, 'lasciamo stare, non mi interessa piu', {
      visibleReply: 'Va bene, mi segno tutto.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'DA_SCARTARE', discardReason: 'ci ha ripensato',
    });

    await drainMarioReplies(supabase, 7246, '+391234567890', () => 0);

    // Niente rete: senza leadId non c'e' dove consegnare.
    expect(sendOutcome).not.toHaveBeenCalled();
    expect(registraEsitoSenzaLeadId).toHaveBeenCalledTimes(1);
    const chiamata = vi.mocked(registraEsitoSenzaLeadId).mock.calls[0];
    expect(chiamata[1]).toBe(7246);
    expect(chiamata[2]).toMatchObject({ outcome: 'DA_SCARTARE', discardReason: 'ci ha ripensato' });
    // Le parole vere del lead, non la parafrasi del modello.
    expect(chiamata[2].leadWords).toBe('lasciamo stare, non mi interessa piu');
    // Lo stato in piedi arriva dal claim: senza, la decisione declasserebbe l'appuntamento.
    expect(chiamata[3]).toEqual({
      botOutcome: 'APPUNTAMENTO', botScheduledAt: '2026-09-08T15:00:00+02:00',
    });
  });

  it('decisione che chiude: il bot smette di parlare', async () => {
    vi.mocked(registraEsitoSenzaLeadId).mockResolvedValueOnce({ decisione: 'registrato', chiudi: true });
    const claimedRow: ClaimedRow = { id: 7247, ai_started_at: null, crm_lead_id: null, bot_outcome: null };
    const { supabase, calls } = conEsito(claimedRow, 'va bene giovedi alle 15', {
      visibleReply: 'Perfetto, ti ho fissato giovedi alle 15.',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
      outcome: 'APPUNTAMENTO', scheduledAt: '2026-09-10T15:00:00+02:00',
    });

    await drainMarioReplies(supabase, 7247, '+391234567890', () => 0);

    expect(calls.finalStatusWrites).toEqual(['closed']);
  });

  // Il caso della domenica e del richiamo senza data: la conversazione resta viva
  // apposta, il bot deve poter ancora chiedere una data buona invece di sparire.
  it('decisione che NON chiude: la conversazione resta attiva', async () => {
    vi.mocked(registraEsitoSenzaLeadId).mockResolvedValueOnce({ decisione: 'data_non_fissabile', chiudi: false });
    const claimedRow: ClaimedRow = { id: 7248, ai_started_at: null, crm_lead_id: null, bot_outcome: null };
    const { supabase, calls } = conEsito(claimedRow, 'per me va bene domenica', {
      visibleReply: 'Ci provo, ti confermo.',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
      outcome: 'APPUNTAMENTO', scheduledAt: '2026-09-13T15:00:00+02:00',
    });

    await drainMarioReplies(supabase, 7248, '+391234567890', () => 0);

    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  // Sui lead dei GDO l'esito non e' nostro: il ramo non deve nemmeno essere sfiorato.
  it('lead postino: nessuna registrazione locale, il lead e\' del GDO', async () => {
    const claimedRow: ClaimedRow = {
      id: 7249, ai_started_at: null, crm_lead_id: null, bot_outcome: null,
      gdo_agenda_at: '2026-09-01T10:00:00Z', gdo_video_url: 'https://esempio/v', gdo_video_sent_at: '2026-09-01T10:05:00Z',
    };
    const { supabase } = conEsito(claimedRow, 'non mi interessa piu', {
      visibleReply: 'Va bene.',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'DA_SCARTARE',
    });

    await drainMarioReplies(supabase, 7249, '+391234567890', () => 0);

    expect(registraEsitoSenzaLeadId).not.toHaveBeenCalled();
  });
});

describe('drainMarioReplies — dopo il follow-up la chat passa a Mario nello STESSO drain (B5)', () => {
  const LIVE = 'https://corso.feniceacademy.it/live-webdev-2026';
  const FU: FakeMsgRow = { direction: 'out', body: 'Ciao Anna, ieri sera alla live...', template_sid: 'HX_FU', created_at: '2026-10-06T10:10:00Z' };
  const RISPOSTA: FakeMsgRow = { direction: 'in', body: 'si mi interessa, mandami il video', template_sid: null, created_at: '2026-10-06T10:20:00Z' };
  const riga = (): ClaimedRow => ({
    id: 7, ai_started_at: null, crm_lead_id: 'crm7', bot_outcome: null,
    lancio_slug: 'webdev-2026-10', lancio_fase: 'followup_inviato', lancio_info: null,
  });
  const rispostaMario = (testo: string) => ({
    visibleReply: testo, appointmentFixed: false, passToHuman: false, videoWatched: false, outcome: undefined, scheduledAt: undefined,
  });

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(eseguiTurnoLancio).mockReset();
    vi.mocked(getLancioSettings).mockClear();
    // Scenari di DOPO la live: dal 02/10 il link della live vale solo da lancio_evento_at.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T10:30:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('handed_to_mario: Mario risponde subito, con il link della live nel contesto, e ai_status resta active', async () => {
    vi.mocked(eseguiTurnoLancio).mockResolvedValueOnce('handed_to_mario');
    vi.mocked(generateMarioReply).mockResolvedValueOnce(rispostaMario(`Perfetto! Ecco il video della live: ${LIVE}`));
    const { supabase, calls } = makeDrainSupabase(riga(), [FU, RISPOSTA]);

    await drainMarioReplies(supabase, 7, '+391234567890', () => 0);

    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string };
    expect(opts.contextNote).toContain(LIVE);
    expect(opts.contextNote).toContain('conferenza-*');
    expect(calls.messageInserts.map((m) => m.body)).toEqual([`Perfetto! Ecco il video della live: ${LIVE}`]);
    // Il link della live e' ufficiale: nessun "link inventato" a log.
    expect(calls.events.map((e) => e.type)).not.toContain('unknown_fenice_link');
    // Il quarto stato del turno non arriva MAI a conversations.ai_status.
    expect(calls.finalStatusWrites).toEqual(['active']);
    expect(calls.finalStatusWrites).not.toContain('handed_to_mario');
  });

  // PO 02/10: il link si imposta in anticipo ma la pagina e' attiva solo dopo la live.
  it('prima della live il link impostato NON esce: video classici e nessun warn', async () => {
    vi.setSystemTime(new Date('2026-10-02T10:30:00Z'));
    vi.mocked(eseguiTurnoLancio).mockResolvedValueOnce('handed_to_mario');
    vi.mocked(generateMarioReply).mockResolvedValueOnce(rispostaMario('Ciao! Raccontami: lavori al momento?'));
    const { supabase, calls } = makeDrainSupabase(riga(), [FU, RISPOSTA]);

    await drainMarioReplies(supabase, 7, '+391234567890', () => 0);

    const opts = vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string };
    expect(opts.contextNote ?? '').not.toContain(LIVE);
    expect(calls.events.map((e) => e.type)).not.toContain('lancio_video_live_link_missing');
  });

  it('senza lancio_video_live_link: Mario risponde coi video classici (nessun video della live, solo il divieto di passare la chat) e resta un warn', async () => {
    vi.mocked(getLancioSettings).mockResolvedValueOnce({
      attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null, offertaDelMeseLink: null,
      eventoAt: '2026-10-05T21:00:00+02:00', blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0,
    });
    vi.mocked(eseguiTurnoLancio).mockResolvedValueOnce('handed_to_mario');
    vi.mocked(generateMarioReply).mockResolvedValueOnce(rispostaMario('Ciao! Raccontami: lavori al momento?'));
    const { supabase, calls } = makeDrainSupabase(riga(), [FU, RISPOSTA]);

    await drainMarioReplies(supabase, 7, '+391234567890', () => 0);

    const opts = vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string };
    expect(opts.contextNote).not.toMatch(/registrazione della live/);
    expect(opts.contextNote).toContain('Non usare MAI [PASSAGGIO_UMANO]');
    expect(calls.events.map((e) => e.type)).toContain('lancio_video_live_link_missing');
    expect(calls.finalStatusWrites).toEqual(['active']);
  });

  // Il 6/10 mattina, con il link non ancora impostato, questo warn usciva a ogni drain di
  // ogni chat del lancio: centinaia di righe identiche addosso agli eventi che contano.
  it('senza lancio_video_live_link il warn si scrive UNA volta per chat, non a ogni drain', async () => {
    const senzaLink = {
      attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null, offertaDelMeseLink: null,
      eventoAt: '2026-10-05T21:00:00+02:00', blastPerimetro: 'tutti' as const, sender: 'principale' as const, quotaSecondario: 0,
    };
    vi.mocked(getLancioSettings).mockResolvedValueOnce(senzaLink).mockResolvedValueOnce(senzaLink);
    vi.mocked(eseguiTurnoLancio).mockResolvedValueOnce('handed_to_mario').mockResolvedValueOnce('handed_to_mario');
    vi.mocked(generateMarioReply)
      .mockResolvedValueOnce(rispostaMario('Ciao! Raccontami: lavori al momento?'))
      .mockResolvedValueOnce(rispostaMario('Perfetto, ti mando due cose.'));
    const { supabase, calls, messagesRows } = makeDrainSupabase(riga(), [FU, RISPOSTA]);

    await drainMarioReplies(supabase, 7, '+391234567890', () => 0);
    messagesRows.push({ direction: 'in', body: 'ci sei?', template_sid: null, created_at: '2026-10-06T11:00:00Z' });
    await drainMarioReplies(supabase, 7, '+391234567890', () => 0);

    expect(calls.events.filter((e) => e.type === 'lancio_video_live_link_missing')).toHaveLength(1);
  });

  it('un turno che chiude il lancio in altro modo (closed) non passa a Mario e scrive closed', async () => {
    vi.mocked(eseguiTurnoLancio).mockResolvedValueOnce('closed');
    const { supabase, calls } = makeDrainSupabase({ ...riga(), lancio_fase: 'attesa' }, [FU, RISPOSTA]);

    await drainMarioReplies(supabase, 7, '+391234567890', () => 0);

    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(calls.finalStatusWrites).toEqual(['closed']);
  });
});

// Task 5 (piano 2026-10-01), conv 9676: chat del lancio in posto_bloccato che e' anche
// il lead di un GDO (agenda mandata). "Buongiorno, non dovevamo sentirci alle 12?" non e'
// del lancio: il turno lo passa al postino e Mario/Marta risponde nello STESSO drain, col
// contesto GDO e senza toccare la fase del lancio. Il messaggio dopo torna al lancio.
describe('drainMarioReplies — messaggio del lancio passato al postino GDO (Task 5)', () => {
  const AGENDA: FakeMsgRow = { direction: 'out', body: 'agenda del GDO', template_sid: 'HX_AG', created_at: '2026-10-01T08:00:00Z' };
  const DOMANDA: FakeMsgRow = { direction: 'in', body: 'Buongiorno, non dovevamo sentirci alle 12?', template_sid: null, created_at: '2026-10-01T10:00:00Z' };
  const riga = (): ClaimedRow => ({
    id: 9676, ai_started_at: null, crm_lead_id: 'crm9676', bot_outcome: null,
    gdo_agenda_at: '2026-10-01T08:00:00Z', gdo_video_url: 'https://corso.feniceacademy.it/video-gdo', gdo_video_sent_at: '2026-10-01T08:01:00Z',
    gdo_appuntamento_at: '2026-10-01T10:00:00Z',
    lancio_slug: 'webdev-2026-10', lancio_fase: 'posto_bloccato', lancio_info: null, leads: { first_name: 'Anna' },
  });

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(eseguiTurnoLancio).mockReset();
    vi.mocked(eseguiTurnoLancio).mockResolvedValue('active');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('handed_to_postino: risponde il postino nello stesso drain, la fase del lancio non cambia', async () => {
    vi.mocked(eseguiTurnoLancio).mockResolvedValueOnce('handed_to_postino');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ciao Anna! La call col consulente resta confermata.', appointmentFixed: false, passToHuman: false, videoWatched: false,
    } as any);
    const { supabase, calls, messagesRows } = makeDrainSupabase(riga(), [AGENDA, DOMANDA]);

    await drainMarioReplies(supabase, 9676, '+391234567890', () => 0);

    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[0][1]).toMatchObject({
      contestoGdo: { gdoAgendaAt: '2026-10-01T08:00:00Z', gdoAppuntamentoAt: '2026-10-01T10:00:00Z' },
    });
    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string; personaName?: string };
    // Ramo postino: contesto GDO e la firma dell'agenda, nessuna nota della live.
    expect(opts.contextNote).toContain(GDO_CONTEXT_NOTE);
    expect(opts.personaName).toBe('Marta');
    expect(opts.contextNote).not.toContain('Non usare MAI [PASSAGGIO_UMANO]');
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Ciao Anna! La call col consulente resta confermata.']);
    expect(calls.convUpdates.some((u: any) => 'lancio_fase' in u)).toBe(false);
    expect(calls.finalStatusWrites).toEqual(['active']);
    expect(calls.finalStatusWrites).not.toContain('handed_to_postino');

    // Il messaggio dopo torna al turno del lancio.
    messagesRows.push({ direction: 'out', body: 'Ciao Anna! La call col consulente resta confermata.', template_sid: null, created_at: '2026-10-01T10:01:00Z' });
    messagesRows.push({ direction: 'in', body: 'a che ora è la live?', template_sid: null, created_at: '2026-10-01T10:05:00Z' });
    await drainMarioReplies(supabase, 9676, '+391234567890', () => 0);
    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(2);
    expect(vi.mocked(eseguiTurnoLancio).mock.calls[1][1]).toMatchObject({ fase: 'posto_bloccato', inboundBody: 'a che ora è la live?' });
    expect(generateMarioReply).toHaveBeenCalledTimes(1);
  });

  it('passaggio al secondo giro: il postino risponde sul messaggio di quel giro', async () => {
    let messaggi: FakeMsgRow[] = [];
    vi.mocked(eseguiTurnoLancio)
      .mockImplementationOnce(async () => {
        // Durante il primo turno (una domanda sulla live) arriva la domanda sulla call.
        messaggi.push({ direction: 'out', body: 'La live dura circa due ore.', template_sid: null, created_at: '2026-10-01T10:00:30Z' });
        messaggi.push({ direction: 'in', body: 'E la call delle 12 è confermata?', template_sid: null, created_at: '2026-10-01T10:00:20Z' });
        return 'active';
      })
      .mockResolvedValueOnce('handed_to_postino');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Sì, confermata.', appointmentFixed: false, passToHuman: false, videoWatched: false,
    } as any);
    const { supabase, messagesRows } = makeDrainSupabase(riga(), [AGENDA, { ...DOMANDA, body: 'quanto dura la live?' }]);
    messaggi = messagesRows;
    // Ogni lettura della cronologia torna una COPIA (come il DB vero): senza, la cronologia
    // del primo giro vedrebbe comunque i messaggi aggiunti dopo e il test non direbbe niente.
    const from = supabase.from.bind(supabase);
    supabase.from = (t: string) => {
      const q = from(t);
      if (t !== 'messages') return q;
      const select = q.select.bind(q);
      q.select = (...a: unknown[]) => {
        const st = select(...a);
        const then = st.then.bind(st);
        st.then = (res: any) => then((r: any) => res({ ...r, data: [...r.data] }));
        return st;
      };
      return q;
    };

    await drainMarioReplies(supabase, 9676, '+391234567890', () => 0);

    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(2);
    const history = vi.mocked(generateMarioReply).mock.calls[0][0] as { content: string }[];
    expect(history.map((h) => h.content)).toContain('E la call delle 12 è confermata?');
  });
});

describe('shouldReopen — veto sulle chat del lancio restituite al pool (C8)', () => {
  const base = { aiOwner: 'mario', aiStatus: 'closed', aiPausedAt: null, lancioSlug: 'webdev-2026-10', lancioInfo: null };
  it('restituito: mai, anche se closed e senza congedo', () => {
    expect(shouldReopen({ ...base, lancioFase: 'restituito' })).toBe(false);
  });
  it('chiuso dal follow-up: si riapre come una chat normale', () => {
    expect(shouldReopen({ ...base, lancioFase: 'chiuso' })).toBe(true);
  });
  it('senza slug la fase non conta', () => {
    expect(shouldReopen({ ...base, lancioSlug: null, lancioFase: 'restituito' })).toBe(true);
  });
  it('il congedo continua a vincere', () => {
    expect(shouldReopen({ ...base, lancioFase: 'chiuso', lancioInfo: { congedo_at: '2026-10-05T23:00:00Z' } })).toBe(false);
  });
});

describe('drainMarioReplies — chi scrive dal link "professione dello Sviluppatore AI" (PO 24/09/2026)', () => {
  const LIVE = 'https://corso.feniceacademy.it/live-webdev-2026';
  const LINK: FakeMsgRow = {
    direction: 'in', body: 'Ciao, ho visto la professione dello Sviluppatore AI e vorrei più informazioni', template_sid: null, created_at: '2026-10-07T10:00:00Z',
  };
  const riga = (): ClaimedRow => ({
    id: 9, ai_started_at: null, crm_lead_id: 'crm9', bot_outcome: null,
    lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso', lancio_ingresso: 'link_sviluppatore', lancio_info: null,
  } as ClaimedRow);
  const rispostaMario = (testo: string) => ({
    visibleReply: testo, appointmentFixed: false, passToHuman: false, videoWatched: false, outcome: undefined, scheduledAt: undefined,
  });
  const nota = () => (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(eseguiTurnoLancio).mockClear();
    vi.mocked(getLancioSettings).mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('dopo la live: Mario (non il turno del lancio) chiede della live, col video della live e la dichiarazione IA', async () => {
    vi.setSystemTime(new Date('2026-10-07T10:01:00Z'));
    vi.mocked(generateMarioReply).mockResolvedValueOnce(rispostaMario('Ciao! Hai visto la live del 5 ottobre?'));
    const { supabase } = makeDrainSupabase(riga(), [LINK]);

    await drainMarioReplies(supabase, 9, '+391234567890', () => 0);

    expect(eseguiTurnoLancio).not.toHaveBeenCalled();
    expect(nota()).toMatch(/se ha visto la live/i);
    expect(nota()).toContain(LIVE);
    expect(nota()).toContain(NOTA_PRIMO_CONTATTO);
  });

  it('prima della live: niente domanda sulla live, niente video della live, nessun avviso', async () => {
    vi.setSystemTime(new Date('2026-09-25T10:00:00Z'));
    vi.mocked(generateMarioReply).mockResolvedValueOnce(rispostaMario('Ciao!'));
    const { supabase, calls } = makeDrainSupabase(riga(), [{ ...LINK, created_at: '2026-09-25T09:59:00Z' }]);

    await drainMarioReplies(supabase, 9, '+391234567890', () => 0);

    expect(nota()).not.toMatch(/se ha visto la live/i);
    expect(nota()).not.toContain(LIVE);
    expect(nota()).toContain(NOTA_PRIMO_CONTATTO);
    expect(calls.events.map((e) => e.type)).not.toContain('lancio_video_live_link_missing');
  });
});

describe('drainMarioReplies — passata a Mario dopo la notte del webinar (PO 25/09)', () => {
  const LIVE = 'https://corso.feniceacademy.it/live-webdev-2026';
  const PULSANTE: FakeMsgRow = {
    direction: 'in', body: 'Ho seguito la live Web Developer AI e voglio saperne di più', template_sid: null, created_at: '2026-10-06T10:00:00Z',
  };
  const rispostaMario = (testo: string) => ({
    visibleReply: testo, appointmentFixed: false, passToHuman: false, videoWatched: false, outcome: undefined, scheduledAt: undefined,
  });
  const nota = () => (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(eseguiTurnoLancio).mockReset();
    vi.mocked(getLancioSettings).mockClear();
    // Scenari di DOPO la live: dal 02/10 il link della live vale solo da lancio_evento_at.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T10:30:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('pulsante premuto il 6 (fase chiuso + marcatore): Mario col contesto della live, senza chiedere se l ha vista', async () => {
    const riga = {
      id: 11, ai_started_at: null, crm_lead_id: 'crm11', bot_outcome: null,
      lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso', lancio_ingresso: 'lista',
      lancio_info: { risposte: [], mario_dopo_notte: { da: 'pulsante', at: '2026-10-06T10:00:05Z' } },
    } as unknown as ClaimedRow;
    vi.mocked(generateMarioReply).mockResolvedValueOnce(rispostaMario('Ciao! Cosa ti ha colpito della live?'));
    const { supabase } = makeDrainSupabase(riga, [PULSANTE]);

    await drainMarioReplies(supabase, 11, '+391234567890', () => 0);

    expect(eseguiTurnoLancio).not.toHaveBeenCalled();
    expect(nota()).toMatch(/dal pulsante mostrato alla fine della live/);
    expect(nota()).toMatch(/non chiedergli se l'ha vista/);
    expect(nota()).not.toMatch(/ha risposto al nostro messaggio del giorno dopo/);
    expect(nota()).toContain(LIVE);
    expect(nota()).toContain('[PASSAGGIO_UMANO]');
  });

  it('post_pitch che attraversa le 03:00: il turno passa la mano, Mario legge il marcatore e le risposte della sera', async () => {
    const riga = {
      id: 12, ai_started_at: null, crm_lead_id: 'crm12', bot_outcome: null,
      lancio_slug: 'webdev-2026-10', lancio_fase: 'post_pitch', lancio_ingresso: 'lista',
      lancio_info: { risposte: ['faccio il magazziniere'] },
    } as unknown as ClaimedRow;
    vi.mocked(eseguiTurnoLancio).mockImplementationOnce(async () => {
      // Quello che fa il turno vero: fase chiuso e marcatore su lancio_info.
      (riga as unknown as { lancio_fase: string }).lancio_fase = 'chiuso';
      (riga as unknown as { lancio_info: unknown }).lancio_info = {
        risposte: ['faccio il magazziniere'], mario_dopo_notte: { da: 'post_pitch', at: '2026-10-06T08:00:00Z' },
      };
      return 'handed_to_mario';
    });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(rispostaMario('Ciao! Fissiamo la call?'));
    const { supabase, calls } = makeDrainSupabase(riga, [{ ...PULSANTE, body: 'Fissiamo domani', created_at: '2026-10-06T07:59:00Z' }]);

    await drainMarioReplies(supabase, 12, '+391234567890', () => 0);

    expect(eseguiTurnoLancio).toHaveBeenCalledTimes(1);
    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    expect(nota()).toMatch(/la sera stessa ha premuto il pulsante/);
    expect(nota()).toContain('"faccio il magazziniere"');
    expect(nota()).toMatch(/non valgono piu'/);
    expect(calls.finalStatusWrites).toEqual(['active']);
  });
});

describe('drainMarioReplies — iscritto dopo la live (PO 25/09)', () => {
  const LIVE = 'https://corso.feniceacademy.it/live-webdev-2026';
  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(eseguiTurnoLancio).mockReset();
    // Scenari di DOPO la live: dal 02/10 il link della live vale solo da lancio_evento_at.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T10:30:00Z'));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('risponde Mario con la nota della registrazione, non quella del follow-up', async () => {
    const riga = {
      id: 13, ai_started_at: null, crm_lead_id: 'crm13', bot_outcome: null,
      lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso', lancio_ingresso: 'lista',
      lancio_info: { mario_dopo_notte: { da: 'iscritto_dopo_live', at: '2026-10-06T08:00:00Z' } },
    } as unknown as ClaimedRow;
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ciao!', appointmentFixed: false, passToHuman: false, videoWatched: false, outcome: undefined, scheduledAt: undefined,
    } as never);
    const { supabase } = makeDrainSupabase(riga, [{ direction: 'in', body: 'ciao', template_sid: null, created_at: '2026-10-06T09:00:00Z' }]);

    await drainMarioReplies(supabase, 13, '+391234567890', () => 0);

    expect(eseguiTurnoLancio).not.toHaveBeenCalled();
    const nota = (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
    expect(nota).toMatch(/la live era gia' finita/);
    expect(nota).toContain(LIVE);
    expect(nota).not.toMatch(/ha risposto al nostro messaggio del giorno dopo/);
  });
});

describe('drainMarioReplies — funnel Professioni: la scheda del corso (Task 7)', () => {
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
  const BASE = 'https://bot.example.test';
  const PDF = `${BASE}/schede/copywriter.pdf`;
  const INGRESSO: FakeMsgRow = {
    direction: 'in', body: 'Ciao, vorrei la scheda del corso di Copywriter', template_sid: null, created_at: '2026-10-14T10:00:00Z',
  };
  const riga = (professione: string | null): ClaimedRow => ({
    id: 70, ai_started_at: null, crm_lead_id: 'crm70', bot_outcome: null, professione, scheda_inviata_at: null,
  });
  const conMedia = () => vi.mocked(sendFreeText).mock.calls
    .map((c) => c[0] as { body: string; mediaUrl?: string[] })
    .filter((a) => a.mediaUrl && a.mediaUrl.length > 0);

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', BASE);
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendFreeText).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  // PO 28/10/2026: nelle adv promettiamo la brochure subito. Alla frase del link la scheda
  // parte PRIMA del testo di Mario, una volta sola.
  it('(a) frase del link: la scheda parte subito, prima del testo, e non riparte col video', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: `Perfetto, allora ci siamo\nNoemi ti chiama prima della call\n${VIDEO}`,
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase(riga('copywriter'), [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    const media = conMedia();
    expect(media).toHaveLength(1);
    expect(media[0].mediaUrl).toEqual([PDF]);
    const invii = vi.mocked(sendFreeText).mock.calls.map((c) => c[0] as { body: string; mediaUrl?: string[] });
    expect(invii[0].mediaUrl).toEqual([PDF]);
    expect(invii[0].body).toBe('Ecco la scheda del corso di Copywriter 👇');
    // Il video dell'appuntamento parte comunque, nelle bolle di Mario.
    expect(invii.slice(1).some((a) => a.body.includes(VIDEO) && !a.mediaUrl)).toBe(true);
    expect(calls.events.filter((e) => e.type === 'scheda_inviata')).toHaveLength(1);
    expect(calls.events.find((e) => e.type === 'scheda_inviata')?.payload).toMatchObject({ slug: 'copywriter', momento: 'subito' });
  }, 20_000);

  it("(a2) frase del link: la cronologia finisce sul lead (niente prefill) e la nota dice che la scheda e' appena arrivata", async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: "Dagli un'occhiata con calma\nIntanto dimmi, tu attualmente lavori?", appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase } = makeDrainSupabase(riga('copywriter'), [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    const [history, opts] = vi.mocked(generateMarioReply).mock.calls[0] as [Array<{ role: string; content: string }>, { contextNote?: string }];
    // claude-sonnet-5 rifiuta una cronologia che finisce su assistant (400 prefill): il PDF
    // partito lo racconta la nota, non un turno finto in coda.
    expect(history.at(-1)?.role).toBe('user');
    expect(opts.contextNote).toContain('APPENA ARRIVATA');
    expect(opts.contextNote).not.toContain('prima vuoi capire');
    const invii = vi.mocked(sendFreeText).mock.calls.map((c) => c[0] as { body: string; mediaUrl?: string[] });
    expect(invii.map((a) => !!a.mediaUrl)).toEqual([true, false, false]);
  }, 20_000);

  it('(a3) il testo di Mario aspetta il distacco dopo il PDF', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Intanto dimmi, tu attualmente lavori?', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const tempi: number[] = [];
    vi.mocked(sendFreeText).mockImplementation(async () => { tempi.push(Date.now()); return { sid: 'SM_fake', status: 'queued' }; });
    const { supabase } = makeDrainSupabase(riga('copywriter'), [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 300);

    expect(tempi).toHaveLength(2);
    expect(tempi[1] - tempi[0]).toBeGreaterThanOrEqual(290);
    vi.mocked(sendFreeText).mockImplementation(async () => ({ sid: 'SM_fake', status: 'queued' }));
  }, 20_000);

  it('(a4) scheda mai partita e appuntamento senza la frase del link: parte dopo il video, come ripiego', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: `Perfetto, allora ci siamo\nNoemi ti chiama prima della call\n${VIDEO}`,
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase(riga('copywriter'), [
      { direction: 'in', body: 'si domani alle 15 va bene', template_sid: null, created_at: '2026-10-14T10:00:00Z' },
    ]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(1);
    const ultima = vi.mocked(sendFreeText).mock.calls.at(-1)![0] as { mediaUrl?: string[] };
    expect(ultima.mediaUrl).toEqual([PDF]);
    expect(calls.events.find((e) => e.type === 'scheda_inviata')?.payload).toMatchObject({ momento: 'post_appuntamento' });
  }, 20_000);

  it('(a5) scheda gia in chat e appuntamento col video: niente seconda scheda, il video parte', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: `Perfetto, allora ci siamo\nNoemi ti chiama prima della call\n${VIDEO}`,
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase({ ...riga('copywriter'), scheda_inviata_at: '2026-10-14T09:59:00Z' }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
    const testi = vi.mocked(sendFreeText).mock.calls.map((c) => (c[0] as { body: string }).body);
    expect(testi.some((t) => t.includes(VIDEO))).toBe(true);
  }, 20_000);

  it('(b) stessa risposta su chat senza professione: nessuna scheda', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: `Perfetto, allora ci siamo\nNoemi ti chiama prima della call\n${VIDEO}`,
      appointmentFixed: true, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase(riga(null), [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
    const nota = (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
    expect(nota).not.toContain('FUNNEL PROFESSIONI');
  }, 20_000);

  it('(c) Mario chiede la scheda col tag prima dell\'appuntamento: PDF inviato, tag non nel testo', async () => {
    // Il mock sta al posto di generateMarioReply: restituisce quello che il parser vero
    // (lib/mario.ts, Task 5) produce da "...[SCHEDA:copywriter]" — tag tolto, slug a parte.
    // Turno senza la frase del link: la scheda non e' partita subito, resta il tag.
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te la mando subito, intanto ti dico i prezzi\nTi va una call domani?',
      appointmentFixed: false, passToHuman: false, videoWatched: false, schedaRichiesta: 'copywriter',
    });
    const { supabase, calls } = makeDrainSupabase(riga('copywriter'), [
      { direction: 'in', body: 'ok, dimmi pure', template_sid: null, created_at: '2026-10-14T10:00:00Z' },
    ]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    const media = conMedia();
    expect(media).toHaveLength(1);
    expect(media[0].mediaUrl).toEqual([PDF]);
    const testi = vi.mocked(sendFreeText).mock.calls.map((c) => (c[0] as { body: string }).body).join('\n');
    expect(testi).not.toContain('[SCHEDA');
    expect(calls.events.find((e) => e.type === 'scheda_inviata')?.payload).toMatchObject({ momento: 'pre_appuntamento' });
    const nota = (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
    expect(nota).toContain('FUNNEL PROFESSIONI');
    expect(nota).toContain('[SCHEDA:copywriter]');
    expect(nota).toContain(NOTA_PRIMO_CONTATTO);
  }, 20_000);

  it('(d) chat del lancio o postino con professione: nessuna scheda, anche con appuntamento+video o tag', async () => {
    const varianti: Array<[string, Partial<ClaimedRow>]> = [
      ['lancio', { lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa' }],
      // Agenda mandata ieri, call GDO fra due giorni: la chat resta del GDO. Date relative
      // a oggi, o il caso smette di essere "call ancora da fare" col passare dei giorni.
      ['postino', {
        gdo_agenda_at: new Date(Date.now() - 86_400_000).toISOString(),
        gdo_appuntamento_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        gdo_video_url: VIDEO,
      }],
      // Agenda appena mandata, ora della call non scritta sulla riga: stessa protezione.
      ['postino senza ora', { gdo_agenda_at: new Date(Date.now() - 3_600_000).toISOString(), gdo_video_url: VIDEO }],
    ];
    for (const [, extra] of varianti) {
      vi.mocked(sendFreeText).mockClear();
      vi.mocked(generateMarioReply).mockReset();
      vi.mocked(generateMarioReply).mockResolvedValueOnce({
        visibleReply: `Perfetto, allora ci siamo
Noemi ti chiama prima della call
${VIDEO}`,
        appointmentFixed: true, passToHuman: false, videoWatched: false, schedaRichiesta: 'copywriter',
      });
      const { supabase, calls } = makeDrainSupabase({ ...riga('copywriter'), ...extra }, [INGRESSO]);

      await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

      expect(conMedia()).toHaveLength(0);
      expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
    }
  }, 30_000);

  // Conv 3292 (15/10/2026): vecchio lead del lancio (chiuso) con un'agenda GDO di settembre,
  // scrive la frase delle Professioni e poi "mandami la brochure". Mario rispondeva "non
  // abbiamo una brochure": la nota era spenta da postino e lancio. Il funnel vince.
  const CONV_3292: Partial<ClaimedRow> = {
    lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso', crm_funnel: 'Lancio Web Dev AI',
    gdo_agenda_at: '2026-09-17T12:37:38Z', gdo_video_url: VIDEO, gdo_video_sent_at: '2026-09-17T14:38:02Z',
  };

  it('(h) lancio chiuso + agenda GDO passata (conv 3292): nota del funnel, niente note di lancio o GDO', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te la mando volentieri, prima qualche domanda', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292 }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    const nota = (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
    expect(nota).toContain('FUNNEL PROFESSIONI');
    expect(nota).toContain('APPENA ARRIVATA');
    expect(nota).not.toContain(NOTA_LANCIO_NIENTE_PASSAGGIO);
    expect(conMedia()).toHaveLength(1);
  }, 20_000);

  it('(i) lancio chiuso + agenda GDO passata (conv 3292): frase del link + brochure, il PDF parte subito una volta (anche col tag)', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Eccola, intanto ti dico i prezzi\nTi va una call domani?',
      appointmentFixed: false, passToHuman: false, videoWatched: false, schedaRichiesta: 'copywriter',
    });
    const { supabase, calls } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292 }, [
      INGRESSO, { direction: 'in', body: 'mandami la brochure', template_sid: null, created_at: '2026-10-14T10:01:00Z' },
    ]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    const media = conMedia();
    expect(media).toHaveLength(1);
    expect(media[0].mediaUrl).toEqual([PDF]);
    expect(calls.events.find((e) => e.type === 'scheda_inviata')?.payload).toMatchObject({ slug: 'copywriter', momento: 'subito' });
  }, 20_000);

  // Seconda prova di conv 3292: il lead chiede il pdf a meta' discorso. Dal 28/10/2026
  // (adv: brochure subito) la scheda parte subito, senza "prima voglio capire meglio".
  it('(l) conv 3292: il lead chiede il pdf e non l\'ha ancora → parte subito, senza tag', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: "Dagli un'occhiata con calma\nIntanto dimmi, come mai ti interessa il copywriting?",
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292 }, [
      INGRESSO,
      { direction: 'out', body: 'Dimmi, tu attualmente lavori?', template_sid: null, created_at: '2026-10-14T10:00:30Z' },
      { direction: 'in', body: 'me lo mandi ora?', template_sid: null, created_at: '2026-10-14T10:01:00Z' },
      { direction: 'in', body: 'il pdf intendo', template_sid: null, created_at: '2026-10-14T10:01:05Z' },
    ]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(1);
    expect(calls.events.find((e) => e.type === 'scheda_inviata')?.payload).toMatchObject({ momento: 'subito' });
    const nota = (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
    expect(nota).toContain('APPENA ARRIVATA');
    expect(nota).not.toContain('prima vuoi capire');
  }, 20_000);

  it('(l3) la richiede quando ce l\'ha gia: nessun reinvio, la nota dice che e\' sopra in chat', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: "Te l'ho mandata qui sopra, la trovi scorrendo un attimo", appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase({ ...riga('copywriter'), scheda_inviata_at: '2026-10-14T10:00:10Z' }, [
      INGRESSO,
      { direction: 'out', body: 'Ecco la scheda del corso di Copywriter 👇', template_sid: null, created_at: '2026-10-14T10:00:10Z' },
      { direction: 'out', body: 'Dimmi, tu attualmente lavori?', template_sid: null, created_at: '2026-10-14T10:00:30Z' },
      { direction: 'in', body: 'mi rimandi il pdf?', template_sid: null, created_at: '2026-10-14T10:01:00Z' },
    ]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
    const nota = (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
    expect(nota).toContain("L'HA GIA' RICEVUTA");
    expect(nota).toContain("non dire mai che non c'e'");
  }, 20_000);

  it('(j) agenda GDO passata con video mai uscito: il funnel non rimanda il video del GDO', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te la mando volentieri, prima qualche domanda', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292, gdo_video_sent_at: null }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(calls.events.some((e) => e.type === 'gdo_video_sent')).toBe(false);
  }, 20_000);

  // Il lead di 3292 e' ancora di un GDO al CRM: /api/bot/outcome accetta solo NOTA,
  // CONTATTO_UMANO e APPUNTAMENTO, il resto e' 403 e chiuderebbe la chat in silenzio.
  it('(k) funnel che vince su agenda passata: uno scarto resta una NOTA e non chiude la chat', async () => {
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene, nessun problema', appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'DA_SCARTARE', discardReason: 'non gli interessa',
    });
    const { supabase, calls } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292 }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][3]).toEqual({ noteOnly: true });
    expect(calls.finalStatusWrites).toEqual(['active']);
  }, 20_000);

  it('(l) funnel che vince su agenda passata: APPUNTAMENTO parte pieno, con la nota di riserva sul 403', async () => {
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto', appointmentFixed: true, passToHuman: false, videoWatched: false,
      // Una data buona (domani alle 15): con una data già passata il drain toglierebbe
      // la conferma dal testo e chiederebbe la segnalazione subito (vedi sotto).
      outcome: 'APPUNTAMENTO', scheduledAt: domaniAlle15(),
    });
    const { supabase } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292 }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'APPUNTAMENTO' });
    expect(vi.mocked(sendOutcome).mock.calls[0][3]).toEqual({ notaSeRifiutato: true });
  }, 20_000);

  // Caso Comaschi, al contrario: se la data viene davvero scartata il lead NON deve
  // leggere «ci siamo», e la segnalazione al CRM va chiesta subito.
  it('(l-bis) data scartata: niente conferma al lead, segnalazione subito', async () => {
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(sendFreeText).mockClear();
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Perfetto, allora ci siamo: la tua videochiamata è *lunedì 26 alle 03:00*',
      appointmentFixed: true, passToHuman: false, videoWatched: false,
      outcome: 'APPUNTAMENTO', scheduledAt: '2020-01-01T15:00:00+01:00',
    });
    const { supabase } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292 }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    const testi = vi.mocked(sendFreeText).mock.calls.map((c) => (c[0] as { body: string }).body).join(' ');
    expect(testi).not.toContain('ci siamo');
    expect(testi).toContain(TESTO_DATA_DA_VERIFICARE);
    expect(vi.mocked(sendOutcome).mock.calls[0][3]).toEqual({ notaSeRifiutato: true, segnalaSeDataScartata: true });
  }, 20_000);

  it('(l2) funnel che vince su agenda passata: il passaggio a una persona parte come CONTATTO_UMANO pieno', async () => {
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ti faccio chiamare da una collega', appointmentFixed: false, passToHuman: true, videoWatched: false,
    });
    const { supabase } = makeDrainSupabase({ ...riga('copywriter'), ...CONV_3292 }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'CONTATTO_UMANO' });
    expect(vi.mocked(sendOutcome).mock.calls[0][3]).toBeUndefined();
  }, 20_000);

  it('(m) funnel senza agenda GDO: gli esiti partono come sempre, senza opzioni', async () => {
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Va bene', appointmentFixed: false, passToHuman: false, videoWatched: false,
      outcome: 'DA_SCARTARE', discardReason: 'non gli interessa',
    });
    const { supabase, calls } = makeDrainSupabase(riga('copywriter'), [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(vi.mocked(sendOutcome).mock.calls[0][3]).toEqual({});
    expect(calls.finalStatusWrites).toEqual(['closed']);
  }, 20_000);

  it('(e) chat nel funnel PROFESSIONI senza corso riconosciuto: Mario riceve la nota che chiede quale corso', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Certo! Quale corso ti interessa?', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase } = makeDrainSupabase({ ...riga(null), crm_funnel: 'PROFESSIONI' }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    const nota = (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
    expect(nota).toContain('FUNNEL PROFESSIONI');
    expect(nota).toContain('Non sappiamo ancora quale corso');
    expect(nota).toContain('[SCHEDA:<slug>]');
    expect(nota).toContain(NOTA_PRIMO_CONTATTO);
  }, 20_000);

  it('(f) scheda chiesta col tag su chat senza corso: inviata, e il corso si salva sulla chat', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Eccola, intanto ti dico i prezzi\nTi va una call domani?',
      appointmentFixed: false, passToHuman: false, videoWatched: false, schedaRichiesta: 'copywriter',
    });
    const { supabase, calls } = makeDrainSupabase({ ...riga(null), crm_funnel: 'PROFESSIONI' }, [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(1);
    expect(calls.convUpdates.some((u) => u.professione === 'copywriter')).toBe(true);
  }, 20_000);

  it('(g) chat con il corso gia segnato: il tag non riscrive professione', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Eccola', appointmentFixed: false, passToHuman: false, videoWatched: false, schedaRichiesta: 'copywriter',
    });
    const { supabase, calls } = makeDrainSupabase(riga('copywriter'), [INGRESSO]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(1);
    expect(calls.convUpdates.some((u) => 'professione' in u)).toBe(false);
  }, 20_000);

  it('slug non valido dal modello: si logga, niente invio', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Eccola', appointmentFixed: false, passToHuman: false, videoWatched: false, schedaNonValida: 'boh',
    });
    const { supabase, calls } = makeDrainSupabase(riga('copywriter'), [
      { direction: 'in', body: 'ok, dimmi pure', template_sid: null, created_at: '2026-10-14T10:00:00Z' },
    ]);

    await drainMarioReplies(supabase, 70, '+391234567890', () => 0, 0);

    expect(conMedia()).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'scheda_slug_non_valido')).toBe(true);
  });
});

describe('drainMarioReplies — recap GDO al posto della bolla del video', () => {
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
  // Date relative ad adesso: il recap esce solo dentro la finestra di 24h dall'ultimo
  // messaggio del lead e con la call ad almeno un'ora di distanza.
  const fra = (ms: number) => new Date(Date.now() + ms).toISOString();
  const CALL = fra(2 * 24 * 3600_000);
  const AGENDA: FakeMsgRow = { direction: 'out', body: 'Ciao Mario, sono Marta... il mio collega...', template_sid: 'HX_AGENDA_GDO', created_at: fra(-10 * 60_000) };
  const OK: FakeMsgRow = { direction: 'in', body: 'ok', template_sid: null, created_at: fra(-60_000) };
  const DOMANDA: FakeMsgRow = { direction: 'in', body: 'ma quanto costa?', template_sid: null, created_at: fra(-60_000) };

  const postino = (over: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 91, ai_started_at: null, crm_lead_id: 'gdo2', bot_outcome: null,
    gdo_agenda_at: fra(-10 * 60_000), gdo_video_url: VIDEO, gdo_video_sent_at: null,
    gdo_appuntamento_at: CALL, leads: { first_name: 'Luca' },
    ...over,
  });

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('GDO_RECAP_ENABLED', '1');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('il lead dice solo "ok": la bolla del video è il recap, con Noemi', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, OK]);

    await drainMarioReplies(supabase, 91, '+391234567890', () => 0);

    expect(calls.messageInserts).toHaveLength(1);
    const bolla = calls.messageInserts[0].body;
    expect(bolla).toContain('ti riassumo tutto');
    expect(bolla).toContain('*Ti chiama Noemi');
    expect(bolla).toContain(VIDEO);
    expect(calls.convUpdates.some((u: any) => u.gdo_recap_for_at === new Date(CALL).toISOString())).toBe(true);
    expect(calls.convUpdates.some((u: any) => u.gdo_noemi_reminded_at)).toBe(true);
    expect(calls.events.find((e: any) => e.type === 'gdo_recap_sent')?.payload)
      .toEqual({ conversationId: 91, tipo: 'completo', occasione: 'turno-video' });
    expect(calls.events.some((e: any) => e.type === 'gdo_video_sent')).toBe(true);
  });

  it('il lead fa una domanda: il recap esce come ultima bolla e la nota non chiede Noemi', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, DOMANDA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te lo spiega il tutor in call 🙂',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 91, '+391234567890', () => 0);

    const bolle = calls.messageInserts.map((m: any) => m.body);
    expect(bolle[0]).toBe('Te lo spiega il tutor in call 🙂');
    expect(bolle[bolle.length - 1]).toContain('ti riassumo tutto');
    expect(bolle[bolle.length - 1]).toContain('*Ti chiama Noemi');
    expect(vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote).not.toContain('PROMEMORIA NOEMI');
    expect(calls.events.some((e: any) => e.type === 'gdo_recap_sent')).toBe(true);
  });

  it('con l\'interruttore spento la bolla è il video di sempre', async () => {
    vi.stubEnv('GDO_RECAP_ENABLED', '');
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, OK]);

    await drainMarioReplies(supabase, 91, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([gdoVideoText('Luca', VIDEO)]);
    expect(calls.events.some((e: any) => e.type === 'gdo_recap_sent')).toBe(false);
    expect(calls.convUpdates.some((u: any) => 'gdo_recap_for_at' in u)).toBe(false);
  });

  it('il recap da solo non parte (Twilio giù): presa rilasciata, niente Noemi né gdo_recap_sent', async () => {
    vi.mocked(sendFreeText).mockRejectedValueOnce(new Error('twilio giù'));
    const PRIMA = { gdo_recap_for_at: '2026-10-20T15:00:00.000Z', gdo_recap_sent_at: '2026-10-19T09:00:00.000Z' };
    const { supabase, calls } = makeDrainSupabase(postino(PRIMA), [AGENDA, OK]);

    await drainMarioReplies(supabase, 91, '+391234567890', () => 0);

    expect(calls.messageInserts).toHaveLength(0);
    expect(calls.events.some((e: any) => e.type === 'gdo_recap_sent')).toBe(false);
    expect(calls.convUpdates.some((u: any) => u.gdo_noemi_reminded_at)).toBe(false);
    // La presa torna ai valori di prima: il prossimo turno riprova.
    expect(calls.convUpdates).toContainEqual(PRIMA);
  });

  it('il recap in coda alla risposta non parte: presa rilasciata, niente Noemi né gdo_recap_sent', async () => {
    vi.mocked(sendFreeText)
      .mockResolvedValueOnce({ sid: 'SM_fake', status: 'queued' } as never)
      .mockRejectedValueOnce(new Error('twilio giù'));
    const { supabase, calls } = makeDrainSupabase(postino(), [AGENDA, DOMANDA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Te lo spiega il tutor in call 🙂',
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });

    await drainMarioReplies(supabase, 91, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Te lo spiega il tutor in call 🙂']);
    expect(calls.events.some((e: any) => e.type === 'gdo_recap_sent')).toBe(false);
    expect(calls.convUpdates.some((u: any) => u.gdo_noemi_reminded_at)).toBe(false);
    expect(calls.convUpdates).toContainEqual({ gdo_recap_for_at: null, gdo_recap_sent_at: null });
  });

  it('senza la data della call la bolla è il video di sempre', async () => {
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_appuntamento_at: null }), [AGENDA, OK]);

    await drainMarioReplies(supabase, 91, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([gdoVideoText('Luca', VIDEO)]);
    expect(calls.events.some((e: any) => e.type === 'gdo_recap_sent')).toBe(false);
  });
});

describe('drainMarioReplies — riscaldamento del lead GDO dopo il recap (domande scritte dal codice)', () => {
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
  const fra = (ms: number) => new Date(Date.now() + ms).toISOString();
  const CALL = fra(2 * 24 * 3600_000);
  const RECAP: FakeMsgRow = { direction: 'out', body: 'Luca, ti riassumo tutto...', template_sid: null, created_at: fra(-30 * 60_000) };
  const RISPOSTA: FakeMsgRow = { direction: 'in', body: 'perfetto grazie', template_sid: null, created_at: fra(-60_000) };
  const fuori = (body: string): FakeMsgRow => ({ direction: 'out', body, template_sid: null, created_at: fra(-10 * 60_000) });
  const dentro = (body: string): FakeMsgRow => ({ direction: 'in', body, template_sid: null, created_at: fra(-60_000) });
  const reply = (visibleReply: string, over: Record<string, unknown> = {}) => ({
    visibleReply, appointmentFixed: false, passToHuman: false, videoWatched: false, ...over,
  });

  // Recap gia' uscito (video mandato, Noemi spiegata): il turno e' quello delle domande.
  const postino = (over: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 92, ai_started_at: null, crm_lead_id: 'gdo3', bot_outcome: null,
    gdo_agenda_at: fra(-60 * 60_000), gdo_video_url: VIDEO, gdo_video_sent_at: fra(-30 * 60_000),
    gdo_noemi_reminded_at: fra(-30 * 60_000), gdo_appuntamento_at: CALL, gdo_recap_for_at: CALL,
    gdo_warmup_step: null, leads: { first_name: 'Luca' },
    ...over,
  });
  const stepScritti = (calls: { convUpdates: any[] }) =>
    calls.convUpdates.filter((u: any) => 'gdo_warmup_step' in u).map((u: any) => u.gdo_warmup_step);

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('GDO_WARMUP_ENABLED', '1');
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'segreto');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(inviaNotaAlCrm).mockClear();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('passo null: la domanda 1 esce in fondo alla stessa bolla, il modello non ne sa niente, il passo va a 1', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Perfetto, a presto!'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote).not.toMatch(/RISCALDAMENTO/i);
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([`Perfetto, a presto!\n\n${DOMANDA_1}`]);
    expect(stepScritti(calls)).toEqual([1]);
    expect(calls.convUpdates.some((u: any) => 'gdo_warmup_closed_at' in u)).toBe(false);
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_domanda_inviata')?.payload).toEqual({ conversationId: 92, step: 1 });
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_nota')?.payload)
      .toMatchObject({ conversationId: 92, step: null, motivo: 'in_prompt', domanda: 'inviata_1' });
    expect(vi.mocked(inviaNotaAlCrm)).not.toHaveBeenCalled();
  });

  it('turno dopo la domanda 1: nota al CRM subito, poi domanda 2 nella stessa bolla, passo 2', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('voglio cambiare lavoro perché sono stufo')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Bellissimo, grazie!'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(vi.mocked(inviaNotaAlCrm)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inviaNotaAlCrm).mock.calls[0][3])
      .toBe('Riscaldamento – obiettivo e perché adesso: «voglio cambiare lavoro perché sono stufo»');
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_risposta_nota')?.payload)
      .toMatchObject({ conversationId: 92, step: 1, alert: false, inviata: true });
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([`Bellissimo, grazie!\n\n${DOMANDA_2}`]);
    expect(stepScritti(calls)).toEqual([2]);
  });

  it('turno dopo la domanda 2 con un segnale brutto: nota con ⚠️, nessuna domanda, passo 3 chiuso', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 2 }),
      [RECAP, fuori(`Grazie!\n\n${DOMANDA_2}`), dentro('eh non ho soldi, devo chiedere a mia moglie')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ci sta, ne parlate con calma in videochiamata.'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(vi.mocked(inviaNotaAlCrm).mock.calls[0][3])
      .toBe('⚠️ Decide con: moglie — Riscaldamento – budget e chi decide: «eh non ho soldi, devo chiedere a mia moglie»');
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_risposta_nota')?.payload)
      .toMatchObject({ step: 2, alert: true });
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Ci sta, ne parlate con calma in videochiamata.']);
    expect(calls.convUpdates.some((u: any) => u.gdo_warmup_step === 3 && u.gdo_warmup_closed_at)).toBe(true);
    // Mai un esito: al CRM va solo la nota.
    expect(vi.mocked(sendOutcome)).not.toHaveBeenCalled();
  });

  it('created_at coi microsecondi (29/10): il messaggio gia\' letto non conta come "il lead scrive ancora", la domanda 2 parte', async () => {
    const quandoLead = new Date(Date.now() - 60_000).toISOString().replace('Z', '361+00:00'); // .mmm361 come nel DB
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), { direction: 'in', body: 'voglio cambiare lavoro, sono stufa', template_sid: null, created_at: quandoLead }],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ti capisco benissimo.'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([`Ti capisco benissimo.\n\n${DOMANDA_2}`]);
    expect(stepScritti(calls)).toEqual([2]);
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_nota')?.payload.domanda).toBe('inviata_2');
  });

  it('domanda in attesa: il modello sa che non deve rifarla (nota nel contesto), senza domanda in attesa no', async () => {
    const { supabase } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('ok')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Perfetto!'));
    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);
    const nota = (vi.mocked(generateMarioReply).mock.calls.at(-1)?.[1] as any)?.contextNote as string;
    expect(nota).toContain('RISCALDAMENTO: al lead è già arrivata la domanda su cosa vuole ottenere');

    const { supabase: s2 } = makeDrainSupabase(postino(), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Perfetto!'));
    await drainMarioReplies(s2, 92, '+391234567890', () => 0);
    const nota2 = (vi.mocked(generateMarioReply).mock.calls.at(-1)?.[1] as any)?.contextNote as string | undefined;
    expect(nota2 ?? '').not.toContain('RISCALDAMENTO:');
  });

  it('il lead scrive ancora mentre il turno gira: la domanda aspetta, nel log "lead_scrive_ancora"', async () => {
    const { supabase, calls, messagesRows } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('voglio cambiare lavoro')],
    );
    vi.mocked(generateMarioReply).mockImplementationOnce(async () => {
      messagesRows.push({ direction: 'in', body: 'e poi sono in naspi', template_sid: null, created_at: new Date().toISOString(), id: 999 });
      return reply('Ti capisco benissimo.') as never;
    });

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts[0].body).toBe('Ti capisco benissimo.');
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_nota')?.payload.domanda).toBe('lead_scrive_ancora');
    expect(calls.events.some((e: any) => e.type === 'gdo_warmup_domanda_inviata')).toBe(false);
  });

  it('«Fatto» e la risposta vera arriva mentre il turno gira (conv 28998): la nota la contiene', async () => {
    const { supabase, calls, messagesRows } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('Fatto')],
    );
    vi.mocked(generateMarioReply).mockImplementationOnce(async () => {
      messagesRows.push({ direction: 'in', body: 'Comunque la risposta alla domanda è semplice: guadagnare di più', template_sid: null, created_at: new Date().toISOString(), id: 999 });
      return reply('Perfetto, grazie!') as never;
    });

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(vi.mocked(inviaNotaAlCrm)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inviaNotaAlCrm).mock.calls[0][3])
      .toBe('Riscaldamento – obiettivo e perché adesso: «Fatto / Comunque la risposta alla domanda è semplice: guadagnare di più»');
  });

  it('il lead risponde 👍 alla domanda 2 e il modello la rifà (conv 29566): la frase non parte', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 2 }),
      [RECAP, fuori(`Grazie!\n\n${DOMANDA_2}`), dentro('👍')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(
      reply('Luca, mi serve una risposta su questo: decidi da solo o ti confronti con qualcuno prima di partire col percorso?'),
    );

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts).toEqual([]);
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_domanda_rifatta_tolta')?.payload).toMatchObject({ step: 2 });
    expect(vi.mocked(inviaNotaAlCrm)).not.toHaveBeenCalled();
  });

  it('il lead non risponde alla domanda 1 ("ok"): niente nota, la domanda 1 non si ripete, si passa alla 2', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('ok')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Perfetto!'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(vi.mocked(inviaNotaAlCrm)).not.toHaveBeenCalled();
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([`Perfetto!\n\n${DOMANDA_2}`]);
    expect(stepScritti(calls)).toEqual([2]);
  });

  it('invio fallito: il passo NON avanza e nessun evento di domanda inviata', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Perfetto, a presto!'));
    vi.mocked(sendFreeText).mockRejectedValueOnce(new Error('twilio giù'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(stepScritti(calls)).toEqual([]);
    expect(calls.events.some((e: any) => e.type === 'gdo_warmup_domanda_inviata')).toBe(false);
  });

  it('nessuna domanda doppia: se il modello ha già fatto una domanda la nostra aspetta, e il prompt non chiede niente', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ciao Luca! Hai già visto il video?'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote).not.toMatch(/RISCALDAMENTO|domand[ae] veloc/i);
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Ciao Luca! Hai già visto il video?']);
    expect(stepScritti(calls)).toEqual([]);
    expect(calls.events.find((e: any) => e.type === 'gdo_warmup_nota')?.payload).toMatchObject({ domanda: 'modello_ha_chiesto' });
  });

  it('il vecchio tag [RISCALDAMENTO:n] non muove più niente', async () => {
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_warmup_step: 1 }), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ok!', { riscaldamento: 3 }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    // Dal passo 1 il codice fa la domanda 2 (passo 2): il tag 3 del modello non chiude niente.
    expect(stepScritti(calls)).toEqual([2]);
  });

  it('lead che vuole spostare: nessuna domanda e, dopo la domanda 1, nessuna nota', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('scusa devo spostare la call, ho un imprevisto')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Nessun problema, cosa è successo'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(vi.mocked(inviaNotaAlCrm)).not.toHaveBeenCalled();
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Nessun problema, cosa è successo']);
    expect(stepScritti(calls)).toEqual([]);
  });

  it('turno con un esito: nessuna domanda', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Va bene, lo segno.', { outcome: 'INTERROTTO', note: 'non interessato' }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Va bene, lo segno.']);
    expect(stepScritti(calls)).toEqual([]);
  });

  it('passaggio a persona: nessuna domanda', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ti faccio richiamare da un collega.', { passToHuman: true }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Ti faccio richiamare da un collega.']);
    expect(stepScritti(calls)).toEqual([]);
  });

  it('lead che ha chiesto di annullare: niente domanda, niente nota, passo fermo', async () => {
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1, cancel_requested_at: fra(-5 * 60_000) }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('voglio cambiare lavoro')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ok, lo segno.'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Ok, lo segno.']);
    expect(vi.mocked(inviaNotaAlCrm)).not.toHaveBeenCalled();
    expect(stepScritti(calls)).toEqual([]);
  });

  it('rigenerazione di Noemi: nessuna domanda in quel turno', async () => {
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_noemi_reminded_at: null }), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply)
      .mockResolvedValueOnce(reply('Ottimo!', { videoWatched: true }))
      .mockResolvedValueOnce(reply('Ottimo! Ti chiama Noemi giovedi pomeriggio.', { videoWatched: true }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    const note = vi.mocked(generateMarioReply).mock.calls.map((c) => c[1]?.contextNote ?? '');
    expect(note[1]).toContain('PROMEMORIA NOEMI');
    expect(note.join('\n')).not.toMatch(/RISCALDAMENTO/i);
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Ottimo! Ti chiama Noemi giovedi pomeriggio.']);
    expect(stepScritti(calls)).toEqual([]);
  });

  it('call fra meno di 3 ore: nessuna domanda', async () => {
    const vicina = fra(2 * 3600_000);
    const { supabase, calls } = makeDrainSupabase(postino({ gdo_appuntamento_at: vicina, gdo_recap_for_at: vicina }), [RECAP, RISPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('A dopo!'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['A dopo!']);
    expect(stepScritti(calls)).toEqual([]);
  });

  it('con l\'interruttore spento niente domanda, niente nota, niente evento, passo fermo', async () => {
    vi.stubEnv('GDO_WARMUP_ENABLED', '');
    const { supabase, calls } = makeDrainSupabase(
      postino({ gdo_warmup_step: 1 }),
      [RECAP, fuori(`Perfetto!\n\n${DOMANDA_1}`), dentro('voglio cambiare lavoro')],
    );
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ciao!'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Ciao!']);
    expect(vi.mocked(inviaNotaAlCrm)).not.toHaveBeenCalled();
    expect(stepScritti(calls)).toEqual([]);
    expect(calls.events.some((e: any) => String(e.type).startsWith('gdo_warmup'))).toBe(false);
  });
});

// PO 28/10/2026: ai lead degli altri funnel la brochure si manda solo se la chiedono, col
// tag di Mario; mai in autonomia, mai nel postino o nel lancio, e la chat resta del suo funnel.
describe('drainMarioReplies — brochure su richiesta fuori dal funnel Professioni', () => {
  const BASE = 'https://bot.example.test';
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
  const APERTURA: FakeMsgRow = { direction: 'out', body: 'Ciao, sono Mario di Fenice', template_sid: null, created_at: '2026-10-28T09:00:00Z' };
  const msg = (direction: 'in' | 'out', body: string, min: number): FakeMsgRow => ({
    direction, body, template_sid: null, created_at: new Date(Date.parse('2026-10-28T10:00:00Z') + min * 60_000).toISOString(),
  });
  const riga = (extra: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 80, ai_started_at: null, crm_lead_id: 'crm80', bot_outcome: null, professione: null, scheda_inviata_at: null,
    crm_funnel: 'Evergreen', ...extra,
  });
  const conMedia = () => vi.mocked(sendFreeText).mock.calls
    .map((c) => c[0] as { body: string; mediaUrl?: string[] })
    .filter((a) => a.mediaUrl && a.mediaUrl.length > 0);
  const nota = () => (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
  const risposta = (extra: Record<string, unknown> = {}) => ({
    visibleReply: 'Certo, quale corso ti interessa?', appointmentFixed: false, passToHuman: false, videoWatched: false, ...extra,
  });

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', BASE);
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendFreeText).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('richiesta esplicita: nota accesa, nessun invio senza tag', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce(risposta());
    const { supabase, calls } = makeDrainSupabase(riga(), [APERTURA, msg('in', 'mi mandi la brochure?', 0)]);

    await drainMarioReplies(supabase, 80, '+391234567890', () => 0, 0);

    expect(nota()).toContain('RICHIESTA DELLA SCHEDA');
    expect(nota()).toContain('LA SCHEDA ESISTE SEMPRE');
    expect(nota()).not.toContain('FUNNEL PROFESSIONI');
    expect(conMedia()).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
  }, 20_000);

  it('senza richiesta: nessuna nota, e il tag da solo non manda niente', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce(risposta({ schedaRichiesta: 'copywriter' }));
    const { supabase, calls } = makeDrainSupabase(riga(), [APERTURA, msg('in', 'quanto costa?', 0)]);

    await drainMarioReplies(supabase, 80, '+391234567890', () => 0, 0);

    expect(nota()).not.toContain('RICHIESTA DELLA SCHEDA');
    expect(conMedia()).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
  }, 20_000);

  it('corso detto al turno dopo: nota ancora accesa, il tag manda la scheda una volta e professione resta vuota', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce(risposta({
      visibleReply: 'Eccola, intanto dimmi: tu attualmente lavori?', schedaRichiesta: 'sviluppatore_web_ai',
    }));
    const { supabase, calls } = makeDrainSupabase(riga(), [
      APERTURA, msg('in', 'avete un pdf del corso?', 0), msg('out', 'Certo, quale corso ti interessa?', 1), msg('in', 'web developer', 2),
    ]);

    await drainMarioReplies(supabase, 80, '+391234567890', () => 0, 0);

    expect(nota()).toContain('RICHIESTA DELLA SCHEDA');
    const media = conMedia();
    expect(media).toHaveLength(1);
    expect(media[0].mediaUrl).toEqual([`${BASE}/schede/sviluppatore-web-ai.pdf`]);
    expect(calls.events.filter((e) => e.type === 'scheda_inviata')).toHaveLength(1);
    expect(calls.events.find((e) => e.type === 'scheda_inviata')?.payload).toMatchObject({ slug: 'sviluppatore_web_ai', momento: 'su_richiesta' });
    expect(calls.convUpdates.some((u: any) => 'professione' in u)).toBe(false);
  }, 20_000);

  it('gia inviata: la nota dice che e\' sopra in chat e il tag non la rimanda', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce(risposta({ schedaRichiesta: 'copywriter' }));
    const { supabase, calls } = makeDrainSupabase(riga({ scheda_inviata_at: '2026-10-27T10:00:00Z' }), [
      APERTURA, msg('in', 'me la rimandi la brochure?', 0),
    ]);

    await drainMarioReplies(supabase, 80, '+391234567890', () => 0, 0);

    expect(nota()).toContain('sopra in chat');
    expect(conMedia()).toHaveLength(0);
    expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
  }, 20_000);

  it('postino e lancio (in corso o chiuso): niente nota della brochure e niente scheda, anche col tag', async () => {
    const varianti: Array<Partial<ClaimedRow>> = [
      {
        gdo_agenda_at: new Date(Date.now() - 86_400_000).toISOString(),
        gdo_appuntamento_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        gdo_video_url: VIDEO,
      },
      { lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso' },
      { lancio_slug: 'webdev-2026-10', lancio_fase: 'attesa' },
    ];
    for (const extra of varianti) {
      vi.mocked(sendFreeText).mockClear();
      vi.mocked(generateMarioReply).mockReset();
      vi.mocked(generateMarioReply).mockResolvedValue(risposta({ schedaRichiesta: 'copywriter' }));
      const { supabase, calls } = makeDrainSupabase(riga(extra), [APERTURA, msg('in', 'mi mandi il programma del corso?', 0)]);

      await drainMarioReplies(supabase, 80, '+391234567890', () => 0, 0);

      for (const c of vi.mocked(generateMarioReply).mock.calls) {
        expect((c[1] as { contextNote?: string }).contextNote ?? '').not.toContain('RICHIESTA DELLA SCHEDA');
      }
      expect(conMedia()).toHaveLength(0);
      expect(calls.events.some((e) => e.type === 'scheda_inviata')).toBe(false);
    }
  }, 30_000);
});

describe('drainMarioReplies — il bot sposta la call del lead GDO (PO 28/10/2026)', () => {
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-bx';
  const fra = (ms: number) => new Date(Date.now() + ms).toISOString();
  const CALL = fra(2 * 24 * 3600_000);
  const RECAP: FakeMsgRow = { direction: 'out', body: 'Luca, ti riassumo tutto...', template_sid: null, created_at: fra(-30 * 60_000) };
  const SPOSTA: FakeMsgRow = { direction: 'in', body: 'posso venerdì alle 18?', template_sid: null, created_at: fra(-60_000) };
  const reply = (visibleReply: string, over: Record<string, unknown> = {}) => ({
    visibleReply, appointmentFixed: false, passToHuman: false, videoWatched: false, ...over,
  });
  const postino = (over: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 92, ai_started_at: null, crm_lead_id: 'gdo3', bot_outcome: null,
    gdo_agenda_at: fra(-60 * 60_000), gdo_video_url: VIDEO, gdo_video_sent_at: fra(-30 * 60_000),
    gdo_noemi_reminded_at: fra(-30 * 60_000), gdo_appuntamento_at: CALL, gdo_recap_for_at: CALL,
    gdo_warmup_step: null, leads: { first_name: 'Luca' },
    ...over,
  });
  // Un giorno dentro la finestra, alle 18 di Roma, col fuso giusto.
  const giorno = giorniSpostamento(new Date(), [])[1];
  const NUOVA = `${giorno}T18:00:00${romeOffset(new Date(`${giorno}T12:00:00Z`))}`;
  const contesto = () => vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote ?? '';
  const fetchCrm = (status: number, corpo: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(corpo), { status }));

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'segreto');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('orario sicuro (PO 10/11/2026): conferma esplicita nel blocco e ore meno piene dei giorni dello spostamento come criterio secondario', async () => {
    vi.mocked(leggiOreOccupate).mockImplementation(async (giorni) => ({
      soglia: 8, giorni: Object.fromEntries(giorni.map((g) => [g, { '10': 9, '15': 9 }])),
    }));
    const { supabase } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Giovedi che turno fai? Dimmi un ora in cui sei sicuro di esserci'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(contesto()).toContain('CONFERMA PRIMA DI SPOSTARE');
    expect(contesto()).toContain('ORE MENO PIENE (criterio secondario');
    expect(contesto()).toContain('già piene: 10:00, 15:00');
    vi.mocked(leggiOreOccupate).mockReset();
    vi.mocked(leggiOreOccupate).mockResolvedValue(null);
  });

  it('data buona e sì del CRM: una bolla di conferma scritta dal codice, chat sulla data nuova, nessuna nota', async () => {
    const f = fetchCrm(200, { ok: true, rescheduled: true });
    vi.stubGlobal('fetch', f);
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(contesto()).toContain('SPOSTAMENTO DELLA CALL');
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toEqual({ leadId: 'gdo3', outcome: 'SPOSTAMENTO', date: NUOVA });
    const bolle = calls.messageInserts.map((m: any) => m.body);
    expect(bolle).toHaveLength(1);
    expect(bolle[0]).toMatch(/^Fatto Luca, la tua videochiamata ora è \*/);
    expect(bolle[0]).toContain('alle 18:00*');
    expect(bolle[0]).toContain("Il video l'hai già visto?");
    const agg = calls.convUpdates.find((u: any) => 'gdo_appuntamento_at' in u);
    expect(agg).toMatchObject({ gdo_appuntamento_at: new Date(NUOVA).toISOString(), gdo_recap_for_at: new Date(NUOVA).toISOString(), cancel_requested_at: null });
    expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_bot')?.payload).toMatchObject({ conversationId: 92, crmLeadId: 'gdo3' });
    expect(sendOutcome).not.toHaveBeenCalled();
  });

  it('il CRM dice no (confermato): testo senza la promessa di Noemi e nota SPOSTAMENTO CHIESTO con la data', async () => {
    vi.stubGlobal('fetch', fetchCrm(409, { error: 'spostamento_rifiutato', motivo: 'confermato' }));
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([TESTO_SPOSTAMENTO_PASSATO_AI_COLLEGHI]);
    expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_non_fatto')?.payload).toMatchObject({ motivo: 'confermato', status: 409 });
    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO', date: NUOVA });
    expect(vi.mocked(sendOutcome).mock.calls[0][3]).toEqual({ noteOnly: true });
    expect(calls.convUpdates.some((u: any) => 'gdo_appuntamento_at' in u)).toBe(false);
  });

  it('il CRM dice no per un altro motivo: resta il testo con Noemi', async () => {
    vi.stubGlobal('fetch', fetchCrm(409, { error: 'spostamento_rifiutato', motivo: 'slot_pieno' }));
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));
    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([TESTO_SPOSTAMENTO_NON_FATTO]);
  });

  it("stesso [SPOSTA] gia' rifiutato (lead c91081be, «Ok grazie»): niente secondo POST, testo o nota", async () => {
    const f = fetchCrm(409, { error: 'spostamento_rifiutato', motivo: 'scartato' });
    vi.stubGlobal('fetch', f);
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    calls.events.push({ type: 'gdo_spostamento_non_fatto', payload: { conversationId: 92, data: NUOVA, motivo: 'scartato', status: 409 } });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(f).not.toHaveBeenCalled();
    expect(calls.messageInserts).toEqual([]);
    expect(sendOutcome).not.toHaveBeenCalled();
    expect(calls.events.some((e: any) => e.type === 'gdo_spostamento_ripetuto_ignorato')).toBe(true);
  });

  it('dopo lo spostamento fatto dal bot, «farò il possibile» con RICHIAMO del modello: nessuna nota SPOSTAMENTO CHIESTO (lead 4da4e19f)', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, { direction: 'in', body: 'farò il possibile', template_sid: null, created_at: fra(-60_000) }]);
    calls.events.push({ type: 'gdo_spostamento_bot', payload: { conversationId: 92, a: new Date(CALL).toISOString(), origine: 'gdo' } });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Perfetto, mi raccomando!', { outcome: 'RICHIAMO' }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(sendOutcome).not.toHaveBeenCalled();
    expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Perfetto, mi raccomando!']);
    expect(calls.events.some((e: any) => e.type === 'richiamo_non_spostamento_ignorato')).toBe(true);
  });

  it('dopo lo spostamento, il lead chiede di nuovo di spostare: la nota parte come prima', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, { direction: 'in', body: 'scusa devo spostare ancora', template_sid: null, created_at: fra(-60_000) }]);
    calls.events.push({ type: 'gdo_spostamento_bot', payload: { conversationId: 92, a: new Date(CALL).toISOString(), origine: 'gdo' } });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ti chiama Noemi per il nuovo orario.', { outcome: 'RICHIAMO' }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO' });
  });

  it('data fuori finestra: il codice non chiama il CRM, parte la nota', async () => {
    const f = fetchCrm(200, { ok: true, rescheduled: true });
    vi.stubGlobal('fetch', f);
    const lontana = new Date(Date.now() + 10 * 24 * 3600_000);
    const lontanaIso = `${lontana.toISOString().slice(0, 10)}T18:00:00+01:00`;
    const { supabase } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: lontanaIso }));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(f).not.toHaveBeenCalled();
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO', date: lontanaIso });
  });

  it('già spostato una volta: niente blocco nel prompt', async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    calls.events.push({ type: 'gdo_spostamento_bot', payload: { conversationId: 92 } });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Il nuovo orario lo sistemi con Noemi.'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
  });

  describe('il bot sposta sempre (PO 12/11/2026)', () => {
    // Un giorno e un'ora della finestra sicuramente DOPO la call (che e' fra 48 ore).
    const terzo = giorniSpostamento(new Date(), [])[2];
    const DOPO = `${terzo}T20:00:00${romeOffset(new Date(`${terzo}T12:00:00Z`))}`;

    it('conv 30493: [ESITO:RICHIAMO|data nuova buona] al posto di [SPOSTA] → il codice sposta lo stesso, niente nota', async () => {
      const f = fetchCrm(200, { ok: true, rescheduled: true });
      vi.stubGlobal('fetch', f);
      const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, { direction: 'in', body: 'Le 20', template_sid: null, created_at: fra(-60_000) }]);
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Perfetto, lo passo a Noemi.', { outcome: 'RICHIAMO', scheduledAt: DOPO }));

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      expect(f).toHaveBeenCalledTimes(1);
      expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toEqual({ leadId: 'gdo3', outcome: 'SPOSTAMENTO', date: DOPO });
      const bolle = calls.messageInserts.map((m: any) => m.body);
      expect(bolle).toHaveLength(1);
      expect(bolle[0]).toMatch(/^Fatto Luca, la tua videochiamata ora è \*/);
      expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_da_esito')?.payload).toMatchObject({ esito: 'RICHIAMO', data: DOPO, origine: 'gdo' });
      expect(calls.events.some((e: any) => e.type === 'gdo_spostamento_bot')).toBe(true);
      expect(sendOutcome).not.toHaveBeenCalled();
    });

    it('il CRM dice no anche qui: resta la nota SPOSTAMENTO CHIESTO con la data, come prima', async () => {
      vi.stubGlobal('fetch', fetchCrm(409, { error: 'spostamento_rifiutato', motivo: 'confermato' }));
      const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Lo passo a Noemi.', { outcome: 'RICHIAMO', scheduledAt: DOPO }));

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      expect(calls.messageInserts.map((m: any) => m.body)).toEqual([TESTO_SPOSTAMENTO_PASSATO_AI_COLLEGHI]);
      expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO', date: DOPO });
    });

    it('un anticipo («richiamatemi domani alle 10») NON diventa uno spostamento: e\' quasi sempre la chiamata di Noemi', async () => {
      const f = fetchCrm(200, { ok: true, rescheduled: true });
      vi.stubGlobal('fetch', f);
      const lontana = fra(4 * 24 * 3600_000);
      const primo = giorniSpostamento(new Date(), [])[0];
      const PRIMA = `${primo}T10:00:00${romeOffset(new Date(`${primo}T12:00:00Z`))}`;
      const { supabase, calls } = makeDrainSupabase(postino({ gdo_appuntamento_at: lontana, gdo_recap_for_at: lontana }), [RECAP, SPOSTA]);
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Lo dico a Noemi.', { outcome: 'RICHIAMO', scheduledAt: PRIMA }));

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      expect(f).not.toHaveBeenCalled();
      expect(calls.events.some((e: any) => e.type === 'gdo_spostamento_da_esito')).toBe(false);
      expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO', date: PRIMA });
      // Non e' «riscrivo io»: nota SPOSTAMENTO CHIESTO di sempre, promemoria accesi, nessuna attesa.
      expect(vi.mocked(sendOutcome).mock.calls[0][2]).not.toHaveProperty('riscriveLui');
      expect(calls.events.some((e: any) => e.type === 'gdo_spostamento_attesa_lead')).toBe(false);
      expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Lo dico a Noemi.']);
    });

    it('call fra 10 minuti: il blocco dello spostamento c\'e\' (prima sotto i 30 minuti usciva solo la nota)', async () => {
      const vicina = fra(10 * 60_000);
      const { supabase } = makeDrainSupabase(postino({ gdo_appuntamento_at: vicina, gdo_recap_for_at: vicina }), [RECAP, SPOSTA]);
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Dimmi giorno e ora in cui sei sicuro di esserci'));

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      expect(contesto()).toContain('SPOSTAMENTO DELLA CALL');
      expect(contesto()).toContain('LO SPOSTI SEMPRE TU');
    });

    it('call del GDO saltata tre ore fa: il blocco c\'e\' e dice che non si e\' fatta', async () => {
      const passata = fra(-3 * 3600_000);
      const { supabase } = makeDrainSupabase(postino({ gdo_appuntamento_at: passata, gdo_recap_for_at: passata }), [RECAP, { direction: 'in', body: 'scusate non ho potuto, possiamo rifare domani?', template_sid: null, created_at: fra(-60_000) }]);
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Dimmi giorno e ora in cui sei sicuro di esserci'));

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      expect(contesto()).toContain('SPOSTAMENTO DELLA CALL');
      expect(contesto()).toContain('e non si è fatta');
    });
  });

  describe('chat 25906: «non posso in questi giorni», il lead riscrive lui e il bot sposta quando riscrive (PO 12/11/2026)', () => {
    const CHIEDE: FakeMsgRow = { direction: 'in', body: "Buongiorno Marta, ho bisogno di posticipare l' appuntamento, possiamo fare direttamente nella settimana dal 23/11? grazie", template_sid: null, created_at: fra(-5 * 60_000) };

    it('primo tempo: il modello chiude con RICHIAMO senza spostare → attesa segnata, nota «riscrive lui», nessuno spostamento consumato', async () => {
      const f = fetchCrm(200, { ok: true, rescheduled: true });
      vi.stubGlobal('fetch', f);
      const { supabase, calls } = makeDrainSupabase(postino(), [
        RECAP, CHIEDE,
        { direction: 'out', body: 'Si può spostare solo a giovedì, venerdì o sabato: giovedì alle 18 o venerdì alle 11?', template_sid: null, created_at: fra(-4 * 60_000) },
        { direction: 'in', body: 'In questi giorni non posso proprio, sono via fino al 22', template_sid: null, created_at: fra(-60_000) },
      ]);
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Va bene, allora facciamo così: appena sai quando puoi scrivimi qui e te la sposto io in quel momento', { outcome: 'RICHIAMO', note: 'nella settimana dal 23/11' }));

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      // Il prompt aveva l'istruzione nuova.
      expect(contesto()).toContain('SE IN QUEI GIORNI NON PUÒ PROPRIO');
      // Nessuno spostamento al CRM: «una volta sola» resta da spendere.
      expect(f).not.toHaveBeenCalled();
      expect(calls.events.some((e: any) => e.type === 'gdo_spostamento_bot')).toBe(false);
      expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_attesa_lead')?.payload).toMatchObject({ conversationId: 92, crmLeadId: 'gdo3', origine: 'gdo', quando: 'nella settimana dal 23/11' });
      // Alle Conferme la nota nuova (la scrive sendOutcome con `riscriveLui`), sul canale solo-nota.
      expect(sendOutcome).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO', riscriveLui: true, note: 'nella settimana dal 23/11' });
      expect(vi.mocked(sendOutcome).mock.calls[0][3]).toEqual({ noteOnly: true });
      expect(calls.messageInserts.map((m: any) => m.body)).toEqual(['Va bene, allora facciamo così: appena sai quando puoi scrivimi qui e te la sposto io in quel momento']);
    });

    it('secondo tempo: riscrive 18 giorni dopo, a call vecchia passata → il blocco c\'e\' e [SPOSTA] sposta, con la finestra contata da oggi', async () => {
      const f = fetchCrm(200, { ok: true, rescheduled: true });
      vi.stubGlobal('fetch', f);
      const vecchia = fra(-18 * 24 * 3600_000);
      const { supabase, calls } = makeDrainSupabase(postino({ gdo_appuntamento_at: vecchia, gdo_recap_for_at: vecchia, cancel_requested_at: fra(-19 * 24 * 3600_000) }), [
        RECAP, { direction: 'in', body: 'Ciao Marta, eccomi: posso giovedì alle 18', template_sid: null, created_at: fra(-60_000) },
      ]);
      calls.events.push({ type: 'gdo_spostamento_attesa_lead', payload: { conversationId: 92, crmLeadId: 'gdo3', origine: 'gdo' } });
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

      expect(contesto()).toContain('SPOSTAMENTO DELLA CALL');
      expect(contesto()).toContain('e non si è fatta');
      expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toEqual({ leadId: 'gdo3', outcome: 'SPOSTAMENTO', date: NUOVA });
      expect(calls.messageInserts.map((m: any) => m.body)[0]).toMatch(/^Fatto Luca, la tua videochiamata ora è \*/);
      // La data nuova riaccende gli automatismi.
      expect(calls.convUpdates.find((u: any) => 'gdo_appuntamento_at' in u)).toMatchObject({ gdo_appuntamento_at: new Date(NUOVA).toISOString(), cancel_requested_at: null });
      expect(sendOutcome).not.toHaveBeenCalled();
    });

    describe('«se scrive dopo dobbiamo essere avvisati» (PO 12/11/2026)', () => {
      const attesa = (giorniFa: number) => ({
        type: 'gdo_spostamento_attesa_lead',
        payload: { conversationId: 92, crmLeadId: 'gdo3', origine: 'gdo' },
        created_at: fra(-giorniFa * 24 * 3600_000),
      });
      const inAttesa = (callGiorniFa: number) => {
        const vecchia = fra(-callGiorniFa * 24 * 3600_000);
        return postino({ gdo_appuntamento_at: vecchia, gdo_recap_for_at: vecchia, cancel_requested_at: fra(-(callGiorniFa + 1) * 24 * 3600_000) });
      };
      const RISCRIVE: FakeMsgRow = { direction: 'in', body: 'Ciao Marta, eccomi, ora posso: come facciamo?', template_sid: null, created_at: fra(-60_000) };
      beforeEach(() => { vi.mocked(inviaNotaAlCrm).mockReset(); vi.mocked(inviaNotaAlCrm).mockResolvedValue({ sent: true }); });

      it('riscrive ma non da\' ancora la data (il bot puo\' spostare): nota alle Conferme «IL LEAD IN ATTESA HA RISCRITTO», una volta sola', async () => {
        const { supabase, calls } = makeDrainSupabase(inAttesa(18), [RECAP, RISCRIVE]);
        calls.events.push(attesa(19));
        vi.mocked(generateMarioReply).mockResolvedValue(reply('Bentornato! Dimmi giorno e ora in cui sei sicuro di esserci'));

        await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

        expect(inviaNotaAlCrm).toHaveBeenCalledTimes(1);
        const nota = vi.mocked(inviaNotaAlCrm).mock.calls[0][3];
        expect(nota).toMatch(/^IL LEAD IN ATTESA HA RISCRITTO — /);
        expect(nota).toContain('Se non vi arriva la nota «Spostato dal bot», sentitelo voi');
        expect(nota).toContain('Ciao Marta, eccomi, ora posso: come facciamo?');
        expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_attesa_riscritto')?.payload).toMatchObject({ segnale: 'nota_conferme' });
        expect(sendOutcome).not.toHaveBeenCalled();

        // Il messaggio dopo, nella stessa attesa: nessuna seconda segnalazione.
        await drainMarioReplies(supabase, 92, '+391234567890', () => 0);
        expect(inviaNotaAlCrm).toHaveBeenCalledTimes(1);
      });

      it('riscrive oltre i 60 giorni (il bot non puo\' piu\' spostare): richiesta di contatto a una persona, mai nel vuoto', async () => {
        const { supabase, calls } = makeDrainSupabase(inAttesa(70), [RECAP, RISCRIVE]);
        calls.events.push(attesa(71));
        vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ciao! Ti faccio sentire da una collega.'));

        await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

        expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
        expect(inviaNotaAlCrm).not.toHaveBeenCalled();
        expect(sendOutcome).toHaveBeenCalledTimes(1);
        const args = vi.mocked(sendOutcome).mock.calls[0][2] as { outcome: string; motivoContattoUmano?: string; notaContattoUmano?: string };
        expect(args).toMatchObject({ outcome: 'CONTATTO_UMANO', motivoContattoUmano: 'disdetta' });
        expect(args.notaContattoUmano).toMatch(/^IL LEAD IN ATTESA HA RISCRITTO E IL BOT NON PUÒ SPOSTARLO — /);
        expect(args.notaContattoUmano).toContain('la call vecchia è passata da troppo tempo');
        expect(args.notaContattoUmano).toContain('va sentito da una persona per rifissare');
        expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_attesa_riscritto')?.payload).toMatchObject({ segnale: 'contatto_umano', motivoNoSposta: 'call_passata' });
      });

      it('riscrive, da\' la data, ma il CRM rifiuta (es. parcheggiato): richiesta di contatto oltre alla nota di ripiego', async () => {
        vi.stubGlobal('fetch', fetchCrm(409, { error: 'spostamento_rifiutato', motivo: 'parcheggiato' }));
        const { supabase, calls } = makeDrainSupabase(inAttesa(18), [RECAP, RISCRIVE]);
        calls.events.push(attesa(19));
        vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

        await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

        const chiamate = vi.mocked(sendOutcome).mock.calls.map((c) => c[2] as { outcome: string; notaContattoUmano?: string });
        expect(chiamate.find((a) => a.outcome === 'CONTATTO_UMANO')?.notaContattoUmano).toContain('il tentativo di spostarla non è andato a buon fine');
        expect(chiamate.some((a) => a.outcome === 'RICHIAMO')).toBe(true);
        expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_attesa_riscritto')?.payload).toMatchObject({ segnale: 'contatto_umano' });
      });

      it('riscrive e il bot sposta: basta «Spostato dal bot», nessuna segnalazione in piu\'; l\'attesa si chiude', async () => {
        vi.stubGlobal('fetch', fetchCrm(200, { ok: true, rescheduled: true }));
        const { supabase, calls } = makeDrainSupabase(inAttesa(18), [RECAP, RISCRIVE]);
        calls.events.push(attesa(19));
        vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

        await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

        expect(inviaNotaAlCrm).not.toHaveBeenCalled();
        expect(sendOutcome).not.toHaveBeenCalled();
        expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_attesa_riscritto')?.payload).toMatchObject({ segnale: 'spostato' });
      });

      it('il «grazie» subito dopo «riscrivimi tu» (attesa di pochi minuti fa) e un «ok» giorni dopo non sono un «ha riscritto»', async () => {
        const a = makeDrainSupabase(inAttesa(-2), [RECAP, RISCRIVE]);
        a.calls.events.push({ ...attesa(0), created_at: fra(-5 * 60_000) });
        vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Figurati!'));
        await drainMarioReplies(a.supabase, 92, '+391234567890', () => 0);
        expect(a.calls.events.some((e: any) => e.type === 'gdo_spostamento_attesa_riscritto')).toBe(false);

        const b = makeDrainSupabase(inAttesa(18), [RECAP, { direction: 'in', body: 'ok grazie', template_sid: null, created_at: fra(-60_000) }]);
        b.calls.events.push(attesa(19));
        vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('A presto!'));
        await drainMarioReplies(b.supabase, 92, '+391234567890', () => 0);
        expect(b.calls.events.some((e: any) => e.type === 'gdo_spostamento_attesa_riscritto')).toBe(false);
        expect(inviaNotaAlCrm).not.toHaveBeenCalled();
      });
    });

    it('controprova: stessa call passata da 18 giorni ma senza l\'attesa segnata → niente blocco', async () => {
      const vecchia = fra(-18 * 24 * 3600_000);
      const { supabase } = makeDrainSupabase(postino({ gdo_appuntamento_at: vecchia, gdo_recap_for_at: vecchia }), [RECAP, SPOSTA]);
      vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('ok'));
      await drainMarioReplies(supabase, 92, '+391234567890', () => 0);
      expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
    });
  });

  it("chat 31379: dopo lo spostamento fatto dal bot il prompt dice che e' vero e registrato, cosi' il modello non lo smentisce", async () => {
    // 09/11/2026: «Fatto Giuseppe, la tua videochiamata ora è martedì 10 alle 20:00» e, al
    // messaggio dopo, «lo spostamento non lo faccio io, non darlo per fatto». Nel turno dopo
    // lo spostamento il blocco SPOSTAMENTO DELLA CALL non c'e' piu' (una volta sola): deve
    // esserci quello che dice che lo spostamento e' gia' fatto.
    const { supabase, calls } = makeDrainSupabase(postino(), [
      RECAP,
      { direction: 'out', body: 'Fatto Luca, la tua videochiamata ora è *martedì 10 alle 20:00*.', template_sid: null, created_at: fra(-90_000) },
      { direction: 'in', body: 'Ma la call è in forma verbale o videochiamata?', template_sid: null, created_at: fra(-60_000) },
    ]);
    calls.events.push({ type: 'gdo_spostamento_bot', payload: { conversationId: 92, a: new Date(CALL).toISOString(), origine: 'gdo' } });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('È una videochiamata, basta il telefono.'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(contesto()).toContain('SPOSTAMENTO GIÀ FATTO');
    expect(contesto()).toContain('Non smentirlo');
    expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
    expect(sendOutcome).not.toHaveBeenCalled();
  });

  it("chat 31379: se poi le Conferme hanno cambiato la data, la nota «gia' fatto» non c'e' piu'", async () => {
    const { supabase, calls } = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    calls.events.push({ type: 'gdo_spostamento_bot', payload: { conversationId: 92, a: fra(5 * 24 * 3600_000), origine: 'gdo' } });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('ok'));

    await drainMarioReplies(supabase, 92, '+391234567890', () => 0);

    expect(contesto()).not.toContain('SPOSTAMENTO GIÀ FATTO');
  });

  it('chat postino con anche un APPUNTAMENTO del bot (origine incerta), o interruttore spento: niente blocco nel prompt', async () => {
    const a = makeDrainSupabase(postino({ bot_outcome: 'APPUNTAMENTO', bot_scheduled_at: CALL }), [RECAP, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('ok'));
    await drainMarioReplies(a.supabase, 92, '+391234567890', () => 0);
    expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');

    vi.mocked(generateMarioReply).mockReset();
    vi.stubEnv('GDO_SPOSTAMENTO_BOT_ENABLED', '0');
    const b = makeDrainSupabase(postino(), [RECAP, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('ok'));
    await drainMarioReplies(b.supabase, 92, '+391234567890', () => 0);
    expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
  });
});

describe('drainMarioReplies — il bot sposta anche le call che ha fissato lui (PO 29/10/2026)', () => {
  const VIDEO = 'https://lp.feniceacademy.it/vsl-conferenza-dx';
  const fra = (ms: number) => new Date(Date.now() + ms).toISOString();
  const CALL = fra(2 * 24 * 3600_000);
  const FATTO: FakeMsgRow = { direction: 'out', body: `Ci siamo! Guarda il video prima 👉 ${VIDEO}`, template_sid: null, created_at: fra(-26 * 3600_000) };
  const SPOSTA: FakeMsgRow = { direction: 'in', body: 'non ce la faccio, possiamo spostare?', template_sid: null, created_at: fra(-60_000) };
  const reply = (visibleReply: string, over: Record<string, unknown> = {}) => ({
    visibleReply, appointmentFixed: false, passToHuman: false, videoWatched: false, ...over,
  });
  const delBot = (over: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 93, ai_started_at: null, crm_lead_id: 'bot7', bot_outcome: 'APPUNTAMENTO', bot_scheduled_at: CALL,
    gdo_agenda_at: null, gdo_video_url: null, gdo_video_sent_at: null, gdo_noemi_reminded_at: null,
    gdo_appuntamento_at: null, gdo_recap_for_at: null, gdo_warmup_step: null, leads: { first_name: 'Sara' },
    ...over,
  });
  const giorno = giorniSpostamento(new Date(), [])[1];
  const NUOVA = `${giorno}T18:00:00${romeOffset(new Date(`${giorno}T12:00:00Z`))}`;
  const contesto = () => vi.mocked(generateMarioReply).mock.calls[0][1]?.contextNote ?? '';
  const fetchCrm = (status: number, corpo: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(corpo), { status }));

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('BOT_WEBHOOK_SECRET', 'segreto');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('sì del CRM: stessa conferma del flusso GDO, cambia bot_scheduled_at, esito invariato, evento con origine bot', async () => {
    const f = fetchCrm(200, { ok: true, rescheduled: true });
    vi.stubGlobal('fetch', f);
    const { supabase, calls } = makeDrainSupabase(delBot(), [FATTO, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);

    expect(contesto()).toContain('SPOSTAMENTO DELLA CALL');
    expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toEqual({ leadId: 'bot7', outcome: 'SPOSTAMENTO', date: NUOVA });
    const bolle = calls.messageInserts.map((m: any) => m.body);
    expect(bolle).toHaveLength(1);
    expect(bolle[0]).toMatch(/^Fatto Sara, la tua videochiamata ora è \*/);
    expect(bolle[0]).toContain(VIDEO);
    const agg = calls.convUpdates.find((u: any) => 'bot_scheduled_at' in u);
    expect(agg).toMatchObject({ bot_scheduled_at: new Date(NUOVA).toISOString(), cancel_requested_at: null });
    expect(agg).not.toHaveProperty('gdo_appuntamento_at');
    expect(agg).not.toHaveProperty('bot_outcome');
    expect(calls.convUpdates.some((u: any) => 'gdo_recap_for_at' in u || 'gdo_noemi_reminded_at' in u)).toBe(false);
    expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_bot')?.payload).toMatchObject({ conversationId: 93, crmLeadId: 'bot7', origine: 'bot' });
    expect(sendOutcome).not.toHaveBeenCalled();
  });

  it('il CRM dice no: ripiego e la nota SPOSTAMENTO CHIESTO di oggi (RICHIAMO sull\'APPUNTAMENTO), evento con origine bot', async () => {
    vi.stubGlobal('fetch', fetchCrm(409, { error: 'spostamento_rifiutato', motivo: 'confermato' }));
    const { supabase, calls } = makeDrainSupabase(delBot(), [FATTO, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('', { spostaAt: NUOVA }));

    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);

    expect(calls.messageInserts.map((m: any) => m.body)).toEqual([TESTO_SPOSTAMENTO_PASSATO_AI_COLLEGHI]);
    expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_non_fatto')?.payload).toMatchObject({ origine: 'bot', motivo: 'confermato' });
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO', date: NUOVA });
    expect(calls.convUpdates.some((u: any) => 'bot_scheduled_at' in u)).toBe(false);
  });

  it('il bot sposta sempre (conv 32096): [ESITO:APPUNTAMENTO|data nuova] su una call del bot → SPOSTAMENTO al CRM e conferma del codice, niente nota', async () => {
    const f = fetchCrm(200, { ok: true, rescheduled: true });
    vi.stubGlobal('fetch', f);
    const terzo = giorniSpostamento(new Date(), [])[2];
    const DOPO = `${terzo}T21:00:00${romeOffset(new Date(`${terzo}T12:00:00Z`))}`;
    const { supabase, calls } = makeDrainSupabase(delBot(), [FATTO, { direction: 'in', body: 'facciamo alle 21:00', template_sid: null, created_at: fra(-60_000) }]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Ci siamo, ti confermo alle 21:00!', { outcome: 'APPUNTAMENTO', scheduledAt: DOPO, appointmentFixed: true }));

    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);

    expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toEqual({ leadId: 'bot7', outcome: 'SPOSTAMENTO', date: DOPO });
    const bolle = calls.messageInserts.map((m: any) => m.body);
    expect(bolle).toHaveLength(1);
    expect(bolle[0]).toMatch(/^Fatto Sara, la tua videochiamata ora è \*/);
    expect(calls.convUpdates.find((u: any) => 'bot_scheduled_at' in u)).toMatchObject({ bot_scheduled_at: new Date(DOPO).toISOString() });
    expect(calls.events.find((e: any) => e.type === 'gdo_spostamento_da_esito')?.payload).toMatchObject({ esito: 'APPUNTAMENTO', origine: 'bot' });
    expect(calls.events.find((e: any) => e.type === 'fenice_ai_reply')?.payload).toMatchObject({ appointmentFixed: false, spostamentoFatto: true });
    expect(sendOutcome).not.toHaveBeenCalled();
  });

  it('chat 32173: dopo lo spostamento il lead disdice («annulliamo la video di domani»), il RICHIAMO dei turni dopo NON si butta e arriva a sendOutcome', async () => {
    // 11/11/2026: call spostata dal bot a giovedì 12 alle 10; la sera il lead annulla, il bot
    // risponde «la annullo io» con [ESITO:RICHIAMO] su «La rata finisce a maggio» e sui
    // «Grazie». Ogni RICHIAMO finiva in `richiamo_non_spostamento_ignorato` (la call era
    // quella spostata dal bot): nessuna disdetta segnata, e alle 8:30 del 12 è partito il
    // promemoria. Ora il RICHIAMO passa: e' `sendOutcome` a segnare `cancel_requested_at`.
    const { supabase, calls } = makeDrainSupabase(delBot(), [
      FATTO,
      { direction: 'out', body: 'Fatto Sara, la tua videochiamata ora è *giovedì 12 alle 10:00*.', template_sid: null, created_at: fra(-8 * 3600_000) },
      { direction: 'in', body: 'Ciao ho visto il video, ho già un finanziamento e non posso farne un altro quindi annulliamo la video di domani non faccio perdere tempo', template_sid: null, created_at: fra(-10 * 60_000) },
      { direction: 'out', body: 'Quando pensi che qualcosa possa cambiare?', template_sid: null, created_at: fra(-9 * 60_000) },
      { direction: 'in', body: 'Si', template_sid: null, created_at: fra(-8 * 60_000) },
      { direction: 'out', body: 'Le rate partono da circa 100 euro al mese.', template_sid: null, created_at: fra(-7 * 60_000) },
      { direction: 'in', body: 'Il discorso è che non accettano il finanziamento', template_sid: null, created_at: fra(-6 * 60_000) },
      { direction: 'out', body: 'Ha senso che tu ci ragioni così.', template_sid: null, created_at: fra(-5 * 60_000) },
      { direction: 'in', body: 'Lo farei se cambiasse qualcosa', template_sid: null, created_at: fra(-4 * 60_000) },
      { direction: 'out', body: 'Quando pensi che qualcosa possa cambiare, tra un mese, tre mesi?', template_sid: null, created_at: fra(-3 * 60_000) },
      { direction: 'in', body: 'La rata  finisce a maggio', template_sid: null, created_at: fra(-60_000) },
    ]);
    calls.events.push({
      type: 'gdo_spostamento_bot',
      payload: { conversationId: 93, a: new Date(CALL).toISOString(), origine: 'bot' },
      created_at: fra(-8 * 3600_000),
    });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Allora maggio è il momento giusto per ripartire.', { outcome: 'RICHIAMO', note: 'a maggio, quando finisce la rata' }));

    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);

    expect(calls.events.some((e: any) => e.type === 'richiamo_non_spostamento_ignorato')).toBe(false);
    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'RICHIAMO', note: 'a maggio, quando finisce la rata' });
  });

  it('chat 32173, controprova: la richiesta di spostare era PRIMA dello spostamento (lead 4da4e19f), il RICHIAMO su «grazie» si butta ancora', async () => {
    const { supabase, calls } = makeDrainSupabase(delBot(), [
      FATTO,
      { direction: 'in', body: 'non ce la faccio, possiamo spostare?', template_sid: null, created_at: fra(-9 * 3600_000) },
      { direction: 'out', body: 'Fatto Sara, la tua videochiamata ora è *giovedì 12 alle 10:00*.', template_sid: null, created_at: fra(-8 * 3600_000) },
      { direction: 'in', body: 'grazie mille', template_sid: null, created_at: fra(-60_000) },
    ]);
    calls.events.push({
      type: 'gdo_spostamento_bot',
      payload: { conversationId: 93, a: new Date(CALL).toISOString(), origine: 'bot' },
      created_at: fra(-8 * 3600_000),
    });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Figurati, a giovedì!', { outcome: 'RICHIAMO' }));

    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);

    expect(calls.events.some((e: any) => e.type === 'richiamo_non_spostamento_ignorato')).toBe(true);
    expect(sendOutcome).not.toHaveBeenCalled();
  });

  it("chat 31379 sulle call del bot: dopo lo spostamento la nota «gia' fatto» e' in coda al prompt", async () => {
    const { supabase, calls } = makeDrainSupabase(delBot(), [FATTO, { direction: 'in', body: 'ok grazie', template_sid: null, created_at: fra(-60_000) }]);
    calls.events.push({ type: 'gdo_spostamento_bot', payload: { conversationId: 93, a: new Date(CALL).toISOString(), origine: 'bot' } });
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('Figurati!'));

    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);

    expect(contesto()).toContain('SPOSTAMENTO GIÀ FATTO');
    expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
  });

  it('call del bot gia\' spostata dalle Conferme (date diverse): niente blocco nel prompt', async () => {
    const { supabase } = makeDrainSupabase(delBot({ gdo_appuntamento_at: fra(3 * 24 * 3600_000) }), [FATTO, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('ok'));
    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);
    expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
  });

  it('chat senza appuntamento: niente blocco nel prompt', async () => {
    const { supabase } = makeDrainSupabase(delBot({ bot_outcome: null, bot_scheduled_at: null }), [FATTO, SPOSTA]);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(reply('ok'));
    await drainMarioReplies(supabase, 93, '+391234567890', () => 0);
    expect(contesto()).not.toContain('SPOSTAMENTO DELLA CALL');
  });
});

describe('drainMarioReplies — il numero della risposta e quello dell ultimo messaggio del lead', () => {
  const N3199 = 'whatsapp:+393520413199';
  const N2508 = 'whatsapp:+393522782508';
  const N2245 = 'whatsapp:+393522622245';
  const APERTURA: FakeMsgRow = { direction: 'out', body: 'apertura', template_sid: null, created_at: '2026-11-06T18:01:04Z' };
  const REPLY = { visibleReply: 'Ciao! Dimmi, tu attualmente lavori?', appointmentFixed: false, passToHuman: false, videoWatched: false };
  const mittenti = () => vi.mocked(sendFreeText).mock.calls.map((c) => (c[0] as { from?: string }).from);

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', N3199);
    vi.stubEnv('BOT_NUMERI_SECONDARI', `${N2508},${N2245}`);
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendFreeText).mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('conv 3292: il lead scrive al 2508 e 3 secondi dopo al 2245, si risponde dal 2245', async () => {
    const claimedRow: ClaimedRow = { id: 3292, ai_started_at: null, crm_lead_id: null, bot_outcome: null, wa_number: N2508 };
    const rows: FakeMsgRow[] = [
      APERTURA,
      { direction: 'in', body: 'Dimmi tutto', template_sid: null, created_at: '2026-11-06T18:05:47Z' },
      { direction: 'in', body: 'Dimmi tutto', template_sid: null, created_at: '2026-11-06T18:05:50Z' },
    ];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(REPLY);

    // Durante la finestra di accorpamento arriva il secondo messaggio e il webhook sposta la chat.
    await drainMarioReplies(supabase, 3292, '+393476525616', () => { claimedRow.wa_number = N2245; return 0; });

    expect(mittenti()).toEqual([N2245]);
    const ev = calls.events.find((e: { type: string }) => e.type === 'mittente_aggiornato_nel_turno');
    expect(ev?.payload).toMatchObject({ conversationId: 3292, da: N2508, a: N2245, momento: 'dopo_accorpamento' });
  });

  it('la chat si sposta mentre il modello scrive: le bolle partono dal numero nuovo', async () => {
    const claimedRow: ClaimedRow = { id: 3293, ai_started_at: null, crm_lead_id: null, bot_outcome: null, wa_number: N2508 };
    const rows: FakeMsgRow[] = [APERTURA, { direction: 'in', body: 'Boh', template_sid: null, created_at: '2026-11-06T18:02:12Z' }];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockImplementationOnce(async () => { claimedRow.wa_number = N2245; return REPLY; });

    await drainMarioReplies(supabase, 3293, '+393476525616', () => 0);

    expect(mittenti()).toEqual([N2245]);
    const ev = calls.events.find((e: { type: string }) => e.type === 'mittente_aggiornato_nel_turno');
    expect(ev?.payload).toMatchObject({ da: N2508, a: N2245, momento: 'prima_delle_bolle' });
  });

  it('la chat non si sposta: si risponde dal suo numero e non si scrive nessun evento', async () => {
    const claimedRow: ClaimedRow = { id: 3294, ai_started_at: null, crm_lead_id: null, bot_outcome: null, wa_number: N2508 };
    const rows: FakeMsgRow[] = [APERTURA, { direction: 'in', body: 'Ciao', template_sid: null, created_at: '2026-11-06T18:02:15Z' }];
    const { supabase, calls } = makeDrainSupabase(claimedRow, rows);
    vi.mocked(generateMarioReply).mockResolvedValueOnce(REPLY);

    await drainMarioReplies(supabase, 3294, '+393476525616', () => 0);

    expect(mittenti()).toEqual([N2508]);
    expect(calls.events.some((e: { type: string }) => e.type === 'mittente_aggiornato_nel_turno')).toBe(false);
  });
});

describe('drainMarioReplies — funnel Black Friday (PO 06/11/2026)', () => {
  const VSL = 'https://lp.feniceacademy.it/vsl-offerta';
  const FRASE: FakeMsgRow = {
    direction: 'in', body: "Ciao, sono interessato a saperne di più sull'offerta Black Friday", template_sid: null, created_at: '2026-11-09T10:00:00Z',
  };
  const riga = (extra: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 90, ai_started_at: null, crm_lead_id: 'crm90', bot_outcome: null, professione: null, scheda_inviata_at: null, ...extra,
  });
  const settingsConVsl = {
    attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: 'https://corso.feniceacademy.it/live-webdev-2026',
    offertaDelMeseLink: VSL, eventoAt: '2026-10-05T21:00:00+02:00', blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0,
  } as never;
  const notaDelTurno = () => (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('BLACK_FRIDAY_FUNNEL', '1');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendFreeText).mockClear();
    vi.mocked(getLancioSettings).mockResolvedValue(settingsConVsl);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.mocked(getLancioSettings).mockReset(); });

  it("chat nuova dal link: nota dell'offerta con la VSL e la dichiarazione IA; la VSL non e' un link inventato", async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: `Perfetto, allora ci siamo\n*Prima della videochiamata guarda questo video* 👉 ${VSL}`,
      appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase, calls } = makeDrainSupabase(riga({ crm_funnel: 'BLACK FRIDAY' }), [FRASE]);

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0, 0);

    const nota = notaDelTurno();
    expect(nota).toContain('CONTESTO FUNNEL BLACK FRIDAY');
    expect(nota).toContain(VSL);
    expect(nota).toContain(NOTA_PRIMO_CONTATTO);
    expect(nota).not.toMatch(/tablet/i);
    expect(nota).toContain('Non citare date di fine offerta');
    expect(calls.events.some((e: { type: string }) => e.type === 'unknown_fenice_link')).toBe(false);
  }, 20_000);

  describe('proroga dei soli lead BF fino al 5/12 (titolare 30/11/2026)', () => {
    const conProroga = async () => {
      const bf = await import('./black-friday');
      const s = bf.scadenzaLeadBf({ base: bf.parseScadenza('2026-11-30T23:59:59+01:00'), proroga: bf.parseScadenza('2026-12-05T23:59:59+01:00') });
      vi.mocked(bf.leggiSettingsBlackFriday).mockResolvedValue({ ...s, posti: 30 });
    };
    beforeEach(() => { vi.stubEnv('BLACK_FRIDAY_FUNNEL', ''); });
    afterEach(async () => {
      vi.useRealTimers();
      const bf = await import('./black-friday');
      vi.mocked(bf.leggiSettingsBlackFriday).mockResolvedValue({ scadenza: null, posti: null });
    });

    it('lead BF il 1/12: offerta, VSL BF e «ancora in tempo questa settimana»', async () => {
      await conProroga();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-01T15:00:00+01:00'));
      vi.mocked(generateMarioReply).mockResolvedValueOnce({ visibleReply: 'Ciao', appointmentFixed: false, passToHuman: false, videoWatched: false });
      const { supabase } = makeDrainSupabase(riga({ crm_funnel: 'BLACK FRIDAY' }), [FRASE]);
      await drainMarioReplies(supabase, 90, '+391234567890', () => 0, 0);
      const nota = notaDelTurno();
      expect(nota).toContain('CONTESTO FUNNEL BLACK FRIDAY');
      expect(nota).toContain('ANCORA IN TEMPO');
      expect(nota).toContain('sabato 5 dicembre');
      expect(nota).toContain(VSL);
      expect(nota).not.toContain('OFFERTA BLACK FRIDAY FINITA');
    }, 20_000);

    it('lead BF il 6/12: niente offerta né VSL, nota «scaduta il sabato 5 dicembre»', async () => {
      await conProroga();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-06T10:00:00+01:00'));
      vi.mocked(generateMarioReply).mockResolvedValueOnce({ visibleReply: 'Ciao', appointmentFixed: false, passToHuman: false, videoWatched: false });
      const { supabase } = makeDrainSupabase(riga({ crm_funnel: 'BLACK FRIDAY' }), [FRASE]);
      await drainMarioReplies(supabase, 90, '+391234567890', () => 0, 0);
      const nota = notaDelTurno();
      expect(nota).not.toContain('CONTESTO FUNNEL BLACK FRIDAY');
      expect(nota).not.toContain(VSL);
      expect(nota).toContain('scaduta il sabato 5 dicembre');
    }, 20_000);
  });

  it('chat esistente (lancio chiuso + agenda GDO vecchia + corso Professioni) che scrive la frase: vince il Black Friday', async () => {
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: "Si, il Black Friday e' attivo", appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase } = makeDrainSupabase(riga({
      professione: 'copywriter', scheda_inviata_at: '2026-10-20T10:00:00Z',
      lancio_slug: 'webdev-2026-10', lancio_fase: 'chiuso', crm_funnel: 'Lancio Web Dev AI',
      gdo_agenda_at: '2026-09-17T12:37:38Z', gdo_video_url: 'https://lp.feniceacademy.it/vsl-conferenza-bx', gdo_video_sent_at: '2026-09-17T14:38:02Z',
    }), [
      { direction: 'out', body: 'Ciao, sono Marta', template_sid: null, created_at: '2026-09-17T12:00:00Z' },
      FRASE,
    ]);

    await drainMarioReplies(supabase, 90, '+391234567890', () => 0, 0);

    const nota = notaDelTurno();
    expect(nota).toContain('CONTESTO FUNNEL BLACK FRIDAY');
    expect(nota).not.toContain('FUNNEL PROFESSIONI');
    expect(nota).not.toContain(NOTA_LANCIO_NIENTE_PASSAGGIO);
    expect(nota).not.toContain(GDO_CONTEXT_NOTE);
  }, 20_000);

  it('funnel spento (env 0): nessuna nota del Black Friday', async () => {
    vi.stubEnv('BLACK_FRIDAY_FUNNEL', '0');
    vi.mocked(generateMarioReply).mockResolvedValueOnce({
      visibleReply: 'Ciao!', appointmentFixed: false, passToHuman: false, videoWatched: false,
    });
    const { supabase } = makeDrainSupabase(riga({ crm_funnel: 'BLACK FRIDAY' }), [FRASE]);

    // Prima della fine del Black Friday: dal 1/12 c'e' la nota «OFFERTA BLACK FRIDAY FINITA».
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T10:00:00Z'));
    try {
      await drainMarioReplies(supabase, 90, '+391234567890', () => 0, 0);
    } finally {
      vi.useRealTimers();
    }

    expect(notaDelTurno()).not.toContain('BLACK FRIDAY');
  }, 20_000);
});

describe('drainMarioReplies — offerta Black Friday ai lead evergreen (PO 10/11/2026)', () => {
  const VSL = 'https://lp.feniceacademy.it/vsl-offerta';
  const RISPOSTA: FakeMsgRow = { direction: 'in', body: 'Si lavoro in un magazzino', template_sid: null, created_at: '2026-11-10T10:00:00Z' };
  const APERTURA: FakeMsgRow = { direction: 'out', body: 'Ciao, ti scrivo per il corso di 10 ore', template_sid: 'HXapertura', created_at: '2026-11-10T09:00:00Z' };
  const riga = (extra: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 91, ai_started_at: null, crm_lead_id: 'crm91', bot_outcome: null, professione: null, scheda_inviata_at: null, crm_funnel: 'CORSO 10 ORE', ...extra,
  });
  const settingsConVsl = {
    attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null,
    offertaDelMeseLink: VSL, eventoAt: '2026-10-05T21:00:00+02:00', blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0,
  } as never;
  const notaDelTurno = () => (vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string }).contextNote ?? '';
  const accendi = (interruttore: unknown = 'on') => vi.mocked(leggiSettingsOffertaBfEvergreen).mockResolvedValue({
    interruttore, scadenza: { atMs: Date.parse('2026-11-30T23:59:59+01:00'), etichetta: 'lunedì 30 novembre' }, posti: 30,
  });
  const risposta = (extra: Record<string, unknown> = {}) => vi.mocked(generateMarioReply).mockResolvedValueOnce({
    visibleReply: 'Perfetto', appointmentFixed: false, passToHuman: false, videoWatched: false, ...extra,
  } as never);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-10T12:00:00+01:00'));
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(getLancioSettings).mockResolvedValue(settingsConVsl);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.mocked(getLancioSettings).mockReset();
    vi.mocked(leggiSettingsOffertaBfEvergreen).mockReset();
    vi.mocked(leggiSettingsOffertaBfEvergreen).mockResolvedValue({ interruttore: null, scadenza: null, posti: null });
  });

  it('acceso: nota dell\'offerta con la VSL, evento una volta, la VSL non e\' un link inventato', async () => {
    accendi();
    risposta({ visibleReply: `Fatto\n*Prima della videochiamata guarda questo video* 👉 ${VSL}` });
    const { supabase, calls } = makeDrainSupabase(riga(), [APERTURA, RISPOSTA]);

    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);

    const nota = notaDelTurno();
    expect(nota).toContain('OFFERTA BLACK FRIDAY ATTIVA');
    expect(nota).toContain(VSL);
    expect(nota).not.toContain('CONTESTO FUNNEL BLACK FRIDAY');
    expect(calls.events.filter((e: { type: string }) => e.type === 'offerta_bf_evergreen_presentata')).toHaveLength(1);
    expect(calls.events.some((e: { type: string }) => e.type === 'unknown_fenice_link')).toBe(false);
  }, 20_000);

  it('interruttore spento: prompt di prima', async () => {
    accendi('off');
    risposta();
    const { supabase } = makeDrainSupabase(riga(), [APERTURA, RISPOSTA]);
    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);
    expect(notaDelTurno()).not.toContain('BLACK FRIDAY');
  }, 20_000);

  it('dopo la scadenza si spegne da solo', async () => {
    accendi();
    vi.setSystemTime(new Date('2026-12-01T10:00:00+01:00'));
    risposta();
    const { supabase } = makeDrainSupabase(riga(), [APERTURA, RISPOSTA]);
    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);
    // Titolare 30/11/2026: niente offerta ne' VSL, solo la nota «scaduta il 30 novembre».
    expect(notaDelTurno()).not.toContain('OFFERTA BLACK FRIDAY ATTIVA');
    expect(notaDelTurno()).not.toContain('vsl-offerta');
    expect(notaDelTurno()).toContain("OFFERTA BLACK FRIDAY FINITA");
    expect(notaDelTurno()).toContain("e' scaduta il 30 novembre");
  }, 20_000);

  it('ha gia\' ricevuto un video conferenza: niente offerta, niente secondo video', async () => {
    accendi();
    risposta();
    const { supabase } = makeDrainSupabase(riga(), [
      APERTURA,
      { direction: 'out', body: 'Prima della videochiamata guarda questo video 👉 https://corso.feniceacademy.it/conferenza-bx', template_sid: null, created_at: '2026-11-10T09:30:00Z' },
      RISPOSTA,
    ]);
    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);
    expect(notaDelTurno()).not.toContain('BLACK FRIDAY');
  }, 20_000);

  it('call fissata prima (APPUNTAMENTO senza evento): resta il flusso di prima', async () => {
    accendi();
    risposta();
    const { supabase } = makeDrainSupabase(riga({ bot_outcome: 'APPUNTAMENTO' }), [APERTURA, RISPOSTA]);
    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);
    expect(notaDelTurno()).not.toContain('BLACK FRIDAY');
  }, 20_000);

  it('funnel Black Friday: vince la sua nota, non questa', async () => {
    accendi();
    vi.stubEnv('BLACK_FRIDAY_FUNNEL', '1');
    risposta();
    const { supabase } = makeDrainSupabase(riga({ crm_funnel: 'BLACK FRIDAY' }), [APERTURA, RISPOSTA]);
    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);
    expect(notaDelTurno()).toContain('CONTESTO FUNNEL BLACK FRIDAY');
    expect(notaDelTurno()).not.toContain('OFFERTA BLACK FRIDAY ATTIVA');
  }, 20_000);

  it('il modello scrive un conferenza-* per abitudine: al lead parte la VSL', async () => {
    accendi();
    vi.mocked(sendFreeText).mockClear();
    risposta({ visibleReply: '*Prima della videochiamata guarda questo video*, dura 20 minuti 👉 https://corso.feniceacademy.it/conferenza-bx' });
    const { supabase, calls } = makeDrainSupabase(riga(), [APERTURA, RISPOSTA]);
    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);
    const corpi = vi.mocked(sendFreeText).mock.calls.map((c) => (c[0] as { body: string }).body).join(' | ');
    expect(corpi).toContain(VSL);
    expect(corpi).not.toContain('conferenza-');
    expect(corpi).not.toContain('20 minuti');
    expect(calls.events.some((e: { type: string }) => e.type === 'video_conferenza_sostituito_vsl')).toBe(true);
  }, 20_000);

  it('APPUNTAMENTO: la nota al CRM dice a Conferme e venditore che l\'offerta e\' stata presentata', async () => {
    accendi();
    risposta({ appointmentFixed: true, outcome: 'APPUNTAMENTO', scheduledAt: '2026-11-11T18:00:00+01:00', note: 'Magazziniere, vuole cambiare' });
    const { supabase } = makeDrainSupabase(riga(), [APERTURA, RISPOSTA]);
    await drainMarioReplies(supabase, 91, '+391234567890', () => 0, 0);
    const nota = (vi.mocked(sendOutcome).mock.calls[0][2] as { note?: string }).note ?? '';
    expect(nota.startsWith('OFFERTA BLACK FRIDAY presentata in chat dal bot')).toBe(true);
    expect(nota).toContain('Magazziniere, vuole cambiare');
  }, 20_000);
});

describe('drainMarioReplies — lead di database ricontattato (PO 10/11/2026)', () => {
  const VSL = 'https://lp.feniceacademy.it/vsl-offerta';
  const apertura = (sid: string): FakeMsgRow => ({
    direction: 'out', body: 'Ciao Giulia, sono Marta di Fenice Academy. Tempo fa ci avevi chiesto informazioni sulle professioni digitali.',
    template_sid: sid, created_at: '2026-11-12T09:00:00Z',
  });
  const inbound = (body: string): FakeMsgRow => ({ direction: 'in', body, template_sid: null, created_at: '2026-11-12T10:00:00Z' });
  const riga = (extra: Partial<ClaimedRow> = {}): ClaimedRow => ({
    id: 95, ai_started_at: null, crm_lead_id: 'crm95', bot_outcome: null, professione: null, scheda_inviata_at: null,
    crm_funnel: 'DATABASE BOT', ...extra,
  });
  const settingsConVsl = {
    attivo: true, pulsanteAttivo: false, zoomLink: null, videoLiveLink: null,
    offertaDelMeseLink: VSL, eventoAt: '2026-10-05T21:00:00+02:00', blastPerimetro: 'tutti', sender: 'principale', quotaSecondario: 0,
  } as never;
  const opzioniDelTurno = () => vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string; personaName?: string };
  const risposta = () => vi.mocked(generateMarioReply).mockResolvedValueOnce({
    visibleReply: 'Perfetto', appointmentFixed: false, passToHuman: false, videoWatched: false,
  } as never);
  const scadenzaBf = { atMs: Date.parse('2026-11-30T23:59:59+01:00'), etichetta: 'lunedì 30 novembre' };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-12T11:00:00+01:00'));
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    vi.stubEnv('DATABASE_OPENING_SID_BF', 'HXdbbf');
    vi.stubEnv('DATABASE_OPENING_SID_A', 'HXdba');
    vi.mocked(generateMarioReply).mockReset();
    vi.mocked(sendOutcome).mockClear();
    vi.mocked(sendFreeText).mockClear();
    vi.mocked(getLancioSettings).mockResolvedValue(settingsConVsl);
    // L'interruttore dell'evergreen e' SPENTO: la variante bf lo accende da sola per la sua chat.
    vi.mocked(leggiSettingsOffertaBfEvergreen).mockResolvedValue({ interruttore: 'off', scadenza: scadenzaBf, posti: 30 });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.mocked(getLancioSettings).mockReset();
    vi.mocked(leggiSettingsOffertaBfEvergreen).mockReset();
    vi.mocked(leggiSettingsOffertaBfEvergreen).mockResolvedValue({ interruttore: null, scadenza: null, posti: null });
  });

  it('"Non mi interessa": congedo, DA_SCARTARE non interessato, chat chiusa, il modello non parte', async () => {
    const { supabase, calls } = makeDrainSupabase(riga(), [apertura('HXdba'), inbound('Non mi interessa')]);

    await drainMarioReplies(supabase, 95, '+391234567890', () => 0, 0);

    expect(generateMarioReply).not.toHaveBeenCalled();
    expect(sendFreeText).toHaveBeenCalledTimes(1);
    expect((vi.mocked(sendFreeText).mock.calls[0][0] as { body: string }).body).toBe('Va bene, grazie per la risposta: non ti scrivo più. Buona giornata!');
    expect(sendOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendOutcome).mock.calls[0][2]).toMatchObject({ outcome: 'DA_SCARTARE', discardReason: 'non interessato' });
    expect((vi.mocked(sendOutcome).mock.calls[0][2] as { note: string }).note).toContain('variante a');
    expect(calls.finalStatusWrites.at(-1)).toBe('closed');
    expect(calls.events.filter((e: { type: string }) => e.type === 'database_non_interessa')).toHaveLength(1);
  }, 20_000);

  it('una risposta vera passa a Marta, che sa che e\' un lead vecchio ricontattato', async () => {
    risposta();
    const { supabase } = makeDrainSupabase(riga(), [apertura('HXdba'), inbound('Entrata extra')]);

    await drainMarioReplies(supabase, 95, '+391234567890', () => 0, 0);

    const o = opzioniDelTurno();
    expect(o.personaName).toBe('Marta');
    expect(o.contextNote).toContain('LEAD DI DATABASE RICONTATTATO');
    // Variante a, evergreen spento: nessun Black Friday nel prompt.
    expect(o.contextNote).not.toContain('BLACK FRIDAY');
    expect(o.contextNote).not.toContain('Black Friday');
    expect(sendOutcome).not.toHaveBeenCalled();
  }, 20_000);

  it('variante bf: i fatti del Black Friday e la VSL anche con l\'evergreen spento', async () => {
    risposta();
    const { supabase } = makeDrainSupabase(riga(), [apertura('HXdbbf'), inbound('Cerco lavoro')]);

    await drainMarioReplies(supabase, 95, '+391234567890', () => 0, 0);

    const nota = opzioniDelTurno().contextNote ?? '';
    expect(nota).toContain('LEAD DI DATABASE RICONTATTATO');
    expect(nota).toContain("OFFERTA GIA' NOMINATA");
    expect(nota).toContain('OFFERTA BLACK FRIDAY ATTIVA');
    expect(nota).toContain(VSL);
  }, 20_000);

  it('variante bf dopo il 30/11: niente fatti dell\'offerta, e Marta non li inventa', async () => {
    vi.setSystemTime(new Date('2026-12-02T11:00:00+01:00'));
    risposta();
    const { supabase } = makeDrainSupabase(riga(), [apertura('HXdbbf'), inbound('Lavoro')]);

    await drainMarioReplies(supabase, 95, '+391234567890', () => 0, 0);

    const nota = opzioniDelTurno().contextNote ?? '';
    expect(nota).not.toContain('OFFERTA BLACK FRIDAY ATTIVA');
    // Titolare 30/11/2026: dopo il 30/11 l'offerta nominata e' scaduta e Marta lo dice.
    expect(nota).toContain('ORA SCADUTA');
    expect(nota).not.toContain('glieli spiega il consulente');
    expect(nota).not.toContain('vsl-offerta');
  }, 20_000);

  it('una chat NON database non cambia: "Non mi interessa" lo legge il modello, nessuna nota database', async () => {
    risposta();
    const { supabase, calls } = makeDrainSupabase(riga({ crm_funnel: 'Database' }), [apertura('HXapertura'), inbound('Non mi interessa')]);

    await drainMarioReplies(supabase, 95, '+391234567890', () => 0, 0);

    expect(generateMarioReply).toHaveBeenCalledTimes(1);
    expect(opzioniDelTurno().contextNote ?? '').not.toContain('LEAD DI DATABASE');
    expect(calls.events.some((e: { type: string }) => e.type === 'database_non_interessa')).toBe(false);
  }, 20_000);
});

// Decisione del titolare 14/11/2026: «si deve dire sempre che è Marta, se no si creano
// casini». Caso vero: chat 1737 (13/11), nata con l'apertura legacy firmata Mario.
describe('drainMarioReplies — il bot si presenta sempre come Marta (titolare 14/11/2026)', () => {
  const legacy: FakeMsgRow = {
    direction: 'out', body: 'Ciao Luca, sono Mario tutor di Fenice Academy.\n\nTi scrivo perché ho visto che ci hai lasciato ora i tuoi contatti in una nostra pubblicità. Cosa ti ha incuriosito?',
    template_sid: 'HXlegacy', created_at: '2026-11-13T09:00:00Z',
  };
  const aperturaMarta: FakeMsgRow = {
    direction: 'out', body: 'Ciao Luca, sono Marta di Fenice Academy. Le tue 10 ore gratuite arrivano via email a minuti.',
    template_sid: 'HXc1', created_at: '2026-11-13T09:00:00Z',
  };
  const inbound = (body: string): FakeMsgRow => ({ direction: 'in', body, template_sid: null, created_at: '2026-11-13T10:00:00Z' });
  const riga = (): ClaimedRow => ({
    id: 1737, ai_started_at: null, crm_lead_id: 'crm1737', bot_outcome: null, professione: null, scheda_inviata_at: null,
    crm_funnel: 'CORSO 10 ORE',
  });
  const opzioniDelTurno = () => vi.mocked(generateMarioReply).mock.calls[0][1] as { contextNote?: string; personaName?: string };

  beforeEach(() => {
    vi.stubEnv('TWILIO_WHATSAPP_NUMBER_FENICE', 'whatsapp:+390000000000');
    // Con un SID Marta configurato la vecchia regola dava Mario alle chat legacy.
    vi.stubEnv('OPENING_SID_C1', 'HXc1');
    vi.mocked(generateMarioReply).mockReset().mockResolvedValueOnce({
      visibleReply: 'Ciao Luca!', appointmentFixed: false, passToHuman: false, videoWatched: false,
    } as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('chat nata con l\'apertura firmata Mario: risponde Marta, con la nota sul cambio di nome', async () => {
    const { supabase } = makeDrainSupabase(riga(), [legacy, inbound('Sei Francesco giusto?')]);

    await drainMarioReplies(supabase, 1737, '+391234567890', () => 0, 0);

    const o = opzioniDelTurno();
    expect(o.personaName).toBe('Marta');
    expect(o.contextNote ?? '').toContain(notaNomeMarta([legacy]) as string);
  }, 20_000);

  it('chat nata con l\'apertura Marta: Marta come sempre, nessuna nota sul nome', async () => {
    const { supabase } = makeDrainSupabase(riga(), [aperturaMarta, inbound('Entrata extra')]);

    await drainMarioReplies(supabase, 1737, '+391234567890', () => 0, 0);

    const o = opzioniDelTurno();
    expect(o.personaName).toBe('Marta');
    expect(o.contextNote ?? '').not.toContain('Mario');
  }, 20_000);
});
