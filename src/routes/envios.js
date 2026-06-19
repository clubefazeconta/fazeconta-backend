const express = require('express');
const router = express.Router();
const { Client } = require('@notionhq/client');
const { cotarFrete, gerarEtiqueta } = require('../services/melhorenvio');

const notion = new Client({ auth: process.env.NOTION_TOKEN, timeoutMs: 10000 });

const DB = {
  dimensoes: process.env.NOTION_DB_DIMENSOES,
};

function txt(v) {
  return { rich_text: [{ text: { content: String(v || '').slice(0, 2000) } }] };
}
function nstatus(v) {
  return { status: { name: String(v || '') } };
}

async function buscarDimensoes(mesDaJornada) {
  if (!DB.dimensoes) throw new Error('NOTION_DB_DIMENSOES não configurado');

  const res = await notion.databases.query({
    database_id: DB.dimensoes,
    filter: {
      property: 'Nº do mês',
      number: { equals: Number(mesDaJornada) },
    },
    page_size: 1,
  });

  const page = res.results[0];
  if (!page) throw new Error(`Dimensões não encontradas para o mês ${mesDaJornada}`);

  const props = page.properties;
  return {
    altura: props['Altura (cm)']?.number || 0,
    largura: props['Largura (cm)']?.number || 0,
    comprimento: props['Comprimento (cm)']?.number || 0,
    pesos: {
      2: props['Peso 2 membros (kg)']?.number || 0,
      3: props['Peso 3 membros (kg)']?.number || 0,
      4: props['Peso 4 membros (kg)']?.number || 0,
      5: props['Peso 5 membros (kg)']?.number || 0,
      6: props['Peso 6 membros (kg)']?.number || 0,
    },
  };
}

async function buscarPagamento(pageId) {
  return await notion.pages.retrieve({ page_id: pageId });
}

async function buscarAssinante(assinanteId) {
  return await notion.pages.retrieve({ page_id: assinanteId });
}

async function atualizarEnvio(pageId, { rastreio, transportadora, etiquetaUrl }) {
  const props = {};
  if (rastreio) props['Rastreio'] = txt(rastreio);
  if (transportadora) props['Transportadora'] = txt(transportadora);
  if (etiquetaUrl) props['Link etiqueta'] = { url: etiquetaUrl };
  props['Status envio'] = nstatus('Em produção');

  await notion.pages.update({ page_id: pageId, properties: props });
}

function getProp(page, nome) {
  const prop = page.properties[nome];
  if (!prop) return null;
  if (prop.type === 'rich_text') return prop.rich_text?.[0]?.plain_text || null;
  if (prop.type === 'title') return prop.title?.[0]?.plain_text || null;
  if (prop.type === 'number') return prop.number;
  if (prop.type === 'formula') {
    const f = prop.formula;
    if (f.type === 'number') return f.number;
    if (f.type === 'string') return f.string;
  }
  if (prop.type === 'select') return prop.select?.name || null;
  if (prop.type === 'status') return prop.status?.name || null;
  if (prop.type === 'email') return prop.email || null;
  if (prop.type === 'phone_number') return prop.phone_number || null;
  if (prop.type === 'relation') return prop.relation?.map((r) => r.id) || [];
  return null;
}

// ── GET /envio?id=PAGE_ID ──────────────────────────────────────────────────
// Carrega o pagamento, puxa o assinante vinculado, calcula peso e retorna cotações
router.get('/envio', async (req, res) => {
  const { id } = req.query;

  if (!id) return res.status(400).json({ error: 'Parâmetro id obrigatório.' });

  try {
    const pagamento = await buscarPagamento(id);
    const props = pagamento.properties;

    const mesDaJornada = getProp(pagamento, 'Mês da jornada');
    const qntMembros = getProp(pagamento, 'Qnt membros');
    const statusPagamento = getProp(pagamento, 'Status');

    const assinanteIds = getProp(pagamento, 'Assinante') || [];
    if (!assinanteIds.length) {
      return res.status(404).json({ error: 'Assinante não vinculado a este pagamento.' });
    }

    const assinante = await buscarAssinante(assinanteIds[0]);
    const nome = getProp(assinante, 'Nome');
    const cepDestino = getProp(assinante, 'CEP')?.replace(/\D/g, '');
    const endereco_rua = getProp(assinante, 'Endereço');
    const endereco_numero = getProp(assinante, 'Numero');
    const endereco_complemento = getProp(assinante, 'Complemento');
    const endereco_cidade = getProp(assinante, 'Cidade');
    const endereco_estado = getProp(assinante, 'Estado');
    const telefone_raw = getProp(assinante, 'WhatsApp');
    const documento_raw = getProp(assinante, 'CPF');
    const email = getProp(assinante, 'Email');
    const endereco_bairro = getProp(assinante, 'Bairro') || '';

    // Formatar: remover tudo que não é número
    const telefone = telefone_raw ? telefone_raw.replace(/\D/g, '') : '';
    const documento = documento_raw ? documento_raw.replace(/\D/g, '') : '';

    if (!cepDestino) {
      return res.status(400).json({ error: 'CEP do assinante não encontrado.' });
    }

    if (!mesDaJornada) {
      return res.status(400).json({ error: 'Mês da jornada não calculado para este pagamento.' });
    }

    const dimensoes = await buscarDimensoes(mesDaJornada);

    const membros = Math.min(Math.max(Number(qntMembros) || 2, 2), 6);
    const peso = dimensoes.pesos[membros] || dimensoes.pesos[2];

    const cotacoes = await cotarFrete({
      cepDestino,
      peso,
      altura: dimensoes.altura,
      largura: dimensoes.largura,
      comprimento: dimensoes.comprimento,
    });

    res.json({
      pagamentoId: id,
      assinante: {
        nome,
        cepDestino,
        endereco_rua,
        endereco_numero,
        endereco_complemento,
        endereco_bairro,
        endereco_cidade,
        endereco_estado,
        telefone,
        documento,
        email,
      },
      mes: mesDaJornada,
      membros,
      peso,
      dimensoes: {
        altura: dimensoes.altura,
        largura: dimensoes.largura,
        comprimento: dimensoes.comprimento,
      },
      statusPagamento,
      cotacoes,
    });
  } catch (err) {
    console.error('Erro /envio:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── POST /envio/confirmar ──────────────────────────────────────────────────
// Gera a etiqueta no Melhor Envio e salva rastreio no Notion
router.post('/envio/confirmar', express.json(), async (req, res) => {
  const { pagamentoId, servicoId, servicoNome, peso, altura, largura, comprimento, assinante } = req.body;

  if (!pagamentoId || !servicoId || !assinante?.cepDestino) {
    return res.status(400).json({ error: 'Dados incompletos.' });
  }

  try {
    const { rastreio, etiquetaUrl } = await gerarEtiqueta({
      assinante,
      cepDestino: assinante.cepDestino,
      servicoId,
      peso,
      altura,
      largura,
      comprimento,
    });

    await atualizarEnvio(pagamentoId, {
      rastreio,
      transportadora: servicoNome,
      etiquetaUrl,
    });

    res.json({ ok: true, rastreio, etiquetaUrl });
  } catch (err) {
    console.error('Erro /envio/confirmar:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
