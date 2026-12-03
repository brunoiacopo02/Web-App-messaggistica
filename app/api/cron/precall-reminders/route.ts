import { NextRequest, NextResponse } from 'next/server';
import { VSL_OFFERTA_PATH } from '@/lib/black-friday';
import { VIDEO_CONFERENZA_ILIKE } from '@/lib/outbound-sanitize';
import { VIDEO_TOKEN_ILIKE } from '@/lib/test-video-orario';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { sendTemplateAndLog } from '@/lib/messaging';
import {
  dueReminder, slotLabel, pickReminder24Template, promemoriaGiaInviati,
  decideGdoReminder24, gdoReminderVars, gdoReminderText,
} from '@/lib/precall-reminders';
import { claimPromemoriaGdo, rilasciaPromemoriaGdo } from '@/lib/gdo-reminder24-claim';
import { sendFreeText } from '@/lib/twilio';
import { templateName } from '@/lib/name';
import { FILTRO_FUORI_LANCIO } from '@/lib/lancio-fase';
import { logCronQueryError } from '@/lib/cron-query-error';
import { mittenteDiConversazione } from '@/lib/mittente';
import { inboundSulNumero } from '@/lib/finestra-numero';
import { fissatoIlDi } from '@/lib/noemi-quando';
import { EVENTO_SPOSTAMENTO } from '@/lib/gdo-spostamento-send';
import {
  decideSollecitoRichiamo, sollecitoRichiamoText, conversazioniParcheggiate,
  claimSollecitoRichiamo, rilasciaSollecitoRichiamo, ESITO_PARCHEGGIATO,
} from '@/lib/conf-richiamo';
import { verificaAccesa, inCoorteVerifica, verificaRaggiungibile } from '@/lib/verifica-presenza';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

// Promemoria pre-call: T-24h e T-3h prima di una videocall già fissata dal bot
// (bot_outcome = 'APPUNTAMENTO'). L'appuntamento è terminale: questa route fa
// SOLO invii + event_log, non scrive mai su conversations (né bot_outcome, né
// bot_scheduled_at, né ai_status). "Già inviato" si deriva dalla presenza di
// messages.template_sid = sid promemoria sulla stessa conversazione — nessuna
// colonna nuova, stesso pattern di send-video/sequence-touches.
//
// Secondo ramo, con interruttore suo (GDO_PRECALL_24H_ENABLED): il solo T-24h per i
// lead fissati da un GDO, vedi `promemoriaGdo` in fondo.
//
// Terzo ramo (CONF_RICHIAMO_SOLLECITO_ENABLED): il sollecito prima del richiamo blu
// delle Conferme, vedi `promemoriaRichiamo`. Sui lead parcheggiati dalle Conferme
// (esito da_rifissare) i promemoria dei primi due rami non partono: la call non c'è più.

const H = 3600_000;

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  if (req.headers.get('authorization') === `Bearer ${secret}`) return true;
  if (req.nextUrl.searchParams.get('secret') === secret) return true;
  return false;
}

type Supa = ReturnType<typeof getSupabaseAdmin>;
type EsitoRamo = { sent: number; skipped: number; config?: true };

export async function GET(req: NextRequest) {
  if (!authorized(req)) return new NextResponse('unauthorized', { status: 401 });

  // Tre rami, ognuno col suo interruttore: i promemoria degli appuntamenti fissati dal
  // bot (T-24h e T-3h), il T-24h dei lead fissati da un GDO, con dentro Noemi, e il
  // sollecito prima del richiamo delle Conferme.
  const botAcceso = process.env.PRECALL_REMINDERS_ENABLED === '1';
  const gdoAcceso = process.env.GDO_PRECALL_24H_ENABLED === '1';
  const richiamoAcceso = process.env.CONF_RICHIAMO_SOLLECITO_ENABLED === '1';

  // Kill-switch: uscita immediata, prima di toccare Supabase o Twilio.
  if (!botAcceso && !gdoAcceso && !richiamoAcceso) {
    return NextResponse.json({ ok: true, skipped: 'disabled' });
  }

  const supabase = getSupabaseAdmin();
  const now = Date.now();
  const bot = botAcceso ? await promemoriaBot(supabase, now) : null;
  const gdo = gdoAcceso ? await promemoriaGdo(supabase, now) : null;
  const richiamo = richiamoAcceso ? await promemoriaRichiamo(supabase, now) : null;

  // Col solo ramo del bot acceso la risposta resta quella di sempre.
  const base = bot
    ? bot.config
      ? { ok: true, sent: 0, skipped: 'config' }
      : { ok: true, sent: bot.sent, skipped: bot.skipped }
    : { ok: true, sent: 0, skipped: 0 };
  return NextResponse.json({ ...base, ...(gdo ? { gdo } : {}), ...(richiamo ? { richiamo } : {}) });
}

