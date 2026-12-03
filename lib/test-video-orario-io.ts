/**
 * I/O del test «video all'orario scelto» (vedi `lib/test-video-orario.ts` per le regole).
 *
 * Ogni funzione e' a prova di errore: se le colonne/tabella della migration
 * `20261203000001_test_video_orario.sql` non ci sono ancora, o il DB risponde male, la
 * chat resta come oggi (braccio non assegnato = nessuna differenza per il lead).
 */
import { randomBytes } from 'node:crypto';
import { alertUnaVolta } from './alert-una-volta';
import {
  KEY_TEST_VIDEO_ORARIO,
  braccioValido,
  braccioVideo,
  nuovoToken,
  parseTestVideo,
  secchielloVideo,
  urlLinkVideo,
  type BraccioVideo,
  type ConfigTestVideo,
} from './test-video-orario';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Supa = { from: (t: string) => any };

const CACHE_MS = 60_000;
let _cache: { valore: ConfigTestVideo; letto: number } | null = null;

/** Solo per i test. */
export function _azzeraCacheTestVideo(): void {
  _cache = null;
}

/** La configurazione (spenta su ogni errore). Cache 60 secondi. */
export async function leggiConfigTestVideo(supabase: Supa, nowMs: number = Date.now()): Promise<ConfigTestVideo> {
  if (_cache && nowMs - _cache.letto < CACHE_MS) return _cache.valore;
  let raw: unknown = null;
  try {
    const { data } = await supabase.from('app_settings').select('value').eq('key', KEY_TEST_VIDEO_ORARIO).maybeSingle();
    raw = (data as { value?: unknown } | null)?.value ?? null;
  } catch {
    raw = null;
  }
  const valore = parseTestVideo(raw);
  _cache = { valore, letto: nowMs };
  return valore;
}

export type StatoVideoTest = {
  braccio: BraccioVideo | null;
  link: string | null;
  domandaAt: string | null;
  invioAt: string | null;
  inviatoAt: string | null;
};

export const COLONNE_STATO = 'video_test_braccio, video_test_link, video_test_domanda_at, video_test_invio_at, video_test_inviato_at';

export function statoDaRiga(r: Record<string, unknown> | null | undefined): StatoVideoTest | null {
  if (!r) return null;
  return {
    braccio: braccioValido(r.video_test_braccio),
    link: (r.video_test_link as string | null) ?? null,
    domandaAt: (r.video_test_domanda_at as string | null) ?? null,
    invioAt: (r.video_test_invio_at as string | null) ?? null,
    inviatoAt: (r.video_test_inviato_at as string | null) ?? null,
  };
}

/** Lo stato del test sulla chat; null se la migration manca o la lettura fallisce. */
export async function leggiStatoVideoTest(supabase: Supa, conversationId: number): Promise<StatoVideoTest | null> {
  try {
    const { data, error } = await supabase.from('conversations').select(COLONNE_STATO).eq('id', conversationId).maybeSingle();
    if (error) return null;
    return statoDaRiga(data as Record<string, unknown> | null);
  } catch {
    return null;
  }
}

/**
 * Assegna e registra il braccio (campo + evento) PRIMA di ogni differenza. Scrittura
 * condizionata a `video_test_braccio is null`: due drain concorrenti non assegnano due
 * bracci. Torna il braccio scritto, o null se non si e' potuto scrivere (la chat resta
 * come oggi).
 */
