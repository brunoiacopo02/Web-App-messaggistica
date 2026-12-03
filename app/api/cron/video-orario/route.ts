import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { sendFreeText } from '@/lib/twilio';
import { mittenteDiConversazione } from '@/lib/mittente';
import { ultimoInboundSulNumero } from '@/lib/finestra-numero';
import { firstNameOf } from '@/lib/name';
import { stopDalCrmPerLead } from '@/lib/stop-crm';
import {
  bolleLink,
  decisioneCron,
  finestraFino,
  pianificaFallback,
} from '@/lib/test-video-orario';
import {
  COLONNE_STATO,
  aggiornaStatoVideo,
  creaLinkVideo,
  leggiConfigTestVideo,
  logVideoTest,
  prenotaPrimoInvio,
} from '@/lib/test-video-orario-io';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

// Test «video all'orario scelto» (titolare 03/12/2026, lib/test-video-orario.ts).
// Ogni 5 minuti, SOLO sulle chat del braccio test:
//  1. ripiego: il lead non ha risposto a «quando riesci a vederlo?» entro
//     `risposta_entro_ore` → si programma l'invio adesso (o al primo orario di fascia utile,
//     dentro la finestra di 24h e prima della call);
//  2. invio: il link a scadenza parte all'orario programmato, in testo libero (nessun
//     template approvato ha il link variabile: fuori finestra NON si manda, si segnala).
// Un messaggio per chat, una volta: niente solleciti (policy anti-ban).
// Gira anche a test spento: le chat gia' nel braccio test aspettano un link promesso.

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  if (req.headers.get('authorization') === `Bearer ${secret}`) return true;
  if (req.nextUrl.searchParams.get('secret') === secret) return true;
  return false;
}

type Riga = {
  id: number;
  crm_lead_id: string | null;
  bot_scheduled_at: string | null;
  ai_paused_at: string | null;
  wa_number: string | null;
  last_inbound_at: string | null;
  last_inbound_number: string | null;
  video_test_braccio: string | null;
  video_test_link: string | null;
  video_test_domanda_at: string | null;
  video_test_invio_at: string | null;
  video_test_inviato_at: string | null;
  video_test_invio_origine: string | null;
  leads?: { phone_e164?: string | null; first_name?: string | null } | null;
};

const COLONNE = `id, crm_lead_id, bot_scheduled_at, ai_paused_at, wa_number, last_inbound_at, last_inbound_number, ${COLONNE_STATO}, video_test_invio_origine, leads(phone_e164, first_name)`;

