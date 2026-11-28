// Crea SOLO i 4 template video GDO con i link nuovi (titolare 28/11/2026,
// lp.feniceacademy.it/vsl-conferenza-*) e li sottomette all'approvazione WhatsApp
// via Twilio Content API, categoria UTILITY come i _v2.
//
// Uso: node --env-file=.env.local scripts/create-video-gdo-templates-v3.mjs
// (richiede TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN in env)
//
// Stampa `ENV=SID` per ciascuno: a template approvati vanno messi nelle stesse env di
// prima (VIDEO_GDO_*_SID). Fino ad allora restano i _v2, col link vecchio nel testo.
// Il template agenda e quello dell'offerta del mese non cambiano: stanno in
// scripts/create-agenda-gdo-templates.mjs.
//
// Il testo e' identico a quello dei _v2 (videoBody), cambia solo il link: vedi le note
// sulla categoria in scripts/create-agenda-gdo-templates.mjs.
const SID = process.env.TWILIO_ACCOUNT_SID;
const TOK = process.env.TWILIO_AUTH_TOKEN;
if (!SID || !TOK) throw new Error('TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN mancanti');
const auth = 'Basic ' + Buffer.from(`${SID}:${TOK}`).toString('base64');

// Testo del messaggio video: identico per tutte le varianti, cambia solo il link.
const videoBody = (link) =>
  `Ciao {{1}}, ecco il video da vedere prima del tuo appuntamento 👉 ${link}\nSono 20 minuti e servono per arrivare preparato alla call. Quando l'hai visto scrivimi FATTO qui, così lo segno`;

const TEMPLATES = [
  { key: 'VIDEO_GDO_LAVORA_SID', name: 'fenice_video_gdo_lavora_v3', video: 'https://lp.feniceacademy.it/vsl-conferenza-bx' },
  { key: 'VIDEO_GDO_NONLAVORA_SID', name: 'fenice_video_gdo_nonlavora_v3', video: 'https://lp.feniceacademy.it/vsl-conferenza-ax' },
  { key: 'VIDEO_GDO_LAVORA_FAMIGLIA_SID', name: 'fenice_video_gdo_lavora_famiglia_v3', video: 'https://lp.feniceacademy.it/vsl-conferenza-dx' },
  { key: 'VIDEO_GDO_NONLAVORA_FAMIGLIA_SID', name: 'fenice_video_gdo_nonlavora_famiglia_v3', video: 'https://lp.feniceacademy.it/vsl-conferenza-ex' },
];

for (const t of TEMPLATES) {
  const body = videoBody(t.video);

  const createRes = await fetch('https://content.twilio.com/v1/Content', {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      friendly_name: t.name,
      language: 'it',
      variables: { '1': 'Nome' },
      types: { 'twilio/text': { body } },
    }),
  });
  const created = await createRes.json();
  if (!createRes.ok) {
    console.error(t.name, 'CREATE FAILED', createRes.status, JSON.stringify(created).slice(0, 300));
    continue;
  }

  const approvalRes = await fetch(`https://content.twilio.com/v1/Content/${created.sid}/ApprovalRequests/whatsapp`, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: t.name, category: 'UTILITY' }),
  });
  const approval = await approvalRes.json();
  console.log(
    `${t.key}=${created.sid}`,
    '| approval:',
    approvalRes.ok ? (approval.whatsapp?.status ?? 'submitted') : 'FAILED ' + JSON.stringify(approval).slice(0, 200),
  );
}
