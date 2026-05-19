const { Client } = require('@notionhq/client');

const notion = new Client({ auth: process.env.NOTION_TOKEN });

const DB = {
  assinantes: process.env.NOTION_DB_ASSINANTES,
  pagamentos: process.env.NOTION_DB_PAGAMENTOS,
  cupons:     process.env.NOTION_DB_CUPONS,
};

// ── Helpers ────────────────────────────────────────────────────────────────

function txt(value)    { return { rich_text: [{ text: { content: String(value || '') } }] }; }
function titulo(value) { return { title:     [{ text: { content: String(value || '') } }] }; }
function num(value)    { return { number: parseFloat(value) || 0 }; }
function sel(value)    { return { select: { name: String(value || '') } }; }
function email(value)  { return { email: String(value || '') }; }
function phone(value)  { return { phone_number: String(value || '') }; }
function check(value)  { return { checkbox: Boolean(value) }; }
function date(value)   { return { date: { start: value || new Date().toISOString() } }; }

// ── Assinantes ─────────────────────────────────────────────────────────────

/**
 * Busca assinante pelo e-mail.
 * Retorna o objeto Notion ou null.
 */
async function buscarAssinantePorEmail(emailValue) {
  const res = await notion.databases.query({
    database_id: DB.assinantes,
    filter: {
      property: 'Email',
      email: { equals: emailValue },
    },
    page_size: 1,
  });
  return res.results[0] || null;
}

/**
 * Cria ou atualiza um assinante.
 * Se já existir (mesmo e-mail), faz merge dos campos fornecidos.
 * Retorna { id, criado: bool }
 */
async function upsertAssinante(dados) {
  const {
    nome, email: emailValue, whats, cpf, plano, status,
    endereco_rua, endereco_numero, endereco_complemento,
    endereco_cep, endereco_cidade, endereco_estado,
    cupom, ref_afiliado,
  } = dados;

  // Monta propriedades — só inclui o que foi enviado
  const props = {};

  if (nome)               props['Nome']          = titulo(nome);
  if (emailValue)         props['Email']         = email(emailValue);
  if (whats)              props['WhatsApp']       = phone(whats);
  if (cpf)                props['CPF']            = txt(cpf);
  if (plano)              props['Plano']          = sel(planoLabel(plano));
  if (status)             props['Status']         = sel(statusLabel(status));
  if (endereco_rua)       props['Endereço']       = txt(endereco_rua);
  if (endereco_numero)    props['Numero']         = txt(endereco_numero);
  if (endereco_complemento) props['Complemento'] = txt(endereco_complemento);
  if (endereco_cep)       props['CEP']            = txt(endereco_cep);
  if (endereco_cidade)    props['Cidade']         = txt(endereco_cidade);
  if (endereco_estado)    props['Estado']         = txt(endereco_estado);
  if (cupom)              props['Cupom']          = txt(cupom);
  if (ref_afiliado)       props['Ref Afiliado']   = txt(ref_afiliado);

  const existente = emailValue ? await buscarAssinantePorEmail(emailValue) : null;

  if (existente) {
    // Não regride status (ex: ativo não volta pra lead)
    if (status && !podeAtualizarStatus(existente, status)) {
      delete props['Status'];
    }
    await notion.pages.update({ page_id: existente.id, properties: props });
    return { id: existente.id, criado: false };
  }

  const page = await notion.pages.create({
    parent: { database_id: DB.assinantes },
    properties: props,
  });
  return { id: page.id, criado: true };
}

/**
 * Atualiza status do assinante diretamente pelo ID da página Notion.
 */
async function atualizarStatusAssinante(pageId, status) {
  await notion.pages.update({
    page_id: pageId,
    properties: { 'Status': sel(statusLabel(status)) },
  });
}

// ── Pagamentos ─────────────────────────────────────────────────────────────

async function criarPagamento(dados) {
  const { idMP, emailCliente, valor, status, plano, cupom } = dados;

  await notion.pages.create({
    parent: { database_id: DB.pagamentos },
    properties: {
      'ID MP':   titulo(String(idMP || '')),
      'E-mail':  email(emailCliente || ''),
      'Valor':   num(valor),
      'Status':  sel(statusPagamentoLabel(status)),
      'Plano':   sel(planoLabel(plano)),
      'Cupom':   txt(cupom || ''),
      'Data':    date(new Date().toISOString()),
    },
  });
}

