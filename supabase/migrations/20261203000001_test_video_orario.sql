-- Test «video all'orario scelto» (titolare 03/12/2026). NON APPLICATA: la applica chi
-- accende il test, PRIMA del deploy del codice (regola: migration prima del deploy).
-- Il codice regge anche senza (ogni lettura/scrittura fallita = chat come oggi), ma il
-- test non parte finche' queste colonne e la tabella non esistono.
--
-- Rollback:
--   drop table if exists public.video_link;
--   alter table public.conversations
--     drop column if exists video_test_braccio, drop column if exists video_test_link,
--     drop column if exists video_test_domanda_at, drop column if exists video_test_invio_at,
--     drop column if exists video_test_invio_origine, drop column if exists video_test_inviato_at;

alter table public.conversations
  add column if not exists video_test_braccio text
    check (video_test_braccio in ('test', 'controllo')),
  -- Il vsl-conferenza-* scelto dal modello nel turno dell'appuntamento (destinazione dei link).
  add column if not exists video_test_link text,
  -- Quando e' partita la domanda «quando riesci a vederlo?» (solo braccio test).
  add column if not exists video_test_domanda_at timestamptz,
  -- Invio programmato del link (scelta del lead, o ripiego del cron).
  add column if not exists video_test_invio_at timestamptz,
  -- 'lead' | 'lead_aggiustato' | 'ripiego' | 'subito' | 'modello' | 'finestra_chiusa' | 'call_passata'
  add column if not exists video_test_invio_origine text,
  -- Primo link effettivamente inviato.
  add column if not exists video_test_inviato_at timestamptz;

create index if not exists conversations_video_test_da_inviare_idx
  on public.conversations (video_test_invio_at)
  where video_test_braccio = 'test' and video_test_inviato_at is null;

create index if not exists conversations_video_test_domanda_idx
  on public.conversations (video_test_domanda_at)
  where video_test_braccio = 'test' and video_test_inviato_at is null and video_test_invio_at is null;

-- I link a scadenza (uno per invio: il primo e gli eventuali rinvii).
create table if not exists public.video_link (
  token text primary key,
  conversation_id bigint not null references public.conversations(id) on delete cascade,
  destinazione text not null,
  creato_at timestamptz not null default now(),
  scade_at timestamptz not null,
  origine text,
  -- Prima apertura vera (le anteprime di WhatsApp non contano).
  aperto_at timestamptz,
  ultimo_aperto_at timestamptz,
  aperture integer not null default 0,
  -- Aperture dopo la scadenza (pagina «link scaduto»).
  aperture_scaduto integer not null default 0
);

create index if not exists video_link_conversation_idx on public.video_link (conversation_id);

-- Solo service_role (come app_settings): la pagina /video/<token> legge col client admin.
alter table public.video_link enable row level security;
