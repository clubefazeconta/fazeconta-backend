function trunc(val, max) {
  if (!val) return undefined;
  return String(val).trim().slice(0, max);
}

function sanitizarAssinante(body) {
  return {
    nome: trunc(body.nome, 100),
    email: trunc(body.email, 200),
    whats: trunc(body.whats, 20),
    cpf: trunc(body.cpf, 14),
    plano: trunc(body.plano, 10),
    status: trunc(body.status, 30),
    cor_disco: trunc(body.cor_disco, 50),
    cor_elastico: trunc(body.cor_elastico, 50),
    endereco_rua: trunc(body.endereco_rua || body.rua, 200),
    endereco_numero: trunc(body.endereco_numero || body.numero, 20),
    endereco_complemento: trunc(body.endereco_complemento || body.complemento, 100),
    endereco_cep: trunc(body.endereco_cep || body.cep, 10),
    endereco_cidade: trunc(body.endereco_cidade || body.cidade, 100),
    endereco_estado: trunc(body.endereco_estado || body.uf, 2),
    cupom: trunc(body.cupom, 50),
    ref_afiliado: trunc(body.ref_afiliado, 50),
  };
}

function sanitizarMembro(body) {
  return {
    assinanteId: trunc(body.assinanteId, 100),
    nome: trunc(body.nome, 100),
    data_nascimento: trunc(body.data_nascimento, 10), // YYYY-MM-DD
    genero: trunc(body.genero, 30),
  };
}

module.exports = { trunc, sanitizarAssinante, sanitizarMembro };
