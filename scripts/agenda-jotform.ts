// AGENDA JOTFORM A MANO: stesso giro del cron /api/cron/agenda-jotform.
//
// Uso (dal repo del bot, con JOTFORM_API_KEY nel file env):
//   bun --env-file=.env.local scripts/agenda-jotform.ts            prova a vuoto: legge il form e dice cosa cambierebbe
//   bun --env-file=.env.local scripts/agenda-jotform.ts --esegui   scrive davvero (anche a interruttore spento), rilegge e registra in event_log
//   ... --ora=2026-12-31T21:00:00+01:00                            calcola come se fosse quell'istante (solo prova a vuoto)
//
// I giorni chiusi si leggono da app_settings se ci sono le env di Supabase, altrimenti
// vale il default di giorni-chiusi.ts. La chiave non viene mai stampata.
import { GIORNI_CHIUSI_DEFAULT, aggiornaGiorniChiusi } from '@/lib/giorni-chiusi';
import { eseguiAgendaJotform, leggiCampo, leggiSlot, registraEsito } from '@/lib/agenda-jotform-sync';
import { calcolaAgendaJotform, campiCambiati, descriviConfig, differenzeSlot, oggiRoma } from '@/lib/agenda-jotform';

const esegui = process.argv.includes('--esegui');
const oraArg = process.argv.find((a) => a.startsWith('--ora='))?.slice(6);
const now = oraArg ? new Date(oraArg) : new Date();
if (Number.isNaN(now.getTime())) throw new Error('--ora non valida');
if (esegui && oraArg) throw new Error('--ora vale solo per la prova a vuoto');

const apiKey = process.env.JOTFORM_API_KEY?.trim();
if (!apiKey) throw new Error('JOTFORM_API_KEY mancante');

let supabase: ReturnType<typeof import('@/lib/supabase/admin').getSupabaseAdmin> | null = null;
let gc = GIORNI_CHIUSI_DEFAULT;
if (process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.NEXT_PUBLIC_SUPABASE_URL) {
  const { getSupabaseAdmin } = await import('@/lib/supabase/admin');
  supabase = getSupabaseAdmin();
  gc = await aggiornaGiorniChiusi(supabase);
  console.log('giorni chiusi da app_settings:', JSON.stringify(gc));
} else {
  console.log('giorni chiusi: default del codice (niente env Supabase)');
}

const calc = calcolaAgendaJotform(now, gc);
console.log(`adesso (Roma): ${new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', dateStyle: 'full', timeStyle: 'short' }).format(now)}`);
console.log(`giorni del bot: ${calc.days.day1.label} e ${calc.days.day2.label}${calc.days.soloMattina.length ? ` (solo mattina: ${calc.days.soloMattina.join(', ')})` : ''}`);

if (!esegui) {
  const prima = await leggiCampo(apiKey);
  console.log('\nPRIMA (form vero):\n  ' + descriviConfig(prima).split(' | ').join('\n  '));
  console.log('DOPO (calcolato):\n  ' + descriviConfig(calc.config).split(' | ').join('\n  '));
  const cambiati = campiCambiati(prima, calc.config);
  console.log(`\ncampi che cambierebbero: ${cambiati.length ? cambiati.join(', ') : 'nessuno'}`);
  const da = oggiRoma(new Date());
  const a = new Date(Date.parse(`${calc.days.day2.date}T12:00:00Z`) + 10 * 86_400_000).toISOString().slice(0, 10);
  const slot = await leggiSlot(da, a > da ? a : da);
  console.log('\nslot che il form offre ADESSO:');
  for (const [d, ore] of Object.entries(slot)) console.log(`  ${d}: ${Object.keys(ore).join(' ')}`);
  console.log('slot attesi dopo l\'aggiornamento:');
  for (const [d, ore] of Object.entries(calc.slotAttesi)) console.log(`  ${d}: ${ore.join(' ')}`);
  const diff = differenzeSlot(calc.slotAttesi, slot);
  console.log(`differenze form di adesso → atteso: ${diff.length ? diff.join('; ') : 'nessuna'}`);
  console.log('\nPROVA A VUOTO: niente scritto. Per scrivere: --esegui');
  process.exit(0);
}

const esito = await eseguiAgendaJotform({ apiKey, now, gc, scrivi: true });
console.log(JSON.stringify({ stato: esito.stato, giorni: esito.giorni, cambiati: esito.cambiati, slotDiff: esito.slotDiff, ripristinata: esito.ripristinata, errore: esito.errore }, null, 2));
if (supabase) await registraEsito(supabase, esito, 'script');
process.exit(esito.stato === 'errore' ? 1 : 0);
