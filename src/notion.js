const { Client } = require('@notionhq/client');

const notion = new Client({
  auth: process.env.NOTION_TOKEN,
  timeoutMs: 10000,
});

const DB = {
  assinantes: process.env.NOTION_DB_ASSINANTES,
  pagamentos: process.env.NOTION_DB_PAGAMENTOS,
  cupons: process.env.NOTION_DB_CUPONS,
  planos: process.env.NOTION_DB_PLANOS,
  membros: process.env.NOTION_DB_MEMBROS,
  cores: process.env.NOTION_DB_CORES,
  acessosAfiliados:
    process.env.NOTION_DB_ACESSOS_AFILIADOS || '427f9483-ef54-80ec-ac94-fbb3bc7be659',
};

// A2/A3: Mutex simples por chave para evitar race conditions
const _locks = new Map();
async function withLock(key, fn) {
  while (_locks.has(key)) await _locks.get(key);
  let resolve;
  const p = new Promise((r) => { resolve = r; });
  _locks.set(key, p);
  try {
    return await fn();
  } finally {
    _locks.delete(key);
    resolve();
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────
function txt(v) {
  return { rich_text: [{ text: { content: String(v || '').slice(0, 2000) } }] };
}
function titulo(v) {
  return { title: [{ text: { content: String(v || '').slice(0, 2000) } }] };
}
function num(v) {
  return { number: parseFloat(v) || 0 };
}
function sel(v) {
  return { select: { name: String(v || '') } };
}
function nstatus(v) {
  return { status: { name: String(v || '') } };
}
function eml(v) {
  if (!v || v.trim() === '') return null;
  return { email: String(v || '') };
}
function phone(v) {
  return { phone_number: String(v || '') };
}
function check(v) {
  return { checkbox: Boolean(v) };
}
function date(v) {
  return { date: { start: v || new Date().toISOString() } };
}
function relation(ids) {
  return { relation: ids.map((id) => ({ id })) };
}

// ── Assinantes ─────────────────────────────────────────────────────────────

async function buscarAssinantePorEmail(emailValue) {
  const res = await notion.databases.query({
    database_id: DB.assinantes,
    filter: { property: 'Email', email: { equals: emailValue } },
    page_size: 1,
  });
  return res.results[0] || null;
}

async function upsertAssinante(dados) {
  const lockKey = `assinante:${(dados.email || '').toLowerCase()}`;
  return withLock(lockKey, () => _upsertAssinanteImpl(dados));
}

async function _upsertAssinanteImpl(dados) {
  const {
    nome,
    email,
    whats,
    cpf,
    plano,
    status,
    cor_disco,
    cor_elastico,
    endereco_rua,
    endereco_numero,
    endereco_complemento,
    endereco_cep,
    endereco_cidade,
    endereco_estado,
    cupom,
    ref_afiliado,
    id_assinatura_mp,
    meses_pagos_delta,
    data_inicio,
    cadastroCarrinho,
    utm,
  } = dados;

  const props = {};
  if (nome) props['Nome'] = titulo(nome);
  if (email) props['Email'] = eml(email);
  if (whats) props['WhatsApp'] = phone(whats);
  if (cpf) props['CPF'] = txt(cpf);
  if (plano) props['Plano'] = sel(planoLabel(plano));
  if (status) props['Status'] = nstatus(statusLabel(status));
  if (cor_disco) props['Cor Disco'] = txt(cor_disco);
  if (cor_elastico) props['Cor Elástico'] = txt(cor_elastico);
  if (endereco_rua) props['Endereço'] = txt(endereco_rua);
  if (endereco_numero) props['Numero'] = txt(endereco_numero);
  if (endereco_complemento) props['Complemento'] = txt(endereco_complemento);
  if (endereco_cep) props['CEP'] = txt(endereco_cep);
  if (endereco_cidade) props['Cidade'] = txt(endereco_cidade);
  if (endereco_estado) props['Estado'] = txt(endereco_estado);
  if (cupom) props['Cupom'] = txt(cupom);
  if (ref_afiliado) props['Ref Afiliado'] = txt(ref_afiliado);
  if (id_assinatura_mp) props['ID Assinatura MP'] = txt(id_assinatura_mp);
  if (data_inicio) props['Data de início'] = date(data_inicio);

  const existente = email ? await buscarAssinantePorEmail(email) : null;

  if (cadastroCarrinho || status === 'lead') {
    const anterior = existente?.properties?.Status?.status?.name;
    if (['Afiliado', 'Afiliado Cancelado'].includes(anterior)) {
      return { id: existente.id, criado: false, cadastroProtegido: true };
    }
    if (cadastroCarrinho && utm && !lerTexto(existente?.properties?.UTM).trim()) {
      props.UTM = txt(utm);
    }
    if (anterior && anterior !== 'Lead') delete props.Status;
    const jaAssinou = ['Ativo', 'Inativo', 'Inadimplente', 'Cancelado'].includes(anterior);
    const jaIndicado = Boolean(existente?.properties['Data da indicação']?.date);
    if (cupom && jaAssinou && jaIndicado) {
      delete props.Cupom;
    } else if (cupom && (cadastroCarrinho || jaIndicado)) {
      const valido = await buscarCupomValido(cupom);
      if (!valido) delete props.Cupom;
      if (valido)
        props.Cupom = txt(lerTexto(valido.properties.Código).toUpperCase() || cupom.toUpperCase());
      if (valido?.properties.Afiliado?.relation?.length && !jaIndicado && !jaAssinou) {
        props['Data da indicação'] = date();
      }
    }
  }

  if (existente) {
    if (status && !podeAtualizarStatus(existente, status)) delete props['Status'];

    if (meses_pagos_delta) {
      const atual = existente.properties?.['Meses pagos']?.number || 0;
      props['Meses pagos'] = num(atual + meses_pagos_delta);
    }

    await notion.pages.update({ page_id: existente.id, properties: props });
    return { id: existente.id, criado: false };
  }

  if (meses_pagos_delta) props['Meses pagos'] = num(meses_pagos_delta);

  const page = await notion.pages.create({
    parent: { database_id: DB.assinantes },
    properties: props,
  });
  return { id: page.id, criado: true };
}

// ── Membros da Família ──────────────────────────────────────────────────────

async function criarMembro({ assinanteId, nome, data_nascimento, genero }) {
  if (!DB.membros) throw new Error('NOTION_DB_MEMBROS não configurado');

  const props = {};
  props['Nome'] = titulo(nome);
  if (data_nascimento) props['Data de Nascimento'] = date(data_nascimento);
  if (genero) props['Gênero'] = sel(genero);
  if (assinanteId) props['Assinante'] = relation([assinanteId]);

  const page = await notion.pages.create({
    parent: { database_id: DB.membros },
    properties: props,
  });
  return { id: page.id };
}

// ── Cores do Diário ─────────────────────────────────────────────────────────

async function listarCores() {
  if (!DB.cores) {
    console.warn('NOTION_DB_CORES não configurado, retornando cores padrão');
    return getCoresPadrao();
  }

  try {
    const res = await notion.databases.query({
      database_id: DB.cores,
      filter: { property: 'Ativo', checkbox: { equals: true } },
    });

    return res.results.map((page) => {
      const props = page.properties;
      return {
        nome: props.Nome?.title?.[0]?.plain_text || '',
        hex: props.Hex?.rich_text?.[0]?.plain_text || null,
        tipo: props.Tipo?.select?.name || 'Ambos', // 'Disco', 'Elástico', 'Ambos'
      };
    });
  } catch (e) {
    console.error('Erro ao buscar cores:', e.message);
    return getCoresPadrao();
  }
}

function getCoresPadrao() {
  return [
    { nome: 'Azul', hex: '#41a8b7', tipo: 'Ambos' },
    { nome: 'Laranja', hex: '#ff6b35', tipo: 'Ambos' },
    { nome: 'Branco', hex: '#fafafa', tipo: 'Ambos' },
    { nome: 'Rosa', hex: '#f6d7ef', tipo: 'Ambos' },
    { nome: 'Vermelho', hex: '#ff5757', tipo: 'Ambos' },
    { nome: 'Roxo', hex: '#523d6d', tipo: 'Ambos' },
    { nome: 'Amarelo', hex: '#ffbd59', tipo: 'Elástico' },
    { nome: 'Sortido', hex: null, tipo: 'Disco' },
  ];
}

// ── Pagamentos ─────────────────────────────────────────────────────────────

async function criarPagamento({ idMP, emailCliente, valor, status, plano, cupom, external_reference }) {
  let assinanteId = null;
  try {
    const assinante = await buscarAssinantePorEmail(emailCliente);
    if (assinante) assinanteId = assinante.id;
  } catch (e) {
    console.warn(`criarPagamento: não foi possível vincular assinante (${emailCliente}):`, e.message);
  }

  await notion.pages.create({
    parent: { database_id: DB.pagamentos },
    properties: {
      'ID MP': titulo(String(idMP || '')),
      ...(emailCliente ? { 'E-mail': eml(emailCliente) } : {}),
      Valor: num(valor),
      Status: nstatus(statusPagamentoLabel(status)),
      Plano: sel(planoLabel(plano)),
      Cupom: txt(cupom || ''),
      Data: date(new Date().toISOString()),
      ...(assinanteId ? { Assinante: { relation: [{ id: assinanteId }] } } : {}),
      ...(external_reference ? { 'Ref Externa MP': txt(external_reference) } : {}),
    },
  });
}

async function buscarAssinantePorNotionId(notionId) {
  try {
    const page = await notion.pages.retrieve({ page_id: notionId });
    return page;
  } catch {
    return null;
  }
}

async function buscarPagamentoPorIdMP(idMP) {
  const res = await notion.databases.query({
    database_id: DB.pagamentos,
    filter: { property: 'ID MP', title: { equals: String(idMP) } },
    page_size: 1,
  });
  return res.results[0] || null;
}

async function atualizarStatusPagamento(pageId, status) {
  await notion.pages.update({
    page_id: pageId,
    properties: { Status: nstatus(statusPagamentoLabel(status)) },
  });
}

async function buscarPagamentoPendentePorAssinante(assinanteId) {
  const res = await notion.databases.query({
    database_id: DB.pagamentos,
    filter: {
      and: [
        { property: 'Status', status: { equals: 'Pendente' } },
        { property: 'Assinante', relation: { contains: assinanteId } },
      ]
    },
    page_size: 1,
  });
  return res.results[0] || null;
}

async function atualizarPagamentoPorIdAsaas(idAsaas, status, assinanteId) {
  // Tenta buscar pelo ID do Asaas primeiro
  let pagamento = idAsaas ? await buscarPagamentoPorIdMP(idAsaas) : null;

  // Se não achar, busca o pagamento pendente vinculado ao assinante
  if (!pagamento && assinanteId) {
    pagamento = await buscarPagamentoPendentePorAssinante(assinanteId);
  }

  if (pagamento) {
    const props = {};
    const statusAtual = pagamento.properties?.Status?.status?.name || '';
    const novoLabel = statusPagamentoLabel(status);

    // Proteção contra corrida com o webhook: como a cobrança agora é processada
    // imediatamente (nextDueDate = hoje), o webhook PAYMENT_CONFIRMED pode chegar
    // e aprovar o pagamento ANTES do próprio fluxo de /api/asaas/cobrar terminar
    // de gravar "pending" no Notion (passo pós-criação da assinatura). Sem essa
    // checagem, essa escrita tardia reverteria um pagamento já Aprovado de volta
    // pra Pendente.
    const ESTADOS_FINAIS = ['Aprovado', 'Recusado', 'Reembolsado'];
    if (!(novoLabel === 'Pendente' && ESTADOS_FINAIS.includes(statusAtual))) {
      props.Status = nstatus(novoLabel);
    }

    // Atualiza o ID MP se ainda estiver vazio
    if (idAsaas && !pagamento.properties?.['ID MP']?.title?.[0]?.text?.content) {
      props['ID MP'] = titulo(String(idAsaas));
    }

    if (Object.keys(props).length > 0) {
      await notion.pages.update({ page_id: pagamento.id, properties: props });
    }
    return pagamento.id;
  }
  return null;
}

async function criarPagamentoVinculado({ idAsaas, emailCliente, valor, status, plano, cupom, assinanteNotionId }) {
  // Tenta vincular pelo notionId direto, senão busca pelo email
  let assinanteId = assinanteNotionId || null;
  if (!assinanteId && emailCliente) {
    try {
      const assinante = await buscarAssinantePorEmail(emailCliente);
      if (assinante) assinanteId = assinante.id;
    } catch (e) {
      console.warn('[Notion] vincular assinante falhou:', e.message);
    }
  }

  await notion.pages.create({
    parent: { database_id: DB.pagamentos },
    properties: {
      'ID MP': titulo(String(idAsaas || '')),
      ...(emailCliente ? { 'E-mail': eml(emailCliente) } : {}),
      Valor: num(valor),
      Status: nstatus(statusPagamentoLabel(status)),
      Plano: sel(planoLabel(plano)),
      Cupom: txt(cupom || ''),
      Data: date(new Date().toISOString()),
      ...(assinanteId ? { Assinante: { relation: [{ id: assinanteId }] } } : {}),
    },
  });
}

// ── Cupons ─────────────────────────────────────────────────────────────────

async function buscarCupom(codigo) {
  const res = await notion.databases.query({
    database_id: DB.cupons,
    filter: { property: 'Código', title: { equals: codigo.toUpperCase() } },
    page_size: 1,
  });
  return res.results[0] || null;
}

function lerTexto(propriedade) {
  return (propriedade?.rich_text || propriedade?.title || [])
    .map((trecho) => trecho.plain_text ?? trecho.text?.content ?? '')
    .join('');
}

function descontoCupom(cupom) {
  if (!cupom?.properties.Ativo?.checkbox) return null;
  const usos = cupom.properties['Usos disponíveis']?.number;
  if (usos != null && usos <= 0) return null;
  const desconto = cupom.properties['Desconto %']?.number;
  if (desconto === 0 && cupom.properties.Afiliado?.relation?.length) return 0;
  if (!(desconto > 0 && desconto <= 100)) return null;
  return desconto < 1 ? desconto * 100 : desconto;
}

async function buscarCupomValido(codigo) {
  const cupom = await buscarCupom(codigo);
  return descontoCupom(cupom) !== null ? cupom : null;
}

function diaSaoPaulo(data) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo' }).format(data);
}

async function registrarAcessoAfiliado(cupom, agora = new Date()) {
  const exibicao = diaSaoPaulo(agora);
  const dia = exibicao.split('/').reverse().join('-');
  const filter = {
    and: [
      { property: 'Cupom', relation: { contains: cupom.id } },
      { property: 'Data', date: { equals: dia } },
    ],
  };
  await withLock(`acesso:${cupom.id}:${dia}`, async () => {
    const { results } = await notion.databases.query({
      database_id: DB.acessosAfiliados,
      filter,
      page_size: 1,
    });
    if (results.length) {
      const [registro] = results;
      await notion.pages.update({
        page_id: registro.id,
        properties: { Acessos: num((registro.properties.Acessos?.number || 0) + 1) },
      });
      return;
    }
    await notion.pages.create({
      parent: { database_id: DB.acessosAfiliados },
      properties: {
        Registro: titulo(`${lerTexto(cupom.properties.Código)} | ${exibicao}`),
        Cupom: relation([cupom.id]),
        Data: date(dia),
        Acessos: num(1),
      },
    });
  });
}

async function* consultarPaginas(database_id, filter) {
  let cursor;
  do {
    const pagina = await notion.databases.query({ database_id, filter, start_cursor: cursor });
    yield* pagina.results;
    cursor = pagina.next_cursor;
  } while (cursor);
}

function mesSaoPaulo(data) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(data)) return data.slice(0, 7);
  const [, mes, ano] = diaSaoPaulo(new Date(data)).split('/');
  return `${ano}-${mes}`;
}