/** Promemoria T-24h e T-3h degli appuntamenti fissati dal bot (bot_outcome = 'APPUNTAMENTO'). */
async function promemoriaBot(supabase: Supa, now: number): Promise<EsitoRamo> {
  const sid24 = process.env.REMINDER_24H_TEMPLATE_SID;
  const sid3 = process.env.REMINDER_3H_TEMPLATE_SID;
  // Variante "senza domanda sul video" del promemoria T-24h (Task 6): opzionale,
  // la sua assenza non blocca il cron. Finché non è configurata si comporta
  // esattamente come oggi (pickReminder24Template ricade sempre su sid24).
  const novideoSid = process.env.REMINDER_24H_NOVIDEO_TEMPLATE_SID ?? null;

  if (!sid24 || !sid3) {
    await supabase.from('event_log').insert({
      type: 'precall_reminders_config_error',
      payload: {
        missing: [
          !sid24 ? 'REMINDER_24H_TEMPLATE_SID' : null,
          !sid3 ? 'REMINDER_3H_TEMPLATE_SID' : null,
        ].filter(Boolean),
      } as never,
      message: '[precall] SID template promemoria mancanti (Task 2 non ancora eseguito su Meta): run saltato',
      level: 'error',
    });
    return { sent: 0, skipped: 0, config: true };
  }

  // Il mittente e' quello della singola chat (`wa_number`, letto sotto, vedi
  // lib/mittente.ts): un promemoria da un altro numero arriverebbe al lead come un
  // thread nuovo. `TWILIO_WHATSAPP_NUMBER_FOLLOWUP` non si legge piu' per lo stesso
  // motivo: un numero "dei follow-up" diverso da quello della chat e' proprio il
  // thread spezzato che questa regola chiude.

  const windowStart = new Date(now - 1 * H).toISOString();
  const windowEnd = new Date(now + 30 * H).toISOString();

  // Appuntamenti fissati (terminali) la cui data cade nella finestra utile ai promemoria.
  const { data: convData, error: convErr } = await supabase
    .from('conversations')
    .select('id, bot_scheduled_at, wa_number, crm_lead_id, leads(phone_e164, first_name)')
    .eq('bot_outcome', 'APPUNTAMENTO')
    // Fermo manuale dal pannello: nessun invio automatico su una chat presa in
    // carico da una persona, promemoria pre-call compresi.
    .is('ai_paused_at', null)
    // Il lead ha chiesto di annullare o spostare: un "ti ricordo la call di domani"
    // dopo che gli abbiamo detto "me lo segno" è la cosa che ha prodotto le risposte
    // peggiori ("avevo chiesto di rimandare"). 10 casi su 23 misurati il 04/08/2026.
    .is('cancel_requested_at', null)
    // Lancio: gli appuntamenti del lancio li fissa il CRM (B3/B4), i promemoria non
    // partono da qui.
    .or(FILTRO_FUORI_LANCIO)
    .gte('bot_scheduled_at', windowStart)
    .lte('bot_scheduled_at', windowEnd);
  if (convErr) await logCronQueryError(supabase, 'precall_reminders_query_error', convErr);

  const convs = (convData ?? []) as any[];

  let sent = 0;
  let skipped = 0;
  let failed = 0; // solo per decidere se loggare il summary (come send-video), non esposto in risposta

  if (convs.length > 0) {
    const convIds = convs.map((c) => c.id as number);
    // Lead parcheggiati dalle Conferme: la call che il promemoria ricorda non c'è più.
    const parcheggiate = await conversazioniParcheggiate(supabase, convIds);
    // Lead confermati dalle Conferme il giorno prima: un'ora prima della call ricevono la
    // verifica presenza (lib/verifica-presenza.ts), che ricorda la call e chiede di
    // confermare. Il T-3h, stesso contenuto due ore prima, su di loro tace.
    const verificaDopo = await convConVerificaInArrivo(supabase, convIds, now);

    // Un'unica query per sapere quali promemoria sono già stati inviati su queste
    // conversazioni: idempotenza derivata da messages.template_sid. Le righe
    // 'failed'/'undelivered' NON contano come "già inviato" (stesso filtro di
    // send-video, stesso raggruppamento di allOutboundDeadNoDelivery in
    // lib/sequence.ts): un fallimento transitorio va ritentato al run successivo,
    // non perso per sempre — qui non c'è un domani dopo la finestra dei 15'.
    // L'R24 ha due possibili SID (standard e "senza domanda sul video", Task 6):
    // entrambi contano come "R24 già inviato", altrimenti un lead a cui è già
    // partita la variante novideo si ritroverebbe anche lo standard.
    const r24Sids = [sid24, ...(novideoSid ? [novideoSid] : [])];
    const { data: sentMsgs } = await supabase
      .from('messages')
      .select('conversation_id, template_sid, created_at')
      .in('conversation_id', convIds)
      .in('template_sid', [...r24Sids, sid3])
      .not('twilio_status', 'in', '(failed,undelivered)');

    // Call spostate dal bot: i promemoria partiti prima dello spostamento erano per la
    // data vecchia e non contano (vedi `promemoriaGiaInviati`). Una lettura fallita lascia
    // tutto come prima: meglio un promemoria in meno che due per la stessa data.
    const spostataAlMs = new Map<number, number>();
    try {
      const { data: spostamenti, error: errSpost } = await supabase
        .from('event_log')
        .select('created_at, payload')
        .eq('type', EVENTO_SPOSTAMENTO)
        .in('payload->>conversationId', convIds.map(String));
      if (!errSpost) {
        for (const e of (spostamenti ?? []) as { created_at: string; payload: { conversationId?: number | string } | null }[]) {
          const id = Number(e.payload?.conversationId);
          const ms = Date.parse(e.created_at);
          if (!Number.isFinite(id) || !Number.isFinite(ms)) continue;
          spostataAlMs.set(id, Math.max(spostataAlMs.get(id) ?? 0, ms));
        }
      }
    } catch {
      // vedi sopra
    }
    // Test «video all'orario scelto» (lib/test-video-orario.ts): le chat del braccio test
    // a cui il video non e' ancora partito non devono leggere «hai gia' visto il video che
    // ti ho mandato?». Lettura a parte e tollerante: senza la migration il set e' vuoto e
    // il promemoria resta quello di sempre.
    const videoTestNonInviato = new Set<number>();
    try {
      const { data: vt, error: errVt } = await supabase
        .from('conversations')
        .select('id')
        .in('id', convIds)
        .eq('video_test_braccio' as never, 'test')
        .is('video_test_inviato_at' as never, null);
      if (!errVt) for (const r of (vt ?? []) as { id: number }[]) videoTestNonInviato.add(r.id);
    } catch {
      // come prima
    }
    const sentByConv = promemoriaGiaInviati(
      (sentMsgs ?? []) as { conversation_id: number; template_sid: string | null; created_at?: string | null }[],
      { r24: r24Sids, r3: sid3 },
      spostataAlMs,
    );

    for (const c of convs) {
      const phone = c.leads?.phone_e164 as string | undefined;
      const scheduledAtRaw = c.bot_scheduled_at as string | null;
      const scheduledAt = scheduledAtRaw ? Date.parse(scheduledAtRaw) : NaN;
      if (!phone || Number.isNaN(scheduledAt) || parcheggiate.has(c.id as number)) {
        skipped++;
        continue;
      }

      const already = sentByConv.get(c.id as number) ?? [];
      const kind = dueReminder(scheduledAt, now, already);
      if (!kind) {
        skipped++;
        continue;
      }
      const verifica = verificaDopo.get(c.id as number);
      if (kind === 'r3' && verifica && verifica.leadId === c.crm_lead_id && verifica.callMs === scheduledAt) {
        skipped++;
        continue;
      }

      // Test video all'orario scelto: video non ancora partito e nessuna variante «senza
      // video» configurata (REMINDER_24H_NOVIDEO_TEMPLATE_SID assente in Production al
      // 03/12/2026): il T-24h standard chiederebbe «hai già visto il video che ti ho
      // mandato?» di un video che non ha. Si salta il T-24h (resta il T-3h): il lead
      // riceve comunque il video all'orario che ha scelto.
      if (kind === 'r24' && !novideoSid && videoTestNonInviato.has(c.id as number)) {
        skipped++;
        continue;
      }
      let sid = sid3;
      if (kind === 'r24') {
        // Due segnali che il lead ha già visto il video (Task 6): il tag
        // [VIDEO_VISTO] persistito in event_log, oppure — più grossolano ma
        // affidabile quando il tag non è stato emesso — un inbound arrivato
        // dopo l'ultimo link del video mandato in conversazione.
        const { data: vw } = await supabase
          .from('event_log')
          .select('id')
          .eq('type', 'video_watched')
          .eq('payload->>conversationId', String(c.id))
          .limit(1);

        // Il video e' un conferenza-* (vecchio corso.feniceacademy.it/conferenza-* o, dal
        // 28/11/2026, lp.feniceacademy.it/vsl-conferenza-*) oppure la VSL dell'offerta
        // (funnel Black Friday e, dal 10/11/2026, lead evergreen): vale l'ultimo.
        const ultimoVideo = async (pattern: string) => (await supabase
          .from('messages')
          .select('created_at')
          .eq('conversation_id', c.id)
          .eq('direction', 'out')
          .ilike('body', pattern)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()).data as { created_at: string } | null;
        const videoTrovati = await Promise.all([
          ...VIDEO_CONFERENZA_ILIKE.map((p) => ultimoVideo(p)),
          ultimoVideo(`%${VSL_OFFERTA_PATH}%`),
          // Il link a scadenza del test «video all'orario scelto».
          ultimoVideo(VIDEO_TOKEN_ILIKE),
        ]);
        const videoMsg = videoTrovati
          .filter((v): v is { created_at: string } => !!v?.created_at)
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null;

        let inboundAfterVideoMs: number | null = null;
        if (videoMsg?.created_at) {
          const { data: dopo } = await supabase
            .from('messages')
            .select('created_at')
            .eq('conversation_id', c.id)
            .eq('direction', 'in')
            .gt('created_at', videoMsg.created_at)
            .limit(1)
            .maybeSingle();
          if (dopo?.created_at) inboundAfterVideoMs = Date.parse(dopo.created_at);
        }

        sid = pickReminder24Template({
          // Braccio test col video non ancora partito: niente domanda sul video (stessa
          // variante di chi l'ha gia' visto). Senza la variante configurata resta lo standard.
          hasVideoWatchedEvent: (vw ?? []).length > 0 || videoTestNonInviato.has(c.id as number),
          inboundAfterVideoMs,
          novideoSid,
          defaultSid: sid24,
        });
      }
      const label = kind === 'r24' ? 'Promemoria T-24h' : 'Promemoria T-3h';
      const firstName = (c.leads?.first_name as string | null | undefined) ?? null;

      const res = await sendTemplateAndLog(supabase, c.id as number, phone, sid, label, mittenteDiConversazione(c), {
        '1': templateName(firstName),
        '2': slotLabel(scheduledAt, now),
      });
      if (res.ok) sent++;
      else {
        skipped++;
        failed++;
      }
    }
  }

  // Come send-video: nessun event_log se il run non ha fatto nulla.
  if (sent > 0 || failed > 0) {
    await supabase.from('event_log').insert({
      type: 'precall_reminders',
      payload: { sent, skipped } as never,
      message: `[precall] run: ${sent} invii, ${skipped} skip`,
      level: 'info',
    });
  }

  return { sent, skipped };
}

