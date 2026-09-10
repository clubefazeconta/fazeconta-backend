const express = require('express');
const router = express.Router();

router.get('/api/config', (_req, res) => {
  // O cupom_token que existia aqui foi removido: ele era usado pra proteger
  // a rota interna /api/cupons/usar, mas devolvê-lo aqui — num endpoint
  // público, sem autenticação — anulava a própria proteção. Qualquer
  // visitante podia pegar o token e chamar /api/cupons/usar diretamente,
  // zerando o uso de cupons promocionais sem nunca ter pago nada.
  //
  // O uso de cupom já é decrementado com segurança direto pelo servidor,
  // sempre que um pagamento é confirmado de verdade (ver webhook-processor.js
  // e checkout.js) — o frontend nunca precisou desse token pra nada.
  res.json({
    mp_public_key: process.env.MP_PUBLIC_KEY,
  });
});

module.exports = router;