export async function GET(req: NextRequest) {
  if (!authorized(req)) return new NextResponse('unauthorized', { status: 401 });

  const supabase = getSupabaseAdmin();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as unknown as { from: (t: string) => any };
  const cfg = await leggiConfigTestVideo(db);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const { data, error } = await db.from('conversations')
    .select(COLONNE)
    .eq('video_test_braccio', 'test')
    .is('video_test_inviato_at', null)
    .not('video_test_domanda_at', 'is', null)
    .is('video_test_invio_origine', null)
    .limit(500);
  // Senza la migration la select fallisce: nessuna chat e' nel test, niente da fare.
  if (error) return NextResponse.json({ ok: true, skipped: 'colonne_assenti', error: error.message });
  const righe = (data ?? []) as Riga[];

  // Le programmate hanno l'origine ('lead', 'lead_aggiustato', 'ripiego'): seconda select.
  const { data: prog } = await db.from('conversations')
    .select(COLONNE)
    .eq('video_test_braccio', 'test')
    .is('video_test_inviato_at', null)
    .not('video_test_invio_at', 'is', null)
    .in('video_test_invio_origine', ['lead', 'lead_aggiustato', 'ripiego'])
    .limit(500);
  const programmate = (prog ?? []) as Riga[];

  let ripieghi = 0;
  let inviati = 0;
  let saltati = 0;

  // 1. Ripiego per chi non ha risposto alla domanda.
  for (const c of righe) {
    if (c.video_test_invio_at) continue;
    const domandaMs = Date.parse(c.video_test_domanda_at ?? '');
    if (!Number.isFinite(domandaMs) || nowMs - domandaMs < cfg.rispostaEntroOre * 3600_000) continue;
    const from = mittenteDiConversazione(c);
    const ultimo = ultimoInboundSulNumero(c.last_inbound_at, c.last_inbound_number, from);
    const callMs = c.bot_scheduled_at ? Date.parse(c.bot_scheduled_at) : null;
    const quando = pianificaFallback({
      nowMs,
      callMs: callMs !== null && Number.isFinite(callMs) ? callMs : null,
      finestraFinoMs: finestraFino(ultimo ? Date.parse(ultimo) : null) ?? nowMs - 1,
      cfg,
    });
    if (quando === null) {
      await aggiornaStatoVideo(db, c.id, { video_test_invio_origine: 'saltato_nessun_orario' });
      await logVideoTest(db, 'video_test_saltato', c.id, { crmLeadId: c.crm_lead_id, motivo: 'nessun_orario' },
        'nessun orario utile per il ripiego (finestra 24h chiusa o call troppo vicina): link NON inviato', 'error');
      saltati++;
      continue;
    }
    const invioIso = new Date(quando).toISOString();
    if (await aggiornaStatoVideo(db, c.id, { video_test_invio_at: invioIso, video_test_invio_origine: 'ripiego' })) {
      await logVideoTest(db, 'video_test_ripiego', c.id, { crmLeadId: c.crm_lead_id, invioAt: invioIso },
        `nessuna risposta alla domanda: link programmato per ${invioIso}`);
      programmate.push({ ...c, video_test_invio_at: invioIso, video_test_invio_origine: 'ripiego' });
      ripieghi++;
    }
  }

  // 2. Invio di quelle dovute.
  for (const c of programmate) {
    const invioMs = Date.parse(c.video_test_invio_at ?? '');
    if (!Number.isFinite(invioMs)) continue;
    if (c.ai_paused_at) continue; // chat in mano a una persona: veto assoluto
    const from = mittenteDiConversazione(c);
    const ultimo = ultimoInboundSulNumero(c.last_inbound_at, c.last_inbound_number, from);
    const callMs = c.bot_scheduled_at ? Date.parse(c.bot_scheduled_at) : null;
    const decisione = decisioneCron({
      invioMs, nowMs,
      callMs: callMs !== null && Number.isFinite(callMs) ? callMs : null,
      ultimoInboundMs: ultimo ? Date.parse(ultimo) : null,
      cfg,
    });
    if (decisione === 'aspetta') continue;
    if (decisione !== 'manda') {
      await aggiornaStatoVideo(db, c.id, { video_test_invio_origine: `saltato_${decisione}` });
      await logVideoTest(db, 'video_test_saltato', c.id, { crmLeadId: c.crm_lead_id, motivo: decisione, invioAt: c.video_test_invio_at },
        decisione === 'finestra_chiusa'
          ? 'finestra di 24h chiusa all\'orario scelto: link NON inviato (manca un template col link variabile)'
          : 'call passata o troppo vicina: link NON inviato', decisione === 'finestra_chiusa' ? 'error' : 'warn');
      saltati++;
      continue;
    }
    const stop = await stopDalCrmPerLead(supabase, c.crm_lead_id, 'iniziativa');
    if (stop) {
      await aggiornaStatoVideo(db, c.id, { video_test_invio_origine: `saltato_crm_${stop}` });
      await logVideoTest(db, 'video_test_saltato', c.id, { crmLeadId: c.crm_lead_id, motivo: `crm_${stop}` }, `il CRM dice ${stop}: link NON inviato`);
      saltati++;
      continue;
    }
    const phone = c.leads?.phone_e164 ?? null;
    if (!phone || !c.video_test_link) {
      await aggiornaStatoVideo(db, c.id, { video_test_invio_origine: 'saltato_dati_mancanti' });
      await logVideoTest(db, 'video_test_saltato', c.id, { crmLeadId: c.crm_lead_id, motivo: 'dati_mancanti' }, 'telefono o video mancante', 'error');
      saltati++;
      continue;
    }
    // Solo chi prende la prenotazione manda (il drain potrebbe aver mandato un attimo fa).
    if (!(await prenotaPrimoInvio(db, c.id, nowIso))) continue;
    const link = await creaLinkVideo(db, {
      conversationId: c.id, destinazione: c.video_test_link, scadenzaOre: cfg.scadenzaOre, nowMs, origine: c.video_test_invio_origine ?? 'programmato',
    });
    if (!link) {
      await aggiornaStatoVideo(db, c.id, { video_test_inviato_at: null });
      continue;
    }
    const bolle = bolleLink(link.url, nowMs, link.scadeMs, firstNameOf(c.leads?.first_name ?? null));
    let spedite = 0;
    try {
      for (let i = 0; i < bolle.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 1500));
        const sent = await sendFreeText({ to: phone, body: bolle[i], from });
        spedite++;
        await db.from('messages').insert({
          conversation_id: c.id, direction: 'out', body: bolle[i],
          twilio_sid: sent.sid, twilio_status: sent.status, sender: 'bot',
        });
      }
      await db.from('conversations').update({ last_message_at: nowIso }).eq('id', c.id);
      await logVideoTest(db, 'video_test_inviato', c.id, {
        crmLeadId: c.crm_lead_id, token: link.token, scadeAt: new Date(link.scadeMs).toISOString(), da: 'cron', origine: c.video_test_invio_origine,
      }, `link a scadenza inviato all'orario programmato (${c.video_test_invio_origine})`);
      inviati++;
    } catch (err) {
      const m = err instanceof Error ? err.message : 'errore';
      // Nessun nuovo tentativo automatico (niente raffiche su un numero che rifiuta): se non
      // e' partita nessuna bolla la chat torna «non inviata» e chiusa, e resta l'errore.
      if (spedite === 0) {
        await aggiornaStatoVideo(db, c.id, { video_test_inviato_at: null, video_test_invio_origine: 'saltato_invio_fallito' });
      }
      await logVideoTest(db, 'video_test_invio_fallito', c.id, { crmLeadId: c.crm_lead_id, errore: m, spedite }, `invio fallito dopo ${spedite} bolle: ${m}`, 'error');
    }
  }

  return NextResponse.json({ ok: true, ripieghi, inviati, saltati });
}