async function buscarPagamentoPorIdMP(idMP) {
  const res = await notion.databases.query({
    database_id: DB.pagamentos,
    filter: {
      property: 'ID MP',
      title: { equals: String(idMP) },
    },
    page_size: 1,
  });
  return res.results[0] || null;
}

async function atualizarStatusPagamento(pageId, status) {
  await notion.pages.update({
    page_id: pageId,
    properties: { 'Status': sel(statusPagamentoLabel(status)) },
  });
}

// ── Cupons ─────────────────────────────────────────────────────────────────

async function buscarCupom(codigo) {
  const res = await notion.databases.query({
    database_id: DB.cupons,
    filter: {
      property: 'Código',
      title: { equals: codigo.toUpperCase() },
    },
    page_size: 1,
  });
  return res.results[0] || null;
}

async function usarCupom(codigo) {
  const cupom = await buscarCupom(codigo);
  if (!cupom) return;

  const usosDispProp = cupom.properties['Usos disponíveis'];
  const usosDispo = usosDispProp?.number ?? null;

  if (usosDispo !== null && usosDispo > 0) {
    const novoUsos = usosDispo - 1;
    await notion.pages.update({
      page_id: cupom.id,
      properties: {
        'Usos disponíveis': num(novoUsos),
        ...(novoUsos === 0 ? { 'Ativo': check(false) } : {}),
      },
    });
  }
}

// ── Planos ─────────────────────────────────────────────────────────────────

async function listarPlanos() {
  // Retorna planos estáticos — edite aqui para mudar preços sem redeploy
  // Ou crie um DB "Planos" no Notion e leia de lá
  return [
    {
      codigo:      'exp',
      nome:        'Box Experiência',
      preco:       199.80,
      preco_promo: null,
      frete:       8.00,
      frete_gratis: false,
    },
    {
      codigo:      'men',
      nome:        'Box Mensal',
      preco:       169.00,
      preco_promo: null,
      frete:       8.00,
      frete_gratis: false,
    },
    {
      codigo:      'anu',
      nome:        'Box Anual',
      preco:       149.00,
      preco_promo: null,
      frete:       0,
      frete_gratis: true,
    },
  ];
}

// ── Labels ─────────────────────────────────────────────────────────────────

function planoLabel(codigo) {
  const map = { exp: 'Experiência', men: 'Mensal', anu: 'Anual' };
  return map[codigo] || codigo;
}

function statusLabel(status) {
  const map = {
    lead:                 'Lead',
    aguardando_pagamento: 'Lead',
    ativo:                'Ativo',
    cancelado:            'Cancelado',
    inativo:              'Inativo',
    follow_up_exp:        'Follow up Exp',
  };
  return map[status] || status;
}

function statusPagamentoLabel(status) {
  const map = {
    pending:    'Pendente',
    approved:   'Aprovado',
    rejected:   'Recusado',
    refunded:   'Reembolsado',
    cancelled:  'Recusado',
    in_process: 'Pendente',
  };
  return map[status] || 'Pendente';
}

// Impede regressão de status (ex: ativo não volta pra lead)
const HIERARQUIA = ['Lead', 'Follow up Exp', 'Ativo', 'Inativo', 'Cancelado'];
function podeAtualizarStatus(paginaExistente, novoStatus) {
  const atual = paginaExistente.properties?.Status?.select?.name || '';
  const novo  = statusLabel(novoStatus);
  const iAtual = HIERARQUIA.indexOf(atual);
  const iNovo  = HIERARQUIA.indexOf(novo);
  if (iAtual === -1 || iNovo === -1) return true;
  return iNovo > iAtual;
}

module.exports = {
  buscarAssinantePorEmail,
  upsertAssinante,
  atualizarStatusAssinante,
  criarPagamento,
  buscarPagamentoPorIdMP,
  atualizarStatusPagamento,
  buscarCupom,
  usarCupom,
  listarPlanos,
  planoLabel,
};