export async function assegnaBraccioVideo(
  supabase: Supa,
  args: { conversationId: number; crmLeadId: string | null; percentuale: number; callAt: string | null; link: string },
): Promise<BraccioVideo | null> {
  const braccio = braccioVideo(args.conversationId, args.percentuale);
  try {
    const { data, error } = await supabase.from('conversations')
      .update({ video_test_braccio: braccio, video_test_link: args.link } as never)
      .eq('id', args.conversationId)
      .is('video_test_braccio', null)
      .select('video_test_braccio');
    if (error) {
      await alertUnaVolta(supabase, {
        type: 'video_test_braccio_non_scritto',
        conversationId: args.conversationId,
        level: 'error',
        payload: { errore: error.message },
        message: `[test-video] conv ${args.conversationId}: braccio non scritto (${error.message}), la chat resta come oggi`,
      });
      return null;
    }
    const rows = (data ?? []) as { video_test_braccio?: unknown }[];
    if (rows.length === 0) {
      // Gia' assegnato da un altro giro: vale quello.
      const { data: r } = await supabase.from('conversations').select('video_test_braccio').eq('id', args.conversationId).maybeSingle();
      return braccioValido((r as { video_test_braccio?: unknown } | null)?.video_test_braccio);
    }
    await alertUnaVolta(supabase, {
      type: 'video_test_braccio',
      conversationId: args.conversationId,
      level: 'info',
      payload: {
        braccio, crmLeadId: args.crmLeadId, callAt: args.callAt, link: args.link,
        secchiello: secchielloVideo(args.conversationId), percentuale: args.percentuale,
      },
      message: `[test-video] conv ${args.conversationId}: braccio ${braccio}`,
    });
    return braccio;
  } catch {
    return null;
  }
}

/** Crea un link a scadenza. Null se la tabella manca o l'insert fallisce. */
export async function creaLinkVideo(
  supabase: Supa,
  args: { conversationId: number; destinazione: string; scadenzaOre: number; nowMs: number; origine: string },
): Promise<{ url: string; token: string; scadeMs: number } | null> {
  const token = nuovoToken((n) => randomBytes(n));
  const scadeMs = args.nowMs + Math.round(args.scadenzaOre * 3600_000);
  try {
    const { error } = await supabase.from('video_link').insert({
      token,
      conversation_id: args.conversationId,
      destinazione: args.destinazione,
      creato_at: new Date(args.nowMs).toISOString(),
      scade_at: new Date(scadeMs).toISOString(),
      origine: args.origine,
    } as never);
    if (error) {
      await alertUnaVolta(supabase, {
        type: 'video_link_non_creato',
        conversationId: args.conversationId,
        level: 'error',
        payload: { errore: error.message },
        message: `[test-video] conv ${args.conversationId}: link a scadenza non creato (${error.message})`,
      });
      return null;
    }
    return { url: urlLinkVideo(token), token, scadeMs };
  } catch {
    return null;
  }
}

/** Quanti link sono gia' usciti su questa chat (tetto ai rinvii). */
export async function contaLinkVideo(supabase: Supa, conversationId: number): Promise<number> {
  try {
    const { data } = await supabase.from('video_link').select('token').eq('conversation_id', conversationId);
    return ((data ?? []) as unknown[]).length;
  } catch {
    return 0;
  }
}

/** Tetto ai link per chat: il primo + due rinvii. */
export const MAX_LINK_PER_CHAT = 3;

export async function aggiornaStatoVideo(supabase: Supa, conversationId: number, campi: Record<string, unknown>): Promise<boolean> {
  try {
    const { error } = await supabase.from('conversations').update(campi as never).eq('id', conversationId);
    return !error;
  } catch {
    return false;
  }
}

/**
 * Prenota il primo invio (`video_test_inviato_at` da null ad adesso). Solo chi la prende
 * manda: drain e cron non possono mandare il link due volte nello stesso minuto.
 */
export async function prenotaPrimoInvio(supabase: Supa, conversationId: number, nowIso: string): Promise<boolean> {
  try {
    const { data, error } = await supabase.from('conversations')
      .update({ video_test_inviato_at: nowIso } as never)
      .eq('id', conversationId)
      .is('video_test_inviato_at', null)
      .select('id');
    if (error) return false;
    return ((data ?? []) as unknown[]).length > 0;
  } catch {
    return false;
  }
}

export async function logVideoTest(
  supabase: Supa,
  type: string,
  conversationId: number,
  payload: Record<string, unknown>,
  message: string,
  level: 'info' | 'warn' | 'error' = 'info',
): Promise<void> {
  try {
    await supabase.from('event_log').insert({
      type,
      payload: { conversationId, ...payload } as never,
      message: `[test-video] conv ${conversationId}: ${message}`,
      level,
    });
  } catch {
    // diagnostica, mai bloccante
  }
}
