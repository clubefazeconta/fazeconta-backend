const CEP_ORIGEM = process.env.CAIXA_CEP_ORIGEM || '07713250';
const BASE_URL = 'https://www.melhorenvio.com.br/api/v2';

function getHeaders() {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${process.env.MELHOR_ENVIO_TOKEN}`,
    'User-Agent': 'clubefazeconta/1.0 (contato@clubefazeconta.com.br)',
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
    throw new Error(`Melhor Envio cotação falhou: ${res.status} ${err}`);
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
  const body = {
    service: servicoId,
    agency: null,
    from: {
      name: process.env.REMETENTE_NOME || 'Clube Faz&Conta',
      postal_code: CEP_ORIGEM,
      address: process.env.REMETENTE_ENDERECO || '',
      number: process.env.REMETENTE_NUMERO || 's/n',
      city: process.env.REMETENTE_CIDADE || '',
      state_abbr: process.env.REMETENTE_ESTADO || 'SP',
    },
    to: {
      name: assinante.nome,
      postal_code: cepDestino,
      address: assinante.endereco_rua,
      number: assinante.endereco_numero,
      complement: assinante.endereco_complemento || '',
      city: assinante.endereco_cidade,
      state_abbr: assinante.endereco_estado,
    },
    products: [
      {
        name: 'Box Clube Faz&Conta',
        quantity: 1,
        unitary_value: 50,
      },
    ],
    volumes: [
      {
        height: altura,
        width: largura,
        length: comprimento,
        weight: peso,
      },
    ],
    options: {
      insurance_value: 0,
      receipt: false,
      own_hand: false,
      non_commercial: true,
    },
  };

  const res = await fetch(`${BASE_URL}/me/cart`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Melhor Envio carrinho falhou: ${res.status} ${err}`);
  }

  const carrinho = await res.json();
  const ordemId = carrinho.id;

  const resCheckout = await fetch(`${BASE_URL}/me/shipment/checkout`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ orders: [ordemId] }),
  });

  if (!resCheckout.ok) {
    const err = await resCheckout.text();
    throw new Error(`Melhor Envio checkout falhou: ${resCheckout.status} ${err}`);
  }

  const resGerar = await fetch(`${BASE_URL}/me/shipment/generate`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ orders: [ordemId] }),
  });

  if (!resGerar.ok) {
    const err = await resGerar.text();
    throw new Error(`Melhor Envio gerar falhou: ${resGerar.status} ${err}`);
  }

  const resImprimir = await fetch(`${BASE_URL}/me/shipment/print`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ mode: 'public', orders: [ordemId] }),
  });

  if (!resImprimir.ok) {
    const err = await resImprimir.text();
    throw new Error(`Melhor Envio imprimir falhou: ${resImprimir.status} ${err}`);
  }

  const print = await resImprimir.json();

  const rastreio = carrinho.tracking || carrinho.protocol || ordemId;
  const etiquetaUrl = print.url || null;

  return { rastreio, etiquetaUrl, ordemId };
}

module.exports = { cotarFrete, gerarEtiqueta };
