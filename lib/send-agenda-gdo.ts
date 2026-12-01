import type { getSupabaseAdmin } from './supabase/admin';
import type { SendAgendaPayload } from './bot-contract';
import { signPayload } from './bot-hmac';
import { enrollGdoLeadAsPostino } from './fenice-enroll';
import {
  DELIVERY_WAIT_MS,
  esitoFromTwilioStatus,
  isDedupHit,
  videoLinkForVariant,
  waitForDelivery,
  type SendAgendaEsito,
} from './gdo-agenda';
import { getLancioSettings } from './lancio-settings';
import { linkVideoAggiornato } from './outbound-sanitize';
import { toE164 } from './phone';

type Supa = ReturnType<typeof getSupabaseAdmin>;

/**
 * Dal 30/07 il CRM espone questo endpoint per sapere che un'agenda uscita come
 * "inviato" è poi stata consegnata: senza l'avviso quel lead resta ambiguo da loro e il
 * reinvio resta bloccato per sempre. Fino al 07/08 ha ricevuto ZERO chiamate — non per
 * codice mancante, ma perché l'URL viveva solo in una env mai configurata su Vercel, e
 * 63 agende su 316 sono rimaste appese. Il default fa sì che una env dimenticata non
 * possa più zittire un canale: stessa scelta già fatta per CRM_OUTCOME_URL.
 */
export const DEFAULT_CRM_AGENDA_DELIVERED_URL = 'https://crm-sales-fenice.vercel.app/api/bot/agenda-delivery';

export type SendAgendaResult = {
  ok: boolean;
  esito: SendAgendaEsito;
  /** Vero se l'invio è stato saltato perché identico a uno di pochi minuti prima. */
  deduplicato?: boolean;
  /** Il GDO ha corretto la variante entro la finestra: il video è stato aggiornato. */
  varianteAggiornata?: boolean;
  /** La correzione è arrivata dopo che il video era già partito: non è più rimediabile. */
  videoGiaInviato?: boolean;
  conversationId?: number;
  sid?: string;
  error?: string;
  /**
   * Solo su `fallito`, quando il motivo è noto e il GDO può farci qualcosa (contratto
   * v1.12). Oggi un solo valore: `numero_senza_whatsapp` (Twilio 63024), così il CRM può
   * dire al GDO di chiedere al lead un altro numero invece di farlo ritentare a vuoto.
   */
  motivo?: SendAgendaMotivo;
};

/** Perché un'agenda è fallita, quando lo sappiamo con certezza. */
export type SendAgendaMotivo = 'numero_senza_whatsapp';

/** Twilio 63024: "invalid message recipient" — il destinatario non ha WhatsApp. */
export const TWILIO_SENZA_WHATSAPP = 63024;

export type SendAgendaDeps = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Attesa massima della consegna, dall'inizio della richiesta. */
  waitMs?: number;
};

/**
 * Il flusso completo dietro `POST /api/send-agenda`: il GDO è al telefono col lead e
 * ha appena cliccato "Agenda". Manda il template, aspetta un attimo la consegna e
 * risponde con uno dei tre esiti. Nessun passo può lasciare il GDO senza risposta:
 * anche i fallimenti sono un esito, non un errore da interpretare.
 */
