const express = require('express');
const router = express.Router();
const crypto = require('crypto');

router.get('/api/config', (_req, res) => {
  // Gera um token derivado do WEBHOOK_SECRET para uso no fluxo de cupom 100%
  // Isso evita expor o WEBHOOK_SECRET completo no frontend
  const cupomToken = crypto
    .createHash('sha256')
    .update(process.env.WEBHOOK_SECRET + '-cupom-100')
    .digest('hex')
    .substring(0, 32);

  res.json({
    mp_public_key: process.env.MP_PUBLIC_KEY,
    cupom_token: cupomToken,
  });
});

module.exports = router;
