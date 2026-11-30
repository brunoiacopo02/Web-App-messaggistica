import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { aggiornaGiorniChiusi } from '@/lib/giorni-chiusi';
import { eseguiAgendaJotform, leggiInterruttore, registraEsito } from '@/lib/agenda-jotform-sync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Agenda JotForm in automatico (titolare 30/11/2026): porta il campo appuntamento del form
 * ai due giorni del bot (`computeBookingDays`, festivi e mezze giornate compresi).
 *
 * Gira alle 18:01 e alle 19:01 UTC, cioè alle 20:01 di Roma in entrambe le stagioni
 * (19:01 UTC d'inverno, 18:01 UTC d'estate). L'altro giro cade alle 19:01 o alle 21:01 di
 * Roma: il calcolo è sempre quello del bot in quell'istante, quindi lì trova il form già
 * giusto e non scrive niente. Nessun controllo d'orario serve.
 *
 * Interruttore `app_settings.agenda_jotform` = `{ "attivo": true }`: senza, calcola e
 * registra «farei» in `event_log` senza scrivere sul form.
 */
function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return req.headers.get('authorization') === `Bearer ${secret}`;
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return new NextResponse('unauthorized', { status: 401 });
  const supabase = getSupabaseAdmin();
  const apiKey = process.env.JOTFORM_API_KEY?.trim();
  if (!apiKey) {
    await supabase.from('event_log').insert({
      type: 'agenda_jotform_errore',
      payload: { origine: 'cron', errore: 'JOTFORM_API_KEY mancante' } as never,
      message: '[agenda-jotform] errore: JOTFORM_API_KEY mancante',
      level: 'error',
    });
    return NextResponse.json({ ok: false, errore: 'JOTFORM_API_KEY mancante' }, { status: 500 });
  }
  const gc = await aggiornaGiorniChiusi(supabase);
  const { attivo } = await leggiInterruttore(supabase);
  const esito = await eseguiAgendaJotform({ apiKey, now: new Date(), gc, scrivi: attivo });
  await registraEsito(supabase, esito, 'cron');
  return NextResponse.json(
    { ok: esito.stato !== 'errore', attivo, stato: esito.stato, giorni: esito.giorni, cambiati: esito.cambiati, slotDiff: esito.slotDiff ?? [], errore: esito.errore },
    { status: esito.stato === 'errore' ? 500 : 200 },
  );
}
