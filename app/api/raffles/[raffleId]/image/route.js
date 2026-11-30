import { isValidRaffleId, proxyRafflesRequest } from '../../proxy.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const allowedImageTypes = new Set(['image/avif', 'image/jpeg', 'image/png', 'image/webp']);

export async function GET(request, { params }) {
  const { raffleId } = await params;
  if (!isValidRaffleId(raffleId)) {
    return Response.json({ message: 'O identificador da rifa é inválido.' }, { status: 400 });
  }

  const raffleResponse = await proxyRafflesRequest(request, { pathSegments: [raffleId] });
  if (!raffleResponse.ok) return raffleResponse;

  let payload;
  try {
    payload = await raffleResponse.json();
  } catch {
    return Response.json({ message: 'Não foi possível carregar a rifa.' }, { status: 502 });
  }

  let imageUrl;
  try {
    imageUrl = new URL(payload?.item?.image);
  } catch {
    return Response.json({ message: 'A imagem desta rifa não está disponível.' }, { status: 404 });
  }

  const isRaffleImage = /^\/raffle-images\/[0-9a-f-]{36}\.(avif|jpg|png|webp)$/i.test(imageUrl.pathname);
  if (imageUrl.protocol !== 'https:' || !imageUrl.hostname.endsWith('.cloudfront.net') || !isRaffleImage) {
    return Response.json({ message: 'A imagem desta rifa não está disponível.' }, { status: 404 });
  }

  try {
    const imageResponse = await fetch(imageUrl, {
      headers: { accept: 'image/avif,image/webp,image/png,image/jpeg' },
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    if (!imageResponse.ok) {
      return Response.json({ message: 'Não foi possível carregar a imagem da rifa.' }, { status: 502 });
    }

    const contentType = (imageResponse.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (!allowedImageTypes.has(contentType)) {
      return Response.json({ message: 'O formato da imagem da rifa não é compatível.' }, { status: 415 });
    }

    return new Response(imageResponse.body, {
      headers: {
        'content-type': contentType,
        'cache-control': 'public, max-age=300, stale-while-revalidate=3600',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch {
    return Response.json({ message: 'Não foi possível carregar a imagem da rifa.' }, { status: 502 });
  }
}