/**
 * Promemoria del giorno prima per i lead fissati da un GDO: solo T-24h (il T-3h resta
 * del bot), con dentro la chiamata di Noemi. Mai sulle chat con bot_outcome =
 * 'APPUNTAMENTO', che hanno già i promemoria del ramo sopra. "Già inviato" è la colonna
 * `conversations.gdo_reminder24_for_at`, presa PRIMA dell'invio con la data della call:
 * uno spostamento della call riapre il promemoria. `gdo_reminder24_sent` in event_log
 * resta come diagnostica.
 */
async function promemoriaGdo(supabase: Supa, now: number): Promise<EsitoRamo> {
  const sidGdo = process.env.GDO_REMINDER_24H_TEMPLATE_SID;
  if (!sidGdo) {
    await supabase.from('event_log').insert({
      type: 'precall_reminders_config_error',
      payload: { missing: ['GDO_REMINDER_24H_TEMPLATE_SID'] } as never,
      message: '[precall] SID template promemoria GDO mancante: ramo GDO saltato',
      level: 'error',
    });
    return { sent: 0, skipped: 0, config: true };
  }

  const { data: convData, error: convErr } = await supabase
    .from('conversations')
    .select('id, gdo_agenda_at, gdo_appuntamento_set_at, gdo_appuntamento_at, gdo_video_sent_at, gdo_recap_sent_at, gdo_reminder24_for_at, bot_outcome, ai_paused_at, cancel_requested_at, wa_number, last_inbound_number, leads(phone_e164, first_name)')
    .not('gdo_agenda_at', 'is', null)
    // Gli appuntamenti del bot hanno già i loro promemoria (ramo sopra).
    .or('bot_outcome.is.null,bot_outcome.neq.APPUNTAMENTO')
    .is('ai_paused_at', null)
    .is('cancel_requested_at', null)
    .or(FILTRO_FUORI_LANCIO)
    .gte('gdo_appuntamento_at', new Date(now - 1 * H).toISOString())
    .lte('gdo_appuntamento_at', new Date(now + 30 * H).toISOString());
  if (convErr) await logCronQueryError(supabase, 'precall_reminders_gdo_query_error', convErr);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const candidati = (convData ?? []) as any[];
  // Lead parcheggiati dalle Conferme: niente "ti ricordo la call", la call non c'è più.
  const parcheggiate = await conversazioniParcheggiate(supabase, candidati.map((c) => c.id as number));

  let sent = 0;
  let skipped = 0;
  for (const c of candidati) {
    const phone = c.leads?.phone_e164 as string | undefined;
    const callMs = c.gdo_appuntamento_at ? Date.parse(c.gdo_appuntamento_at) : NaN;
    if (!phone || Number.isNaN(callMs) || parcheggiate.has(c.id as number)) {
      skipped++;
      continue;
    }
    // La chiave di "già inviato" si scrive e si cerca sempre nella stessa forma (ISO
    // UTC): due scritture dello stesso istante non sono uguali come testo.
    const appuntamentoAt = new Date(callMs).toISOString();

    // "Già inviato" è la colonna presa prima dell'invio (`claimPromemoriaGdo`): per questa
    // stessa data della call il promemoria non riparte, uno spostamento lo riapre.
    const presoPerAt: string | null = c.gdo_reminder24_for_at ?? null;
    const giaInviato = presoPerAt !== null && Date.parse(presoPerAt) === callMs;

    const { data: ultimoIn } = await supabase
      .from('messages')
      .select('created_at')
      .eq('conversation_id', c.id)
      .eq('direction', 'in')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const canale = decideGdoReminder24({
      enabled: true,
      gdoAgendaAt: c.gdo_agenda_at ?? null,
      fissatoIl: fissatoIlDi(c)?.toISOString() ?? null,
      botOutcome: c.bot_outcome ?? null,
      appuntamentoAt,
      videoSentAt: c.gdo_video_sent_at ?? null,
      recapSentAt: c.gdo_recap_sent_at ?? null,
      lastInboundAtMs: ultimoIn?.created_at ? Date.parse(ultimoIn.created_at) : null,
      inboundSulNumero: inboundSulNumero(c.last_inbound_number, mittenteDiConversazione(c)),
      aiPausedAt: c.ai_paused_at ?? null,
      cancelRequestedAt: c.cancel_requested_at ?? null,
      giaInviato,
      nowMs: now,
    });
    if (!canale) {
      skipped++;
      continue;
    }

    // La presa PRIMA dell'invio: due giri sovrapposti, o un giro che ha perso la riga di
    // event_log, non mandano lo stesso promemoria due volte.
    const presa = await claimPromemoriaGdo(supabase, c.id as number, appuntamentoAt, presoPerAt);
    if (!presa) {
      skipped++;
      continue;
    }

    const vars = gdoReminderVars({
      nome: c.leads?.first_name ?? null, call: new Date(callMs), nowMs: now,
      fissatoIl: fissatoIlDi(c),
    });
    const body = gdoReminderText(vars);
    const from = mittenteDiConversazione(c);
    let ok = false;

    try {
      if (canale === 'template') {
        // In messages va il testo vero, non quello del template coi segnaposto: il
        // modello rilegge la chat e deve vedere cosa ha ricevuto il lead.
        const res = await sendTemplateAndLog(supabase, c.id as number, phone, sidGdo, 'Promemoria T-24h GDO', from, vars, body);
        ok = res.ok;
      } else {
        const tw = await sendFreeText({ to: phone, body, from });
        ok = true;
        await supabase.from('messages').insert({
          conversation_id: c.id, direction: 'out', body,
          twilio_sid: tw.sid, twilio_status: tw.status,
          sender: 'bot',
        });
        await supabase.from('conversations')
          .update({ last_message_at: new Date().toISOString() })
          .eq('id', c.id);
      }
    } catch (err: unknown) {
      const e = err as { message?: string };
      await supabase.from('event_log').insert({
        type: 'gdo_reminder24_error',
        payload: { conversationId: c.id, appuntamentoAt, canale, partito: ok } as never,
        message: `[precall] conv ${c.id}: promemoria GDO (${canale}) — ${e?.message ?? 'errore ignoto'}`,
        level: 'error',
      });
    }

    if (!ok) {
      // Niente è partito: la presa torna com'era, il prossimo giro riprova.
      const erroreRilascio = await rilasciaPromemoriaGdo(supabase, c.id as number, presa);
      if (erroreRilascio) {
        await supabase.from('event_log').insert({
          type: 'gdo_reminder24_error',
          payload: { conversationId: c.id, appuntamentoAt, canale } as never,
          message: `[precall] conv ${c.id}: ${erroreRilascio}`,
          level: 'error',
        });
      }
    }

    if (!ok) {
      skipped++;
      continue;
    }
    sent++;
    await supabase.from('event_log').insert({
      type: 'gdo_reminder24_sent',
      payload: { conversationId: c.id, appuntamentoAt, canale } as never,
      message: `[precall] conv ${c.id}: promemoria GDO del giorno prima (${canale})`,
      level: 'info',
    });
  }
  return { sent, skipped };
}

