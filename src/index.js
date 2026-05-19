require('dotenv').config();

const express   = require('express');
const cors      = require('cors');
const rateLimit = require('express-rate-limit');
const notion    = require('./notion');
const mp        = require('./mp');

// ── Validação de variáveis obrigatórias ────────────────────────────────────
const REQUIRED_ENV = [
  'NOTION_TOKEN', 'NOTION_DB_ASSINANTES',
  'NOTION_DB_PAGAMENTOS', 'NOTION_DB_CUPONS', 'MP_ACCESS_TOKEN',
];
for (const key of REQUIRED_ENV) {
  if (!process.env[key]) { console.error(`❌ Variável ausente: ${key}`); process.exit(1); }
}

// ── Express ────────────────────────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 3000;

// Railway usa proxy reverso — necessário para rate limit e IPs corretos
app.set('trust proxy', 1);

function baseUrl() {
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return (process.env.ALLOWED_ORIGINS || '').split(',')[0]?.trim() || '';
}

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map(o => o.trim()).filter(Boolean);

// Adiciona automaticamente a URL do Railway nas origens permitidas
const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : null;
if (railwayDomain && !allowedOrigins.includes(railwayDomain)) {
  allowedOrigins.push(railwayDomain);
}

app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    if (allowedOrigins.length === 0 || allowedOrigins.includes(origin)) return cb(null, true);
    cb(new Error(`CORS bloqueado: ${origin}`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

app.use(rateLimit({ windowMs: 60_000, max: 100, standardHeaders: true, legacyHeaders: false }));
const limiterRestrito = rateLimit({ windowMs: 60_000, max: 20 });

// Webhook precisa do body raw
app.use('/api/mp/webhook', express.raw({ type: '*/*' }));
app.use(express.json({ limit: '50kb' }));

// ── Health ─────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ ok: true }));

// ═══════════════════════════════════════════════════════════════════════════
// ROTAS
// ═══════════════════════════════════════════════════════════════════════════

// ── GET /api/planos ────────────────────────────────────────────────────────
app.get('/api/planos', async (_req, res) => {
  try {
    res.json(await notion.listarPlanos());
  } catch (err) {
    console.error('GET /api/planos:', err.message);
    res.status(500).json({ error: 'Erro ao buscar planos.' });
  }
});

// ── POST /api/assinantes ───────────────────────────────────────────────────
app.post('/api/assinantes', limiterRestrito, async (req, res) => {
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

// ── POST /api/mp/checkout ──────────────────────────────────────────────────
// exp  → Checkout Pro (Pix, boleto, cartão) — retorna { url }
// men  → Assinatura automática              — retorna { assinatura_id, status }
// anu  → Assinatura automática (fidelidade) — retorna { assinatura_id, status }
app.post('/api/mp/checkout', limiterRestrito, async (req, res) => {
  try {
    const {
      plano, total, cupom, desconto_pct,
      urlRetorno, payerEmail, payerNome, payerCPF,
      cardToken, // obrigatório para men/anu — gerado pelo Checkout Bricks no frontend
      adultos, criancas,
    } = req.body;

    if (!plano || !payerEmail)
      return res.status(400).json({ error: 'plano e payerEmail são obrigatórios.' });
    if (!total || total < 0.01)
      return res.status(400).json({ error: 'Valor inválido.' });

    const base = urlRetorno || baseUrl();

    // ── Box Experiência: pagamento único ───────────────────────────────────
    if (plano === 'exp') {
      const preferencia = await mp.criarPreferencia({
        total, payerEmail, plano, base, cupom, adultos, criancas,
      });
      return res.json({ url: preferencia.init_point, id: preferencia.id });
    }

    // ── Mensal / Anual: assinatura automática ──────────────────────────────
    if (!cardToken)
      return res.status(400).json({ error: 'cardToken obrigatório para planos de assinatura.' });

    const assinatura = await mp.criarAssinatura({
      plano, total, payerEmail, payerNome, payerCPF, cardToken, base, cupom,
    });

    // Salva ID da assinatura no Notion imediatamente
    await notion.upsertAssinante({
      email:            payerEmail,
      nome:             payerNome,
      plano,
      status:           'aguardando_pagamento',
      id_assinatura_mp: assinatura.id,
      data_inicio:      new Date().toISOString(),
      cupom:            cupom || undefined,
    });

    return res.json({
      assinatura_id: assinatura.id,
      status:        assinatura.status,
      // Se aprovado na hora, MP retorna 'authorized'
      aprovado:      assinatura.status === 'authorized',
    });

  } catch (err) {
    console.error('POST /api/mp/checkout:', err.message);
    res.status(500).json({ error: 'Erro ao processar pagamento.' });
  }
});

// ── POST /api/mp/webhook ───────────────────────────────────────────────────
// Recebe notificações do MP para:
//   - payment (Box Experiência — pagamento único)
//   - subscription_authorized_payment (Mensal/Anual — cobrança recorrente)
app.post('/api/mp/webhook', async (req, res) => {
  res.sendStatus(200); // responde imediatamente para o MP não retentar

  try {
    const raw  = req.body;
    const body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString() : JSON.stringify(raw));

    console.log(`Webhook MP: type=${body.type} id=${body.data?.id}`);

    // ── Pagamento único (Box Experiência) ────────────────────────────────
    if (body.type === 'payment' && body.data?.id) {
      await processarPagamentoUnico(body.data.id);
      return;
    }

    // ── Cobrança recorrente (Mensal / Anual) ─────────────────────────────
    if (body.type === 'subscription_authorized_payment' && body.data?.id) {
      await processarCobrancaRecorrente(body.data.id);
      return;
    }

    // ── Mudança de status da assinatura (cancelamento, pausa, etc.) ──────
    if (body.type === 'subscription_preapproval' && body.data?.id) {
      await processarStatusAssinatura(body.data.id);
      return;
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

    const ativo       = cupom.properties['Ativo']?.checkbox;
    const usosDispo   = cupom.properties['Usos disponíveis']?.number;
    const descontoPct = cupom.properties['Desconto %']?.number || 0;
    const descricao   = cupom.properties['Descrição']?.rich_text?.[0]?.text?.content || '';

    if (!ativo)                               return res.status(400).json({ error: 'Cupom inativo.' });
    if (usosDispo !== null && usosDispo <= 0) return res.status(400).json({ error: 'Cupom esgotado.' });
    if (!descontoPct)                         return res.status(400).json({ error: 'Cupom sem desconto configurado.' });

    res.json({ codigo, desconto_pct: descontoPct, descricao });
  } catch (err) {
    console.error('POST /api/cupons/validar:', err.message);
    res.status(500).json({ error: 'Erro ao validar cupom.' });
  }
});

// ── POST /api/cupons/usar ──────────────────────────────────────────────────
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

// ── Arquivos estáticos (DEPOIS das rotas /api) ─────────────────────────────
const path = require('path');
app.use(express.static(path.join(__dirname, '../public')));

// Rota explícita para o carrinho
app.get('/carrinho', (_req, res) => {
  res.sendFile(path.join(__dirname, '../public/carrinho.html'));
});

// Qualquer outra rota serve o index.html
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

// ── 404 / Error ────────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));
app.use((err, _req, res, _next) => {
  console.error('Erro:', err.message);
  res.status(500).json({ error: 'Erro interno.' });
});

// ── Start ──────────────────────────────────────────────────────────────────
app.listen(PORT, () => console.log(`✅ Faz&Conta backend na porta ${PORT}`));

// ═══════════════════════════════════════════════════════════════════════════
// PROCESSADORES DE WEBHOOK
// ═══════════════════════════════════════════════════════════════════════════

async function processarPagamentoUnico(paymentId) {
  const dados = await mp.buscarPagamento(paymentId);
  const { status, payer, transaction_amount, metadata } = dados;

  const emailCliente = payer?.email || metadata?.email_cliente || '';
  const valor        = transaction_amount || 0;
  const plano        = metadata?.plano || 'exp';
  const cupomUsado   = metadata?.cupom || null;

  console.log(`Pagamento único #${paymentId}: ${status} | ${emailCliente} | R$${valor}`);

  // Registra ou atualiza pagamento no Notion
  const pagExistente = await notion.buscarPagamentoPorIdMP(paymentId);
  if (pagExistente) {
    await notion.atualizarStatusPagamento(pagExistente.id, status);
  } else {
    await notion.criarPagamento({ idMP: paymentId, emailCliente, valor, status, plano, cupom: cupomUsado });
  }

  // Atualiza status do assinante
  if (emailCliente) {
    const novoStatus = status === 'approved' ? 'ativo' : status;
    await notion.upsertAssinante({ email: emailCliente, status: novoStatus });
  }

  // Desconta cupom só quando aprovado
  if (status === 'approved' && cupomUsado) {
    await notion.usarCupom(cupomUsado);
  }
}

async function processarCobrancaRecorrente(invoiceId) {
  // invoice de assinatura — busca detalhes via API
  const res = await fetch(`https://api.mercadopago.com/authorized_payments/${invoiceId}`, {
    headers: { Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}` },
  });
  const invoice = await res.json();

  const status         = invoice.status;           // authorized, rejected, cancelled
  const assinaturaId   = invoice.preapproval_id;
  const valor          = invoice.transaction_amount || 0;

  // Busca dados da assinatura para pegar e-mail e plano
  const assinatura     = await mp.buscarAssinatura(assinaturaId);
  const emailCliente   = assinatura.payer_email || '';
  const plano          = assinatura.metadata?.plano || 'men';
  const cupomUsado     = assinatura.metadata?.cupom || null;

  console.log(`Cobrança recorrente #${invoiceId} (assinatura ${assinaturaId}): ${status} | ${emailCliente}`);

  // Registra cobrança no Notion (cada mensalidade = 1 linha em Pagamentos)
  const jaExiste = await notion.buscarPagamentoPorIdMP(invoiceId);
  if (jaExiste) {
    await notion.atualizarStatusPagamento(jaExiste.id, status);
  } else {
    await notion.criarPagamento({ idMP: invoiceId, emailCliente, valor, status, plano, cupom: cupomUsado });
  }

  // Incrementa meses pagos e mantém status ativo
  if (status === 'authorized') {
    await notion.upsertAssinante({
      email:            emailCliente,
      status:           'ativo',
      meses_pagos_delta: 1,
    });

    // Desconta cupom apenas na primeira cobrança
    if (cupomUsado) {
      const assinante = await notion.buscarAssinantePorEmail(emailCliente);
      const mesesPagos = assinante?.properties?.['Meses pagos']?.number || 0;
      if (mesesPagos === 1) await notion.usarCupom(cupomUsado);
    }
  }

  // Se cobrança recusada — não cancela automaticamente, apenas registra
  // Você verá no Notion e age manualmente
  if (status === 'rejected') {
    console.warn(`⚠️ Cobrança recusada para ${emailCliente} — verificar manualmente.`);
  }
}

async function processarStatusAssinatura(assinaturaId) {
  const assinatura   = await mp.buscarAssinatura(assinaturaId);
  const status       = assinatura.status;  // authorized, paused, cancelled
  const emailCliente = assinatura.payer_email || '';

  console.log(`Status assinatura ${assinaturaId}: ${status} | ${emailCliente}`);

  if (status === 'cancelled' && emailCliente) {
    await notion.upsertAssinante({ email: emailCliente, status: 'cancelado' });
  }
  if (status === 'paused' && emailCliente) {
    await notion.upsertAssinante({ email: emailCliente, status: 'inativo' });
  }
}

// ── Sanitização ────────────────────────────────────────────────────────────
function sanitizarAssinante(body) {
  return {
    nome:                   trunc(body.nome, 100),
    email:                  trunc(body.email, 200),
    whats:                  trunc(body.whats, 20),
    cpf:                    trunc(body.cpf, 14),
    plano:                  trunc(body.plano, 10),
    status:                 trunc(body.status, 30),
    endereco_rua:           trunc(body.endereco_rua   || body.rua, 200),
    endereco_numero:        trunc(body.endereco_numero || body.numero, 20),
    endereco_complemento:   trunc(body.endereco_complemento || body.complemento, 100),
    endereco_cep:           trunc(body.endereco_cep   || body.cep, 10),
    endereco_cidade:        trunc(body.endereco_cidade || body.cidade, 100),
    endereco_estado:        trunc(body.endereco_estado || body.uf, 2),
    cupom:                  trunc(body.cupom, 50),
    ref_afiliado:           trunc(body.ref_afiliado, 50),
  };
}

function trunc(val, max) {
  if (!val) return undefined;
  return String(val).trim().slice(0, max);
}
