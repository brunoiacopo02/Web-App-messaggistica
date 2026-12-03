import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import {
  eAnteprima,
  linkWhatsapp,
  paginaInesistente,
  paginaScaduta,
  statoLink,
  tokenValido,
} from '@/lib/test-video-orario';
import { leggiConfigTestVideo } from '@/lib/test-video-orario-io';
import { notaVideoAlleConferme, notaVisto } from '@/lib/test-video-orario-note';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Il link a scadenza del test «video all'orario scelto» (lib/test-video-orario.ts).
// Valido: reindirizza alla pagina del video (vsl-conferenza-*) e segna l'apertura.
// Scaduto: pagina gentile «link scaduto, scrivi a Marta». Pubblico (proxy.ts).
// Le anteprime di WhatsApp (e gli altri robot) non contano come aperture.

function html(body: string, status: number): NextResponse {
  return new NextResponse(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}

type RigaLink = {
  token: string;
  conversation_id: number;
  destinazione: string;
  scade_at: string;
  creato_at: string;
  aperto_at: string | null;
  aperture: number | null;
  aperture_scaduto: number | null;
};

export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  if (!tokenValido(token)) return html(paginaInesistente(), 404);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = getSupabaseAdmin() as unknown as { from: (t: string) => any };
  let riga: RigaLink | null = null;
  try {
    const { data } = await supabase.from('video_link')
      .select('token, conversation_id, destinazione, scade_at, creato_at, aperto_at, aperture, aperture_scaduto')
      .eq('token', token).maybeSingle();
    riga = (data as RigaLink | null) ?? null;
  } catch {
    riga = null;
  }

  const nowMs = Date.now();
  const stato = statoLink(riga, nowMs);
  if (!riga || stato === 'inesistente') return html(paginaInesistente(), 404);

  const anteprima = eAnteprima(req.headers.get('user-agent'));
  const adesso = new Date(nowMs).toISOString();

  if (stato === 'scaduto') {
    if (!anteprima) {
      try {
        await supabase.from('video_link').update({ aperture_scaduto: (riga.aperture_scaduto ?? 0) + 1 } as never).eq('token', token);
        await supabase.from('event_log').insert({
          type: 'video_link_scaduto_aperto',
          payload: { conversationId: riga.conversation_id, token } as never,
          message: `[test-video] conv ${riga.conversation_id}: il lead ha aperto un link scaduto`,
          level: 'info',
        });
      } catch { /* diagnostica */ }
    }
    let wa: string | null = null;
    try {
      const { data: conv } = await supabase.from('conversations').select('wa_number').eq('id', riga.conversation_id).maybeSingle();
      wa = linkWhatsapp((conv as { wa_number?: string | null } | null)?.wa_number ?? null);
    } catch { /* senza bottone */ }
    const durata = (Date.parse(riga.scade_at) - Date.parse(riga.creato_at)) / 3600_000;
    const ore = Number.isFinite(durata) && durata > 0 ? Math.round(durata * 2) / 2 : (await leggiConfigTestVideo(supabase, nowMs)).scadenzaOre;
    return html(paginaScaduta({ scadenzaOre: ore, wa }), 410);
  }

  if (!anteprima) {
    try {
      await supabase.from('video_link')
        .update({ aperture: (riga.aperture ?? 0) + 1, ultimo_aperto_at: adesso, ...(riga.aperto_at ? {} : { aperto_at: adesso }) } as never)
        .eq('token', token);
      if (!riga.aperto_at) {
        await supabase.from('event_log').insert({
          type: 'video_link_aperto',
          payload: { conversationId: riga.conversation_id, token } as never,
          message: `[test-video] conv ${riga.conversation_id}: il lead ha aperto il link del video`,
          level: 'info',
        });
        // Le Conferme: «✅ VIDEO SÌ» (una volta per chat, anche se poi scrive FATTO).
        const { data: conv } = await supabase.from('conversations').select('crm_lead_id').eq('id', riga.conversation_id).maybeSingle();
        await notaVideoAlleConferme(supabase, {
          conversationId: riga.conversation_id,
          crmLeadId: (conv as { crm_lead_id?: string | null } | null)?.crm_lead_id ?? null,
          testo: notaVisto(nowMs, 'link'),
          unaVolta: 'si',
        });
      }
    } catch { /* il redirect parte comunque */ }
  }
  return NextResponse.redirect(riga.destinazione, { status: 302, headers: { 'cache-control': 'no-store' } });
}
