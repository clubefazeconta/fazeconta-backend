const porId = (id) => document.getElementById(id);
const login = porId('login');
const painel = porId('painel');
const sair = porId('sair');
const tentar = porId('tentar');
const mensagem = porId('mensagem');
const contar = new Intl.NumberFormat('pt-BR');

async function api(caminho, dados) {
  const resposta = await fetch(
    '/api/afiliadas/' + caminho,
    dados && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify(dados),
    },
  );
  if (resposta.status === 204) return null;
  const corpo = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const erro = new Error(corpo.error || 'Serviço temporariamente indisponível.');
    erro.status = resposta.status;
    throw erro;
  }
  return corpo;
}

function abrirAba(aba) {
  for (const nome of ['inicio', 'metricas']) {
    porId(nome).hidden = nome !== aba;
    porId('aba-' + nome).setAttribute('aria-pressed', String(nome === aba));
  }
}

const filtroCupom = porId('filtro-cupom');

function mostrarLogin() {
  painel.hidden = sair.hidden = tentar.hidden = true;
  login.hidden = false;
  porId('cupons').replaceChildren();
  porId('totais').replaceChildren();
  porId('metricas-mensais').replaceChildren();
  filtroCupom.onchange = null;
  filtroCupom.length = 1;
  porId('leads').replaceChildren();
  abrirAba('inicio');
}

function linha(tabela, valores) {
  const linha = porId(tabela).insertRow();
  for (const valor of valores) linha.insertCell().textContent = valor;
}

const formatoMes = new Intl.DateTimeFormat('pt-BR', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

function formatarMes(mes) {
  return formatoMes.format(new Date(mes + '-01T00:00:00Z'));
}

function mostrarHistoricoMensal(totais, porCupom) {
  filtroCupom.length = 1;
  for (const { codigo } of porCupom) {
    const opcao = document.createElement('option');
    opcao.value = codigo;
    opcao.textContent = codigo;
    filtroCupom.append(opcao);
  }
  filtroCupom.disabled = !porCupom.length;
  filtroCupom.onchange = () => {
    const selecionado = porCupom.find(({ codigo }) => codigo === filtroCupom.value);
    porId('metricas-mensais').replaceChildren();
    for (const mes of selecionado?.meses ?? totais) {
      linha('metricas-mensais', [
        formatarMes(mes.mes),
        contar.format(mes.acessos),
        contar.format(mes.leads),
        contar.format(mes.assinaturas),
      ]);
    }
  };
  filtroCupom.onchange();
}

function mostrarPainel({
  cupons,
  historico,
  resumoMensal,
  metricasMensais,
  metricasMensaisPorCupom = [],
}) {
  if (resumoMensal) {
    porId('titulo-resumo').textContent = 'Métricas de ' + formatarMes(resumoMensal.mes);
  }
  for (const campo of ['acessos', 'leads', 'assinaturas']) {
    porId('mes-' + campo).textContent = resumoMensal ? contar.format(resumoMensal[campo]) : '—';
  }
  login.hidden = tentar.hidden = true;
  sair.hidden = painel.hidden = false;
  const lista = porId('cupons');
  lista.replaceChildren();
  porId('totais').replaceChildren();
  porId('leads').replaceChildren();
  mostrarHistoricoMensal(
    metricasMensais ?? (resumoMensal ? [resumoMensal] : []),
    metricasMensaisPorCupom,
  );
  if (!cupons.length) {
    const vazio = document.createElement('li');
    vazio.textContent = 'Nenhum cupom vinculado.';
    lista.append(vazio);
  }
  const totais = { acessos: 0, leads: 0, assinaturas: 0 };
  for (const cupom of cupons) {
    const item = document.createElement('li');
    const titulo = document.createElement('strong');
    const disponivel = cupom.disponivel ?? Boolean(cupom.desconto);
    titulo.textContent = cupom.codigo;
    if (!disponivel) {
      titulo.textContent += ' · Indisponível';
    } else if (cupom.desconto > 0) {
      titulo.textContent += ' · ' + contar.format(cupom.desconto) + '% de desconto';
    }
    item.append(titulo);
    if (disponivel) {
      const link = document.createElement('a');
      const url = new URL('/', location.origin);
      url.searchParams.set('cupom', cupom.codigo);
      link.href = link.textContent = url.href;
      const copiar = document.createElement('button');
      copiar.type = 'button';
      copiar.textContent = 'Copiar link';
      copiar.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(url.href);
          mensagem.textContent = 'Link copiado.';
        } catch {
          mensagem.textContent = 'Selecione o endereço do link para copiar.';
        }
      });
      item.append(document.createElement('br'), link, copiar);
    }
    lista.append(item);
    const campos = Object.keys(totais);
    for (const campo of campos) totais[campo] += cupom[campo];
    linha('totais', [cupom.codigo, ...campos.map((campo) => contar.format(cupom[campo]))]);
  }
  linha('totais', ['Total', ...Object.values(totais).map((valor) => contar.format(valor))]);
  for (const lead of historico) {
    linha('leads', [
      lead.idAssinante ?? '—',
      lead.data,
      lead.cupom,
      lead.assinatura ? 'Assinatura ativa' : 'Indicação',
    ]);
  }
  porId('sem-leads').hidden = Boolean(historico.length);
  porId('tabela-leads').hidden = !historico.length;
}

async function carregar() {
  mensagem.textContent = 'Carregando…';
  try {
    mostrarPainel(await api('painel'));
    mensagem.textContent = '';
  } catch (erro) {
    if (erro.status === 401) {
      mostrarLogin();
      mensagem.textContent = '';
    } else {
      tentar.hidden = false;
      mensagem.textContent = 'Não foi possível carregar o portal.';
    }
  }
}

login.addEventListener('submit', async (evento) => {
  evento.preventDefault();
  const botao = login.querySelector('button');
  botao.disabled = true;
  mensagem.textContent = 'Entrando…';
  try {
    await api('login', { email: porId('email').value, senha: porId('senha').value });
    login.reset();
    await carregar();
  } catch (erro) {
    mensagem.textContent = erro.message;
  } finally {
    botao.disabled = false;
  }
});

sair.addEventListener('click', async () => {
  try {
    await api('logout', {});
    mostrarLogin();
    mensagem.textContent = 'Sessão encerrada.';
    porId('email').focus();
  } catch {
    mensagem.textContent = 'Não foi possível sair. Tente novamente.';
  }
});

tentar.addEventListener('click', carregar);
porId('aba-inicio').addEventListener('click', () => abrirAba('inicio'));
porId('aba-metricas').addEventListener('click', () => abrirAba('metricas'));
carregar();
