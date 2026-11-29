const readline = require('node:readline');
const { gerarHash } = require('./utils/senha-portal');

async function executar() {
  const entrada = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const senha of entrada) {
    if (senha.length < 12 || senha.length > 128) {
      throw new Error('Use uma senha entre 12 e 128 caracteres.');
    }
    process.stdout.write(`${await gerarHash(senha)}\n`);
    return;
  }
  throw new Error('Forneça a senha pela entrada padrão.');
}

executar().catch((erro) => {
  console.error(erro.message);
  process.exitCode = 1;
});
