const CEP_ORIGEM = process.env.CAIXA_CEP_ORIGEM || '07713250';
const BASE_URL = 'https://www.melhorenvio.com.br/api/v2';

function getHeaders() {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${process.env.MELHOR_ENVIO_TOKEN}`,
    'User-Agent': 'ClubeFazConta (contato@clubefazeconta.com.br)',
    'X-Requested-With': 'XMLHttpRequest',
  };
}

async function cotarFrete({ cepDestino, peso, altura, largura, comprimento }) {
  const body = {
    from: { postal_code: CEP_ORIGEM },
    to: { postal_code: cepDestino },
    package: {
      height: altura,
      width: largura,
      length: comprimento,
      weight: peso,
    },
    options: {
      insurance_value: 0,
      receipt: false,
      own_hand: false,
    },
    services: '1,2,3,4,7,8',
  };

  const res = await fetch(`${BASE_URL}/me/shipment/calculate`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Cotação falhou: ${res.status} ${err}`);
  }

  const data = await res.json();

  return data
    .filter((s) => !s.error && s.price)
    .map((s) => ({
      id: s.id,
      nome: s.name,
      empresa: s.company?.name || '',
      preco: parseFloat(s.price),
      prazo: s.delivery_time,
    }))
    .sort((a, b) => a.preco - b.preco);
}

async function gerarEtiqueta({ assinante, cepDestino, servicoId, peso, altura, largura, comprimento }) {
  // ── 1. Inserir no carrinho ───────────────────────────────────────────────
  // A API exige: document OU company_document no from e to
  // Para pessoa física (CPF) no from, usar document
  // state_register deve ser "ISENTO" para não comercial
  const cartBody = {
    service: parseInt(servicoId, 10),
    from: {
      name: process.env.REMETENTE_NOME || 'Clube Faz&Conta',
      phone: process.env.REMETENTE_TELEFONE || '',
      email: process.env.REMETENTE_EMAIL || 'contato@clubefazeconta.com.br',
      document: process.env.REMETENTE_CPF || '',          // CPF pessoa física
      company_document: process.env.REMETENTE_CNPJ || '', // CNPJ se PJ
      state_register: 'ISENTO',
      address: process.env.REMETENTE_ENDERECO || '',
      number: process.env.REMETENTE_NUMERO || 's/n',
      complement: '',
      district: process.env.REMETENTE_BAIRRO || '',
      city: process.env.REMETENTE_CIDADE || '',
      state_abbr: process.env.REMETENTE_ESTADO || 'SP',
      country_id: 'BR',
      postal_code: CEP_ORIGEM,
    },
    to: {
      name: assinante.nome,
      phone: assinante.telefone || '',
      email: assinante.email || '',
      document: assinante.documento || '',
      state_register: 'ISENTO',
      address: assinante.endereco_rua || '',
      number: String(assinante.endereco_numero || 's/n'),
      complement: assinante.endereco_complemento || '',
      district: assinante.endereco_bairro || '',
      city: assinante.endereco_cidade || '',
      state_abbr: assinante.endereco_estado || '',
      country_id: 'BR',
      postal_code: cepDestino,
    },
    products: [
      {
        name: 'Box Clube Faz&Conta',
        quantity: '1',
        unitary_value: '50',
      },
    ],
    volumes: [
      {
        height: parseInt(altura, 10),
        width: parseInt(largura, 10),
        length: parseInt(comprimento, 10),
        weight: parseFloat(peso),
      },
    ],
    options: {
      insurance_value: 50,
      receipt: false,
      own_hand: false,
      reverse: false,
      non_commercial: true,
    },
  };

  const resCart = await fetch(`${BASE_URL}/me/cart`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(cartBody),
  });

  const cartText = await resCart.text();
  if (!resCart.ok) {
    throw new Error(`Carrinho falhou (${resCart.status}): ${cartText}`);
  }

  const carrinho = JSON.parse(cartText);
  const ordemId = carrinho.id;

  if (!ordemId) {
    throw new Error(`Carrinho não retornou ID: ${cartText}`);
  }

  // ── 2. Checkout (debita saldo) ────────────────────────────────────────────
  const resCheckout = await fetch(`${BASE_URL}/me/shipment/checkout`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ orders: [ordemId] }),
  });

  const checkoutText = await resCheckout.text();
  if (!resCheckout.ok) {
    throw new Error(`Checkout falhou (${resCheckout.status}): ${checkoutText}`);
  }

  // ── 3. Gerar etiqueta ────────────────────────────────────────────────────
  const resGerar = await fetch(`${BASE_URL}/me/shipment/generate`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ orders: [ordemId] }),
  });

  const gerarText = await resGerar.text();
  if (!resGerar.ok) {
    throw new Error(`Geração falhou (${resGerar.status}): ${gerarText}`);
  }

  // ── 4. Imprimir etiqueta (link público) ───────────────────────────────────
  const resImprimir = await fetch(`${BASE_URL}/me/shipment/print`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ mode: 'public', orders: [ordemId] }),
  });

  const imprimirText = await resImprimir.text();
  if (!resImprimir.ok) {
    throw new Error(`Impressão falhou (${resImprimir.status}): ${imprimirText}`);
  }

  const print = JSON.parse(imprimirText);
  const rastreio = carrinho.tracking || carrinho.self_tracking || carrinho.protocol || ordemId;
  const etiquetaUrl = print.url || null;

  return { rastreio, etiquetaUrl, ordemId };
}

module.exports = { cotarFrete, gerarEtiqueta };
