const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const notion = require('../notion');
const { handleValidationErrors } = require('../utils/validate');
const crypto = require('crypto');

const limiterRestrito = rateLimit({ windowMs: 60_000, max: 20 });

const validarCupom = [
  body('codigo').isString().isLength({ min: 1, max: 50 }).withMessage('Código inválido'),
];

router.post(
  '/api/cupons/validar',
  limiterRestrito,
  validarCupom,
  handleValidationErrors,
  async (req, res) => {
    try {
      const codigo = (req.body.codigo || '').trim().toUpperCase();
      if (!codigo) return res.status(400).json({ error: 'Código obrigatório.' });

      const cupom = await notion.buscarCupom(codigo);
      if (!cupom) return res.status(404).json({ error: 'Cupom não encontrado.' });

      const ativo = cupom.properties['Ativo']?.checkbox;
      const usosDispo = cupom.properties['Usos disponíveis']?.number;
      let descontoPct = cupom.properties['Desconto %']?.number || 0;
      // Normalizar: se o valor for menor que 1, provavelmente é fração (0.10 para 10%)
      if (descontoPct > 0 && descontoPct < 1) {
        descontoPct = descontoPct * 100;
      }
      const descricao = cupom.properties['Descrição']?.rich_text?.[0]?.text?.content || '';

      if (!ativo) return res.status(400).json({ error: 'Cupom inativo.' });
      if (usosDispo !== null && usosDispo <= 0)
        return res.status(400).json({ error: 'Cupom esgotado.' });
      if (!descontoPct) return res.status(400).json({ error: 'Cupom sem desconto configurado.' });

      res.json({ codigo, desconto_pct: descontoPct, descricao });
    } catch (err) {
      console.error('POST /api/cupons/validar:', err.message);
      res.status(500).json({ error: 'Erro ao validar cupom.' });
    }
  },
);

// Rota interna protegida para usar cupom (fluxo de 100% de desconto)
// Valida token derivado do WEBHOOK_SECRET
router.post('/api/cupons/usar', async (req, res) => {
  const internalToken = req.headers['x-internal-token'];
  const expectedToken = crypto
    .createHash('sha256')
    .update(process.env.WEBHOOK_SECRET + '-cupom-100')
    .digest('hex')
    .substring(0, 32);

  if (internalToken !== expectedToken) {
    return res.status(403).json({ error: 'Acesso negado.' });
  }

  try {
    const codigo = (req.body.codigo || '').trim().toUpperCase();
    if (!codigo) return res.status(400).json({ error: 'Código obrigatório.' });
    await notion.usarCupom(codigo);
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /api/cupons/usar:', err.message);
    res.status(500).json({ error: 'Erro ao registrar uso do cupom.' });
  }
});

module.exports = router;
