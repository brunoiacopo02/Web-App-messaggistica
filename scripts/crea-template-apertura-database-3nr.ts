/* eslint-disable @typescript-eslint/no-explicit-any */
// Crea l'apertura DEDICATA ai pool 3NR (titolare 30/11/2026, lib/database-bot.ts:
// `testoApertura3nr`, PULSANTI_3NR) su OGNI account Twilio da cui il bot manda e ne chiede
// l'approvazione a Meta come MARKETING, come le cinque aperture database. Un account = una WABA:
//   principale -> 3199, 8061;  slot 2 -> 0047;  slot 3 -> 8718, 2245, 2508
// Il SID dell'account principale va in DATABASE_OPENING_SID_3NR: gli altri account lo
// ritrovano per nome (lib/template-account.ts), quindi il friendly_name e' lo STESSO ovunque.
// Stessa forma delle aperture database: quick-reply con il fallback di testo.
//
// Idempotente: se il nome esiste gia' non lo ricrea; se manca solo la richiesta di
// approvazione, la manda. Senza argomenti stampa e basta; --invia crea e chiede
// l'approvazione; --stato stampa SID e stato su ogni account (e' il controllo da fare
// prima di accendere `pool_3nr_attivo`: "approved" su TUTTI e tre).
//
// `--domanda` (titolare 30/11/2026): la seconda apertura 3NR per il test A/B, SENZA
// pulsanti (solo testo, domanda aperta): `fenice_apertura_database_3nr_domanda_v1`, il SID
// del principale va in DATABASE_OPENING_SID_3NR_DOMANDA.
//
// Uso: bun --env-file="<percorso>/.env.local" scripts/crea-template-apertura-database-3nr.ts [--domanda] [--invia|--stato]
import {
  NOME_TEMPLATE_DATABASE_3NR, NOME_TEMPLATE_DATABASE_3NR_DOMANDA, PULSANTI_3NR, testoApertura3nr, testoApertura3nrDomanda,
} from '../lib/database-bot';

const DOMANDA = process.argv.includes('--domanda');
const NAME = DOMANDA ? NOME_TEMPLATE_DATABASE_3NR_DOMANDA : NOME_TEMPLATE_DATABASE_3NR;
const BODY = DOMANDA ? testoApertura3nrDomanda('{{1}}') : testoApertura3nr('{{1}}');
// Niente prezzi, cifre, offerte o "se ti va": il controllo e' sul testo vero.
if (/\d|euro|€|black|offert|sconto|gratis|se ti va|se ti convince/i.test(BODY.replace('{{1}}', ''))) {
  throw new Error('il testo contiene cifre, prezzi, offerte o una chiusura non presunta');
}
const ACTIONS = DOMANDA ? [] : [
  { id: 'db3nr_riprendiamo', title: PULSANTI_3NR[0] },
  { id: 'db3nr_nuovo', title: PULSANTI_3NR[1] },
  { id: 'db_non_interessa', title: PULSANTI_3NR[2] },
];
if (ACTIONS.some((a) => a.title.length > 20)) throw new Error('titolo di un pulsante oltre 20 caratteri');

const ACCOUNT: { etichetta: string; sid?: string; token?: string }[] = [
  { etichetta: 'principale', sid: process.env.TWILIO_ACCOUNT_SID, token: process.env.TWILIO_AUTH_TOKEN },
  { etichetta: 'slot 2', sid: process.env.TWILIO_ACCOUNT_SID_2, token: process.env.TWILIO_AUTH_TOKEN_2 },
  { etichetta: 'slot 3', sid: process.env.TWILIO_ACCOUNT_SID_3, token: process.env.TWILIO_AUTH_TOKEN_3 },
];
const BASE = 'https://content.twilio.com/v1/Content';
const invia = process.argv.includes('--invia');
const soloStato = process.argv.includes('--stato');

async function trovaPerNome(auth: string): Promise<string | null> {
  let url: string | null = `${BASE}?PageSize=50`;
  while (url) {
    const r: Response = await fetch(url, { headers: { Authorization: auth } });
    if (!r.ok) throw new Error(`LIST ${r.status}`);
    const j: any = await r.json();
    const c = (j.contents ?? []).find((x: any) => x.friendly_name === NAME);
    if (c) return String(c.sid);
    url = j.meta?.next_page_url ?? null;
  }
  return null;
}

async function stato(sid: string, auth: string): Promise<string> {
  const r = await fetch(`${BASE}/${sid}/ApprovalRequests`, { headers: { Authorization: auth } });
  const j: any = await r.json();
  return j?.whatsapp ? `${j.whatsapp.status} (${j.whatsapp.category})${j.whatsapp.rejection_reason ? ` - ${j.whatsapp.rejection_reason}` : ''}` : 'nessuna richiesta';
}

console.log(`nome:     ${NAME}\ntesto:    ${BODY}\npulsanti: ${ACTIONS.map((a) => a.title).join(' | ') || '(nessuno)'}\n`);
if (!invia && !soloStato) {
  console.log('Prova: nessun invio. --invia per creare e chiedere l\'approvazione MARKETING, --stato per lo stato.');
  process.exit(0);
}

let approvati = 0;
for (const a of ACCOUNT) {
  if (!a.sid || !a.token || a.sid.includes('SENSITIVE') || a.token.includes('SENSITIVE')) {
    console.log(`[${a.etichetta}] credenziali mancanti o mascherate: SALTATO`);
    continue;
  }
  const auth = 'Basic ' + Buffer.from(`${a.sid}:${a.token}`).toString('base64');
  try {
    let sid = await trovaPerNome(auth);
    if (soloStato) {
      const st = sid ? await stato(sid, auth) : null;
      if (st?.startsWith('approved')) approvati++;
      console.log(`[${a.etichetta}] ${sid ?? 'non esiste'}${st ? `: ${st}` : ''}`);
      continue;
    }
    if (sid) {
      console.log(`[${a.etichetta}] esiste gia': ${sid}`);
    } else {
      const r = await fetch(BASE, {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          friendly_name: NAME, language: 'it', variables: { '1': 'Giulia' },
          types: DOMANDA
            ? { 'twilio/text': { body: BODY } }
            : { 'twilio/quick-reply': { body: BODY, actions: ACTIONS }, 'twilio/text': { body: BODY } },
        }),
      });
      const j: any = await r.json();
      if (!r.ok) throw new Error(`CREATE ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
      sid = String(j.sid);
      console.log(`[${a.etichetta}] creato: ${sid}`);
    }
    const prima = await stato(sid, auth);
    if (prima === 'nessuna richiesta' || prima.startsWith('unsubmitted')) {
      const r = await fetch(`${BASE}/${sid}/ApprovalRequests/whatsapp`, {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: NAME, category: 'MARKETING' }),
      });
      if (!r.ok) throw new Error(`APPROVAL ${r.status}: ${(await r.text()).slice(0, 300)}`);
    }
    console.log(`[${a.etichetta}] approvazione: ${await stato(sid, auth)}`);
  } catch (e) {
    console.log(`[${a.etichetta}] ERRORE: ${(e as Error).message}`);
  }
}
if (soloStato) {
  console.log(approvati === ACCOUNT.length
    ? `\nApprovato su TUTTI gli account: ${DOMANDA ? 'la variante domanda puo\' entrare nel giro (env DATABASE_OPENING_SID_3NR_DOMANDA)' : 'si puo\' accendere `pool_3nr_attivo`'}.`
    : `\nApprovato su ${approvati} account su ${ACCOUNT.length}: \`pool_3nr_attivo\` resta spento.`);
}
