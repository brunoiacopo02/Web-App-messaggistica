-- Confronto del test «video all'orario scelto» (titolare 03/12/2026, lib/test-video-orario.ts).
-- I bracci stanno nel DB del bot, conferme/presenze/chiusure nel DB del CRM: due query.
-- Contare solo le call gia' passate da almeno 2 giorni (esiti delle Conferme e dei venditori
-- scritti): il filtro e' in entrambe le parti.

-- ════════════════════════════════════════════════════════════════════════════════════
-- PARTE 1 — DB del BOT (supabase-bot). Metriche del video per braccio.
-- ════════════════════════════════════════════════════════════════════════════════════
with bracci as (
  select c.id, c.crm_lead_id, c.video_test_braccio as braccio, c.bot_scheduled_at,
         c.gdo_video_watched_at as visto_at,
         c.video_test_domanda_at, c.video_test_invio_at, c.video_test_inviato_at, c.video_test_invio_origine,
         -- Controllo: il video parte nel turno dell'appuntamento, quando si assegna il braccio.
         coalesce(c.video_test_inviato_at,
                  case when c.video_test_braccio = 'controllo' then e.created_at end) as inviato_at,
         (select min(l.aperto_at) from video_link l where l.conversation_id = c.id) as aperto_at,
         (select count(*) from video_link l where l.conversation_id = c.id) as link_mandati,
         (select coalesce(sum(l.aperture_scaduto), 0) from video_link l where l.conversation_id = c.id) as aperture_scadute
  from conversations c
  join lateral (
    select min(created_at) as created_at from event_log
    where type = 'video_test_braccio' and payload->>'conversationId' = c.id::text
  ) e on true
  where c.video_test_braccio is not null
    and c.bot_scheduled_at < now() - interval '2 days'
)
select braccio,
  count(*)                                                             as appuntamenti,
  count(*) filter (where inviato_at is not null)                       as video_inviati,
  round(100.0 * count(*) filter (where inviato_at is not null) / count(*), 1) as pct_video_inviato,
  count(*) filter (where visto_at is not null)                         as visti_fatto,
  round(100.0 * count(*) filter (where visto_at is not null) / count(*), 1)   as pct_visto_fatto,
  -- Solo braccio test: aperture vere del link (le anteprime di WhatsApp non contano).
  count(*) filter (where aperto_at is not null)                        as link_aperti,
  round(100.0 * count(*) filter (where aperto_at is not null) / count(*), 1)  as pct_link_aperto,
  percentile_cont(0.5) within group (order by extract(epoch from (visto_at - inviato_at)) / 60)
    filter (where visto_at is not null and inviato_at is not null and visto_at >= inviato_at) as min_mediani_invio_fatto,
  percentile_cont(0.5) within group (order by extract(epoch from (aperto_at - inviato_at)) / 60)
    filter (where aperto_at is not null and inviato_at is not null)    as min_mediani_invio_apertura,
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
select string_agg(format('(%L, %L)', crm_lead_id, video_test_braccio), ', ') as valori
from conversations
where video_test_braccio is not null and crm_lead_id is not null
  and bot_scheduled_at < now() - interval '2 days';

-- ════════════════════════════════════════════════════════════════════════════════════
-- PARTE 2 — DB del CRM (Crm Fenice Sales). Incollare i VALUES della parte 1 al posto di
-- <VALORI>. Conferma, presenza, scarti 3NR delle Conferme, chiusure (upsell esclusi).
-- ════════════════════════════════════════════════════════════════════════════════════
with bracci(lead_id, braccio) as (values <VALORI>)
select b.braccio,
  count(*)                                                                     as appuntamenti,
  count(*) filter (where l."confirmationsOutcome" = 'confermato')              as confermati,
  round(100.0 * count(*) filter (where l."confirmationsOutcome" = 'confermato') / count(*), 1) as pct_confermati,
  count(*) filter (where l."confirmationsOutcome" = 'scartato'
                     and l."confirmationsDiscardReason" ~* '\mnr\M')           as scarti_3nr,
  round(100.0 * count(*) filter (where l."confirmationsOutcome" = 'scartato'
                     and l."confirmationsDiscardReason" ~* '\mnr\M') / count(*), 1) as pct_scarti_3nr,
  count(*) filter (where l."confirmationsOutcome" = 'scartato')                as scarti_totali,
  count(*) filter (where l."presentedAt" is not null)                          as presenze,
  round(100.0 * count(*) filter (where l."presentedAt" is not null) / count(*), 1) as pct_presenze,
  count(*) filter (where l."salespersonOutcome" = 'Chiuso' and l."closeIsUpsell" = false) as chiusure,
  round(100.0 * count(*) filter (where l."salespersonOutcome" = 'Chiuso' and l."closeIsUpsell" = false) / count(*), 1) as pct_chiusure_su_appuntamenti,
  coalesce(sum(l."closeAmountEur") filter (where l."salespersonOutcome" = 'Chiuso'), 0) as euro
from bracci b
join leads l on l.id = b.lead_id
group by b.braccio
order by b.braccio;
