require('dotenv').config();

const express    = require('express');
const cors       = require('cors');
const rateLimit  = require('express-rate-limit');
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');
const notion     = require('./notion');

// ── Validação de variáveis obrigatórias ────────────────────────────────────
const REQUIRED_ENV = [
  'NOTION_TOKEN',
  'NOTION_DB_ASSINANTES',
  'NOTION_DB_PAGAMENTOS',
  'NOTION_DB_CUPONS',
  'MP_ACCESS_TOKEN',
];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    console.error(`❌ Variável de ambiente obrigatória ausente: ${key}`);
    process.exit(1);
  }
}

// ── Mercado Pago ───────────────────────────────────────────────────────────
const mpClient = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN,
});

// ── Express ────────────────────────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 3000;

// CORS — aceita só as origens configuradas
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    // Permite requisições sem origin (ex: Railway health check, Postman)
    if (!origin) return cb(null, true);
    if (allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
      return cb(null, true);
    }
    cb(new Error(`CORS: origem não permitida — ${origin}`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// Rate limiting global — 100 req/min por IP
app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas requisições. Tente novamente em instantes.' },
}));

// Rate limiting restrito para rotas sensíveis — 20 req/min por IP
const limiterRestrito = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: { error: 'Muitas requisições. Tente novamente em instantes.' },
});

// Webhook do MP precisa do body raw para validar assinatura
app.use('/api/mp/webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '50kb' }));

// ── Health check ───────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ ok: true }));

// ═══════════════════════════════════════════════════════════════════════════
// ROTAS API
// ═══════════════════════════════════════════════════════════════════════════

// ── GET /api/planos ────────────────────────────────────────────────────────
app.get('/api/planos', async (_req, res) => {
  try {
    const planos = await notion.listarPlanos();
    res.json(planos);
  } catch (err) {
    console.error('GET /api/planos:', err.message);
    res.status(500).json({ error: 'Erro ao buscar planos.' });
  }
});

// ── POST /api/assinantes ───────────────────────────────────────────────────
app.post('/api/assinantes', limiterRestrito, async (req, res) => {
  try {
    const dados = sanitizarAssinante(req.body);

    if (!dados.email && !dados.whats) {
      return res.status(400).json({ error: 'E-mail ou WhatsApp obrigatório.' });
    }

    const resultado = await notion.upsertAssinante(dados);
    res.status(resultado.criado ? 201 : 200).json({ id: resultado.id });
  } catch (err) {
    console.error('POST /api/assinantes:', err.message);
    res.status(500).json({ error: 'Erro ao salvar dados.' });
  }
});

// ── POST /api/mp/checkout ──────────────────────────────────────────────────
app.post('/api/mp/checkout', limiterRestrito, async (req, res) => {
  try {
    const {
      plano, adultos, criancas, pequeninos,
      extras, precoBase, valorExtras, frete,
      total, cupom, desconto_pct,
      urlRetorno, payerEmail,
    } = req.body;

    if (!plano || !total || !payerEmail) {
      return res.status(400).json({ error: 'Campos obrigatórios: plano, total, payerEmail.' });
    }

    if (total < 0.01) {
      return res.status(400).json({ error: 'Valor inválido.' });
    }

    const nomeItem = `Faz&Conta — ${notion.planoLabel(plano)}`;
    const baseUrl  = urlRetorno || process.env.ALLOWED_ORIGINS?.split(',')[0] || '';

    const preference = new Preference(mpClient);
    const body = {
      items: [
        {
          id:          plano,
          title:       nomeItem,
          quantity:    1,
          unit_price:  parseFloat(total.toFixed(2)),
          currency_id: 'BRL',
          description: `${adultos || 1} adulto(s) + ${criancas || 1} criança(s)${cupom ? ` · Cupom: ${cupom}` : ''}`,
        },
      ],
      payer: { email: payerEmail },
      back_urls: {
        success: `${baseUrl}/obrigado?status=aprovado&plano=${plano}`,
        failure: `${baseUrl}/carrinho?status=falha&plano=${plano}`,
        pending: `${baseUrl}/obrigado?status=pendente&plano=${plano}`,
      },
      auto_return:          'approved',
      notification_url:     `${process.env.RAILWAY_PUBLIC_DOMAIN
                               ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
                               : baseUrl}/api/mp/webhook`,
      statement_descriptor: 'FAZ E CONTA',
      metadata: {
        plano, adultos, criancas, pequeninos,
        extras, cupom: cupom || null, desconto_pct: desconto_pct || 0,
        email_cliente: payerEmail,
      },
    };

    const result = await preference.create({ body });
    res.json({ url: result.init_point, id: result.id });
  } catch (err) {
    console.error('POST /api/mp/checkout:', err.message);
    res.status(500).json({ error: 'Erro ao criar preferência de pagamento.' });
  }
});

// ── POST /api/mp/webhook ───────────────────────────────────────────────────
app.post('/api/mp/webhook', async (req, res) => {
  // Responde 200 imediatamente para o MP não retentar
  res.sendStatus(200);

  try {
    const raw  = req.body;
    const body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString() : JSON.stringify(raw));

    // Só processa notificações de pagamento
    if (body.type !== 'payment' || !body.data?.id) return;

    const paymentId = body.data.id;
    const payment   = new Payment(mpClient);
    const dados     = await payment.get({ id: paymentId });

    const status      = dados.status;          // approved, rejected, pending…
    const emailCliente = dados.payer?.email || dados.metadata?.email_cliente || '';
    const valor        = dados.transaction_amount || 0;
    const plano        = dados.metadata?.plano || dados.additional_info?.items?.[0]?.id || '';
    const cupomUsado   = dados.metadata?.cupom || null;

    console.log(`Webhook MP #${paymentId}: ${status} | ${emailCliente} | R$${valor}`);

    // 1. Registra / atualiza pagamento no Notion
    const pagExistente = await notion.buscarPagamentoPorIdMP(paymentId);
    if (pagExistente) {
      await notion.atualizarStatusPagamento(pagExistente.id, status);
    } else {
      await notion.criarPagamento({
        idMP:         paymentId,
        emailCliente,
        valor,
        status,
        plano,
        cupom: cupomUsado,
      });
    }

    // 2. Atualiza status do assinante
    if (emailCliente) {
      const novoStatus = status === 'approved' ? 'ativo' : status;
      await notion.upsertAssinante({ email: emailCliente, status: novoStatus });
    }

    // 3. Desconta uso do cupom (só quando aprovado)
    if (status === 'approved' && cupomUsado) {
      await notion.usarCupom(cupomUsado);
    }

  } catch (err) {
    console.error('Webhook MP erro (já respondeu 200):', err.message);
  }
});