/**
 * Il sollecito prima del richiamo blu delle Conferme: il lead è parcheggiato senza data
 * (da_rifissare) e Noemi lo richiama all'ora di `recall_at`. Circa due ore prima il bot
 * gli scrive che lo chiamerà e di guardare il video. Template opzionale
 * (`CONF_RICHIAMO_TEMPLATE_SID`): senza, si scrive solo a chi è dentro le 24 ore e gli
 * altri si saltano in silenzio. "Già inviato" è `conversations.conf_richiamo_sollecito_for_at`,
 * presa PRIMA dell'invio col richiamo: un richiamo spostato riapre il sollecito.
 */
async function promemoriaRichiamo(supabase: Supa, now: number): Promise<EsitoRamo> {
  const sid = process.env.CONF_RICHIAMO_TEMPLATE_SID || null;

  const { data: statusData, error: statusErr } = await supabase
    .from('crm_lead_status')
    .select('conversation_id, lead_id, recall_at')
    .eq('conferme_outcome', ESITO_PARCHEGGIATO)
    .not('conversation_id', 'is', null)
    .gte('recall_at', new Date(now - 1 * H).toISOString())
    .lte('recall_at', new Date(now + 3 * H).toISOString());
  if (statusErr) await logCronQueryError(supabase, 'conf_richiamo_query_error', statusErr);

  // Per ogni chat le righe per lead: sotto vale solo quella del lead a cui la chat punta
  // oggi (`crm_lead_id`). Una riga gemella rimasta agganciata da un lead precedente non
  // deve far partire il sollecito, né sceglierne l'orario.
  const perConv = new Map<number, Map<string, string>>();
  for (const r of (statusData ?? []) as Array<{ conversation_id: number; lead_id: string; recall_at: string }>) {
    const perLead = perConv.get(r.conversation_id) ?? new Map<string, string>();
    perLead.set(r.lead_id, r.recall_at);
    perConv.set(r.conversation_id, perLead);
  }
  if (perConv.size === 0) return { sent: 0, skipped: 0 };

  const { data: convData, error: convErr } = await supabase
    .from('conversations')
    .select('id, crm_lead_id, ai_paused_at, wa_number, last_inbound_number, conf_richiamo_sollecito_for_at, leads(phone_e164, first_name)')
    .in('id', [...perConv.keys()])
    // Fermo manuale dal pannello: nessun invio automatico. La disdetta chiesta invece
    // non ferma il sollecito: il parcheggio di solito segue proprio uno spostamento.
    .is('ai_paused_at', null)
    .or(FILTRO_FUORI_LANCIO);
  if (convErr) await logCronQueryError(supabase, 'conf_richiamo_query_error', convErr);

  let sent = 0;
  let skipped = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const c of (convData ?? []) as any[]) {
    const phone = c.leads?.phone_e164 as string | undefined;
    const recallAtRaw = c.crm_lead_id ? perConv.get(c.id as number)?.get(c.crm_lead_id) ?? null : null;
    const recallMs = recallAtRaw ? Date.parse(recallAtRaw) : NaN;
    if (!phone || Number.isNaN(recallMs)) {
      skipped++;
      continue;
    }
    // Stesso istante, non stessa stringa: il CRM manda +02:00, Postgres torna UTC.
    const recallAt = new Date(recallMs).toISOString();
    const presoPerAt: string | null = c.conf_richiamo_sollecito_for_at ?? null;
    const giaInviato = presoPerAt !== null && Date.parse(presoPerAt) === recallMs;

    const { data: ultimoIn } = await supabase
      .from('messages')
      .select('created_at')
      .eq('conversation_id', c.id)
      .eq('direction', 'in')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const canale = decideSollecitoRichiamo({
      enabled: true,
      confermeOutcome: ESITO_PARCHEGGIATO,
      recallAt,
      aiPausedAt: c.ai_paused_at ?? null,
      giaInviato,
      lastInboundAtMs: ultimoIn?.created_at ? Date.parse(ultimoIn.created_at) : null,
      inboundSulNumero: inboundSulNumero(c.last_inbound_number, mittenteDiConversazione(c)),
      haTemplate: !!sid,
      nowMs: now,
    });
    if (!canale) {
      skipped++;
      continue;
    }

    // La presa PRIMA dell'invio: due giri sovrapposti non mandano due solleciti.
    const presa = await claimSollecitoRichiamo(supabase, c.id as number, recallAt, presoPerAt);
    if (!presa) {
      skipped++;
      continue;
    }

    const vars = { '1': templateName(c.leads?.first_name ?? null), '2': slotLabel(recallMs, now) };
    const body = sollecitoRichiamoText(vars);
    const from = mittenteDiConversazione(c);
    let ok = false;
    let errore: string | null = null;

    try {
      if (canale === 'template' && sid) {
        // In messages va il testo vero, non quello coi segnaposto.
        const res = await sendTemplateAndLog(supabase, c.id as number, phone, sid, 'Sollecito richiamo Conferme', from, vars, body);
        ok = res.ok;
        if (!res.ok) errore = res.error ?? 'invio del template fallito';
      } else {
        const tw = await sendFreeText({ to: phone, body, from });
        ok = true;
        await supabase.from('messages').insert({
          conversation_id: c.id, direction: 'out', body,
          twilio_sid: tw.sid, twilio_status: tw.status,
          sender: 'bot',
        });
        await supabase.from('conversations')
          .update({ last_message_at: new Date().toISOString() })
          .eq('id', c.id);
      }
    } catch (err: unknown) {
      errore = (err as { message?: string })?.message ?? 'errore ignoto';
    }

    if (!ok) {
      // Niente è partito: la presa torna com'era, il prossimo giro riprova.
      const erroreRilascio = await rilasciaSollecitoRichiamo(supabase, c.id as number, presa);
      await supabase.from('event_log').insert({
        type: 'conf_richiamo_sollecito_error',
        payload: { conversationId: c.id, recallAt, canale } as never,
        message: `[precall] conv ${c.id}: sollecito richiamo Conferme (${canale}) non partito: ${errore ?? 'errore ignoto'}`
          + (erroreRilascio ? `; ${erroreRilascio}` : ''),
        level: 'error',
      });
      skipped++;
      continue;
    }

    if (errore) {
      // Il messaggio è partito ma qualcosa dopo (messages, last_message_at) no: la presa
      // resta, il lead non deve ricevere il sollecito due volte.
      await supabase.from('event_log').insert({
        type: 'conf_richiamo_sollecito_error',
        payload: { conversationId: c.id, recallAt, canale, partito: true } as never,
        message: `[precall] conv ${c.id}: sollecito richiamo Conferme partito, registrazione fallita: ${errore}`,
        level: 'error',
      });
    }
    sent++;
    await supabase.from('event_log').insert({
      type: 'conf_richiamo_sollecito_sent',
      payload: { conversationId: c.id, recallAt, canale } as never,
      message: `[precall] conv ${c.id}: sollecito prima del richiamo Conferme (${canale})`,
      level: 'info',
    });
  }
  return { sent, skipped };
}

