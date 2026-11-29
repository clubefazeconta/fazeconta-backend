const express = require('express');
const { randomBytes } = require('node:crypto');
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const notion = require('../notion');
const { verificarSenha } = require('../utils/senha-portal');
const { handleValidationErrors } = require('../utils/validate');

const router = express.Router();
const sessoes = new Map();
const DURACAO_SESSAO = 8 * 60 * 60 * 1000;
const MAX_SESSOES = 5000;
const COOKIE = 'fazeconta_portal';
const COOKIE_OPCOES = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production' || Boolean(process.env.RAILWAY_PUBLIC_DOMAIN),
  sameSite: 'strict',
  path: '/api/afiliadas',
};
const limitarLogin = rateLimit({ windowMs: 15 * 60_000, max: 10, skipSuccessfulRequests: true });
const limitarAcessos = rateLimit({ windowMs: 60_000, max: 20 });

function token(req) {
  return req.headers.cookie?.match(/(?:^|;\s*)fazeconta_portal=([a-f0-9]{64})(?:;|$)/)?.[1];
}

function afiliadaAtiva(pagina) {
  return pagina?.properties.Status?.status?.name === 'Afiliado';
}

function erroPortal(res, operacao) {
  console.error(`Portal de afiliadas: falha ao ${operacao}`);
  return res.status(503).json({ error: 'Serviço temporariamente indisponível.' });
}

router.use('/api/afiliadas', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.post(
  '/api/afiliadas/login',
  limitarLogin,
  [
    body('email').isString().bail().trim().isLength({ max: 200 }).isEmail(),
    body('senha').isString().isLength({ min: 1, max: 128 }),
  ],
  handleValidationErrors,
  async (req, res) => {
    try {
      const email = req.body.email.toLowerCase();
      const conta = await notion.buscarAssinantePorEmail(email);
      const hash = notion.lerTexto(conta?.properties['Senha Portal (hash)']);
      const senhaValida = await verificarSenha(req.body.senha, hash);
      if (!senhaValida || !afiliadaAtiva(conta)) {
        return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
      }

      const agora = Date.now();
      for (const [id, sessao] of sessoes) {
        if (sessao.expiraEm <= agora) sessoes.delete(id);
      }
      sessoes.delete(token(req));
      if (sessoes.size >= MAX_SESSOES) sessoes.delete(sessoes.keys().next().value);

      const id = randomBytes(32).toString('hex');
      sessoes.set(id, { contaId: conta.id, hash, expiraEm: agora + DURACAO_SESSAO });
      res.cookie(COOKIE, id, { ...COOKIE_OPCOES, maxAge: DURACAO_SESSAO });
      return res.status(204).end();
    } catch {
      return erroPortal(res, 'autenticar');
    }
  },
);

router.post('/api/afiliadas/logout', handleValidationErrors, (req, res) => {
  sessoes.delete(token(req));
  res.clearCookie(COOKIE, COOKIE_OPCOES);
  res.status(204).end();
});

router.get('/api/afiliadas/painel', async (req, res) => {
  const id = token(req);
  const sessao = sessoes.get(id);
  if (!sessao || sessao.expiraEm <= Date.now()) {
    sessoes.delete(id);
    return res.status(401).json({ error: 'Sessão expirada. Entre novamente.' });
  }

  try {
    const conta = await notion.buscarAssinantePorNotionId(sessao.contaId);
    if (
      !afiliadaAtiva(conta) ||
      notion.lerTexto(conta.properties['Senha Portal (hash)']) !== sessao.hash
    ) {
      sessoes.delete(id);
      res.clearCookie(COOKIE, COOKIE_OPCOES);
      return res.status(401).json({ error: 'Sessão expirada. Entre novamente.' });
    }
    const painel = await notion.metricasAfiliado(conta.id);
    return res.json(painel);
  } catch {
    return erroPortal(res, 'carregar o painel');
  }
});

router.post(
  '/api/afiliadas/acessos',
  limitarAcessos,
  body('codigo').isString().bail().trim().isLength({ min: 1, max: 50 }),
  handleValidationErrors,
  async (req, res) => {
    try {
      const cupom = await notion.buscarCupomValido(req.body.codigo);
      if (!cupom?.properties.Afiliado?.relation?.length) {
        return res.status(404).json({ error: 'Cupom de afiliada indisponível.' });
      }
      await notion.registrarAcessoAfiliado(cupom);
      return res.status(204).end();
    } catch {
      return erroPortal(res, 'registrar o acesso');
    }
  },
);

module.exports = router;