// ── POST /api/cupons/validar ───────────────────────────────────────────────
app.post('/api/cupons/validar', limiterRestrito, async (req, res) => {
  try {
    const codigo = (req.body.codigo || '').trim().toUpperCase();
    if (!codigo) return res.status(400).json({ error: 'Código obrigatório.' });

    const cupom = await notion.buscarCupom(codigo);
    if (!cupom) return res.status(404).json({ error: 'Cupom não encontrado.' });

    const ativo        = cupom.properties['Ativo']?.checkbox;
    const usosDispo    = cupom.properties['Usos disponíveis']?.number;
    const descontoPct  = cupom.properties['Desconto %']?.number || 0;
    const descricao    = cupom.properties['Descrição']?.rich_text?.[0]?.text?.content || '';

    if (!ativo)                             return res.status(400).json({ error: 'Cupom inativo.' });
    if (usosDispo !== null && usosDispo <= 0) return res.status(400).json({ error: 'Cupom esgotado.' });
    if (!descontoPct)                       return res.status(400).json({ error: 'Cupom sem desconto configurado.' });

    res.json({ codigo, desconto_pct: descontoPct, descricao });
  } catch (err) {
    console.error('POST /api/cupons/validar:', err.message);
    res.status(500).json({ error: 'Erro ao validar cupom.' });
  }
});

// ── POST /api/cupons/usar ──────────────────────────────────────────────────
// Chamada quando pagamento é 100% desconto (cupom total)
app.post('/api/cupons/usar', limiterRestrito, async (req, res) => {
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

// ── 404 catch-all ──────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

// ── Error handler ──────────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('Erro não tratado:', err.message);
  res.status(500).json({ error: 'Erro interno.' });
});

// ── Start ──────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ Faz&Conta backend rodando na porta ${PORT}`);
});

// ── Sanitização ────────────────────────────────────────────────────────────
function sanitizarAssinante(body) {
  return {
    nome:                   truncar(body.nome, 100),
    email:                  truncar(body.email, 200),
    whats:                  truncar(body.whats, 20),
    cpf:                    truncar(body.cpf, 14),
    plano:                  truncar(body.plano, 10),
    status:                 truncar(body.status, 30),
    endereco_rua:           truncar(body.endereco_rua || body.rua, 200),
    endereco_numero:        truncar(body.endereco_numero || body.numero, 20),
    endereco_complemento:   truncar(body.endereco_complemento || body.complemento, 100),
    endereco_cep:           truncar(body.endereco_cep || body.cep, 10),
    endereco_cidade:        truncar(body.endereco_cidade || body.cidade, 100),
    endereco_estado:        truncar(body.endereco_estado || body.uf, 2),
    cupom:                  truncar(body.cupom, 50),
    ref_afiliado:           truncar(body.ref_afiliado, 50),
  };
}

function truncar(val, max) {
  if (!val) return undefined;
  return String(val).trim().slice(0, max);
}
