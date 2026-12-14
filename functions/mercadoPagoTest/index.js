const {getFirestore} = require('firebase-admin/firestore');
const {defineSecret, defineString} = require('firebase-functions/params');
const {onCall, onRequest, HttpsError} = require('firebase-functions/v2/https');
const {warn} = require('firebase-functions/logger');
const {mercadoPago, validWebhook} = require('./provider');
const {createSubscription, handleEvent} = require('./subscriptions');

const accessToken = defineSecret('MERCADOPAGO_TEST_ACCESS_TOKEN');
const webhookSecret = defineSecret('MERCADOPAGO_TEST_WEBHOOK_SECRET');
const sellerId = defineString('MERCADOPAGO_TEST_SELLER_ID', {default: ''});
const applicationId = defineString('MERCADOPAGO_TEST_APPLICATION_ID', {default: ''});
const backUrl = defineString('MERCADOPAGO_TEST_BACK_URL', {default: ''});
const appReturnUrl = defineString('MERCADOPAGO_TEST_APP_PLANS_URL', {default: ''});
const opts = {region: 'southamerica-east1', minInstances: 0, maxInstances: 3, timeoutSeconds: 60};

function dependencies() {
  return {
    db: getFirestore(),
    api: mercadoPago(accessToken.value().trim()),
    settings: {sellerId: sellerId.value(), applicationId: applicationId.value(), backUrl: backUrl.value()},
  };
}

exports.criarAssinatura = onCall({...opts, secrets: [accessToken]}, async (request) => {
  try {
    return await createSubscription(dependencies(), request);
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    throw new HttpsError('unavailable', 'A assinatura de teste está indisponível.');
  }
});

exports.webhookMercadoPago = onRequest({...opts, secrets: [accessToken, webhookSecret]}, async (request, response) => {
  if (request.method === 'GET' && request.path === '/retorno') {
    response.set('Cache-Control', 'no-store');
    const destination = URL.parse(appReturnUrl.value());
    if (destination?.protocol === 'https:' && !destination.username && !destination.password) {
      return response.redirect(303, destination.href);
    }
    return response.type('text/plain').send(
      'Schema Agenda Teste. O retorno do checkout não confirma o pagamento. A confirmação é feita pela integração.',
    );
  }
  if (request.method !== 'POST') return response.status(405).end();
  const event = validWebhook(request, webhookSecret.value().trim());
  if (!event) return response.status(401).end();
  if (!['subscription_preapproval', 'subscription_authorized_payment', 'payment'].includes(event.topic)) {
    return response.status(200).end();
  }
  try {
    await handleEvent(dependencies(), event);
    return response.status(200).end();
  } catch {
    warn('Mercado Pago test event needs retry', {topic: event.topic});
    return response.status(503).end();
  }
});
