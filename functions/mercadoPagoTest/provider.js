const {createHmac, timingSafeEqual} = require('node:crypto');

const id = (value) => typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value)
  ? value : '';

function numberId(value) {
  const candidate = Number.isSafeInteger(value) ? String(value) : value;
  return typeof candidate === 'string' && /^[1-9]\d{0,19}$/.test(candidate) ? candidate : '';
}

function cents(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(String(value));
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
}

class ProviderError extends Error {
  constructor(status) {
    super('Mercado Pago request failed');
    this.status = status;
  }
}

function mercadoPago(token, fetchImpl = fetch) {
  return async (path, payload, requestId, method = payload ? 'POST' : 'GET') => {
    if (!token) throw new ProviderError(401);
    const response = await fetchImpl(new URL(path, 'https://api.mercadopago.com'), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload && {'Content-Type': 'application/json'}),
        ...(requestId && {'X-Idempotency-Key': requestId}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(9000),
    });
    if (!response.ok) throw new ProviderError(response.status);
    return response.json();
  };
}

async function verifiedSeller(api, settings) {
  const sellerId = numberId(settings.sellerId);
  if (!sellerId || !numberId(settings.applicationId)) return '';
  const profile = await api('/users/me');
  return numberId(profile.id) === sellerId && profile.site_id === 'MLB' &&
    Array.isArray(profile.tags) && profile.tags.includes('test_user') ? sellerId : '';
}

function checkoutUrl(value, subscriptionId) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://www.mercadopago.com.br' &&
        url.pathname === '/subscriptions/checkout' &&
        !url.username && !url.password && !url.hash &&
        url.searchParams.getAll('preapproval_id').length === 1 &&
        url.searchParams.get('preapproval_id') === subscriptionId) return url.href;
  } catch {
    // Ignore an invalid provider URL.
  }
  return '';
}

function validWebhook(request, secret) {
  if (request.method !== 'POST' || !secret) return null;
  const url = new URL(request.originalUrl ?? request.url, 'https://localhost');
  const resource = url.searchParams.get('data.id');
  const requestId = request.get('x-request-id');
  if (url.searchParams.getAll('data.id').length !== 1 || !id(resource) ||
      !requestId || !/^[\w.-]{1,128}$/.test(requestId)) return null;
  const signature = request.get('x-signature') ?? '';
  const parts = [...signature.matchAll(/(?:^|,)\s*(ts|v1)=([^,]+)\s*/g)];
  const ts = parts.filter((match) => match[1] === 'ts');
  const hash = parts.filter((match) => match[1] === 'v1');
  if (ts.length !== 1 || hash.length !== 1 || !/^\d{10,13}$/.test(ts[0][2].trim()) ||
      !/^[a-f0-9]{64}$/i.test(hash[0][2].trim())) return null;
  const manifest = `id:${resource.toLowerCase()};request-id:${requestId};ts:${ts[0][2].trim()};`;
  const expected = createHmac('sha256', secret).update(manifest).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash[0][2].trim(), 'hex'))) return null;
  if (String(request.body?.data?.id ?? '').toLowerCase() !== resource.toLowerCase()) return null;
  return {resource, topic: request.body?.type};
}

module.exports = {id, numberId, cents, ProviderError, mercadoPago, verifiedSeller, checkoutUrl, validWebhook};