export async function runSendAgenda(
  supabase: Supa,
  payload: SendAgendaPayload,
  deps: SendAgendaDeps = {},
): Promise<SendAgendaResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = deps.waitMs ?? DELIVERY_WAIT_MS;
  const start = now();

  const phone = toE164(payload.phone);
  if (!phone) {
    await supabase.from('event_log').insert({
      type: 'gdo_agenda_skipped',
      payload: { crmLeadId: payload.leadId, phone: payload.phone } as never,
      message: `[gdo] telefono non normalizzabile per il lead ${payload.leadId}: ${payload.phone}`,
      level: 'warn',
    });
    return { ok: false, esito: 'fallito', error: 'invalid_phone' };
  }

  // L'offerta del mese è un'impostazione (spec §5.7): si legge una volta per richiesta e
  // vale sia per la deduplica sia per l'arruolamento. Senza link il video non parte.
  const settings = await getLancioSettings(supabase);
  const videoCorretto = videoLinkForVariant(payload.variant, settings);
  if (payload.variant.offertaDelMese && !videoCorretto) {
    await supabase.from('event_log').insert({
      type: 'offerta_del_mese_link_mancante',
      payload: { crmLeadId: payload.leadId } as never,
      message: `[gdo] offerta del mese chiesta per il lead ${payload.leadId} ma offerta_del_mese_link non è impostato: agenda inviata senza video`,
      level: 'warn',
    });
  }

  // Deduplica: il GDO che non vede arrivare nulla riclicca. Rimandare farebbe
  // arrivare due messaggi identici al lead che ha solo il telefono offline.
  const { data: precedenti } = await supabase
    .from('conversations')
    .select('id, gdo_agenda_at, gdo_agenda_esito, gdo_video_url, gdo_video_sent_at, leads(phone_e164)')
    .eq('crm_lead_id', payload.leadId)
    .order('gdo_agenda_at', { ascending: false })
    .limit(1);
  const precedente = ((precedenti ?? []) as unknown as {
    id: number;
    gdo_agenda_at: string | null;
    gdo_agenda_esito: string | null;
    gdo_video_url: string | null;
    gdo_video_sent_at: string | null;
    leads?: { phone_e164: string | null } | null;
  }[])[0];

  // Il lead ha dato al GDO un altro numero WhatsApp (titolare 01/12/2026): l'agenda va
  // mandata lì anche se sullo stesso lead ne è partita una pochi minuti fa. La deduplica
  // protegge dal doppio messaggio sullo STESSO telefono, non deve bloccare il numero nuovo.
  const telefonoPrecedente = precedente?.leads?.phone_e164 ?? null;
  const stessoTelefono = !telefonoPrecedente || telefonoPrecedente === phone;

  if (
    precedente &&
    stessoTelefono &&
    isDedupHit({
      lastAgendaAtMs: precedente.gdo_agenda_at ? Date.parse(precedente.gdo_agenda_at) : null,
      lastEsito: precedente.gdo_agenda_esito,
      nowMs: start,
    })
  ) {
    const esito = (precedente.gdo_agenda_esito ?? 'inviato') as SendAgendaEsito;

    // Il GDO può aver ricliccato perché aveva sbagliato lavora/famiglia. L'agenda non
    // si rimanda comunque — il lead riceverebbe due volte lo stesso testo — ma il video
    // che parte alla sua risposta dev'essere quello giusto. Senza link corretto (offerta
    // del mese non impostata) non c'è niente da correggere: il video vecchio resta.
    // Il vecchio conferenza-* in colonna (prima del 28/11/2026) vale come il suo nuovo:
    // stessa variante, nessuna correzione.
    if (precedente.gdo_video_url && videoCorretto && videoCorretto !== linkVideoAggiornato(precedente.gdo_video_url)) {
      if (precedente.gdo_video_sent_at) {
        // Correzione tardiva: il lead ha già in mano il video sbagliato. Riscrivere la
        // colonna non lo rimedierebbe e nasconderebbe il problema al GDO.
        await supabase.from('event_log').insert({
          type: 'gdo_variante_tardiva',
          payload: { crmLeadId: payload.leadId, conversationId: precedente.id, inviato: precedente.gdo_video_url, richiesto: videoCorretto } as never,
          message: `[gdo] variante corretta troppo tardi per il lead ${payload.leadId}: il video ${precedente.gdo_video_url} è già partito`,
          level: 'warn',
        });
        return { ok: true, esito, deduplicato: true, varianteAggiornata: false, videoGiaInviato: true, conversationId: precedente.id };
      }
      await supabase.from('conversations').update({ gdo_video_url: videoCorretto }).eq('id', precedente.id);
      await supabase.from('event_log').insert({
        type: 'gdo_variante_corretta',
        payload: { crmLeadId: payload.leadId, conversationId: precedente.id, precedente: precedente.gdo_video_url, nuovo: videoCorretto } as never,
        message: `[gdo] variante corretta entro la finestra per il lead ${payload.leadId}: il video diventa ${videoCorretto}`,
        level: 'info',
      });
      return { ok: true, esito, deduplicato: true, varianteAggiornata: true, conversationId: precedente.id };
    }

    await supabase.from('event_log').insert({
      type: 'gdo_agenda_dedup',
      payload: { crmLeadId: payload.leadId, conversationId: precedente.id, esito } as never,
      message: `[gdo] agenda già inviata da meno di 15 minuti al lead ${payload.leadId}: non rimandata (${esito})`,
      level: 'info',
    });
    return { ok: true, esito, deduplicato: true, varianteAggiornata: false, conversationId: precedente.id };
  }

  const inviata = await enrollGdoLeadAsPostino(supabase, {
    phone,
    name: payload.name,
    email: payload.email,
    crmLeadId: payload.leadId,
    crmFunnel: payload.funnel,
    variant: payload.variant,
    gdoVideoUrl: videoCorretto,
  });

  if (!inviata.ok || !inviata.sid) {
    return {
      ok: false,
      esito: 'fallito',
      conversationId: inviata.conversationId,
      error: inviata.error ?? 'send_failed',
    };
  }

  // Attesa della consegna: lo stato lo aggiornano le status callback di Twilio sul
  // webhook, qui si rilegge la riga del messaggio. Il budget parte dall'inizio della
  // richiesta, non da adesso: l'invio ha già consumato una parte dei 10s del CRM.
  //
  // Si decide sul CODICE d'errore, non solo sullo stato: le callback di Twilio arrivano
  // fuori ordine e un 'sent' può sovrascrivere un 'undelivered' già arrivato (31/10: il
  // secondo invio al lead da526f13 è rimasto `sent` con 63024). Il 63024 è definitivo.
  const ultimaLettura: { codiceErrore: number | null } = { codiceErrore: null };
  const esito = await waitForDelivery({
    readStatus: async () => {
      const { data } = await supabase
        .from('messages')
        .select('twilio_status, twilio_error_code')
        .eq('twilio_sid', inviata.sid as string)
        .maybeSingle();
      const riga = data as { twilio_status: string | null; twilio_error_code?: number | string | null } | null;
      ultimaLettura.codiceErrore = riga?.twilio_error_code != null ? Number(riga.twilio_error_code) : null;
      if (ultimaLettura.codiceErrore === TWILIO_SENZA_WHATSAPP) return 'undelivered';
      return riga?.twilio_status ?? null;
    },
    now,
    sleep,
    waitMs: Math.max(0, waitMs - (now() - start)),
  });
  const motivo: SendAgendaMotivo | undefined =
    esito === 'fallito' && ultimaLettura.codiceErrore === TWILIO_SENZA_WHATSAPP ? 'numero_senza_whatsapp' : undefined;

  await supabase
    .from('conversations')
    .update({ gdo_agenda_esito: esito })
    .eq('id', inviata.conversationId);

  // La chat segue l'agenda: se l'agenda è partita su una chat diversa da quella che il
  // lead aveva (altro numero), questa diventa l'unica chat del lead. Su `fallito` no: il
  // numero nuovo non funziona e la chat vecchia resta com'era.
  if (esito !== 'fallito') {
    await spostaLeadSullaChatNuova(supabase, payload.leadId, inviata.conversationId);
  }

  await supabase.from('event_log').insert({
    type: 'gdo_agenda_esito',
    payload: {
      crmLeadId: payload.leadId, conversationId: inviata.conversationId, sid: inviata.sid, esito,
      ...(motivo ? { motivo, twilioErrorCode: ultimaLettura.codiceErrore } : {}),
    } as never,
    message: `[gdo] agenda per il lead ${payload.leadId}: ${esito}${motivo ? ` (${motivo})` : ''}`,
    level: 'info',
  });

  return { ok: true, esito, conversationId: inviata.conversationId, sid: inviata.sid, ...(motivo ? { motivo } : {}) };
}

