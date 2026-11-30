/**
 * Pool del CRM al bot (PO 30/11/2026). SOLA LETTURA: nessuna scrittura, nessun WhatsApp.
 *
 * Scrive l'elenco dei telefoni (ultime 10 cifre, la chiave persona del CRM) delle persone
 * che in un periodo hanno SCRITTO al bot: almeno un messaggio in arrivo (`direction = 'in'`)
 * in una loro chat. E' il criterio della prenotazione del CRM
 * (`scripts/prenota-pool-al-bot.ts` nel repo CRM), che legge questo file.
 *
 * Restano fuori subito le persone che il bot rifiuterebbe comunque (stesse regole di
 * `statoChat` in lib/database-enroll.ts), cosi' la prenotazione non spreca posti:
 * - opt-out in una qualunque loro chat (STOP, "non mi interessa", "non scrivetemi"...);
 * - un invio morto con 63024 (numero senza WhatsApp);
 * - una chat gia' del giro database (`crm_funnel` 'DATABASE BOT'): l'apertura l'hanno avuta.
 *
 *   bun --env-file=.env.production.local scripts/telefoni-risposto-pool.ts \
 *       --da=2026-09-01 --a=2026-10-31 --out=telefoni-risposto-set-ott.json
 *
 * Nel file anche gli elementi della QUOTA DEL MESE (PO 30/11/2026): `pool_per_numero` e i
 * numeri ammessi al pool (`pool_numeri`, se assente `numeri`, fra quelli con tetto > 0 in
 * `tetti_numeri`): la stessa lista e la stessa impostazione dell'arruolamento. Il CRM fa
 * giorni del mese x numeri x quota. Quando entra un numero (lo 0042), si cambia
 * l'impostazione, si rilancia questo script e poi la prenotazione: prende solo la differenza.
 *
 * ORDINE DI RILASCIO (revisione 30/11/2026): deploy del bot v1.19 VERIFICATO, poi le
 * impostazioni `pool_per_numero`/`pool_numeri`/`pool_varianti`, poi questo file (vale 24 ore
 * per la prenotazione), poi la prenotazione nel CRM, e solo per ultimo `pool_al_bot` nel CRM.
 *
 * `--da` e `--a` sono giorni di Roma, estremi compresi. Mensile: a gennaio si rilancia con
 * un altro periodo e un altro file.
 */
import { writeFileSync } from 'node:fs';
import { getSupabaseAdmin } from '../lib/supabase/admin';
import { chiaveTelefono } from '../lib/database-enroll';
import { isChatDatabase, numeriDelGiro } from '../lib/database-bot';
import { leggiSettingsDatabase } from '../lib/database-enroll';
import { getTettiNumeri, getStatoQualitaNumeri, eHighEFuoriPausa } from '../lib/tetti-numeri';
import { giornoRoma } from '../lib/qualita-numeri';

function arg(nome: string): string | undefined {
  const a = process.argv.find((x) => x.startsWith(`--${nome}=`));
  return a ? a.slice(nome.length + 3) : undefined;
}

/** Mezzanotte di Roma del giorno `g` (YYYY-MM-DD) in ISO UTC. */
function mezzanotteRoma(g: string): string {
  // L'offset di Roma quel giorno: +01:00 d'inverno, +02:00 d'estate.
  const prova = new Date(`${g}T12:00:00Z`);
  const ore = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', hour12: false }).format(prova));
  return new Date(Date.parse(`${g}T00:00:00Z`) - (ore - 12) * 3600_000).toISOString();
}

function giornoDopo(g: string): string {
  return new Date(Date.parse(`${g}T12:00:00Z`) + 24 * 3600_000).toISOString().slice(0, 10);
}

const OPT_OUT = 'body.ilike.stop,body.ilike.%non mi interessa%,body.ilike.%non scriv%,body.ilike.%non contatt%,body.ilike.%cancellami%,body.ilike.%rimuovimi%';