async function metricasAfiliado(afiliadoId, agora = new Date()) {
  const meses = new Map();
  function obterMes(historico, mes) {
    if (!historico.has(mes)) historico.set(mes, { mes, acessos: 0, leads: 0, assinaturas: 0 });
    return historico.get(mes);
  }
  const mesAtual = mesSaoPaulo(agora);
  const resumoMensal = obterMes(meses, mesAtual);
  const metricasMensaisPorCupom = [];
  const cupons = [];
  for await (const cupom of consultarPaginas(DB.cupons, {
    property: 'Afiliado',
    relation: { contains: afiliadoId },
  })) {
    const codigo = lerTexto(cupom.properties.Código);
    if (!codigo) continue;
    const desconto = descontoCupom(cupom);
    cupons.push({
      id: cupom.id,
      codigo,
      desconto: desconto ?? 0,
      disponivel: desconto !== null,
      acessos: 0,
      leads: 0,
      assinaturas: 0,
    });
  }

  const historico = [];
  for (const cupom of cupons) {
    const mesesCupom = new Map();
    obterMes(mesesCupom, mesAtual);
    for await (const acesso of consultarPaginas(DB.acessosAfiliados, {
      property: 'Cupom',
      relation: { contains: cupom.id },
    })) {
      const quantidade = acesso.properties.Acessos?.number || 0;
      cupom.acessos += quantidade;
      const data = acesso.properties.Data?.date?.start;
      if (data) obterMes(mesesCupom, mesSaoPaulo(data)).acessos += quantidade;
    }
    for await (const lead of consultarPaginas(DB.assinantes, {
      and: [
        { property: 'Cupom', rich_text: { equals: cupom.codigo.toUpperCase() } },
        { property: 'Data da indicação', date: { is_not_empty: true } },
      ],
    })) {
      const status = lead.properties.Status?.status?.name;
      if (['Afiliado', 'Afiliado Cancelado'].includes(status)) continue;
      cupom.leads++;
      const assinatura = status === 'Ativo';
      if (assinatura) cupom.assinaturas++;
      const data = lead.properties['Data da indicação'].date.start;
      const metricasMes = obterMes(mesesCupom, mesSaoPaulo(data));
      metricasMes.leads++;
      if (assinatura) metricasMes.assinaturas++;
      const identificador = lead.properties.ID?.unique_id;
      let idAssinante = null;
      if (identificador?.number != null) {
        const prefixo = identificador.prefix ? identificador.prefix + '-' : '';
        idAssinante = prefixo + identificador.number;
      }
      historico.push({
        idAssinante,
        cupom: cupom.codigo,
        data: diaSaoPaulo(
          new Date(
            data.replace(
              /^(\d{4}-\d{2}-\d{2})$/,
              '$1T12:00:00Z',
            ),
          ),
        ),
        ordem: data,
        assinatura,
      });
      historico.sort((a, b) => b.ordem.localeCompare(a.ordem));
      if (historico.length > 10) historico.pop();
    }
    for (const periodo of mesesCupom.values()) {
      const total = obterMes(meses, periodo.mes);
      total.acessos += periodo.acessos;
      total.leads += periodo.leads;
      total.assinaturas += periodo.assinaturas;
    }
    metricasMensaisPorCupom.push({
      codigo: cupom.codigo,
      meses: [...mesesCupom.values()].sort((a, b) => b.mes.localeCompare(a.mes)),
    });
  }

  return {
    resumoMensal,
    metricasMensaisPorCupom,
    metricasMensais: [...meses.values()].sort((a, b) => b.mes.localeCompare(a.mes)),
    cupons: cupons.map(({ id: _id, ...cupom }) => cupom),
    historico: historico.map(({ ordem: _ordem, ...lead }) => lead),
  };
}