/**
 * L'agenda è appena partita su `nuovaId` per il lead CRM `crmLeadId`. Se il lead aveva
 * altre chat legate (agenda mandata prima a un altro numero), la chat nuova diventa la
 * sua (titolare 01/12/2026, caso Kesy: appuntamento rimasto sulla chat del numero senza
 * WhatsApp, promemoria e recap sarebbero andati lì):
 *  - l'appuntamento (`gdo_appuntamento_at` e quando l'abbiamo saputo) passa sulla chat
 *    nuova, se lì non c'è già;
 *  - le chat vecchie si staccano dal lead (`crm_lead_id` a null) e perdono l'appuntamento:
 *    così CRM → bot (appuntamento, esiti, tentativi) trova solo la chat nuova, e i cron
 *    (promemoria del giorno prima, solleciti) non scrivono più al numero vecchio;
 *  - sulle chat vecchie il sollecito dell'agenda risulta già fatto.
 * Best-effort: l'agenda è già partita, un errore qui non deve cambiare la risposta al CRM.
 */
export async function spostaLeadSullaChatNuova(
  supabase: Supa,
  crmLeadId: string,
  nuovaId: number,
): Promise<{ spostate: number[] }> {
  try {
    const { data: altre } = await supabase
      .from('conversations')
      .select('id, gdo_appuntamento_at, gdo_appuntamento_set_at, bot_followups_sent')
      .eq('crm_lead_id', crmLeadId)
      .neq('id', nuovaId);
    const vecchie = (altre ?? []) as unknown as {
      id: number;
      gdo_appuntamento_at: string | null;
      gdo_appuntamento_set_at: string | null;
      bot_followups_sent: number | null;
    }[];
    if (vecchie.length === 0) return { spostate: [] };

    // L'appuntamento più recente fra le chat vecchie (per quando ce l'hanno detto).
    const conAppuntamento = vecchie
      .filter((v) => v.gdo_appuntamento_at)
      .sort((a, b) => Date.parse(b.gdo_appuntamento_set_at ?? '') - Date.parse(a.gdo_appuntamento_set_at ?? '') || b.id - a.id)[0];

    let appuntamentoCopiato: string | null = null;
    if (conAppuntamento) {
      const { data: nuova } = await supabase
        .from('conversations')
        .select('gdo_appuntamento_at')
        .eq('id', nuovaId)
        .maybeSingle();
      if (!(nuova as { gdo_appuntamento_at: string | null } | null)?.gdo_appuntamento_at) {
        await supabase
          .from('conversations')
          .update({
            gdo_appuntamento_at: conAppuntamento.gdo_appuntamento_at,
            gdo_appuntamento_set_at: conAppuntamento.gdo_appuntamento_set_at,
          })
          .eq('id', nuovaId);
        appuntamentoCopiato = conAppuntamento.gdo_appuntamento_at;
      }
    }

    for (const v of vecchie) {
      await supabase
        .from('conversations')
        .update({
          crm_lead_id: null,
          gdo_appuntamento_at: null,
          gdo_appuntamento_set_at: null,
          bot_followups_sent: Math.max(v.bot_followups_sent ?? 0, 1),
        })
        .eq('id', v.id);
    }

    await supabase.from('event_log').insert({
      type: 'gdo_agenda_chat_spostata',
      payload: {
        crmLeadId, conversationId: nuovaId,
        staccate: vecchie.map((v) => ({ id: v.id, gdo_appuntamento_at: v.gdo_appuntamento_at, gdo_appuntamento_set_at: v.gdo_appuntamento_set_at })),
        appuntamentoCopiato,
      } as never,
      message: `[gdo] agenda su un altro numero per il lead ${crmLeadId}: la chat diventa la ${nuovaId}, staccate ${vecchie.map((v) => v.id).join(', ')}${appuntamentoCopiato ? `, appuntamento ${appuntamentoCopiato} spostato` : ''}`,
      level: 'info',
    });
    return { spostate: vecchie.map((v) => v.id) };
  } catch (e) {
    await supabase.from('event_log').insert({
      type: 'gdo_agenda_chat_spostata_errore',
      payload: { crmLeadId, conversationId: nuovaId, error: e instanceof Error ? e.message : String(e) } as never,
      message: `[gdo] spostamento della chat del lead ${crmLeadId} sulla ${nuovaId} non riuscito`,
      level: 'error',
    });
    return { spostate: [] };
  }
}

