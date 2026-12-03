-- Confronto del test «video all'orario scelto» (titolare 03/12/2026, lib/test-video-orario.ts).
-- Durata: tutto DICEMBRE 2026 (decisione del titolare: "fino_al": "2026-12-31").
-- I bracci stanno nel DB del bot, conferme/presenze/chiusure nel DB del CRM: due query.
-- Si contano gli appuntamenti entrati nel test a dicembre (evento video_test_braccio) con
-- la call gia' passata da almeno 2 giorni (esiti di Conferme e venditori scritti). Per la
-- lettura finale lanciarla dal 3/1/2027 in poi (le call di fine dicembre avranno l'esito).

-- ════════════════════════════════════════════════════════════════════════════════════
-- PARTE 1 — DB del BOT (supabase-bot). Metriche del video e della chat per braccio.
-- ════════════════════════════════════════════════════════════════════════════════════
with bracci as (
  select c.id, c.crm_lead_id, c.video_test_braccio as braccio, c.bot_scheduled_at,
         c.gdo_video_watched_at as visto_at, c.cancel_requested_at,
         c.video_test_domanda_at, c.video_test_invio_at, c.video_test_inviato_at, c.video_test_invio_origine,
         e.created_at as fissato_at,
         -- Controllo: il video parte nel turno dell'appuntamento, quando si assegna il braccio.
         coalesce(c.video_test_inviato_at,
                  case when c.video_test_braccio = 'controllo' then e.created_at end) as inviato_at,
         (select min(l.aperto_at) from video_link l where l.conversation_id = c.id) as aperto_at,
         (select count(*) from video_link l where l.conversation_id = c.id) as link_mandati,
         (select coalesce(sum(l.aperture_scaduto), 0) from video_link l where l.conversation_id = c.id) as aperture_scadute,
         -- (d) ha scritto ancora al bot dopo il fissaggio
         exists (select 1 from messages m where m.conversation_id = c.id and m.direction = 'in'
                 and m.created_at > e.created_at) as risponde_dopo,
         (select count(*) from messages m where m.conversation_id = c.id and m.direction = 'in'
                 and m.created_at > e.created_at) as messaggi_dopo,
         -- (a) disdetta in chat: il giudice l'ha detta vera
         exists (select 1 from event_log g where g.type = 'giudice_disdetta'
                 and g.payload->>'conversationId' = c.id::text and g.payload->>'verdetto' = 'disdetta_vera') as disdetta_giudice
  from conversations c
  join lateral (
    select min(created_at) as created_at from event_log
    where type = 'video_test_braccio' and payload->>'conversationId' = c.id::text
  ) e on true
  where c.video_test_braccio is not null
    and e.created_at >= '2026-12-01T00:00:00+01:00' and e.created_at < '2027-01-01T00:00:00+01:00'
    and c.bot_scheduled_at < now() - interval '2 days'
)
select braccio,
  count(*)                                                             as appuntamenti,
  round(100.0 * count(*) filter (where inviato_at is not null) / count(*), 1) as pct_video_inviato,
  round(100.0 * count(*) filter (where visto_at is not null) / count(*), 1)   as pct_visto_fatto,
  -- Solo braccio test: aperture vere del link (le anteprime di WhatsApp non contano).
  round(100.0 * count(*) filter (where aperto_at is not null) / count(*), 1)  as pct_link_aperto,
  -- (b) NON vede il video: niente FATTO e, nel test, link mai aperto.
  round(100.0 * count(*) filter (where visto_at is null and aperto_at is null) / count(*), 1) as pct_non_vede,
  percentile_cont(0.5) within group (order by extract(epoch from (visto_at - inviato_at)) / 60)
    filter (where visto_at is not null and inviato_at is not null and visto_at >= inviato_at) as min_mediani_invio_fatto,
  percentile_cont(0.5) within group (order by extract(epoch from (aperto_at - inviato_at)) / 60)
    filter (where aperto_at is not null and inviato_at is not null)    as min_mediani_invio_apertura,
  -- (a) disdette/spostamenti chiesti in chat e disdette giudicate vere
  round(100.0 * count(*) filter (where cancel_requested_at is not null) / count(*), 1) as pct_disdetta_o_spostamento_chat,
  round(100.0 * count(*) filter (where disdetta_giudice) / count(*), 1)       as pct_disdetta_vera_giudice,
  -- (d) risponde ancora al bot dopo il fissaggio
  round(100.0 * count(*) filter (where risponde_dopo) / count(*), 1)          as pct_risponde_al_bot_dopo,
  round(avg(messaggi_dopo), 1)                                                 as messaggi_medi_dopo,
  count(*) filter (where video_test_invio_origine = 'lead')            as orario_dal_lead,
  count(*) filter (where video_test_invio_origine = 'lead_aggiustato') as orario_aggiustato,
  count(*) filter (where video_test_invio_origine = 'subito')          as subito,
  count(*) filter (where video_test_invio_origine = 'ripiego')         as ripiego_nessuna_risposta,
  count(*) filter (where video_test_invio_origine like 'saltato%')     as non_inviati,
  sum(link_mandati) filter (where link_mandati > 1)                    as rinvii_piu_primo,
  sum(aperture_scadute)                                                as aperture_link_scaduto
from bracci
group by braccio
order by braccio;

-- Elenco da incollare nella PARTE 2 (una riga sola, VALUES pronti):
select string_agg(format('(%L, %L)', c.crm_lead_id, c.video_test_braccio), ', ') as valori
from conversations c
join lateral (
  select min(created_at) as created_at from event_log
  where type = 'video_test_braccio' and payload->>'conversationId' = c.id::text
) e on true
where c.video_test_braccio is not null and c.crm_lead_id is not null
  and e.created_at >= '2026-12-01T00:00:00+01:00' and e.created_at < '2027-01-01T00:00:00+01:00'
  and c.bot_scheduled_at < now() - interval '2 days';

-- ════════════════════════════════════════════════════════════════════════════════════
-- PARTE 2 — DB del CRM (Crm Fenice Sales). Incollare i VALUES della parte 1 al posto di
-- <VALORI>. Conferma, risposta alle Conferme, disdette, presenza, 3NR, chiusure.
-- ════════════════════════════════════════════════════════════════════════════════════
with bracci(lead_id, braccio) as (values <VALORI>),
righe as (
  select b.braccio, l.*,
    -- (c) ha risposto alle Conferme: confermato, o scartato per un motivo detto al telefono
    --     (non per mancata risposta / numero inesistente)
    (l."confirmationsOutcome" = 'confermato'
      or (l."confirmationsOutcome" = 'scartato'
          and coalesce(l."confirmationsDiscardReason", '') !~* '\mnr\M|non risponde|numero inesistente')) as risponde_conferme,
    -- (a) disdetta: scarto Conferme «non interessato»/«disdetta», o nota DISDETTA del bot
    (l."confirmationsOutcome" = 'scartato'
      and coalesce(l."confirmationsDiscardReason", '') ~* 'non interessat|disdett') as scarto_disdetta,
    exists (select 1 from "leadEvents" ev where ev."leadId" = l.id
            and (ev."eventType" in ('BOT_DISDETTA_SCARTO', 'BOT_DISDETTA_NON_SCARTATA')
                 or (ev."eventType" = 'BOT_NOTE' and ev.metadata->>'note' ilike 'DISDETTA%'))) as nota_disdetta
  from bracci b
  join leads l on l.id = b.lead_id
)
select braccio,
  count(*)                                                                     as appuntamenti,
  round(100.0 * count(*) filter (where "confirmationsOutcome" = 'confermato') / count(*), 1) as pct_confermati,
  round(100.0 * count(*) filter (where risponde_conferme) / count(*), 1)       as pct_risponde_conferme,
  count(*) filter (where "confirmationsOutcome" = 'scartato'
                     and "confirmationsDiscardReason" ~* '\mnr\M')             as scarti_3nr,
  round(100.0 * count(*) filter (where "confirmationsOutcome" = 'scartato'
                     and "confirmationsDiscardReason" ~* '\mnr\M') / count(*), 1) as pct_scarti_3nr,
  round(100.0 * count(*) filter (where scarto_disdetta) / count(*), 1)         as pct_scarto_non_interessato_disdetta,
  round(100.0 * count(*) filter (where nota_disdetta) / count(*), 1)           as pct_nota_disdetta_bot,
  round(100.0 * count(*) filter (where scarto_disdetta or nota_disdetta) / count(*), 1) as pct_disdette_totali,
  round(100.0 * count(*) filter (where "presentedAt" is not null) / count(*), 1) as pct_presenze,
  count(*) filter (where "salespersonOutcome" = 'Chiuso' and "closeIsUpsell" = false) as chiusure,
  round(100.0 * count(*) filter (where "salespersonOutcome" = 'Chiuso' and "closeIsUpsell" = false) / count(*), 1) as pct_chiusure_su_appuntamenti,
  coalesce(sum("closeAmountEur") filter (where "salespersonOutcome" = 'Chiuso'), 0) as euro
from righe
group by braccio
order by braccio;
