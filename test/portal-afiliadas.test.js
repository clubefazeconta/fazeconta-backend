const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const sdk = require('@notionhq/client');
const { gerarHash } = require('../src/utils/senha-portal');

process.env.NOTION_DB_ASSINANTES = 'assinantes';
process.env.NOTION_DB_CUPONS = 'cupons';
process.env.NOTION_DB_ACESSOS_AFILIADOS = 'acessos';

const texto = (type, content) => ({ [type]: [{ text: { content } }] });
const status = (name) => ({ status: { name } });
const armazenar = { assinantes: [], cupons: [], acessos: [] };

function corresponde(pagina, filtro) {
  if (filtro.and) return filtro.and.every((item) => corresponde(pagina, item));
  const valor = pagina.properties[filtro.property];
  if (filtro.email) return valor?.email === filtro.email.equals;
  if (filtro.title) return valor?.title?.[0]?.text.content === filtro.title.equals;
  if (filtro.relation) return valor?.relation?.some(({ id }) => id === filtro.relation.contains);
  if (filtro.rich_text) return valor?.rich_text?.[0]?.text.content === filtro.rich_text.equals;
  if (filtro.date.is_not_empty) return Boolean(valor?.date);
  return valor?.date?.start === filtro.date.equals;
}

function preencher(base, id, properties) {
  const pagina = { id, properties };
  armazenar[base].push(pagina);
  return pagina;
}

function porId(id) {
  return Object.values(armazenar)
    .flat()
    .find((pagina) => pagina.id === id);
}

Object.defineProperty(sdk, 'Client', {
  value: class {
    databases = {
      query: async ({ database_id, filter, start_cursor, page_size }) => {
        const encontrados = armazenar[database_id].filter((p) => corresponde(p, filter));
        const inicio = Number(start_cursor || 0);
        const fim = inicio + (page_size || 2);
        return {
          results: encontrados.slice(inicio, fim),
          next_cursor: encontrados.length > fim ? String(fim) : null,
        };
      },
    };

    pages = {
      retrieve: async ({ page_id }) => porId(page_id),
      create: async ({ parent, properties }) =>
        preencher(
          parent.database_id,
          'pg-' + (Object.values(armazenar).flat().length + 1),
          properties,
        ),
      update: async ({ page_id, properties }) => {
        const pagina = porId(page_id);
        Object.assign(pagina.properties, properties);
        return pagina;
      },
    };
  },
});

