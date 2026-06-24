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

  // DEBUG: Logar headers para investigação
  console.log('[WEBHOOK-DEBUG] Headers:', {
    'x-signature': xSignature,
    'x-request-id': xRequestId,
  });

  if (!xSignature || !xRequestId) {
    console.warn('[WEBHOOK-DEBUG] Headers faltando');
    return false;
  }

  const parts = {};
  xSignature.split(',').forEach((part) => {
    const [key, value] = part.trim().split('=');
    parts[key] = value;
  });

  const ts = parts['ts'];
  const hash = parts['v1'];

  console.log('[WEBHOOK-DEBUG] Partes da assinatura:', { ts, hash });

  if (!ts || !hash) {
    console.warn('[WEBHOOK-DEBUG] ts ou hash faltando');
    return false;
  }

  // A1: Rejeitar webhooks com timestamp > 5 minutos (replay attack)
  const tsMs = parseInt(ts, 10) * 1000;
  const now = Date.now();
  const diff = Math.abs(now - tsMs);
  console.log('[WEBHOOK-DEBUG] Timestamp check:', { tsMs, now, diff, maxDiff: 5 * 60 * 1000 });

  if (isNaN(tsMs) || diff > 5 * 60 * 1000) {
    console.warn('[WEBHOOK-DEBUG] Timestamp inválido ou muito antigo');
    return false;
  }

  const dataId = body.data?.id;
  if (!dataId) {
    console.warn('[WEBHOOK-DEBUG] data.id faltando');
    return false;
  }

  const manifest = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  console.log('[WEBHOOK-DEBUG] Manifest:', manifest);

  const expected = crypto
    .createHmac('sha256', process.env.WEBHOOK_SECRET)
    .update(manifest)
    .digest('hex');

  console.log('[WEBHOOK-DEBUG] Hash comparison:', {
    received: hash,
    expected,
    match: hash === expected,
  });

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
    console.error('[WEBHOOK] Assinatura inválida - possível ataque');
    return res.status(401).json({ error: 'Assinatura inválida' });
  }

  console.log(`[WEBHOOK] Webhook recebido - type=${body.type} action=${body.action || 'n/a'} id=${body.data?.id || 'n/a'}`);
  res.sendStatus(200);

  try {
    if (body.type === 'payment' && body.data?.id) {
      console.log(`[WEBHOOK] Processando pagamento único - id=${body.data.id}`);
      await processarPagamentoUnico(body.data.id);
      return;
    }

    if (body.type === 'subscription_authorized_payment' && body.data?.id) {
      console.log(`[WEBHOOK] Processando cobrança recorrente - id=${body.data.id}`);
      await processarCobrancaRecorrente(body.data.id);
      return;
    }

    if (body.type === 'subscription_preapproval' && body.data?.id) {
      console.log(`[WEBHOOK] Processando status assinatura - id=${body.data.id}`);
      await processarStatusAssinatura(body.data.id);
      return;
    }

    // M6: Logar tipos de webhook não tratados para auditoria
    console.warn(
      `[WEBHOOK] Tipo não tratado - type=${body.type} action=${body.action || 'n/a'} id=${body.data?.id || 'n/a'}`,
    );
  } catch (err) {
    console.error(`[WEBHOOK] Erro no processamento - type=${body.type} erro=${err.message}`);
  }
});

module.exports = router;
