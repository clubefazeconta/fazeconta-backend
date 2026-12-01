const express = require('express');
const router = express.Router();
const { body } = require('express-validator');
const notion = require('../notion');
const { sanitizarAssinante, sanitizarMembro, ROTULOS_UTM, LIMITE_UTM } = require('../utils/sanitize');
const { handleValidationErrors } = require('../utils/validate');

// ── POST /api/assinantes ───────────────────────────────────────────────────
const validarAssinante = [
  body('email').optional().isEmail().withMessage('E-mail inválido'),
  body('whats').optional().isString().isLength({ min: 10, max: 20 }).withMessage('WhatsApp inválido'),
  body('cpf').optional().isString().isLength({ min: 11, max: 14 }).withMessage('CPF inválido'),
  body('plano').optional().isIn(['exp', 'men']).withMessage('Plano inválido'),
  body('cupom').optional({ values: 'null' }).isString().isLength({ max: 50 }),
  body('utm').optional().isObject({ strict: true }),
  ...Object.keys(ROTULOS_UTM).map((campo) =>
    body(`utm.${campo}`).optional().isString().bail().isLength({ max: LIMITE_UTM }),
  ),
  body('cor_disco').optional().isString().isLength({ max: 50 }),
  body('cor_elastico').optional().isString().isLength({ max: 50 }),
];

router.post('/api/assinantes', validarAssinante, handleValidationErrors, async (req, res) => {
  try {
    const dados = sanitizarAssinante(req.body);
    if (!dados.email && !dados.whats)
      return res.status(400).json({ error: 'E-mail ou WhatsApp obrigatório.' });

    // Verificar se email já existe — nesse caso bloqueia no passo 2
    if (dados.email && req.body.checar_duplicado) {
      const existente = await notion.buscarAssinantePorEmail(dados.email);
      if (existente) {
        return res.status(409).json({
          error: 'email_duplicado',
          mensagem: 'Este e-mail já está cadastrado. Entre em contato pelo WhatsApp.',
        });
      }
    }

    dados.status = 'lead';
    dados.cupom = dados.cupom?.toUpperCase();
    delete dados.ref_afiliado;
    const resultado = await notion.upsertAssinante({ ...dados, cadastroCarrinho: true });
    if (resultado.cadastroProtegido) {
      return res.status(409).json({ error: 'Este e-mail já está cadastrado.' });
    }
    res.status(resultado.criado ? 201 : 200).json({ id: resultado.id });
  } catch (err) {
    console.error('POST /api/assinantes:', err.message);
    res.status(500).json({ error: 'Erro ao salvar dados.' });
  }
});

// ── POST /api/membros ──────────────────────────────────────────────────────
const validarMembro = [
  body('assinanteId').notEmpty().withMessage('assinanteId obrigatório'),
  body('nome').notEmpty().isString().isLength({ max: 100 }).withMessage('Nome obrigatório'),
  body('data_nascimento')
    .optional()
    .isString()
    .matches(/^\d{4}-\d{2}-\d{2}$/)
    .withMessage('Data inválida (YYYY-MM-DD)'),
  body('genero').optional().isString().isLength({ max: 30 }),
];

router.post('/api/membros', validarMembro, handleValidationErrors, async (req, res) => {
  try {
    const dados = sanitizarMembro(req.body);
    if (!dados.assinanteId) return res.status(400).json({ error: 'assinanteId obrigatório.' });
    if (!dados.nome) return res.status(400).json({ error: 'Nome obrigatório.' });

    const resultado = await notion.criarMembro(dados);
    res.status(201).json({ id: resultado.id });
  } catch (err) {
    console.error('POST /api/membros:', err.message);
    res.status(500).json({ error: 'Erro ao salvar membro.' });
  }
});

// ── GET /api/cores ─────────────────────────────────────────────────────────
router.get('/api/cores', async (_req, res) => {
  try {
    const cores = await notion.listarCores();
    res.json(cores);
  } catch (err) {
    console.error('GET /api/cores:', err.message);
    res.status(500).json({ error: 'Erro ao buscar cores.' });
  }
});

module.exports = router;