async function main() {
  const da = arg('da') ?? '2026-09-01';
  const a = arg('a') ?? '2026-10-31';
  const out = arg('out') ?? `telefoni-risposto-${da}-${a}.json`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(da) || !/^\d{4}-\d{2}-\d{2}$/.test(a)) throw new Error('--da e --a nel formato YYYY-MM-DD');
  const dal = mezzanotteRoma(da);
  const al = mezzanotteRoma(giornoDopo(a));
  const supabase = getSupabaseAdmin();

  // 1. Le chat con almeno un messaggio in arrivo nel periodo (a pagine, per id), con l'ultima risposta.
  const ultimaRisposta = new Map<number, string>();
  let ultimoId = 0;
  for (;;) {
    const { data, error } = await supabase.from('messages').select('id, conversation_id, created_at')
      .eq('direction', 'in').gte('created_at', dal).lt('created_at', al).gt('id', ultimoId)
      .order('id', { ascending: true }).limit(1000);
    if (error) throw new Error(`messages: ${error.message}`);
    const righe = (data ?? []) as { id: number; conversation_id: number; created_at: string }[];
    if (righe.length === 0) break;
    for (const r of righe) {
      const prima = ultimaRisposta.get(r.conversation_id);
      if (!prima || r.created_at > prima) ultimaRisposta.set(r.conversation_id, r.created_at);
    }
    ultimoId = righe[righe.length - 1].id;
  }

  // 2. chat -> scheda del bot -> telefono.
  const idChat = [...ultimaRisposta.keys()];
  const schedaDellaChat = new Map<number, number>();
  for (let i = 0; i < idChat.length; i += 300) {
    const { data, error } = await supabase.from('conversations').select('id, lead_id').in('id', idChat.slice(i, i + 300));
    if (error) throw new Error(`conversations: ${error.message}`);
    for (const r of (data ?? []) as { id: number; lead_id: number | null }[]) if (r.lead_id != null) schedaDellaChat.set(r.id, r.lead_id);
  }
  const idSchede = [...new Set(schedaDellaChat.values())];
  const chiaveDellaScheda = new Map<number, string>();
  for (let i = 0; i < idSchede.length; i += 300) {
    const { data, error } = await supabase.from('leads').select('id, phone_e164').in('id', idSchede.slice(i, i + 300));
    if (error) throw new Error(`leads: ${error.message}`);
    for (const r of (data ?? []) as { id: number; phone_e164: string | null }[]) {
      const k = chiaveTelefono(r.phone_e164);
      if (k) chiaveDellaScheda.set(r.id, k);
    }
  }
  const perTelefono = new Map<string, string>();
  for (const [chat, quando] of ultimaRisposta) {
    const scheda = schedaDellaChat.get(chat);
    const k = scheda != null ? chiaveDellaScheda.get(scheda) : undefined;
    if (!k) continue;
    const prima = perTelefono.get(k);
    if (!prima || quando > prima) perTelefono.set(k, quando);
  }

  // 3. Esclusioni su TUTTE le chat delle schede di quelle persone (non solo quelle del periodo).
  const chiavi = [...perTelefono.keys()];
  const schedeTutte = new Map<number, string>();
  for (let i = 0; i < chiavi.length; i += 100) {
    const blocco = chiavi.slice(i, i + 100);
    const { data, error } = await supabase.from('leads').select('id, phone_e164')
      .or(blocco.map((k) => `phone_e164.like.%${k}`).join(','));
    if (error) throw new Error(`leads (persone): ${error.message}`);
    for (const r of (data ?? []) as { id: number; phone_e164: string | null }[]) {
      const k = chiaveTelefono(r.phone_e164);
      if (k && perTelefono.has(k)) schedeTutte.set(r.id, k);
    }
  }
  const chatDellaPersona = new Map<number, string>();
  const giaDatabase = new Set<string>();
  const ids = [...schedeTutte.keys()];
  for (let i = 0; i < ids.length; i += 300) {
    const { data, error } = await supabase.from('conversations').select('id, lead_id, crm_funnel').in('lead_id', ids.slice(i, i + 300));
    if (error) throw new Error(`conversations (persone): ${error.message}`);
    for (const r of (data ?? []) as { id: number; lead_id: number; crm_funnel: string | null }[]) {
      const k = schedeTutte.get(r.lead_id);
      if (!k) continue;
      chatDellaPersona.set(r.id, k);
      if (isChatDatabase(r.crm_funnel)) giaDatabase.add(k);
    }
  }
  const optOut = new Set<string>();
  const senzaWhatsapp = new Set<string>();
  const tutteLeChat = [...chatDellaPersona.keys()];
  for (let i = 0; i < tutteLeChat.length; i += 300) {
    const blocco = tutteLeChat.slice(i, i + 300);
    const o = await supabase.from('messages').select('conversation_id').in('conversation_id', blocco).eq('direction', 'in').or(OPT_OUT);
    if (o.error) throw new Error(`opt-out: ${o.error.message}`);
    for (const r of (o.data ?? []) as { conversation_id: number }[]) optOut.add(chatDellaPersona.get(r.conversation_id)!);
    const m = await supabase.from('messages').select('conversation_id').in('conversation_id', blocco).eq('twilio_error_code', 63024);
    if (m.error) throw new Error(`63024: ${m.error.message}`);
    for (const r of (m.data ?? []) as { conversation_id: number }[]) senzaWhatsapp.add(chatDellaPersona.get(r.conversation_id)!);
  }

  const telefoni = [...perTelefono.entries()]
    .filter(([k]) => !optOut.has(k) && !senzaWhatsapp.has(k) && !giaDatabase.has(k))
    // Chi ha risposto piu' di recente per primo: e' l'ordine della prenotazione.
    .sort((x, y) => (x[1] < y[1] ? 1 : x[1] > y[1] ? -1 : 0))
    .map(([telefono, ultima]) => ({ telefono, ultimaRisposta: ultima }));
  // 4. La quota: stessa impostazione e stessi numeri dell'arruolamento del pool.
  const settings = await leggiSettingsDatabase(supabase);
  const tetti = await getTettiNumeri(supabase);
  if (!tetti) throw new Error('tetti_numeri illeggibili');
  const giro = [...tetti.entries()].filter(([, t]) => t > 0).map(([n]) => (n.startsWith('whatsapp:') ? n : `whatsapp:${n}`));
  const numeri = numeriDelGiro(settings, giro, true).sort();
  const qualita = await getStatoQualitaNumeri(supabase);
  const ora = new Date();
  const oggi = giornoRoma(ora), ieri = giornoRoma(new Date(ora.getTime() - 24 * 3600_000));
  const quota = {
    attivo: settings.attivo,
    perNumero: settings.poolPerNumero,
    // `pool_quote` (titolare 30/11/2026, es. {"DB_2026_09":3,"DB_3NR_2026_10":2}): la
    // prenotazione del CRM prende da qui la quota del suo bucket. null = solo `perNumero`.
    quote: settings.poolQuote,
    numeri: numeri.map((n) => ({ numero: n, highOggi: eHighEFuoriPausa(qualita, n, oggi, ieri) })),
    origineNumeri: settings.poolNumeri ? 'pool_numeri' : settings.numeri ? 'numeri' : 'tutti i numeri con tetto > 0',
  };

  writeFileSync(out, JSON.stringify({
    quota,
    criterio: 'almeno un messaggio in arrivo al bot nel periodo (giorni di Roma, estremi compresi); fuori opt-out, 63024 e chi ha gia\' una chat DATABASE BOT',
    da, a, generatoIl: new Date().toISOString(),
    conteggi: { chatConRisposta: ultimaRisposta.size, persone: perTelefono.size, optOut: optOut.size, senzaWhatsapp: senzaWhatsapp.size, giaDatabase: giaDatabase.size, tenuti: telefoni.length },
    telefoni,
  }, null, 1));
  console.log(`quota: ${quota.perNumero} a numero su ${numeri.length} numeri (${quota.origineNumeri}): ${numeri.join(', ')}`);
  console.log(`chat con risposta ${ultimaRisposta.size}, persone ${perTelefono.size}; fuori: opt-out ${optOut.size}, 63024 ${senzaWhatsapp.size}, gia' database ${giaDatabase.size}; tenuti ${telefoni.length} -> ${out}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
