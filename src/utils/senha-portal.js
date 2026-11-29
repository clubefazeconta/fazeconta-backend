const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const derivar = promisify(scrypt);
const opcoes = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const formato = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{64})$/;

async function gerarHash(senha) {
  const sal = randomBytes(16).toString('hex');
  const chave = await derivar(senha, sal, 32, opcoes);
  return `scrypt-v1$${sal}$${chave.toString('hex')}`;
}

async function verificarSenha(senha, hash) {
  const partes = formato.exec(hash);
  const sal = partes?.[1] || '0'.repeat(32);
  const esperado = Buffer.from(partes?.[2] || '0'.repeat(64), 'hex');
  const chave = await derivar(senha, sal, 32, opcoes);
  return timingSafeEqual(chave, esperado) && Boolean(partes);
}

module.exports = { gerarHash, verificarSenha };