async function usarCupom(codigo) {
  return withLock(`cupom:${codigo.toUpperCase()}`, () => _usarCupomImpl(codigo));
}

async function _usarCupomImpl(codigo) {
  const cupom = await buscarCupom(codigo);
  if (!cupom) return;
  const usosDispo = cupom.properties['Usos disponíveis']?.number ?? null;
  if (usosDispo !== null && usosDispo > 0) {
    const novoUsos = usosDispo - 1;
    await notion.pages.update({
      page_id: cupom.id,
      properties: {
        'Usos disponíveis': num(novoUsos),
        ...(novoUsos === 0 ? { Ativo: check(false) } : {}),
      },
    });
  }
}

// ── Planos ─────────────────────────────────────────────────────────────────

async function listarPlanos() {
  if (!DB.planos) {
    console.warn('NOTION_DB_PLANOS não configurado, usando planos padrão');
    return getPlanosPadrao();
  }

  try {
    const res = await notion.databases.query({ database_id: DB.planos });
    return res.results.map((page) => {
      const props = page.properties;
      return {
        codigo: props.Codigo?.title?.[0]?.plain_text || props.Name?.title?.[0]?.plain_text || '',
        nome: (
          props.Nome?.rich_text?.[0]?.plain_text ||
          props.Nome?.title?.[0]?.plain_text ||
          ''
        ).replace(/<[^>]*>/g, ''),
        preco: props.Preco?.number || props.Preço?.number || 0,
        preco_promo:
          props['Preço promocional']?.number || props['Preco promocional']?.number || null,
        frete: props.Frete?.number || 0,
        frete_gratis: props['Frete grátis']?.checkbox || props['Frete gratis']?.checkbox || false,
        oferta_ativa: props['Oferta Ativa']?.checkbox || false,
        oferta_termina_em: props['Oferta Termina Em']?.date?.start || null,
        oferta_texto: props['Oferta Texto']?.rich_text?.[0]?.plain_text || null,
        oferta_texto_botao: props['Oferta Texto Botão']?.rich_text?.[0]?.plain_text || null,
      };
    });
  } catch (e) {
    console.error('Erro ao buscar planos no Notion:', e.message);
    return getPlanosPadrao();
  }
}