/**
 * Chiude il caso "inviato": una status callback di Twilio dice che l'agenda finita in
 * `inviato` è poi arrivata davvero. Senza questo il lead resterebbe per sempre in uno
 * stato ambiguo e il CRM terrebbe bloccato il reinvio a tempo indeterminato.
 *
 * Aggiorna il nostro esito e avvisa il CRM una volta sola (stessa firma HMAC di tutto
 * il resto). Idempotente: le callback di Twilio si ripetono, ma solo il passaggio
 * `inviato -> consegnato` fa partire l'avviso.
 */
export async function handleGdoDeliveryUpdate(
  supabase: Supa,
  params: { sid: string; status: string | null },
): Promise<{ updated: boolean; notified: boolean }> {
  const niente = { updated: false, notified: false };
  if (esitoFromTwilioStatus(params.status) !== 'consegnato') return niente;

  const agendaSid = process.env.AGENDA_GDO_TEMPLATE_SID;
  if (!agendaSid) return niente;

  const { data: msg } = await supabase
    .from('messages')
    .select('conversation_id, template_sid')
    .eq('twilio_sid', params.sid)
    .maybeSingle();
  const riga = msg as { conversation_id: number; template_sid: string | null } | null;
  if (!riga || riga.template_sid !== agendaSid) return niente;

  const { data: conv } = await supabase
    .from('conversations')
    .select('id, crm_lead_id, gdo_agenda_esito')
    .eq('id', riga.conversation_id)
    .maybeSingle();
  const c = conv as { id: number; crm_lead_id: string | null; gdo_agenda_esito: string | null } | null;
  // Solo il passaggio inviato -> consegnato è una notizia: tutto il resto è rumore.
  if (!c || c.gdo_agenda_esito !== 'inviato') return niente;

  await supabase.from('conversations').update({ gdo_agenda_esito: 'consegnato' }).eq('id', c.id);
  await supabase.from('event_log').insert({
    type: 'gdo_agenda_consegna_tardiva',
    payload: { crmLeadId: c.crm_lead_id, conversationId: c.id, sid: params.sid, status: params.status } as never,
    message: `[gdo] l'agenda del lead ${c.crm_lead_id} risultava inviata ed è stata consegnata`,
    level: 'info',
  });

  const url = process.env.CRM_AGENDA_DELIVERED_URL || DEFAULT_CRM_AGENDA_DELIVERED_URL;
  const secret = process.env.BOT_WEBHOOK_SECRET;
  // Il segreto invece resta bloccante: senza firma non si manda niente in chiaro.
  if (!secret || !c.crm_lead_id) return { updated: true, notified: false };

  const body = JSON.stringify({
    leadId: c.crm_lead_id,
    esito: 'consegnato',
    sid: params.sid,
    at: new Date().toISOString(),
  });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bot-signature': signPayload(body, secret) },
      body,
    });
    if (res.ok) return { updated: true, notified: true };
    await supabase.from('event_log').insert({
      type: 'gdo_agenda_notifica_fallita',
      payload: { crmLeadId: c.crm_lead_id, conversationId: c.id, status: res.status } as never,
      message: `[gdo] il CRM ha risposto ${res.status} all'avviso di consegna per il lead ${c.crm_lead_id}`,
      level: 'error',
    });
  } catch (e) {
    await supabase.from('event_log').insert({
      type: 'gdo_agenda_notifica_fallita',
      payload: { crmLeadId: c.crm_lead_id, conversationId: c.id, error: e instanceof Error ? e.message : 'errore' } as never,
      message: `[gdo] avviso di consegna al CRM fallito (rete) per il lead ${c.crm_lead_id}`,
      level: 'error',
    });
  }
  // Il nostro esito resta corretto anche se il CRM non ha ricevuto l'avviso.
  return { updated: true, notified: false };
}
