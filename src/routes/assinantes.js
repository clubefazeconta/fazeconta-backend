const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const notion = require('../notion');
const { sanitizarAssinante } = require('../utils/sanitize');
const { handleValidationErrors } = require('../utils/validate');

const validarAssinante = [
  body('email').optional().isEmail().withMessage('E-mail inválido'),
  body('whats')
    .optional()
    .isString()
    .isLength({ min: 10, max: 20 })
    .withMessage('WhatsApp inválido'),
  body('cpf').optional().isString().isLength({ min: 11, max: 14 }).withMessage('CPF inválido'),
  body('plano').optional().isIn(['exp', 'men', 'anu']).withMessage('Plano inválido'),
];

router.post('/api/assinantes', validarAssinante, handleValidationErrors, async (req, res) => {
  try {
    const dados = sanitizarAssinante(req.body);
    if (!dados.email && !dados.whats)
      return res.status(400).json({ error: 'E-mail ou WhatsApp obrigatório.' });
    const resultado = await notion.upsertAssinante(dados);
    res.status(resultado.criado ? 201 : 200).json({ id: resultado.id });
  } catch (err) {
    console.error('POST /api/assinantes:', err.message);
    res.status(500).json({ error: 'Erro ao salvar dados.' });
  }
});

module.exports = router;