function getPlanosPadrao() {
  return [
    { codigo: 'exp', nome: 'Box Experiência', preco: 199.8, preco_promo: null, frete: 8, frete_gratis: false },
    { codigo: 'men', nome: 'Box Mensal', preco: 169, preco_promo: null, frete: 8, frete_gratis: false },
  ];
}

// ── Labels ─────────────────────────────────────────────────────────────────

function planoLabel(codigo) {
  const map = { exp: 'Experiência', men: 'Mensal' };
  return map[codigo] || codigo;
}

function statusLabel(status) {
  const map = {
    lead:                 'Lead',
    aguardando_pagamento: 'Aguardando pagamento',
    ativo:                'Ativo',
    cancelado:            'Cancelado',
    inativo:              'Inativo',
    inadimplente:         'Inadimplente',
    afiliado:             'Afiliado',
    afiliado_cancelado:   'Afiliado Cancelado',
  };
  return map[status] || status;
}

function statusPagamentoLabel(status) {
  const map = {
    pending: 'Pendente',
    approved: 'Aprovado',
    authorized: 'Aprovado',
    rejected: 'Recusado',
    refunded: 'Reembolsado',
    cancelled: 'Recusado',
    in_process: 'Pendente',
    charged_back: 'Reembolsado',
  };
  return map[status] || 'Pendente';
}

