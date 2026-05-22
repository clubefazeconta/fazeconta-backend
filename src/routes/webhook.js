const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const {
  processarPagamentoUnico,
  processarCobrancaRecorrente,
  processarStatusAssinatura,
} = require('../services/webhook-processor');

function validarAssinaturaWebhook(req, body) {
  const xSignature = req.headers['x-signature'];
  const xRequestId = req.headers['x-request-id'];
  if (!xSignature || !xRequestId) return false;

  const parts = {};
  xSignature.split(',').forEach((part) => {
    const [key, value] = part.trim().split('=');
    parts[key] = value;
  });

  const ts = parts['ts'];
  const hash = parts['v1'];
  if (!ts || !hash) return false;

  // A1: Rejeitar webhooks com timestamp > 5 minutos (replay attack)
  const tsMs = parseInt(ts, 10) * 1000;
  if (isNaN(tsMs) || Math.abs(Date.now() - tsMs) > 5 * 60 * 1000) return false;

  const dataId = body.data?.id;
  if (!dataId) return false;

  const manifest = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  const expected = crypto
    .createHmac('sha256', process.env.WEBHOOK_SECRET)
    .update(manifest)
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected));
}

router.post('/api/mp/webhook', async (req, res) => {
  let body;
  try {
    const raw = req.body;
    body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString() : JSON.stringify(raw));
  } catch {
    return res.status(400).json({ error: 'Body inválido' });
  }

  if (!validarAssinaturaWebhook(req, body)) {
    console.error('Webhook MP: assinatura inválida');
    return res.status(401).json({ error: 'Assinatura inválida' });
  }

  res.sendStatus(200);

  try {
    console.log(`Webhook MP: type=${body.type} id=${body.data?.id}`);

    if (body.type === 'payment' && body.data?.id) {
      await processarPagamentoUnico(body.data.id);
      return;
    }

    if (body.type === 'subscription_authorized_payment' && body.data?.id) {
      await processarCobrancaRecorrente(body.data.id);
      return;
    }

    if (body.type === 'subscription_preapproval' && body.data?.id) {
      await processarStatusAssinatura(body.data.id);
      return;
    }

    // M6: Logar tipos de webhook não tratados para auditoria
    console.warn(
      `Webhook MP: tipo não tratado type=${body.type} action=${body.action || 'n/a'} id=${body.data?.id || 'n/a'}`,
    );
  } catch (err) {
    console.error('Webhook MP erro (já respondeu 200):', err.message);
  }
});

module.exports = router;