/**
 * Le chat (fra `convIds`) i cui lead riceveranno la verifica presenza un'ora prima:
 * confermati dalle Conferme il giorno prima, ramo acceso, call ancora raggiungibile.
 * Una lettura fallita torna vuota: si manda il T-3h come sempre.
 */
async function convConVerificaInArrivo(
  supabase: Supa,
  convIds: number[],
  now: number,
): Promise<Map<number, { leadId: string; callMs: number }>> {
  const out = new Map<number, { leadId: string; callMs: number }>();
  if (!verificaAccesa() || !process.env.VERIFICA_1H_TEMPLATE_SID || convIds.length === 0) return out;
  const { data, error } = await supabase
    .from('crm_lead_status')
    .select('lead_id, conversation_id, appointment_date, conferme_outcome, conferme_outcome_at')
    .in('conversation_id', convIds)
    .eq('conferme_outcome', 'confermato');
  if (error) return out;
  for (const r of (data ?? []) as Array<{ lead_id: string; conversation_id: number; appointment_date: string | null; conferme_outcome: string | null; conferme_outcome_at: string | null }>) {
    const callMs = r.appointment_date ? Date.parse(r.appointment_date) : NaN;
    if (Number.isNaN(callMs)) continue;
    if (!inCoorteVerifica({ confermeOutcome: r.conferme_outcome, confermeOutcomeAt: r.conferme_outcome_at, appointmentAt: r.appointment_date })) continue;
    if (!verificaRaggiungibile(callMs, now)) continue;
    out.set(r.conversation_id, { leadId: r.lead_id, callMs });
  }
  return out;
}