test('portal consolida acessos e isola cupons, leads e sessões', async () => {
  const senha = 'senha de teste local';
  const hash = await gerarHash(senha);
  for (const nome of ['ana', 'bia']) {
    preencher('assinantes', nome, {
      Email: { email: nome + '@example.com' },
      Status: status('Afiliado'),
      'Senha Portal (hash)': texto('rich_text', hash),
    });
  }
  for (const [codigo, afiliada, ativo] of [
    ['ANA5', 'ana', true],
    ['ANA10', 'ana', true],
    ['BIA5', 'bia', true],
    ['EXPIRADO', 'ana', false],
  ]) {
    preencher('cupons', codigo, {
      Código: texto('title', codigo),
      Afiliado: { relation: [{ id: afiliada }] },
      Ativo: { checkbox: ativo },
      'Desconto %': { number: 0.05 },
    });
  }

  const app = express();
  app.use(express.json());
  app.use(require('../src/routes/afiliadas'));
  app.use(require('../src/routes/cupons'));
  app.use(require('../src/routes/assinantes'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  async function requisitar(path, body, cookie) {
    return fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  try {
    assert.equal((await requisitar('afiliadas/painel')).status, 401);
    const recusado = await requisitar('afiliadas/login', {
      email: 'ana@example.com',
      senha: 'errada',
    });
    assert.equal(recusado.status, 401);
    const sessao = await requisitar('afiliadas/login', { email: ' ANA@example.com ', senha });
    assert.equal(sessao.status, 204);
    const setCookie = sessao.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly; SameSite=Strict/);
    const cookie = setCookie.split(';')[0];

    const acessos = await Promise.all(
      Array.from({ length: 5 }, () => requisitar('afiliadas/acessos', { codigo: 'ana5' })),
    );
    assert.ok(acessos.every((resposta) => resposta.status === 204));
    assert.equal((await requisitar('afiliadas/acessos', { codigo: 'EXPIRADO' })).status, 404);
    assert.equal(armazenar.acessos.length, 1);
    assert.equal(armazenar.acessos[0].properties.Acessos.number, 5);

    for (const [email, cupom] of [
      ['cliente@example.com', 'ana5'],
      ['outro@example.com', 'BIA5'],
    ]) {
      const resposta = await requisitar('assinantes', { email, cupom, status: 'ativo' });
      assert.equal(resposta.status, 201);
      const lead = porId((await resposta.json()).id);
      assert.equal(lead.properties.Status.status.name, 'Lead');
      assert.ok(lead.properties['Data da indicação']?.date.start);
    }
    const leadAna = armazenar.assinantes.find(
      (p) => p.properties.Email.email === 'cliente@example.com',
    );
    const primeiraData = leadAna.properties['Data da indicação'].date.start;
    leadAna.properties.Status = status('Ativo');
    await requisitar('assinantes', { email: 'cliente@example.com', cupom: 'ANA10' });
    assert.equal(leadAna.properties['Data da indicação'].date.start, primeiraData);
    assert.equal(leadAna.properties.Cupom.rich_text[0].text.content, 'ANA5');
    assert.equal(leadAna.properties.Status.status.name, 'Ativo');
    assert.equal((await requisitar('assinantes', { email: 'ana@example.com' })).status, 409);

    for (let i = 1; i <= 11; i++) {
      preencher('assinantes', 'historico-' + i, {
        Nome: texto('title', 'Cliente confidencial'),
        ID: { unique_id: { number: i, prefix: 'FEC' } },
        Cupom: texto('rich_text', 'ANA10'),
        Status: status('Lead'),
        'Data da indicação': { date: { start: '2020-11-' + String(i).padStart(2, '0') } },
      });
    }
    const respostaPainel = await requisitar('afiliadas/painel', undefined, cookie);
    assert.equal(respostaPainel.status, 200);
    assert.equal(respostaPainel.headers.get('cache-control'), 'no-store');
    const painel = await respostaPainel.json();
    assert.deepEqual(
      painel.cupons.map((cupom) => cupom.codigo),
      ['ANA5', 'ANA10', 'EXPIRADO'],
    );
    assert.deepEqual(painel.cupons[0], {
      codigo: 'ANA5',
      desconto: 5,
      disponivel: true,
      acessos: 5,
      leads: 1,
      assinaturas: 1,
    });
    assert.equal(painel.cupons[1].leads, 11);
    assert.equal(painel.historico.length, 10);
    const pertenceAna = { relation: [{ id: 'ANA5' }] };
    preencher('acessos', 'acessos-outubro', {
      Cupom: pertenceAna,
      Data: { date: { start: '2020-10-31' } },
      Acessos: { number: 9 },
    });
    preencher('acessos', 'acessos-novembro', {
      Cupom: pertenceAna,
      Data: { date: { start: '2020-11-01' } },
      Acessos: { number: 3 },
    });
    preencher('assinantes', 'ativo-novembro', {
      Cupom: texto('rich_text', 'ANA5'),
      Status: status('Ativo'),
      'Data da indicação': { date: { start: '2020-12-01T01:00:00Z' } },
    });
    preencher('assinantes', 'ativo-dezembro', {
      Cupom: texto('rich_text', 'ANA5'),
      Status: status('Ativo'),
      'Data da indicação': { date: { start: '2020-12-01T03:00:00Z' } },
    });
    const { metricasAfiliado } = require('../src/notion');
    const fimDoMes = new Date('2020-12-01T02:59:00Z');
    const novembro = await metricasAfiliado('ana', fimDoMes);
    assert.deepEqual(novembro.resumoMensal, {
      mes: '2020-11',
      acessos: 3,
      leads: 12,
      assinaturas: 1,
    });
    assert.deepEqual(
      novembro.metricasMensais.filter(({ mes }) => mes.startsWith('2020-')),
      [
        { mes: '2020-12', acessos: 0, leads: 1, assinaturas: 1 },
        { mes: '2020-11', acessos: 3, leads: 12, assinaturas: 1 },
        { mes: '2020-10', acessos: 9, leads: 0, assinaturas: 0 },
      ],
    );
    const porCupom = new Map(
      novembro.metricasMensaisPorCupom.map(({ codigo, meses }) => [codigo, meses]),
    );
    assert.equal(porCupom.has('BIA5'), false);
    assert.deepEqual(
      porCupom.get('ANA5').find(({ mes }) => mes === '2020-11'),
      {
        mes: '2020-11',
        acessos: 3,
        leads: 1,
        assinaturas: 1,
      },
    );
    assert.deepEqual(porCupom.get('ANA10'), [
      { mes: '2020-11', acessos: 0, leads: 11, assinaturas: 0 },
    ]);
    assert.deepEqual(porCupom.get('EXPIRADO'), [
      { mes: '2020-11', acessos: 0, leads: 0, assinaturas: 0 },
    ]);
    const semCupons = await metricasAfiliado('sem-cupons', fimDoMes);
    assert.deepEqual(semCupons.resumoMensal, {
      mes: '2020-11',
      acessos: 0,
      leads: 0,
      assinaturas: 0,
    });

    assert.equal(painel.historico[0].idAssinante, null);
    assert.deepEqual(painel.historico[1], {
      idAssinante: 'FEC-11',
      cupom: 'ANA10',
      data: '11/11/2020',
      assinatura: false,
    });
    assert.doesNotMatch(JSON.stringify(painel), /cliente|confidencial|BIA5|pg-/i);

    preencher('cupons', 'INDICA', {
      Código: texto('title', 'INDICA'),
      Afiliado: { relation: [{ id: 'ana' }] },
      Ativo: { checkbox: true },
      'Desconto %': { number: 0 },
    });
    const validacao = await requisitar('cupons/validar', { codigo: 'indica' });
    assert.equal(validacao.status, 200);
    assert.equal((await validacao.json()).desconto_pct, 0);
    const semCupom = await requisitar('cupons/calcular', { plano: 'men', extras: 0 });
    const comCupom = await requisitar('cupons/calcular', {
      plano: 'men',
      extras: 0,
      cupom: 'INDICA',
    });
    assert.equal(semCupom.status, 200);
    assert.equal(comCupom.status, 200);
    assert.deepEqual(await comCupom.json(), await semCupom.json());
    assert.equal((await requisitar('afiliadas/acessos', { codigo: 'INDICA' })).status, 204);
    const cadastro = await requisitar('assinantes', {
      email: 'indicada@example.com',
      cupom: 'INDICA',
    });
    assert.equal(cadastro.status, 201);
    const indicada = porId((await cadastro.json()).id);
    assert.ok(indicada.properties['Data da indicação'].date.start);
    indicada.properties.Status = status('Ativo');
    const atualizado = await requisitar('afiliadas/painel', undefined, cookie);
    assert.equal(atualizado.status, 200);
    const { cupons } = await atualizado.json();
    assert.deepEqual(
      cupons.find((cupom) => cupom.codigo === 'INDICA'),
      {
        codigo: 'INDICA',
        disponivel: true,
        desconto: 0,
        acessos: 1,
        leads: 1,
        assinaturas: 1,
      },
    );
    const utm = {
      utm_source: ' clinica_paes ',
      utm_medium: 'qr_code',
      utm_campaign: 'pocket_favoritos',
      utm_content: 'cartao_guia_massinha',
    };
    for (const cupom of [undefined, 'ANA5']) {
      const email = cupom ? 'com-cupom@example.com' : 'sem-cupom@example.com';
      const cadastro = await requisitar('assinantes', { email, cupom, utm });
      assert.equal(cadastro.status, 201);
      const lead = porId((await cadastro.json()).id);
      const registrado = lead.properties.UTM.rich_text[0].text.content;
      assert.equal(
        registrado,
        [
          'Origem: clinica_paes',
          'Meio: qr_code',
          'Campanha: pocket_favoritos',
          'Conteúdo: cartao_guia_massinha',
        ].join('\n'),
      );
      assert.equal(lead.properties.Cupom?.rich_text[0].text.content, cupom);
      for (const posterior of [undefined, { utm_source: ' ' }, { utm_source: 'instagram' }]) {
        assert.equal((await requisitar('assinantes', { email, utm: posterior })).status, 200);
      }
      assert.equal(lead.properties.UTM.rich_text[0].text.content, registrado);
    }
    assert.equal((await requisitar('assinantes', { email: 'sem-utm@example.com' })).status, 201);
    const semUtm = armazenar.assinantes.find(
      (p) => p.properties.Email?.email === 'sem-utm@example.com',
    );
    assert.equal(semUtm.properties.UTM, undefined);
    assert.equal(
      (
        await requisitar('assinantes', {
          email: 'sem-utm@example.com',
          utm: { utm_source: 'QR\nCode', extra: 'ignorar' },
        })
      ).status,
      200,
    );
    assert.equal(semUtm.properties.UTM.rich_text[0].text.content, 'Origem: QR Code');
    for (const invalido of [[], { utm_source: [] }, { utm_source: 'x'.repeat(201) }]) {
      assert.equal(
        (await requisitar('assinantes', { email: 'invalido@example.com', utm: invalido })).status,
        400,
      );
    }

    assert.equal((await requisitar('afiliadas/logout', {}, cookie)).status, 204);
    assert.equal((await requisitar('afiliadas/painel', undefined, cookie)).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