function podeAtualizarStatus(paginaExistente, novoStatus) {
  const atual = paginaExistente.properties?.Status?.status?.name || '';
  const novo = statusLabel(novoStatus);
  if (atual === novo) return false;

  // Proteção contra corrida com o webhook: como a cobrança agora é processada
  // imediatamente, o webhook PAYMENT_CONFIRMED pode ativar o assinante ANTES do
  // próprio fluxo de /api/asaas/cobrar terminar de gravar "Aguardando pagamento".
  // Sem essa checagem, essa escrita tardia reverteria um assinante já Ativo (ou
  // Inativo/Cancelado) de volta pra Aguardando pagamento.
  if (novo === 'Aguardando pagamento' && ['Ativo', 'Inativo', 'Cancelado'].includes(atual)) {
    return false;
  }

  return true;
}

async function atualizarAssinantePorId(notionId, { status, id_assinatura_mp }) {
  const props = {};
  if (status) props['Status'] = nstatus(statusLabel(status));
  if (id_assinatura_mp) props['ID Assinatura MP'] = txt(id_assinatura_mp);
  if (Object.keys(props).length === 0) return;
  await notion.pages.update({ page_id: notionId, properties: props });
}

async function buscarAssinantePorIdAssinatura(idAssinaturaMP) {
  const res = await notion.databases.query({
    database_id: DB.assinantes,
    filter: { property: 'ID Assinatura MP', rich_text: { equals: String(idAssinaturaMP) } },
    page_size: 1,
  });
  return res.results[0] || null;
}

function planoFromLabel(label) {
  const map = { 'Experiência': 'exp', 'Mensal': 'men' };
  return map[label] || null;
}

module.exports = {
  buscarAssinantePorEmail,
  buscarAssinantePorIdAssinatura,
  planoFromLabel,
  upsertAssinante,
  criarMembro,
  listarCores,
  criarPagamento,
  buscarPagamentoPorIdMP,
  atualizarPagamentoPorIdAsaas,
  buscarPagamentoPendentePorAssinante,
  criarPagamentoVinculado,
  buscarAssinantePorNotionId,
  atualizarAssinantePorId,
  atualizarStatusPagamento,
  buscarCupom,
  buscarCupomValido,
  descontoCupom,
  lerTexto,
  registrarAcessoAfiliado,
  metricasAfiliado,
  usarCupom,
  listarPlanos,
  planoLabel,
};
