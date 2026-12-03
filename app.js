// =============================================================================
// Aplicativo CLIA — app.js
// Uma página só (PWA). Supabase para banco e login; IndexedDB para funcionar
// sem internet; fila de sincronização que esvazia sozinha quando o sinal volta.
// =============================================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CONFIG = {
  url: 'https://qojifretsdskzdpnuazy.supabase.co',
  chave: 'sb_publishable_u5pmUEjeIA1rnyQbYkW7KQ_3bLtWgKn',   // chave pública: segura no app
  versao: '0.9.9',
};
const sb = createClient(CONFIG.url, CONFIG.chave);

// ----------------------------------------------------------------- utilidades
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uuid = () => crypto.randomUUID();
const hoje = () => new Date().toISOString().slice(0, 10);
const fmtData = (d) => d ? d.split('-').reverse().join('/') : '—';
const idade = (nasc) => {
  if (!nasc) return '';
  const n = new Date(nasc), h = new Date();
  let m = (h.getFullYear() - n.getFullYear()) * 12 + h.getMonth() - n.getMonth();
  if (h.getDate() < n.getDate()) m--;
  return `${Math.floor(m / 12)}a ${m % 12}m`;
};
// campo de data em três partes (dia / mês / ano) — muito mais rápido que o calendário do navegador
const MESES = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
function campoData(nome, valor) {
  const [a, m, d] = (valor || '').split('-').map(Number);
  const op = (n, sel, txt) => `<option value="${n}" ${n === sel ? 'selected' : ''}>${txt}</option>`;
  return `<div class="data3" data-nome="${nome}">
    <select data-p="d" aria-label="dia"><option value="">dia</option>${Array.from({length:31},(_,i)=>op(i+1,d,i+1)).join('')}</select>
    <select data-p="m" aria-label="mês"><option value="">mês</option>${MESES.map((n,i)=>op(i+1,m,n)).join('')}</select>
    <input data-p="a" type="number" inputmode="numeric" placeholder="ano" min="1900" max="2100" value="${a || ''}" aria-label="ano">
  </div>`;
}
// lê os campos data3 de um form e devolve {nome: 'AAAA-MM-DD' | null}
function lerDatas(form) {
  const r = {};
  form.querySelectorAll('.data3').forEach(el => {
    const d = el.querySelector('[data-p=d]').value, m = el.querySelector('[data-p=m]').value, a = el.querySelector('[data-p=a]').value;
    r[el.dataset.nome] = (d && m && a) ? `${a}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}` : null;
  });
  return r;
}

function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => t.hidden = true, ms);
}
const dispositivo = localStorage.getItem('clia.dispositivo') || (() => {
  const d = uuid(); localStorage.setItem('clia.dispositivo', d); return d; })();

// ----------------------------------------------------------------- IndexedDB
const DB = (() => {
  let db;
  const abrir = () => db ? Promise.resolve(db) : new Promise((ok, erro) => {
    const r = indexedDB.open('clia', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('cache');                     // chave -> dados (leitura offline)
      d.createObjectStore('fila', { keyPath: 'id' });   // gravações pendentes
    };
    r.onsuccess = () => { db = r.result; ok(db); };
    r.onerror = () => erro(r.error);
  });
  const tx = async (loja, modo, fn) => {
    const d = await abrir();
    return new Promise((ok, erro) => {
      const t = d.transaction(loja, modo), s = t.objectStore(loja), req = fn(s);
      t.oncomplete = () => ok(req && req.result);
      t.onerror = () => erro(t.error);
    });
  };
  // o cache guarda { __em: quando foi salvo, v: dados } para a limpeza saber a idade
  const cru = (r) => (r && typeof r === 'object' && '__em' in r) ? r.v : r;
  return {
    get: async (k) => cru(await tx('cache', 'readonly', s => s.get(k))),
    set: (k, v) => tx('cache', 'readwrite', s => s.put({ __em: Date.now(), v }, k)),
    em: async (k) => { const r = await tx('cache', 'readonly', s => s.get(k)); return (r && typeof r === 'object' && '__em' in r) ? r.__em : 0; },
    chaves: () => tx('cache', 'readonly', s => s.getAllKeys()),
    del: (k) => tx('cache', 'readwrite', s => s.delete(k)),
    filaAdd: (item) => tx('fila', 'readwrite', s => s.put(item)),
    filaDel: (id) => tx('fila', 'readwrite', s => s.delete(id)),
    filaTodos: () => tx('fila', 'readonly', s => s.getAll()),
  };
})();

// ----------------------------------------------------------------- rede e fila
const online = () => navigator.onLine;
async function gravar(tabela, registro, op = 'upsert') {
  // grava no servidor; sem sinal, guarda na fila e devolve como se tivesse gravado
  if (online()) {
    const q = op === 'upsert' ? sb.from(tabela).upsert(registro) : sb.from(tabela).update(registro).eq('id', registro.id);
    const { error } = await q;
    if (!error) return { ok: true };
    if (!/fetch|network|Failed/i.test(error.message)) return { ok: false, erro: error.message };
  }
  await DB.filaAdd({ id: uuid(), tabela, registro, op, em: Date.now() });
  atualizarBarraRede();
  return { ok: true, pendente: true };
}
async function sincronizar() {
  if (!online()) return;
  const itens = await DB.filaTodos();
  if (!itens.length) { atualizarBarraRede(); await limparLocal(); return; }
  mostrarRede('sync', `Sincronizando ${itens.length} registro(s)…`);
  let falhas = 0;
  for (const it of itens.sort((a, b) => a.em - b.em)) {
    const q = it.op === 'upsert' ? sb.from(it.tabela).upsert(it.registro) : sb.from(it.tabela).update(it.registro).eq('id', it.registro.id);
    const { error } = await q;
    if (error && !/fetch|network|Failed/i.test(error.message)) {
      // erro de regra (ex.: sem permissão): registra no servidor para a direção ver e tira da fila
      await sb.from('sync_pendencia').insert({ dispositivo_id: dispositivo, profissional_id: estado.eu?.id,
        entidade: it.tabela, entidade_id: it.registro.id, operacao: it.op === 'upsert' ? 'INSERIR' : 'ATUALIZAR',
        conteudo: it.registro, erro: error.message }).then(() => {});
      await DB.filaDel(it.id); falhas++;
    } else if (!error) await DB.filaDel(it.id);
    else break; // ainda sem rede
  }
  atualizarBarraRede();
  if (falhas) toast(`${falhas} registro(s) não puderam ser gravados — a direção foi avisada.`, 5000);
  if (!(await DB.filaTodos()).length) await limparLocal();
}
function mostrarRede(tipo, texto) { const r = $('#rede'); r.className = 'rede ' + tipo; r.textContent = texto; r.hidden = !texto; }
async function atualizarBarraRede() {
  const n = (await DB.filaTodos()).length;
  if (!online()) mostrarRede('off', `Sem internet — você pode continuar; ${n} registro(s) aguardando sincronização.`);
  else if (n) mostrarRede('sync', `${n} registro(s) aguardando sincronização…`);
  else mostrarRede('', '');
}
window.addEventListener('online', sincronizar);
window.addEventListener('offline', atualizarBarraRede);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sincronizar(); });
setInterval(sincronizar, 60_000);

// leitura com cache: tenta o servidor, guarda; sem rede, devolve o que tem
async function ler(chave, consulta) {
  if (online()) {
    let motivo = '';
    try {
      const { data, error } = await consulta();
      if (!error) { await DB.set(chave, data); return data; }
      motivo = error.message;
    } catch (e) { motivo = e.message; }
    // tinha internet mas o servidor não respondeu: avisa em vez de mostrar a cópia local em silêncio
    toast('Não consegui atualizar com o servidor (' + motivo.slice(0, 60) + '). Mostrando o que está salvo neste aparelho.', 6000);
    console.warn('ler(' + chave + '):', motivo);
  }
  return (await DB.get(chave)) ?? null;
}

// ------------------------------------------------- limpeza dos dados locais
// Politica de uso de aparelhos, itens 5.3 e 5.4: o que ja foi sincronizado nao
// fica guardado no aparelho. O registro da sessao sai da fila assim que o
// servidor confirma; o que sobra e a copia de leitura, apagada aqui.
const RETENCAO_H = 12;
const ehPessoal = (k) => !['base', 'eu', 'uid', 'mfa_em'].includes(k);
function chaveAberta() {
  const [rota, id] = (location.hash.replace('#/', '') || '').split('/');
  if (rota === 'sessao') return 'sessao:' + id;
  if (rota === 'avaliacao') return 'avaliacao:' + id;
  if (rota === 'paciente') return 'pasta:' + id;
  return null;
}
async function limparLocal({ tudo = false } = {}) {
  const agora = Date.now(), aberta = chaveAberta();
  let n = 0;
  for (const k of (await DB.chaves()) || []) {
    if (!tudo) {
      if (!ehPessoal(k) || k === aberta) continue;
      if (agora - (await DB.em(k)) < RETENCAO_H * 3600000) continue;
    }
    await DB.del(k); n++;
  }
  return n;
}
async function contarLocal() {
  return ((await DB.chaves()) || []).filter(ehPessoal).length;
}
setInterval(() => limparLocal(), 10 * 60000);

// ----------------------------------------------------------------- estado
const estado = { eu: null, mfa: null, especialidades: [], unidades: [], tipos: [], perfis: [], regras: {}, niveisPadrao: [] };
const souDirecao = () => estado.eu?.perfil === 'direcao';
const possoCadastrar = () => ['direcao', 'supervisor'].includes(estado.eu?.perfil);
const souOrientador = () => estado.eu?.perfil === 'supervisor';
const possoConfigurar = () => ['direcao', 'supervisor', 'terapeuta'].includes(estado.eu?.perfil);
// terapeuta só cria e edita objetivo da própria especialidade (decisão da direção, 01/12/2026)
const possoConfigurarEsp = (especialidade_id) =>
  estado.eu?.perfil === 'terapeuta'
    ? (especialidade_id || null) === (estado.eu?.especialidade_id || null)
    : possoConfigurar();

async function carregarBase() {
  const base = await ler('base', async () => {
    const [e, u, t, p, r, n] = await Promise.all([
      sb.from('especialidade').select('*').order('ordem'),
      sb.from('unidade').select('*').eq('ativo', true).order('nome'),
      sb.from('tipo_registro').select('*').order('ordem'),
      sb.from('perfil').select('*'),
      sb.from('regra_clinica').select('chave,valor'),
      sb.from('nivel_ajuda').select('tipo_registro_id,ordem,sigla,grau').is('programa_id', null).order('ordem'),
    ]);
    const error = e.error || u.error || t.error || p.error || r.error;
    return { data: { especialidades: e.data, unidades: u.data, tipos: t.data, perfis: p.data, regras: r.data, niveis: n.data || [] }, error };
  });
  if (base) {
    Object.assign(estado, { especialidades: base.especialidades, unidades: base.unidades, tipos: base.tipos, perfis: base.perfis, niveisPadrao: base.niveis || [] });
    estado.regras = Object.fromEntries((base.regras || []).map(x => [x.chave, x.valor]));
  }
}

// ----------------------------------------------------------------- navegação
const rotas = {};
function ir(hash) { location.hash = hash; }
window.addEventListener('hashchange', render);

async function render() {
  const app = $('#app');
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { telaLogin(app); return; }
  if ((await DB.get('uid')) !== session.user.id) {
    await limparLocal({ tudo: true });
    await DB.set('uid', session.user.id);
    estado.mfa = null;                               // a verificacao da conta anterior nao vale para esta
  }
  if (!estado.eu) {
    const { data, error } = await sb.rpc('meu_cadastro');
    if (error && !online()) { estado.eu = await DB.get('eu'); }
    else { estado.eu = data?.[0] || null; if (estado.eu) await DB.set('eu', estado.eu); }
    if (!estado.eu) { telaPendente(app, session.user.email, 'Seu cadastro ainda não foi criado. Feche e abra o app de novo; se continuar, fale com a direção.'); return; }
    if (!estado.eu.ativo) { telaPendente(app, session.user.email, 'Sua conta foi criada e está aguardando liberação da direção.'); return; }
    await carregarBase();
    sincronizar();
  }
  if (estado.mfa !== 'ok' && !(await portaoMfa(app))) return;
  const [rota, ...args] = (location.hash.replace('#/', '') || 'pacientes').split('/');
  (rotas[rota] || rotas.pacientes)(app, ...args);
}

// bloco da marca: usa logo.png quando existir; senão, o nome escrito
function marca(compacto) {
  return `<div class="brand sem-logo">
    <img class="logo" src="logo.svg" alt="CLIA Núcleo Comportamental" onload="this.closest('.brand').classList.remove('sem-logo')">
    <span class="nome"><span class="mark">C</span><span><b>CLIA</b>${compacto ? '' : '<small>Núcleo Comportamental</small>'}</span></span>
  </div>`;
}

function shell(conteudo, ativo) {
  const eu = estado.eu;
  const item = (h, txt, on) => `<button class="${on ? 'on' : ''}" onclick="location.hash='#/${h}'">${txt}</button>`;
  return `
  <div class="topbar">${marca(true)}<span class="topinfo">${esc(eu.unidade || 'Todas as unidades')}</span></div>
  <div class="shell">
    <aside class="side">
      ${marca(false)}
      <nav class="nav">
        ${item('pacientes', 'Pacientes', ativo === 'pacientes')}
        ${item('catalogo', 'Catálogo de programas', ativo === 'catalogo')}
        ${podeVerPainel() ? '<div class="sep">Direção</div>' + item('direcao', 'Painel', ativo === 'direcao') : ''}
        ${souDirecao() ? item('equipe', 'Profissionais e convites', ativo === 'equipe')
          : souOrientador() ? item('equipe', 'Substituições', ativo === 'equipe') : ''}
        <div class="sep">Conta</div>
        ${item('conta', eu.nome.split(' ')[0] + ' · ' + eu.perfil_nome, ativo === 'conta')}
      </nav>
      <div class="sidefoot">${esc(eu.unidade || 'Todas as unidades')}<br>v${CONFIG.versao} · ${online() ? 'online' : 'offline'}</div>
    </aside>
    <main class="main">${conteudo}</main>
  </div>
  <nav class="tabbar">
    ${item('pacientes', 'Pacientes', ativo === 'pacientes')}
    ${item('catalogo', 'Catálogo', ativo === 'catalogo')}
    ${podeVerPainel() ? item('direcao', 'Painel', ativo === 'direcao') : ''}
    ${souDirecao() || souOrientador() ? item('equipe', 'Equipe', ativo === 'equipe') : ''}
    ${item('conta', 'Conta', ativo === 'conta')}
  </nav>`;
}

// ----------------------------------------------------------------- login
function telaLogin(app, modo = 'entrar', msg = '') {
  app.innerHTML = `<div class="centro"><div class="login">
    ${marca(false)}
    <h1>${modo === 'entrar' ? 'Entrar' : modo === 'criar' ? 'Criar conta' : 'Recuperar senha'}</h1>
    <p class="sub">${modo === 'criar' ? 'Use o e-mail cadastrado pela direção.' : 'Use seu e-mail da CLIA.'}</p>
    ${msg ? `<div class="${msg.startsWith('!') ? 'erro' : 'ok'}" style="margin-bottom:12px">${esc(msg.replace(/^!/, ''))}</div>` : ''}
    <form class="form" id="f">
      ${modo === 'criar' ? '<div><label>Nome</label><input name="nome" required autocomplete="name"></div>' : ''}
      <div><label>E-mail</label><input name="email" type="email" required autocomplete="username"></div>
      ${modo !== 'senha' ? `<div><label>Senha</label><div class="comolho">
        <input name="senha" type="password" required minlength="8" autocomplete="${modo === 'criar' ? 'new-password' : 'current-password'}">
        <button type="button" class="olho" id="verSenha" aria-label="Mostrar senha">mostrar</button></div></div>` : ''}
      <button class="btn block" type="submit">${modo === 'entrar' ? 'Entrar' : modo === 'criar' ? 'Criar conta' : 'Enviar link'}</button>
    </form>
    <p style="margin-top:14px;font-size:13px;display:flex;gap:14px;justify-content:center">
      ${modo !== 'entrar' ? '<button class="link" data-m="entrar">Já tenho conta</button>' : ''}
      ${modo !== 'criar' ? '<button class="link" data-m="criar">Criar conta</button>' : ''}
      ${modo !== 'senha' ? '<button class="link" data-m="senha">Esqueci a senha</button>' : ''}
    </p></div></div>`;
  app.querySelectorAll('[data-m]').forEach(b => b.onclick = () => telaLogin(app, b.dataset.m));
  const olho = $('#verSenha', app);
  if (olho) olho.onclick = () => {
    const campo = olho.previousElementSibling;
    const vendo = campo.type === 'text';
    campo.type = vendo ? 'password' : 'text';
    olho.textContent = vendo ? 'mostrar' : 'ocultar';
    olho.setAttribute('aria-label', vendo ? 'Mostrar senha' : 'Ocultar senha');
    campo.focus();
  };
  $('#f', app).onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    const btn = ev.target.querySelector('button'); btn.disabled = true;
    let r;
    if (modo === 'entrar') r = await sb.auth.signInWithPassword({ email: f.email, password: f.senha });
    else if (modo === 'criar') r = await sb.auth.signUp({ email: f.email, password: f.senha, options: { data: { nome: f.nome } } });
    else r = await sb.auth.resetPasswordForEmail(f.email, { redirectTo: location.href.split('#')[0] });
    btn.disabled = false;
    if (r.error) return telaLogin(app, modo, '!' + traduzirErro(r.error.message));
    if (modo === 'criar' && !r.data.session) return telaLogin(app, 'entrar', 'Conta criada. Se a confirmação por e-mail estiver ligada, confira sua caixa de entrada antes de entrar.');
    if (modo === 'senha') return telaLogin(app, 'entrar', 'Enviamos um link para redefinir a senha.');
    estado.eu = null; render();
  };
}
function traduzirErro(m) {
  if (/Invalid login/i.test(m)) return 'E-mail ou senha incorretos.';
  if (/Email not confirmed/i.test(m)) return 'E-mail ainda não confirmado. Veja sua caixa de entrada.';
  if (/already registered/i.test(m)) return 'Este e-mail já tem conta. Use "Entrar".';
  if (/Password should/i.test(m)) return 'A senha precisa ter pelo menos 8 caracteres.';
  // mensagens da trava de cadastro de programa (vêm do banco sem acento)
  if (/especialidade principal/i.test(m)) return 'Escolha a especialidade principal. Sem ela o programa nunca aparece nas sugestões.';
  if (/area geral/i.test(m)) return 'Escolha a área geral. Sem ela o programa some das buscas por área.';
  if (/Ligue o programa a avaliacao/i.test(m)) return 'Ligue o programa à avaliação: escolha o item do protocolo, ou pelo menos o protocolo e o marco.';
  if (/Ja existe um programa ativo com esse nome/i.test(m)) {
    const n = (m.match(/"([^"]+) —/) || [])[1];
    return `Já existe um programa ativo com esse nome nessa especialidade. Diferencie o nome — por exemplo "${n || 'nome'} — objetos" ou "${n || 'nome'} — gestos".`;
  }
  if (/O programa precisa de um nome/i.test(m)) return 'O programa precisa de um nome.';
  return m;
}
function telaPendente(app, email, texto) {
  app.innerHTML = `<div class="centro"><div class="login">${marca(true)}
    <h1>Quase lá</h1><p class="sub">${esc(email)}</p><div class="ok">${esc(texto)}</div>
    <p style="margin-top:16px"><button class="btn ghost block" id="sair">Sair</button></p></div></div>`;
  $('#sair', app).onclick = async () => { await limparLocal({ tudo: true }); await sb.auth.signOut(); estado.eu = null; estado.mfa = null; render(); };
}

// ------------------------------------------------- dupla autenticação (MFA)
// Política de uso de aparelhos, item 3.5: obrigatória, pedida no primeiro
// acesso de cada aparelho; direção e supervisão reconfirmam de tempos em tempos.
// Quem ainda não cadastrou o segundo fator entra, mas o banco não devolve dado
// de paciente enquanto a sessão não estiver verificada (ver sessao_verificada).
const MFA_DIAS_CHEFIA = 7;

async function portaoMfa(app) {
  let aal, fatores;
  try {
    ({ data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel());
    ({ data: fatores } = await sb.auth.mfa.listFactors());
  } catch (e) { estado.mfa = 'ok'; return true; }    // sem rede: segue; o banco barra o que precisa
  const totp = (fatores?.totp || []);
  const ativos = totp.filter(f => f.status === 'verified');
  if (!ativos.length) { await telaMfaCadastro(app, totp); return false; }
  if (aal?.currentLevel !== 'aal2') { telaMfaCodigo(app, ativos[0].id, false); return false; }
  const chefia = ['direcao', 'supervisor'].includes(estado.eu?.perfil);
  const ultima = (await DB.get('mfa_em')) || 0;
  if (chefia && Date.now() - ultima > MFA_DIAS_CHEFIA * 86400000) { telaMfaCodigo(app, ativos[0].id, true); return false; }
  estado.mfa = 'ok';
  return true;
}

async function verificar(factorId, codigo) {
  const { data: ch, error: e1 } = await sb.auth.mfa.challenge({ factorId });
  if (e1) return e1.message;
  const { error: e2 } = await sb.auth.mfa.verify({ factorId, challengeId: ch.id, code: codigo });
  if (e2) return 'Código não confere. Use o próximo que o aplicativo mostrar.';
  await DB.set('mfa_em', Date.now());
  return null;
}

async function telaMfaCadastro(app, totp) {
  for (const f of totp) if (f.status !== 'verified') await sb.auth.mfa.unenroll({ factorId: f.id });
  const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'CLIA ' + Date.now() });
  if (error) {
    app.innerHTML = `<div class="centro"><div class="login">${marca(false)}<h1>Dupla autenticação</h1>
      <div class="erro">${esc(error.message)}</div>
      <p style="margin-top:14px"><button class="btn block" id="de">Tentar de novo</button></p></div></div>`;
    $('#de', app).onclick = () => render();
    return;
  }
  app.innerHTML = `<div class="centro"><div class="login">${marca(false)}
    <h1>Dupla autenticação</h1>
    <p class="sub">O prontuário guarda dado de saúde de criança, então a entrada tem duas etapas. Isso é pedido uma vez por aparelho.</p>
    <ol style="font-size:14px;line-height:1.7;padding-left:18px;margin:0 0 14px">
      <li>Instale um aplicativo autenticador no celular (Google Authenticator, Microsoft Authenticator ou similar).</li>
      <li>Leia o código abaixo com ele.</li>
      <li>Digite aqui os 6 dígitos que o aplicativo mostrar.</li>
    </ol>
    <div style="text-align:center;margin:12px 0"><img id="qr" alt="Código QR" style="width:200px;height:200px"></div>
    <p class="muted" style="font-size:12.5px;text-align:center">Sem câmera, ou o código acima não apareceu? No autenticador escolha <b>inserir chave manualmente</b>, deixe em "baseado em tempo" e digite:<br><code style="font-size:13px;letter-spacing:.06em;word-break:break-all">${esc(data.totp.secret)}</code></p>
    <form class="form" id="fm"><div><label>Código de 6 dígitos</label>
      <input name="c" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></div>
      <div class="acoes"><button class="btn block">Ativar</button></div></form>
    <p style="margin-top:14px"><button class="btn ghost block" id="sair">Sair</button></p></div></div>`;
  // O QR vem como data URI com SVG cru dentro, que nem todo navegador aceita.
  // Converte para blob; se ainda assim falhar, some com a imagem e sobra a chave.
  const qr = $('#qr', app);
  qr.onerror = () => qr.remove();
  try {
    const svg = data.totp.qr_code.replace(/^data:image\/svg\+xml[^,]*,/, '');
    qr.src = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  } catch (e) { qr.remove(); }
  $('#fm', app).onsubmit = async (ev) => {
    ev.preventDefault();
    const erro = await verificar(data.id, new FormData(ev.target).get('c').trim());
    if (erro) return toast(erro, 5000);
    toast('Dupla autenticação ativada.');
    render();
  };
  $('#sair', app).onclick = async () => { await sb.auth.signOut(); estado.eu = null; estado.mfa = null; render(); };
}

function telaMfaCodigo(app, factorId, reconfirmar) {
  app.innerHTML = `<div class="centro"><div class="login">${marca(false)}
    <h1>${reconfirmar ? 'Confirme que é você' : 'Código de verificação'}</h1>
    <p class="sub">${reconfirmar
      ? 'De tempos em tempos a direção e a supervisão confirmam o acesso. Abra o aplicativo autenticador e digite o código.'
      : 'Abra o aplicativo autenticador e digite o código de 6 dígitos.'}</p>
    <form class="form" id="fm"><div><label>Código</label>
      <input name="c" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required autofocus></div>
      <div class="acoes"><button class="btn block">Continuar</button></div></form>
    <p style="margin-top:14px"><button class="btn ghost block" id="sair">Sair</button></p></div></div>`;
  $('#fm', app).onsubmit = async (ev) => {
    ev.preventDefault();
    const erro = await verificar(factorId, new FormData(ev.target).get('c').trim());
    if (erro) return toast(erro, 5000);
    render();
  };
  $('#sair', app).onclick = async () => { await limparLocal({ tudo: true }); await sb.auth.signOut(); estado.eu = null; estado.mfa = null; render(); };
}

// ----------------------------------------------------------------- pacientes
rotas.pacientes = async (app) => {
  app.innerHTML = shell('<div class="spinner"></div>', 'pacientes');
  const pacs = await ler('pacientes', () => sb.from('paciente').select('id,nome,data_nascimento,unidade_id,hipotese,ativo').eq('ativo', true).order('nome')) || [];
  const unid = Object.fromEntries(estado.unidades.map(u => [u.id, u.nome]));
  const lista = (filtro = '') => pacs.filter(p => p.nome.toLowerCase().includes(filtro.toLowerCase())).map(p => `
    <div class="it" onclick="location.hash='#/paciente/${p.id}'"><div><b>${esc(p.nome)}</b>
      <small>${idade(p.data_nascimento)} · ${esc(unid[p.unidade_id] || '')}${p.hipotese ? ' · ' + esc(p.hipotese) : ''}</small></div><span class="tag">abrir</span></div>`).join('') || '<p class="muted">Nenhum paciente.</p>';
  $('.main', app).innerHTML = `
    <div class="phead"><div><h1>Pacientes</h1><p>${pacs.length} ativo(s) que você pode ver.</p></div>
      ${possoCadastrar() ? '<button class="btn" id="novo">+ Novo paciente</button>' : ''}</div>
    ${souOrientador() ? `<div class="card" style="margin-bottom:12px">
      <p class="muted" style="margin:0 0 8px;font-size:12.5px">Você vê os pacientes da sua equipe. Para cobrir uma falta ou uma urgência, abra uma cobertura: vale por algumas horas e fica registrada.</p>
      <button class="btn ghost sm" id="cobrir">Ver toda a unidade…</button></div>` : ''}
    <div class="busca"><input id="busca" placeholder="Buscar pelo nome…" autocomplete="off"></div>
    <div class="lista" id="lista">${lista()}</div>`;
  $('#busca', app).oninput = (e) => $('#lista', app).innerHTML = lista(e.target.value);
  const novo = $('#novo', app); if (novo) novo.onclick = () => formPaciente();
  const cob = $('#cobrir', app); if (cob) cob.onclick = formCobertura;
};

// cobertura: o orientador abre o acesso à unidade por algumas horas, com motivo e registro
function formCobertura() {
  modal(`<h3>Ver toda a unidade</h3>
    <p class="muted" style="margin:0 0 10px;font-size:13px">Libera os pacientes da sua unidade por um tempo curto. Fica registrado quem abriu, quando e por quê — é o que permite usar isso sem abrir o acesso para sempre.</p>
    <form class="form" id="fcob">
      <div><label>Motivo</label><input name="motivo" required placeholder="ex.: cobertura da Beltrana hoje"></div>
      <div><label>Por quanto tempo</label><select name="horas">
        <option value="2">2 horas</option><option value="4">4 horas</option>
        <option value="8" selected>8 horas (o dia)</option><option value="24">24 horas</option></select></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Abrir cobertura</button></div></form>`);
  $('#fcob').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    if (!online()) return toast('Para abrir cobertura é preciso estar com internet.', 5000);
    const { data, error } = await sb.rpc('abrir_cobertura', { p_motivo: f.motivo, p_horas: +f.horas });
    if (error) return toast(traduzirErro(error.message), 7000);
    await DB.del('pacientes');
    fecharModal();
    toast('Cobertura aberta até ' + new Date(data).toLocaleString('pt-BR', { hour: '2-digit', minute: '2-digit' }) + '.', 6000);
    render();
  };
}

function formPaciente(p = null) {
  const eu = estado.eu;
  const unidades = souDirecao() ? estado.unidades : estado.unidades.filter(u => u.id === eu.unidade_id);
  modal(`<h3>${p ? 'Editar ficha' : 'Novo paciente'}</h3>
    <form class="form" id="fp">
      <div><label>Nome completo</label><input name="nome" required value="${esc(p?.nome)}"></div>
      <div class="row">
        <div><label>Data de nascimento</label>${campoData('data_nascimento', p?.data_nascimento)}</div>
        <div><label>Unidade</label><select name="unidade_id" required>${unidades.map(u => `<option value="${u.id}" ${p?.unidade_id === u.id ? 'selected' : ''}>${esc(u.nome)}</option>`).join('')}</select></div>
      </div>
      <div class="row">
        <div><label>Hipótese diagnóstica</label><input name="hipotese" value="${esc(p?.hipotese)}"></div>
        <div><label>Nível de suporte</label><select name="nivel_suporte"><option value="">—</option>${[1,2,3].map(n => `<option ${p?.nivel_suporte == n ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      </div>
      <div class="row">
        <div><label>Convênio</label><input name="convenio" value="${esc(p?.convenio)}"></div>
        <div><label>Nº carteirinha</label><input name="identificador_convenio" value="${esc(p?.identificador_convenio)}"></div>
      </div>
      <div><label>Data de entrada</label>${campoData('data_entrada', p?.data_entrada || hoje())}</div>
      <div><label>Observações</label><textarea name="observacoes">${esc(p?.observacoes)}</textarea></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn" type="submit">Salvar</button></div>
    </form>`);
  $('#fp').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    for (const k in f) if (f[k] === '') f[k] = null;
    Object.assign(f, lerDatas(ev.target));
    if (!f.data_nascimento) return toast('Preencha dia, mês e ano de nascimento.');
    const reg = { id: p?.id || uuid(), ...f, ativo: true };
    const r = await gravar('paciente', reg);
    if (!r.ok) return toast('Não foi possível salvar: ' + r.erro, 5000);
    // atualiza cache local para aparecer mesmo offline
    const pacs = (await DB.get('pacientes')) || [];
    const i = pacs.findIndex(x => x.id === reg.id); i >= 0 ? pacs[i] = { ...pacs[i], ...reg } : pacs.push(reg);
    await DB.set('pacientes', pacs.sort((a, b) => a.nome.localeCompare(b.nome)));
    if (!p && eu.perfil !== 'recepcao') {
      // quem cadastra (direção/supervisor) entra na equipe para já poder abrir a pasta
      await gravar('equipe_paciente', { paciente_id: reg.id, profissional_id: eu.id, ativo: true });
    }
    fecharModal(); toast(r.pendente ? 'Salvo no aparelho; sincroniza quando a internet voltar.' : 'Salvo.');
    ir('#/paciente/' + reg.id);
    if (p) render();
  };
}

// ----------------------------------------------------------------- pasta do paciente
rotas.paciente = async (app, id, aba = 'ficha') => {
  app.innerHTML = shell('<div class="spinner"></div>', 'pacientes');
  const pasta = await ler('pasta:' + id, async () => {
    const [p, eq, sub, resp, ses, av] = await Promise.all([
      sb.from('paciente').select('*').eq('id', id).single(),
      sb.from('equipe_paciente').select('profissional_id,especialidade_id,ativo,profissional(nome,perfil_id,especialidade_id)').eq('paciente_id', id).eq('ativo', true),
      sb.from('subpasta').select('id,especialidade_id,objetivo(id,nome,fase,tipo_registro_id,medida_direcao,medida_meta,medida_unidade,objetivo,instrucao_sd,procedimento_ensino,passo_dica,procedimento_correcao,criterio_aprendizado,materiais,alvos_por_sessao,tentativas_alvo,ativo,alvo(id,nome,fase,ordem,ativo,data_adquirido,alvo_evolucao(resultado,fase_anterior,fase_nova,motivo,calculado_em),manutencao_agenda(data_programada,data_realizada)),objetivo_nivel_ajuda(ordem,sigla,grau))').eq('paciente_id', id).eq('ativo', true),
      sb.from('responsavel').select('*').eq('paciente_id', id),
      sb.from('sessao').select('id,subpasta_id,profissional_id,data_sessao,situacao,falta,observacoes,profissional(nome)').eq('paciente_id', id).order('data_sessao', { ascending: false }).limit(60),
      sb.from('avaliacao').select('id,protocolo_id,data_avaliacao,situacao,observacoes,protocolo(nome),profissional:aplicador_id(nome)').eq('paciente_id', id).order('data_avaliacao', { ascending: false }),
    ]);
    return { data: { paciente: p.data, equipe: eq.data || [], subpastas: sub.data || [], responsaveis: resp.data || [], sessoes: ses.data || [], avaliacoes: av.data || [] }, error: p.error };
  });
  if (!pasta?.paciente) { $('.main', app).innerHTML = '<p class="erro">Paciente não encontrado ou sem permissão.</p>'; return; }
  const { paciente: p, equipe, subpastas, responsaveis } = pasta;
  const esp = (eid) => estado.especialidades.find(e => e.id === eid);
  const abas = [['ficha', 'Ficha'], ['equipe', 'Equipe'], ['avaliacoes', 'Avaliações'], ['evolucao', 'Evolução'], ...estado.especialidades.filter(e => e.subpasta).map(e => ['sub-' + e.id, e.nome])];
  const unid = estado.unidades.find(u => u.id === p.unidade_id);

  let corpo = '';
  if (aba === 'ficha') {
    corpo = `<div class="card"><div class="phead" style="margin-bottom:12px"><h3>Identificação</h3>${possoCadastrar() ? '<button class="btn ghost sm" id="editar">Editar</button>' : ''}</div>
      <dl class="dl">
        <dt>Nascimento</dt><dd>${fmtData(p.data_nascimento)} (${idade(p.data_nascimento) || '—'})</dd>
        <dt>Unidade</dt><dd>${esc(unid?.nome || '—')}</dd>
        <dt>Hipótese</dt><dd>${esc(p.hipotese || '—')}</dd>
        <dt>Nível de suporte</dt><dd>${esc(p.nivel_suporte || '—')}</dd>
        <dt>Convênio</dt><dd>${esc(p.convenio || '—')} ${p.identificador_convenio ? '· ' + esc(p.identificador_convenio) : ''}</dd>
        <dt>Entrada</dt><dd>${fmtData(p.data_entrada)}</dd>
        <dt>Observações</dt><dd>${esc(p.observacoes || '—')}</dd>
      </dl></div>
      <div class="card" style="margin-top:14px"><div class="phead" style="margin-bottom:12px"><h3>Responsáveis</h3>${possoCadastrar() ? '<button class="btn ghost sm" id="novoresp">+ Responsável</button>' : ''}</div>
      ${responsaveis.length ? '<dl class="dl">' + responsaveis.map(r => `<dt>${esc(r.parentesco || 'Responsável')}</dt><dd>${esc(r.nome)}${r.telefone ? ' · ' + esc(r.telefone) : ''}${r.email ? ' · ' + esc(r.email) : ''}</dd>`).join('') + '</dl>' : '<p class="muted">Nenhum responsável cadastrado.</p>'}</div>
      ${souDirecao() ? `<div class="card" style="margin-top:14px;border-color:#e3c3c3">
        <h3 style="margin:0 0 6px">Excluir paciente</h3>
        <p class="muted" style="font-size:12.5px;margin:0 0 10px">Apaga a pasta inteira — ficha, responsáveis, avaliações, objetivos e sessões. Não dá para desfazer. Lembre que os registros de treino alimentam o prontuário e têm guarda de 20 anos: use só para cadastro feito por engano, duplicidade ou paciente que nunca foi atendido.</p>
        <button class="btn ghost sm" id="excluirpac">Excluir paciente…</button></div>` : ''}`;
  } else if (aba === 'equipe') {
    corpo = `<div class="card"><div class="phead" style="margin-bottom:12px"><h3>Equipe do paciente</h3>${['direcao','supervisor'].includes(estado.eu.perfil) ? '<button class="btn ghost sm" id="addeq">+ Profissional</button>' : ''}</div>
      ${equipe.length ? '<div class="lista">' + equipe.map(e => `<div class="it"><div><b>${esc(e.profissional?.nome || e.profissional_id)}</b><small>${esc(esp(e.especialidade_id || e.profissional?.especialidade_id)?.nome || '')}</small></div>
        ${['direcao','supervisor'].includes(estado.eu.perfil) ? `<button class="btn ghost sm" data-rm="${e.profissional_id}">remover</button>` : ''}</div>`).join('') + '</div>' : '<p class="muted">Ninguém na equipe ainda. Só quem está na equipe (ou a direção/supervisão) vê esta pasta.</p>'}</div>`;
  } else if (aba === 'evolucao') {
    corpo = '<div class="spinner"></div>';
  } else if (aba === 'avaliacoes') {
    const avs = pasta.avaliacoes || [];
    corpo = `<div class="phead" style="margin-bottom:10px"><div><h3>Avaliações</h3><p class="muted">Preencha o protocolo aqui e o app monta a lista de objetivos sugeridos.</p></div>
      ${possoConfigurar() ? '<button class="btn" id="novaav">+ Nova avaliação</button>' : ''}</div>
      ${avs.length ? `<div class="lista">${avs.map(a => `<div class="it" data-ver-av="${a.id}"><div><b>${esc(a.protocolo?.nome || 'Protocolo')}</b><small>${fmtData(a.data_avaliacao)} · ${esc(a.profissional?.nome || '')} · ${a.situacao === 'FINALIZADA' ? 'finalizada' : a.situacao === 'CANCELADA' ? 'cancelada' : 'em preenchimento'}</small></div><span class="tag ${a.situacao === 'INICIADA' ? 'w' : ''}">${a.situacao === 'INICIADA' ? 'continuar' : 'abrir'}</span></div>`).join('')}</div>` : '<p class="muted">Nenhuma avaliação ainda.</p>'}`;
  } else {
    const eid = aba.replace('sub-', ''), e = esp(eid);
    if (!e) { ir('#/paciente/' + id + '/ficha'); return; }
    const sub = subpastas.find(s => s.especialidade_id === eid);
    const objs = (sub?.objetivo || []).filter(o => o.ativo);
    const porFase = (f) => objs.filter(o => o.fase === f);
    const podeConf = possoConfigurarEsp(sub?.especialidade_id);
    const bloco = (titulo, lista) => lista.length ? `<h4 style="margin:14px 0 8px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink3)">${titulo} <span class="tag">${lista.length}</span></h4>${lista.map(o => cardObjetivo(o, podeConf)).join('')}` : '';
    const emAndamento = (pasta.sessoes || []).find(x => x.subpasta_id === sub?.id && x.situacao === 'INICIADA' && x.profissional_id === estado.eu.id);
    const treinaveis = objs.length;
    corpo = `<div class="phead" style="margin-bottom:10px"><div><h3>${esc(e.nome)}</h3><p class="muted">${objs.length} objetivo(s) ativo(s)</p></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${estado.eu.perfil !== 'recepcao' && treinaveis ? (emAndamento ? `<button class="btn" id="sessao" data-id="${emAndamento.id}">▶ Continuar sessão de ${fmtData(emAndamento.data_sessao)}</button>` : '<button class="btn" id="sessao">▶ Iniciar sessão</button>') : ''}
      ${podeConf ? '<button class="btn ghost" id="addobj">+ Objetivo do catálogo</button>' : ''}</div></div>
      ${!podeConf && possoConfigurar() ? '<p class="muted" style="margin:0 0 10px;font-size:12.5px">Você pode aplicar e registrar aqui, mas criar e editar objetivo é da especialidade desta subpasta.</p>' : ''}
      ${listaSessoes((pasta.sessoes || []).filter(x => x.subpasta_id === sub?.id))}
      ${objs.length ? bloco('Linha de base', porFase('LINHA_BASE')) + bloco('Intervenção', porFase('INTERVENCAO')) + bloco('Manutenção', porFase('MANUTENCAO')) + bloco('Generalização', porFase('GENERALIZACAO')) + bloco('Adquiridos', porFase('ADQUIRIDO')) : '<p class="muted">Nenhum objetivo nesta subpasta. Use "+ Objetivo do catálogo" ou aplique uma avaliação (em breve).</p>'}`;
  }

  $('.main', app).innerHTML = `
    <div class="phead"><div><p style="margin:0"><button class="link" onclick="location.hash='#/pacientes'">← Pacientes</button></p><h1>${esc(p.nome)}</h1>
      <p>${idade(p.data_nascimento)} · ${esc(unid?.nome || '')}${p.hipotese ? ' · ' + esc(p.hipotese) : ''}</p></div></div>
    <div class="tabs">${abas.filter(([k]) => !k.startsWith('sub-')).map(([k, t]) => `<button class="${aba === k ? 'on' : ''}" onclick="location.hash='#/paciente/${id}/${k}'">${esc(t)}</button>`).join('')}
      <span class="tabs-rot">Subpastas:</span></div>
    <div class="chips">${abas.filter(([k]) => k.startsWith('sub-')).map(([k, t]) => `<button class="${aba === k ? 'on' : ''}" onclick="location.hash='#/paciente/${id}/${k}'">${esc(t)}${contadorSub(subpastas, k.slice(4))}</button>`).join('')}</div>
    ${corpo}`;

  if (aba === 'evolucao') {
    const periodoAtual = () => sessionStorage.getItem('clia.periodo') || '90';
    const pintar = async (dias) => {
      sessionStorage.setItem('clia.periodo', dias);
      $('.main', app).innerHTML = await corpoEvolucao(p, dias);
      $('#perpac', app).onchange = (e) => pintar(e.target.value);
      const bc = $('#copiarevo', app);
      if (bc) bc.onclick = () => { const t = $('.card p', app).textContent; navigator.clipboard?.writeText(t).then(() => toast('Texto copiado.'), () => toast('Não consegui copiar; selecione o texto.')); };
    };
    pintar(periodoAtual());
  }
  const ed = $('#editar', app); if (ed) ed.onclick = () => formPaciente(p);
  const nr = $('#novoresp', app); if (nr) nr.onclick = () => formResponsavel(p.id);
  const ex = $('#excluirpac', app); if (ex) ex.onclick = () => formExcluirPaciente(p);
  const ae = $('#addeq', app); if (ae) ae.onclick = () => formEquipe(p);
  app.querySelectorAll('[data-rm]').forEach(b => b.onclick = async () => {
    if (!confirm('Remover da equipe?')) return;
    await sb.from('equipe_paciente').update({ ativo: false }).eq('paciente_id', p.id).eq('profissional_id', b.dataset.rm);
    render();
  });
  const ao = $('#addobj', app); if (ao) ao.onclick = () => escolherPrograma(p, aba.replace('sub-', ''), subpastas);
  const bs = $('#sessao', app); if (bs) bs.onclick = () => bs.dataset.id ? ir('#/sessao/' + bs.dataset.id) : iniciarSessao(p, aba.replace('sub-', ''), subpastas);
  app.querySelectorAll('[data-ver-sessao]').forEach(b => b.onclick = () => ir('#/sessao/' + b.dataset.verSessao));
  app.querySelectorAll('[data-ver-av]').forEach(b => b.onclick = () => ir('#/avaliacao/' + b.dataset.verAv));
  const na = $('#novaav', app); if (na) na.onclick = () => novaAvaliacao(p);
  app.querySelectorAll('[data-fase-menu]').forEach(b => b.onclick = () => menuFase(b.dataset.faseMenu));
  app.querySelectorAll('[data-meta]').forEach(b => b.onclick = () => menuMeta(b.dataset));
  app.querySelectorAll('[data-prox]').forEach(b => b.onclick = () => verProximos(b.dataset.prox, b.dataset.nome, p.id));
  app.querySelectorAll('[data-evo]').forEach(b => b.onclick = () => evolucaoObjetivo(b.dataset.evo, b.dataset.nome, '90'));
};
function contadorSub(subpastas, eid) {
  const n = (subpastas.find(s => s.especialidade_id === eid)?.objetivo || []).filter(o => o.ativo && o.fase !== 'ADQUIRIDO').length;
  return n ? ` <span class="tag b" style="padding:1px 7px">${n}</span>` : '';
}
// ---------- frequência e duração (programas que não são por tentativa)
const CHAVES_MEDIDA = ['FREQ', 'DUR'];
const chaveTipo = (o) => estado.tipos.find(t => t.id === o.tipo_registro_id)?.chave || null;
const ehMedida = (o) => CHAVES_MEDIDA.includes(chaveTipo(o));
function txtMedida(tipo, v, unidade) {
  if (v === null || v === undefined || v === '') return '—';
  v = +v;
  if (tipo === 'DUR') {
    const s = Math.round(v), m = Math.floor(s / 60), r = s % 60;
    return s < 60 ? `${s} s` : (r ? `${m} min ${r} s` : `${m} min`);
  }
  const n = v === Math.trunc(v) ? String(Math.trunc(v)) : String(v).replace('.', ',');
  let un = unidade || 'vezes';
  if (v === 1) un = un.toLowerCase() === 'vezes' ? 'vez' : (/s$/.test(un) && !/(ês|ões|ás|ís)$/i.test(un) ? un.slice(0, -1) : un);
  return `${n} ${un}`;
}
function txtMeta(o, tipo) {
  if (o.medida_meta === null || o.medida_meta === undefined || !o.medida_direcao) return null;
  return `${o.medida_direcao === 'DIMINUIR' ? 'no máximo' : 'pelo menos'} ${txtMedida(tipo, o.medida_meta, o.medida_unidade)}`;
}
const mmss = (seg) => { const s = Math.max(0, Math.round(seg)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
const bateuMeta = (o, v) => (o.medida_meta === null || o.medida_meta === undefined || !o.medida_direcao || v === null || v === undefined)
  ? null : (o.medida_direcao === 'AUMENTAR' ? +v >= +o.medida_meta : +v <= +o.medida_meta);

const FASE_CURTA = { LINHA_BASE: 'LB', INTERVENCAO: 'INT', MANUTENCAO: 'MAN', GENERALIZACAO: 'GEN', ADQUIRIDO: 'ADQ' };
const FASES = { LINHA_BASE: ['Linha de base', 'i'], INTERVENCAO: ['Intervenção', 'b'], MANUTENCAO: ['Manutenção', 'w'], GENERALIZACAO: ['Generalização', 'w'], ADQUIRIDO: ['Adquirido', ''] };

// Texto da sessão pronto para colar na evolução do Métodos.
// O app não escreve no Métodos: quem assina a evolução é o profissional.
function textoSessao(pk, ses, dec) {
  const hora = (iso) => { try { return new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
  const espNome = estado.especialidades.find(e => e.id === pk.especialidade_id)?.nome || '';
  const L = [];
  L.push(`Sessão de ${fmtData(ses.data_sessao)}${ses.inicio ? ' · ' + hora(ses.inicio) + (ses.fim ? ' às ' + hora(ses.fim) : '') : ''}${espNome ? ' · ' + espNome : ''}`);
  if (ses.falta) {
    L.push('Paciente faltou.');
    if (ses.observacoes) L.push('Observações: ' + ses.observacoes);
    return L.join('\n');
  }
  L.push('');
  for (const o of pk.objetivos) {
    const alvos = alvosDeHoje(o, pk.agenda);
    const tipo = estado.tipos.find(t => t.id === o.tipo_registro_id);
    const linhas = [];
    for (const a of alvos) {
      const ts = pk.tentativas.filter(t => t.alvo_id === a.id);
      const ms = pk.medidas.filter(m => m.alvo_id === a.id);
      if (!ts.length && !ms.length) continue;
      if (ms.length) {
        const v = ms[ms.length - 1].valor;
        const meta = txtMeta(o, tipo?.chave);
        const bateu = bateuMeta(o, v);
        linhas.push(`   - ${a.nome}: ${txtMedida(tipo?.chave, v, o.medida_unidade)}${meta ? ` (meta: ${meta}${bateu === null ? '' : bateu ? ' — atingiu' : ' — não atingiu'})` : ''}`);
      } else {
        const ind = ts.filter(t => t.independente).length;
        const err = ts.filter(t => t.erro).length;
        const ajudas = ts.filter(t => !t.independente && !t.erro).map(t => t.sigla_ajuda).filter(Boolean);
        const cont = {};
        for (const s of ajudas) cont[s] = (cont[s] || 0) + 1;
        const ajTxt = Object.entries(cont).map(([s, n]) => `${s} ${n}x`).join(', ');
        linhas.push(`   - ${a.nome}: ${ts.length} tentativa(s), ${ind} independente(s) (${Math.round(ind / ts.length * 100)}%)${err ? `, ${err} erro(s)` : ''}${ajTxt ? `, ajuda: ${ajTxt}` : ''}`);
      }
    }
    if (linhas.length) {
      L.push(`${o.nome} — ${FASES[o.fase]?.[0] || o.fase}`);
      L.push(...linhas);
    }
  }
  if ((dec || []).length) {
    L.push('');
    L.push('Decisões do critério de aprendizagem:');
    for (const e of dec) L.push(`   - ${e.alvo?.nome || ''}: ${FASES[e.fase_anterior]?.[0] || e.fase_anterior} para ${FASES[e.fase_nova]?.[0] || e.fase_nova} — ${e.motivo}`);
  }
  if (ses.fatores_externos) { L.push(''); L.push('Fatores externos: ' + ses.fatores_externos); }
  if (ses.observacoes) { L.push(''); L.push('Observações: ' + ses.observacoes); }
  return L.join('\n');
}

function copiar(txt, ok = 'Texto copiado.') {
  if (!navigator.clipboard) return toast('Não consegui copiar aqui; selecione o texto na tela.', 5000);
  navigator.clipboard.writeText(txt).then(() => toast(ok), () => toast('Não consegui copiar; selecione o texto na tela.', 5000));
}
function cardObjetivo(o, podeConf = possoConfigurar()) {
  const alvos = (o.alvo || []).filter(a => a.ativo).sort((a, b) => a.ordem - b.ordem);
  const tipo = estado.tipos.find(t => t.id === o.tipo_registro_id);
  const medida = ehMedida(o), meta = medida ? txtMeta(o, tipo.chave) : null;
  const campo = (rot, v) => v ? `<div class="campo"><b>${rot}</b>${esc(v)}</div>` : '';
  const hist = alvos.flatMap(a => (a.alvo_evolucao || []).map(e => ({ ...e, alvo: a.nome }))).sort((x, y) => y.calculado_em.localeCompare(x.calculado_em));
  const proxManut = (a) => { const g = (a.manutencao_agenda || []).filter(m => !m.data_realizada).sort((x, y) => x.data_programada.localeCompare(y.data_programada))[0]; return g ? ` · próx. ${fmtData(g.data_programada)}` : ''; };
  const ultima = hist[0];
  return `<div class="obj"><div class="cab"><div><h5>${esc(o.nome)}</h5>
      <div style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap"><span class="tag ${FASES[o.fase][1]}">${FASES[o.fase][0]}</span>${tipo ? `<span class="tag">${esc(tipo.chave === 'FREQ' ? 'frequência' : tipo.chave === 'DUR' ? 'duração' : tipo.chave)}</span>` : ''}${medida ? `<span class="tag ${meta ? '' : 'w'}">${meta ? 'meta: ' + esc(meta) : 'sem meta definida'}</span>` : `<span class="tag">${o.alvos_por_sessao} alvo(s)/sessão · ${o.tentativas_alvo} tent.</span>`}</div></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn ghost sm" data-evo="${o.id}" data-nome="${esc(o.nome)}">Evolução</button>${o.fase === 'ADQUIRIDO' && podeConf ? `<button class="btn sm" data-prox="${o.id}" data-nome="${esc(o.nome)}">Próximos objetivos</button>` : ''}${medida && podeConf ? `<button class="btn ghost sm" data-meta="${o.id}" data-tipo="${tipo.chave}" data-dir="${o.medida_direcao || ''}" data-val="${o.medida_meta ?? ''}" data-un="${esc(o.medida_unidade || '')}" data-nome="${esc(o.nome)}">${meta ? 'Mudar meta' : 'Definir meta'}</button>` : ''}${podeConf ? `<button class="btn ghost sm" data-fase-menu="${o.id}">Mudar fase</button>` : ''}</div></div>
    ${alvos.length ? `<div class="alvos">${alvos.map(a => `<span class="tag ${FASES[a.fase][1]}" title="${FASES[a.fase][0]}${a.fase === 'MANUTENCAO' ? proxManut(a) : ''}">${esc(a.nome)}${a.fase === 'MANUTENCAO' ? proxManut(a) : ''}</span>`).join('')}</div>` : ''}
    ${ultima ? `<div class="evol ${ultima.resultado === 'REGREDIU' ? 'ruim' : ''}"><b>${fmtData(ultima.calculado_em.slice(0, 10))} · ${esc(ultima.alvo)}</b> ${esc(ultima.motivo)}</div>` : ''}
    <details><summary>Ver procedimento${hist.length ? ' e histórico' : ''}</summary>${campo('Objetivo', o.objetivo)}${campo('Instrução (Sd)', o.instrucao_sd)}${campo('Procedimento de ensino', o.procedimento_ensino)}${campo('Passo da dica', o.passo_dica)}${campo('Correção', o.procedimento_correcao)}${campo('Critério', o.criterio_aprendizado)}${campo('Materiais', o.materiais)}
      ${hist.length ? `<div class="campo"><b>Histórico de fases</b>${hist.slice(0, 12).map(e => `<div class="evol ${e.resultado === 'REGREDIU' ? 'ruim' : ''}" style="margin-top:4px"><b>${fmtData(e.calculado_em.slice(0, 10))} · ${esc(e.alvo)} · ${FASES[e.fase_anterior]?.[0] || e.fase_anterior} → ${FASES[e.fase_nova]?.[0] || e.fase_nova}</b> ${esc(e.motivo)}</div>`).join('')}</div>` : ''}</details></div>`;
}
// meta dos programas de frequência e duração: quanto, e se é para aumentar ou diminuir
function menuMeta(d) {
  const dur = d.tipo === 'DUR';
  const v = d.val === '' ? null : +d.val;
  const min = dur && v !== null ? Math.floor(v / 60) : '';
  const seg = dur && v !== null ? Math.round(v) % 60 : '';
  modal(`<h3>Meta — ${esc(d.nome)}</h3>
    <p class="muted" style="margin:0 0 10px;font-size:13px">${dur
      ? 'Quanto tempo o comportamento precisa durar para contar como alcançado.'
      : 'Quantas vezes o comportamento precisa acontecer para contar como alcançado.'}
      Enquanto não houver meta, o app registra os números mas não muda a fase sozinho.</p>
    <form class="form" id="fmeta">
      <div><label>O que se espera</label><select name="medida_direcao">
        <option value="">— sem meta (fase manual) —</option>
        <option value="AUMENTAR" ${d.dir === 'AUMENTAR' ? 'selected' : ''}>Aumentar (quanto maior, melhor)</option>
        <option value="DIMINUIR" ${d.dir === 'DIMINUIR' ? 'selected' : ''}>Diminuir (quanto menor, melhor)</option>
      </select></div>
      ${dur
        ? `<div class="data3"><div><label>Minutos</label><input name="min" type="number" min="0" inputmode="numeric" value="${min}"></div>
             <div><label>Segundos</label><input name="seg" type="number" min="0" max="59" inputmode="numeric" value="${seg}"></div></div>`
        : `<div class="data3"><div><label>Quantas vezes</label><input name="meta" type="number" min="0" step="0.5" inputmode="decimal" value="${d.val}"></div>
             <div style="flex:2"><label>Unidade</label><input name="medida_unidade" placeholder="vezes" value="${esc(d.un || '')}"></div></div>`}
      <p class="muted" style="margin:0;font-size:12.5px">O critério de sessões seguidas é o mesmo dos outros programas (${estado.regras.CRIT_SESSOES || 3} sessões).</p>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Salvar</button></div></form>`);
  $('#fmeta').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    const up = { id: d.meta, medida_direcao: f.medida_direcao || null };
    if (!f.medida_direcao) { up.medida_meta = null; }
    else if (dur) {
      const t = (+f.min || 0) * 60 + (+f.seg || 0);
      if (!t) return toast('Informe o tempo da meta.');
      up.medida_meta = t;
    } else {
      if (f.meta === '' || +f.meta < 0) return toast('Informe quantas vezes.');
      up.medida_meta = +f.meta;
      up.medida_unidade = (f.medida_unidade || '').trim() || null;
    }
    const r = await gravar('objetivo', up, 'update');
    if (!r.ok) return toast('Não consegui salvar: ' + r.erro, 5000);
    fecharModal();
    toast(up.medida_meta === null ? 'Meta removida.' : 'Meta salva.');
    render();
  };
}

function menuFase(objId) {
  modal(`<h3>Mudar fase do objetivo</h3><p class="muted" style="margin:0 0 10px;font-size:13px">Normalmente o app muda a fase sozinho pelo critério ao finalizar a sessão. Use aqui só quando precisar forçar; fica registrado no histórico com seu nome.</p>
    <form class="form" id="fm">
      <div><label>Nova fase (todos os alvos ativos)</label><select name="fase">${Object.entries(FASES).map(([k, v]) => `<option value="${k}">${v[0]}</option>`).join('')}</select></div>
      <div><label>Motivo</label><input name="motivo" placeholder="ex.: supervisão decidiu avançar" required></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Mudar</button></div></form>`);
  $('#fm').onsubmit = async (ev) => {
    ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target));
    if (!online()) return toast('Mudança manual de fase precisa de internet.');
    const { data, error } = await sb.rpc('mudar_fase_manual', { p_objetivo: objId, p_fase: f.fase, p_motivo: f.motivo });
    if (error) return toast(error.message, 5000);
    fecharModal(); toast(`${data} alvo(s) alterado(s).`); render();
  };
}

function formResponsavel(pacienteId) {
  modal(`<h3>Responsável</h3><form class="form" id="fr">
    <div><label>Nome</label><input name="nome" required></div>
    <div class="row"><div><label>Parentesco</label><input name="parentesco" placeholder="mãe, pai, avó…"></div><div><label>Telefone</label><input name="telefone"></div></div>
    <div><label>E-mail</label><input name="email" type="email"></div>
    <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Salvar</button></div></form>`);
  $('#fr').onsubmit = async (ev) => {
    ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target));
    for (const k in f) if (f[k] === '') f[k] = null;
    const r = await gravar('responsavel', { id: uuid(), paciente_id: pacienteId, ...f });
    if (!r.ok) return toast(r.erro, 5000);
    fecharModal(); render();
  };
}
async function formEquipe(p) {
  const { data: profs } = await sb.from('profissional').select('id,nome,especialidade_id,unidade_id,perfil(chave)').eq('ativo', true).order('nome');
  const lista = (profs || []).filter(x => ['terapeuta', 'aplicador', 'supervisor'].includes(x.perfil?.chave));
  modal(`<h3>Adicionar à equipe</h3><form class="form" id="fe">
    <div><label>Profissional</label><select name="profissional_id" required>${lista.map(x => `<option value="${x.id}">${esc(x.nome)} — ${esc(estado.especialidades.find(e => e.id === x.especialidade_id)?.nome || x.perfil?.chave)}</option>`).join('')}</select></div>
    <div><label>Atua na subpasta</label><select name="especialidade_id"><option value="">(a da pessoa)</option>${estado.especialidades.filter(e => e.subpasta).map(e => `<option value="${e.id}">${esc(e.nome)}</option>`).join('')}</select></div>
    <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Adicionar</button></div></form>`);
  $('#fe').onsubmit = async (ev) => {
    ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target));
    const prof = lista.find(x => x.id === f.profissional_id);
    const r = await gravar('equipe_paciente', { paciente_id: p.id, profissional_id: f.profissional_id, especialidade_id: f.especialidade_id || prof?.especialidade_id || null, ativo: true });
    if (!r.ok) return toast(r.erro, 5000);
    fecharModal(); render();
  };
}

// ----------------------------------------------------------------- catálogo -> objetivo
async function escolherPrograma(p, eid, subpastas) {
  const e = estado.especialidades.find(x => x.id === eid);
  const { data: areas } = await sb.from('area_geral').select('codigo,nome').order('ordem');
  modal(`<h3>Objetivo do catálogo — ${esc(e.nome)}</h3>
    <div class="busca" style="flex-wrap:wrap">
      <select id="area"><option value="">Todas as áreas</option>${(areas || []).map(a => `<option value="${a.codigo}">${esc(a.nome)}</option>`).join('')}</select>
      <input id="qb" placeholder="Filtrar pelo nome (opcional)…" autocomplete="off">
      <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;white-space:nowrap"><input type="checkbox" id="todas"> todas as especialidades</label>
    </div>
    <div class="cat" id="cat"><div class="spinner"></div></div>
    <p class="muted" id="catinfo" style="font-size:12px;margin:6px 0 0"></p>
    <div class="acoes"><button type="button" class="btn ghost" data-fechar>Fechar</button></div>`);
  let t;
  const buscar = async () => {
    const q = $('#qb').value.trim(), area = $('#area').value, LIM = 150;
    let c = sb.from('programa_completo').select('id,nome,especialidade_nome,area_nome,item_texto').eq('ativo', true).order('nome').limit(LIM);
    if (!$('#todas').checked) c = c.eq('especialidade_id', eid);
    if (area) c = c.eq('area_codigo', area);
    if (q) c = c.ilike('nome', `%${q}%`);
    const { data } = await c;
    $('#cat').innerHTML = (data || []).map(pr => `<button data-id="${pr.id}">${esc(pr.nome)}<small>${esc(pr.especialidade_nome || '')}${pr.area_nome ? ' · ' + esc(pr.area_nome) : ''}${pr.item_texto ? ' · avaliação: ' + esc(pr.item_texto.slice(0, 60)) : ''}</small></button>`).join('') || '<p class="muted">Nada encontrado.</p>';
    $('#catinfo').textContent = (data || []).length >= LIM ? `Mostrando os primeiros ${LIM} — escolha uma área ou digite parte do nome para afinar.` : `${(data || []).length} programa(s).`;
    $('#cat').querySelectorAll('button').forEach(b => b.onclick = () => confirmarObjetivo(p, eid, subpastas, b.dataset.id));
  };
  $('#qb').oninput = () => { clearTimeout(t); t = setTimeout(buscar, 250); };
  $('#area').onchange = buscar; $('#todas').onchange = buscar;
  buscar();
}
async function confirmarObjetivo(p, eid, subpastas, programaId) {
  const [{ data: pr }, { data: alvos }, { data: niveis }] = await Promise.all([
    sb.from('programa_completo').select('*').eq('id', programaId).single(),
    sb.from('programa_alvo').select('*').eq('programa_id', programaId).eq('ativo', true).order('ordem'),
    sb.from('nivel_ajuda').select('*').eq('programa_id', programaId).order('ordem'),
  ]);
  let nv = niveis || [];
  if (!nv.length) { const { data } = await sb.from('nivel_ajuda').select('*').eq('tipo_registro_id', pr.tipo_registro_id).is('programa_id', null).order('ordem'); nv = data || []; }
  const R = estado.regras;
  modal(`<h3>${esc(pr.nome)}</h3>
    <form class="form" id="fo">
      <div class="row"><div><label>Alvos por sessão</label><input name="alvos_por_sessao" type="number" min="1" value="${pr.alvos_por_sessao || 1}"></div>
        <div><label>Tentativas por alvo</label><input name="tentativas_alvo" type="number" min="1" value="${pr.tentativas_alvo || 3}"></div></div>
      <div class="row"><div><label>Critério: % independentes</label><input name="criterio_pct" type="number" min="1" max="100" value="${R.CRIT_PCT || 80}"></div>
        <div><label>em sessões seguidas</label><input name="criterio_sessoes" type="number" min="1" value="${R.CRIT_SESSOES || 3}"></div></div>
      <div class="row"><div><label>Manutenção a cada</label><input name="manut_cada" type="number" min="1" value="${R.MANUT_CADA || 1}"></div>
        <div><label>unidade / quantas</label><div style="display:flex;gap:6px"><select name="manut_unidade">${['DIA','SEMANA','MES'].map(u => `<option ${u === (R.MANUT_UNIDADE || 'SEMANA') ? 'selected' : ''}>${u}</option>`).join('')}</select><input name="manut_qtd" type="number" min="1" value="${R.MANUT_QTD || 4}" style="width:70px"></div></div></div>
      <div><label>Fase inicial</label><select name="fase"><option value="LINHA_BASE">Linha de base</option><option value="INTERVENCAO">Intervenção</option></select></div>
      <div><label>Alvos (um por linha; pode editar)</label><textarea name="alvos" style="min-height:110px">${esc((alvos || []).map(a => a.nome).join('\n'))}</textarea></div>
      <p class="muted" style="margin:0;font-size:12.5px">Níveis de ajuda: ${nv.map(n => esc(n.sigla)).join(' › ') || 'padrão do tipo de registro'}.
        ${pr.passo_dica_padrao ? '<br><span class="padrao">Passo da dica, correção e critério vêm do padrão da clínica (pode editar depois).</span>' : ''}</p>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Adicionar à pasta</button></div>
    </form>`);
  $('#fo').onsubmit = async (ev) => {
    ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target));
    // subpasta existe? senão cria
    let sub = subpastas.find(s => s.especialidade_id === eid);
    if (!sub) { sub = { id: uuid(), paciente_id: p.id, especialidade_id: eid, ativo: true }; const r = await gravar('subpasta', sub); if (!r.ok) return toast(r.erro, 5000); }
    const obj = { id: uuid(), subpasta_id: sub.id, programa_id: pr.id, nome: pr.nome, tipo_registro_id: pr.tipo_registro_id,
      protocolo_id: pr.protocolo_id, habilidade_id: pr.habilidade_id, marco: pr.marco, origem_item_id: pr.item_id,
      alvos_por_sessao: +f.alvos_por_sessao, tentativas_alvo: +f.tentativas_alvo,
      objetivo: pr.objetivo, instrucao_sd: pr.instrucao_sd, procedimento_ensino: pr.procedimento_ensino,
      passo_dica: pr.passo_dica_final, procedimento_correcao: pr.procedimento_correcao_final, criterio_aprendizado: pr.criterio_aprendizado_final,
      materiais: pr.materiais, observacoes: pr.observacoes, fase: f.fase,
      criterio_pct: +f.criterio_pct, criterio_sessoes: +f.criterio_sessoes, manut_cada: +f.manut_cada, manut_unidade: f.manut_unidade, manut_qtd: +f.manut_qtd,
      data_entrada: hoje(), ativo: true, criado_por: estado.eu.id };
    let r = await gravar('objetivo', obj); if (!r.ok) return toast('Não foi possível salvar: ' + r.erro, 6000);
    const nomes = f.alvos.split('\n').map(s => s.trim()).filter(Boolean);
    for (const [i, nome] of nomes.entries()) await gravar('alvo', { id: uuid(), objetivo_id: obj.id, ordem: i, nome, fase: f.fase, ativo: true });
    for (const n of nv) await gravar('objetivo_nivel_ajuda', { id: uuid(), objetivo_id: obj.id, ordem: n.ordem, sigla: n.sigla, grau: n.grau });
    fecharModal(); toast(r.pendente ? 'Objetivo guardado no aparelho; sincroniza depois.' : 'Objetivo adicionado.'); render();
  };
}

// ----------------------------------------------------------------- sessão (registro de tentativas)
function listaSessoes(ss) {
  if (!ss.length) return '';
  const rot = { CRIADA: 'criada', INICIADA: 'em andamento', FINALIZADA: 'finalizada', CANCELADA: 'cancelada' };
  return `<details class="card" style="margin-bottom:14px;padding:10px 14px"><summary style="cursor:pointer;font-weight:600;font-size:13px">Sessões (${ss.length})</summary>
    <div class="lista" style="margin-top:10px">${ss.slice(0, 20).map(x => `<div class="it" data-ver-sessao="${x.id}"><div><b>${fmtData(x.data_sessao)}${x.falta ? ' · falta' : ''}</b><small>${esc(x.profissional?.nome || '')} · ${rot[x.situacao] || x.situacao}${x.observacoes ? ' · ' + esc(x.observacoes.slice(0, 60)) : ''}</small></div><span class="tag ${x.situacao === 'INICIADA' ? 'w' : ''}">${x.situacao === 'INICIADA' ? 'continuar' : 'abrir'}</span></div>`).join('')}</div></details>`;
}

// níveis de ajuda de um objetivo: os dele ou, se não tiver, os padrão do tipo de registro
function niveisDo(o) {
  const prop = (o.objetivo_nivel_ajuda || []).slice().sort((a, b) => a.ordem - b.ordem);
  if (prop.length) return prop;
  return estado.niveisPadrao.filter(n => n.tipo_registro_id === o.tipo_registro_id).sort((a, b) => a.ordem - b.ordem);
}

// quais alvos entram hoje:
// - treino (linha de base e intervenção): até "alvos por sessão";
// - manutenção/generalização, e alvo já adquirido com manutenção marcada: entram além do limite,
//   mas só quando a data programada é hoje ou já passou.
function alvosDeHoje(o, agenda) {
  const alvos = (o.alvo || []).filter(a => a.ativo).sort((a, b) => a.ordem - b.ordem);
  const h = hoje();
  const pendente = (a) => (agenda || []).filter(g => g.alvo_id === a.id && !g.data_realizada);
  const treino = alvos.filter(a => a.fase === 'LINHA_BASE' || a.fase === 'INTERVENCAO').slice(0, Math.max(1, o.alvos_por_sessao || 1));
  const manut = alvos.filter(a => {
    if (a.fase === 'LINHA_BASE' || a.fase === 'INTERVENCAO') return false;
    const ag = pendente(a);
    if (a.fase === 'ADQUIRIDO') return ag.some(g => g.data_programada <= h);
    return ag.length ? ag.some(g => g.data_programada <= h) : true;
  });
  return [...treino, ...manut];
}

async function iniciarSessao(p, eid, subpastas) {
  let sub = subpastas.find(s => s.especialidade_id === eid);
  if (!sub) return toast('Esta subpasta ainda não tem objetivos.');
  const ses = { id: uuid(), paciente_id: p.id, subpasta_id: sub.id, profissional_id: estado.eu.id, data_sessao: hoje(),
    situacao: 'INICIADA', inicio: new Date().toISOString(), dispositivo_id: dispositivo };
  const r = await gravar('sessao', ses);
  if (!r.ok) return toast('Não foi possível iniciar: ' + r.erro, 6000);
  // guarda o pacote da sessão no aparelho para funcionar sem internet
  await DB.set('sessao:' + ses.id, { sessao: ses, paciente: { id: p.id, nome: p.nome }, especialidade_id: sub.especialidade_id, objetivos: montarObjetivosSessao(sub), tentativas: [], medidas: [], agenda: [] });
  ir('#/sessao/' + ses.id);
}
function montarObjetivosSessao(sub) {
  // objetivo adquirido ainda entra se tiver manutenção pendente — alvosDeHoje decide o que aparece
  return (sub.objetivo || []).filter(o => o.ativo).map(o => ({ ...o, especialidade_id: sub.especialidade_id, niveis: niveisDo(o) }));
}

rotas.sessao = async (app, id) => {
  app.innerHTML = shell('<div class="spinner"></div>', 'pacientes');
  // pacote: tenta o servidor (sessão + objetivos da subpasta + tentativas já feitas); sem rede, usa o guardado
  let pk = await ler('sessao:' + id, async () => {
    const { data: ses, error } = await sb.from('sessao').select('*').eq('id', id).single();
    if (error) return { error };
    const [{ data: pac }, { data: sub }, { data: tent }] = await Promise.all([
      sb.from('paciente').select('id,nome').eq('id', ses.paciente_id).single(),
      sb.from('subpasta').select('id,especialidade_id,objetivo(id,nome,fase,tipo_registro_id,medida_direcao,medida_meta,medida_unidade,alvos_por_sessao,tentativas_alvo,instrucao_sd,procedimento_ensino,passo_dica,procedimento_correcao,criterio_aprendizado,materiais,ativo,alvo(id,nome,fase,ordem,ativo),objetivo_nivel_ajuda(ordem,sigla,grau))').eq('id', ses.subpasta_id).single(),
      sb.from('tentativa').select('id,alvo_id,numero,sigla_ajuda,independente,erro').eq('sessao_id', id),
    ]);
    const { data: meds } = await sb.from('medida').select('id,alvo_id,tipo,valor,observacao_seg').eq('sessao_id', id);
    const alvoIds = (sub?.objetivo || []).flatMap(o => (o.alvo || []).map(a => a.id));
    const { data: agenda } = alvoIds.length ? await sb.from('manutencao_agenda').select('id,alvo_id,data_programada,data_realizada').in('alvo_id', alvoIds).is('data_realizada', null) : { data: [] };
    return { data: { sessao: ses, paciente: pac, especialidade_id: sub?.especialidade_id, objetivos: montarObjetivosSessao(sub || {}), tentativas: tent || [], medidas: meds || [], agenda: agenda || [] }, error: null };
  });
  if (!pk) { $('.main', app).innerHTML = '<p class="erro">Sessão não encontrada neste aparelho e sem conexão.</p>'; return; }
  const { sessao: ses, paciente: pac } = pk;
  const fechada = ses.situacao === 'FINALIZADA' || ses.situacao === 'CANCELADA';
  const minha = ses.profissional_id === estado.eu.id || ['direcao', 'supervisor'].includes(estado.eu.perfil);
  const podeEditar = !fechada && minha;
  const tent = (alvoId, n) => pk.tentativas.find(t => t.alvo_id === alvoId && t.numero === n);
  const pct = (alvoIds) => { const ts = pk.tentativas.filter(t => alvoIds.includes(t.alvo_id)); return ts.length ? Math.round(100 * ts.filter(t => t.independente).length / ts.length) : null; };
  const tiposTent = ['TDE', 'TDI', 'AT', 'EN'];
  let aberto = null; // {alvoId, numero} com o seletor de nível aberto
  pk.medidas = pk.medidas || [];
  const med = (alvoId) => pk.medidas.find(m => m.alvo_id === alvoId);
  const cronos = {};   // alvoId -> { acc: segundos parados, t0: ms de quando começou a correr }
  let relogio = null;
  const tempoDe = (alvoId) => { const c = cronos[alvoId]; if (!c) return +(med(alvoId)?.valor || 0); return c.acc + (c.t0 ? (Date.now() - c.t0) / 1000 : 0); };
  const pintarTempos = () => {
    const els = app.querySelectorAll('[data-tempo]');
    if (!els.length) { if (relogio) { clearInterval(relogio); relogio = null; } return; }
    els.forEach(el => { el.textContent = mmss(tempoDe(el.dataset.tempo)); });
  };
  const ajustarRelogio = () => {
    const correndo = Object.values(cronos).some(c => c.t0);
    if (correndo && !relogio) relogio = setInterval(pintarTempos, 500);
    if (!correndo && relogio) { clearInterval(relogio); relogio = null; }
  };

  // um número por alvo: contador (frequência) ou cronômetro (duração)
  const blocoMedida = (o, chave) => {
    const alvos = alvosDeHoje(o, pk.agenda);
    if (!alvos.length) return '';
    const meta = txtMeta(o, chave);
    const linhas = alvos.map(a => {
      const m = med(a.id), v = m ? +m.valor : null;
      const ok = bateuMeta(o, v);
      const emManut = ['MANUTENCAO', 'GENERALIZACAO'].includes(a.fase) || (a.fase === 'ADQUIRIDO' && (pk.agenda || []).some(g => g.alvo_id === a.id && !g.data_realizada));
      const cab = `<div class="alvo-nome"><span class="tag ${FASES[a.fase][1]}" style="padding:1px 7px">${FASE_CURTA[a.fase] || ''}</span>${emManut ? ' <span class="tag w" style="padding:1px 7px">manutenção</span>' : ''} ${esc(a.nome)}${ok === null ? '' : ` <span class="tag ${ok ? 'b' : 'w'}" style="padding:1px 7px">${ok ? 'na meta' : 'fora da meta'}</span>`}</div>`;
      if (chave === 'FREQ') {
        return `<div class="alvo-linha medida">${cab}
          <div class="contador">
            <button class="cnt" data-freq="${a.id}" data-d="-1" ${podeEditar && (v === null || v > 0) ? '' : 'disabled'} title="${v === null ? 'registrar 0 (não ocorreu)' : 'tirar 1'}">−</button>
            <span class="cnt-v">${v === null ? '—' : txtMedida('FREQ', v, o.medida_unidade)}</span>
            <button class="cnt mais" data-freq="${a.id}" data-d="1" ${podeEditar ? '' : 'disabled'}>+</button>
            ${podeEditar ? `<button class="btn ghost sm" data-digitar="${a.id}" data-tipo="FREQ">digitar</button>` : ''}
          </div></div>`;
      }
      const correndo = !!cronos[a.id]?.t0;
      return `<div class="alvo-linha medida">${cab}
        <div class="contador">
          <span class="cnt-v tempo" data-tempo="${a.id}">${mmss(tempoDe(a.id))}</span>
          ${podeEditar ? `<button class="btn ${correndo ? '' : 'ghost'} sm" data-crono="${a.id}">${correndo ? 'Parar' : 'Iniciar'}</button>
          <button class="btn ghost sm" data-digitar="${a.id}" data-tipo="DUR">digitar</button>` : ''}
        </div></div>`;
    }).join('');
    return `<div class="obj"><div class="cab"><div><h5>${esc(o.nome)}</h5>
        <div style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap"><span class="tag ${FASES[o.fase][1]}">${FASES[o.fase][0]}</span><span class="tag">${chave === 'FREQ' ? 'frequência' : 'duração'}</span><span class="tag ${meta ? '' : 'w'}">${meta ? 'meta: ' + esc(meta) : 'sem meta — fase manual'}</span></div></div></div>
      ${linhas}
      <details style="margin-top:6px;font-size:12.5px"><summary>Procedimento</summary>${[['Sd', o.instrucao_sd], ['Ensino', o.procedimento_ensino], ['Dica', o.passo_dica], ['Correção', o.procedimento_correcao], ['Critério', o.criterio_aprendizado], ['Materiais', o.materiais]].filter(x => x[1]).map(x => `<div class="campo"><b>${x[0]}</b>${esc(x[1])}</div>`).join('') || '<span class="muted">—</span>'}</details>
    </div>`;
  };

  const salvarMedida = async (alvoId, tipo, valor) => {
    const atual = med(alvoId);
    const m = { id: atual?.id || uuid(), sessao_id: id, alvo_id: alvoId, tipo, valor: Math.max(0, Math.round(valor * 100) / 100), dispositivo_id: dispositivo };
    if (atual) Object.assign(atual, m); else pk.medidas.push(m);
    await DB.set('sessao:' + id, pk);
    const r = await gravar('medida', m);
    if (!r.ok) toast('Medida não gravada: ' + r.erro, 5000);
  };

  const digitar = (alvoId, tipo) => {
    const v = med(alvoId) ? +med(alvoId).valor : null;
    modal(`<h3>${tipo === 'DUR' ? 'Tempo registrado' : 'Quantas vezes'}</h3><form class="form" id="fmed">
      ${tipo === 'DUR'
        ? `<div class="data3"><div><label>Minutos</label><input name="min" type="number" min="0" inputmode="numeric" value="${v === null ? '' : Math.floor(v / 60)}" autofocus></div>
             <div><label>Segundos</label><input name="seg" type="number" min="0" max="59" inputmode="numeric" value="${v === null ? '' : Math.round(v) % 60}"></div></div>`
        : `<div><label>Número de ocorrências</label><input name="valor" type="number" min="0" step="0.5" inputmode="decimal" value="${v === null ? '' : v}" autofocus></div>`}
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Salvar</button></div></form>`);
    $('#fmed').onsubmit = async (ev) => {
      ev.preventDefault(); const g = Object.fromEntries(new FormData(ev.target));
      const valor = tipo === 'DUR' ? (+g.min || 0) * 60 + (+g.seg || 0) : (+g.valor || 0);
      if (tipo === 'DUR') { cronos[alvoId] = { acc: valor, t0: null }; ajustarRelogio(); }
      await salvarMedida(alvoId, tipo, valor);
      fecharModal(); desenhar();
    };
  };

  const desenhar = () => {
    const blocos = pk.objetivos.map(o => {
      const tipo = estado.tipos.find(t => t.id === o.tipo_registro_id);
      if (tipo && CHAVES_MEDIDA.includes(tipo.chave)) return blocoMedida(o, tipo.chave);
      if (tipo && !tiposTent.includes(tipo.chave)) return `<div class="obj"><h5>${esc(o.nome)}</h5><p class="muted" style="font-size:12.5px;margin:4px 0 0">Registro de ${esc(tipo.nome)} ainda não disponível no app.</p></div>`;
      const alvos = alvosDeHoje(o, pk.agenda);
      if (!alvos.length) return '';
      const pO = pct(alvos.map(a => a.id));
      return `<div class="obj"><div class="cab"><div><h5>${esc(o.nome)}</h5>
          <div style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap"><span class="tag ${FASES[o.fase][1]}">${FASES[o.fase][0]}</span><span class="tag">${o.tentativas_alvo} tent./alvo</span>${pO !== null ? `<span class="tag ${pO >= (+estado.regras.CRIT_PCT || 80) ? 'b' : ''}">${pO}% independente</span>` : ''}</div></div></div>
        ${alvos.map(a => {
          const pA = pct([a.id]);
          const cels = Array.from({ length: o.tentativas_alvo || 3 }, (_, i) => {
            const n = i + 1, t = tent(a.id, n);
            const cls = !t ? '' : t.independente ? 'ind' : t.erro ? 'err' : 'aj';
            const on = aberto && aberto.alvoId === a.id && aberto.numero === n ? ' on' : '';
            return `<button class="tent ${cls}${on}" data-alvo="${a.id}" data-n="${n}" ${podeEditar ? '' : 'disabled'} title="tentativa ${n}">${t ? esc(t.sigla_ajuda) : n}</button>`;
          }).join('');
          const seletor = aberto && aberto.alvoId === a.id ? `<div class="niveis">${o.niveis.map(nv => `<button class="nv ${nv.grau === 'INDEPENDENTE' ? 'ind' : nv.grau === 'ERRO' ? 'err' : ''}" data-sigla="${esc(nv.sigla)}" data-grau="${nv.grau}" data-alvo="${a.id}" data-n="${aberto.numero}">${esc(nv.sigla)}<small>${rotGrau(nv.grau)}</small></button>`).join('')}<button class="nv limpar" data-alvo="${a.id}" data-n="${aberto.numero}" data-limpar>apagar</button></div>` : '';
          const emManut = ['MANUTENCAO', 'GENERALIZACAO'].includes(a.fase) || (a.fase === 'ADQUIRIDO' && (pk.agenda || []).some(g => g.alvo_id === a.id && !g.data_realizada));
          return `<div class="alvo-linha"><div class="alvo-nome"><span class="tag ${FASES[a.fase][1]}" style="padding:1px 7px">${FASE_CURTA[a.fase] || ''}</span>${emManut ? ' <span class="tag w" style="padding:1px 7px">manutenção</span>' : ''} ${esc(a.nome)}${pA !== null ? ` <span class="muted">· ${pA}%</span>` : ''}</div><div class="tents">${cels}</div>${seletor}</div>`;
        }).join('')}
        <details style="margin-top:6px;font-size:12.5px"><summary>Procedimento</summary>${[['Sd', o.instrucao_sd], ['Ensino', o.procedimento_ensino], ['Dica', o.passo_dica], ['Correção', o.procedimento_correcao], ['Critério', o.criterio_aprendizado], ['Materiais', o.materiais]].filter(x => x[1]).map(x => `<div class="campo"><b>${x[0]}</b>${esc(x[1])}</div>`).join('') || '<span class="muted">—</span>'}</details>
      </div>`;
    }).join('');
    const totalT = pk.tentativas.length, indT = pk.tentativas.filter(t => t.independente).length;
    const totalM = pk.medidas.length;
    const temMedida = pk.objetivos.some(o => ehMedida(o) && alvosDeHoje(o, pk.agenda).length);
    $('.main', app).innerHTML = `
      <div class="phead"><div><p style="margin:0"><button class="link" onclick="location.hash='#/paciente/${ses.paciente_id}/sub-${pk.especialidade_id || ''}'">← ${esc(pac?.nome || 'Paciente')}</button></p>
        <h1>Sessão de ${fmtData(ses.data_sessao)}</h1><p>${fechada ? (ses.falta ? 'Falta registrada' : 'Finalizada') : 'Em andamento'} · ${totalT} tentativa(s)${totalT ? ` · ${Math.round(100 * indT / totalT)}% independentes` : ''}${totalM ? ` · ${totalM} medida(s)` : ''}</p></div>
        ${podeEditar ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn ghost" id="falta">Falta</button><button class="btn" id="fim">Finalizar sessão</button></div>` : ''}</div>
      ${ses.observacoes ? `<div class="card" style="margin-bottom:12px"><b style="font-size:12px;color:var(--ink3)">OBSERVAÇÕES</b><div>${esc(ses.observacoes)}</div>${ses.fatores_externos ? `<div class="muted" style="font-size:12.5px;margin-top:4px">Fatores externos: ${esc(ses.fatores_externos)}</div>` : ''}</div>` : ''}
      ${podeEditar ? `<p class="muted" style="font-size:12.5px;margin:0 0 10px">Toque na tentativa e escolha o nível de ajuda.${temMedida ? ' Nos programas de frequência e duração, use o contador ou o cronômetro.' : ''} Tudo é salvo na hora (e sincroniza depois se faltar internet).</p>` : ''}
      ${blocos || '<p class="muted">Nenhum alvo programado para hoje nesta subpasta.</p>'}`;
    app.querySelectorAll('.tent').forEach(b => b.onclick = () => { const k = { alvoId: b.dataset.alvo, numero: +b.dataset.n }; aberto = (aberto && aberto.alvoId === k.alvoId && aberto.numero === k.numero) ? null : k; desenhar(); });
    app.querySelectorAll('.nv').forEach(b => b.onclick = () => registrar(b.dataset.alvo, +b.dataset.n, b.hasAttribute('data-limpar') ? null : { sigla: b.dataset.sigla, grau: b.dataset.grau }));
    app.querySelectorAll('[data-freq]').forEach(b => b.onclick = async () => {
      const alvoId = b.dataset.freq, atual = med(alvoId) ? +med(alvoId).valor : 0;
      await salvarMedida(alvoId, 'FREQ', Math.max(0, atual + (+b.dataset.d)));
      desenhar();
    });
    app.querySelectorAll('[data-crono]').forEach(b => b.onclick = async () => {
      const alvoId = b.dataset.crono;
      const c = cronos[alvoId] || (cronos[alvoId] = { acc: +(med(alvoId)?.valor || 0), t0: null });
      if (c.t0) { c.acc = tempoDe(alvoId); c.t0 = null; await salvarMedida(alvoId, 'DUR', c.acc); }
      else c.t0 = Date.now();
      ajustarRelogio(); desenhar();
    });
    app.querySelectorAll('[data-digitar]').forEach(b => b.onclick = () => digitar(b.dataset.digitar, b.dataset.tipo));
    pintarTempos();
    const bf = $('#fim', app); if (bf) bf.onclick = () => finalizar(false);
    const bx = $('#falta', app); if (bx) bx.onclick = () => finalizar(true);
  };

  const registrar = async (alvoId, numero, nv) => {
    const atual = tent(alvoId, numero);
    if (!nv) {
      if (atual) { pk.tentativas = pk.tentativas.filter(t => t !== atual); await DB.set('sessao:' + id, pk); sb.from('tentativa').delete().eq('id', atual.id).then(() => {}); }
      aberto = null; desenhar(); return;
    }
    const t = { id: atual?.id || uuid(), sessao_id: id, alvo_id: alvoId, numero, sigla_ajuda: nv.sigla, independente: nv.grau === 'INDEPENDENTE', erro: nv.grau === 'ERRO', dispositivo_id: dispositivo };
    if (atual) Object.assign(atual, t); else pk.tentativas.push(t);
    await DB.set('sessao:' + id, pk);
    // próxima tentativa do mesmo alvo já fica aberta, para registrar em sequência
    const max = (pk.objetivos.find(o => (o.alvo || []).some(a => a.id === alvoId))?.tentativas_alvo) || 3;
    aberto = numero < max ? { alvoId, numero: numero + 1 } : null;
    desenhar();
    const r = await gravar('tentativa', t);
    if (!r.ok) toast('Tentativa não gravada: ' + r.erro, 5000);
  };

  const finalizar = (falta) => {
    modal(`<h3>${falta ? 'Registrar falta' : 'Finalizar sessão'}</h3><form class="form" id="ff">
      ${falta ? '<p class="muted" style="margin:0;font-size:13px">A sessão fica registrada como falta do paciente, sem tentativas.</p>' : ''}
      <div><label>Observações${falta ? ' (motivo, se souber)' : ' da sessão'}</label><textarea name="observacoes"></textarea></div>
      ${falta ? '' : '<div><label>Fatores externos (sono, medicação, doença…)</label><input name="fatores_externos"></div>'}
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Voltar</button><button class="btn">${falta ? 'Registrar falta' : 'Finalizar'}</button></div></form>`);
    $('#ff').onsubmit = async (ev) => {
      ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target));
      // cronômetro que ficou correndo: grava o tempo antes de fechar
      for (const [alvoId, c] of Object.entries(cronos)) if (c.t0) { c.acc = tempoDe(alvoId); c.t0 = null; await salvarMedida(alvoId, 'DUR', c.acc); }
      ajustarRelogio();
      const up = { id, situacao: 'FINALIZADA', falta: !!falta, fim: new Date().toISOString(), observacoes: f.observacoes || null, fatores_externos: f.fatores_externos || null };
      Object.assign(ses, up); await DB.set('sessao:' + id, pk);
      const r = await gravar('sessao', up, 'update');
      // alvos de manutenção/generalização treinados hoje: baixa na agenda
      if (!falta) for (const o of pk.objetivos) for (const a of alvosDeHoje(o, pk.agenda)) {
        if (['MANUTENCAO', 'GENERALIZACAO'].includes(a.fase) && (pk.tentativas.some(t => t.alvo_id === a.id) || pk.medidas.some(m => m.alvo_id === a.id))) {
          const g = pk.agenda.filter(x => x.alvo_id === a.id && !x.data_realizada).sort((x, y) => x.data_programada.localeCompare(y.data_programada))[0];
          if (g && g.id) await gravar('manutencao_agenda', { id: g.id, data_realizada: hoje() }, 'update');
        }
      }
      fecharModal();
      const voltar = () => ir('#/paciente/' + ses.paciente_id + '/sub-' + (pk.especialidade_id || ''));
      // texto pronto para a evolução do Métodos — quem assina lá é o profissional
      const blocoEvo = (dec2) => `<div class="card" style="margin:10px 0;background:var(--bg)">
          <b style="font-size:12px;color:var(--ink3)">EVOLUÇÃO PARA O MÉTODOS</b>
          <pre id="txtevo" style="white-space:pre-wrap;font:inherit;font-size:12.5px;line-height:1.5;margin:6px 0 0;max-height:30vh;overflow:auto">${esc(textoSessao(pk, ses, dec2))}</pre>
          <div class="acoes" style="margin-top:8px"><button type="button" class="btn ghost sm" id="copiarsessao">Copiar evolução</button></div></div>`;
      const ligarCopia = (dec2) => { const b = $('#copiarsessao'); if (b) b.onclick = () => copiar(textoSessao(pk, ses, dec2), 'Evolução copiada. Cole no Métodos.'); };
      if (r.pendente || falta) {
        modal(`<h3>${falta ? 'Falta registrada' : 'Sessão guardada'}</h3>
          ${r.pendente ? '<p class="muted" style="margin:0;font-size:13px">Sem internet agora — sincroniza sozinho quando voltar.</p>' : ''}
          ${blocoEvo([])}<div class="acoes"><button class="btn" id="okfim">Entendi</button></div>`);
        ligarCopia([]);
        $('#okfim').onclick = () => { fecharModal(); voltar(); };
        return;
      }
      // o motor de fases rodou no servidor ao finalizar: mostra o que decidiu
      const { data: dec } = await sb.from('alvo_evolucao').select('resultado,fase_anterior,fase_nova,motivo,alvo(nome)').eq('sessao_id', id).order('calculado_em');
      if (!dec || !dec.length) {
        modal(`<h3>Sessão finalizada</h3>
          <p class="muted" style="margin:0;font-size:13px">Nenhuma mudança de fase desta vez.</p>
          ${blocoEvo([])}<div class="acoes"><button class="btn" id="okfim">Entendi</button></div>`);
        ligarCopia([]);
        $('#okfim').onclick = () => { fecharModal(); voltar(); };
        return;
      }
      // objetivos que ficaram inteiros adquiridos: dá para já pegar os próximos
      const { data: prontos } = await sb.from('objetivo').select('id,nome').eq('fase', 'ADQUIRIDO')
        .in('id', [...new Set(pk.objetivos.map(o => o.id))]);
      modal(`<h3>Sessão finalizada — ${dec.length} decisão(ões) do critério</h3>
        ${dec.map(e => `<div class="evol ${e.resultado === 'REGREDIU' ? 'ruim' : ''}" style="margin-bottom:6px"><b>${esc(e.alvo?.nome || '')} · ${FASES[e.fase_anterior]?.[0] || e.fase_anterior} → ${FASES[e.fase_nova]?.[0] || e.fase_nova}</b> ${esc(e.motivo)}</div>`).join('')}
        ${(prontos || []).length ? `<p class="muted" style="font-size:12.5px;margin:10px 0 6px">Objetivo concluído — quer ver o que vem depois?</p>${prontos.map(o => `<button class="btn ghost block" data-prox2="${o.id}" data-nome="${esc(o.nome)}" style="margin-bottom:6px;text-align:left">Próximos de "${esc(o.nome)}"</button>`).join('')}` : ''}
        <div class="acoes"><button class="btn" id="okdec">Entendi</button></div>`);
      ligarCopia(dec);
      document.querySelectorAll('[data-prox2]').forEach(b => b.onclick = () => { fecharModal(); verProximos(b.dataset.prox2, b.dataset.nome, ses.paciente_id); });
      $('#okdec').onclick = () => { fecharModal(); voltar(); };
    };
  };
  desenhar();
};
function rotGrau(g) { return { MAIS_INTRUSIVA: 'ajuda total', PARCIAL_INTRUSIVA: 'ajuda parcial', MENOS_INTRUSIVA: 'ajuda leve', INDEPENDENTE: 'independente', ERRO: 'erro', OMISSAO: 'omissão' }[g] || ''; }
// o banco nao cria objetivo de programa sem especialidade; se sumir algum, o terapeuta precisa saber
function msgCriados(n, pedidos) {
  const fora = pedidos - n;
  return fora > 0
    ? `${n} de ${pedidos} objetivo(s) adicionado(s). ${fora} ficaram de fora por estarem sem especialidade no catálogo — avise a direção clínica.`
    : `${n} objetivo(s) adicionado(s) nas subpastas.`;
}

// exclusao definitiva: so direcao, exige motivo e o nome digitado por extenso
function formExcluirPaciente(p) {
  modal(`<h3>Excluir ${esc(p.nome)}</h3>
    <p class="muted" style="margin:0 0 10px;font-size:13px">Vai apagar a ficha, os responsáveis, as avaliações, os objetivos e todas as sessões deste paciente. <b>Não dá para desfazer.</b> Fica registrado quem excluiu, quando e por quê.</p>
    <form class="form" id="fex">
      <div><label>Motivo da exclusão</label><input name="motivo" required placeholder="ex.: cadastro em duplicidade"></div>
      <div><label>Digite o nome do paciente para confirmar</label><input name="confere" required autocomplete="off" placeholder="${esc(p.nome)}"></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Excluir definitivamente</button></div></form>`);
  $('#fex').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    if ((f.confere || '').trim().toLowerCase() !== p.nome.trim().toLowerCase())
      return toast('O nome não confere. Digite exatamente como está na ficha.', 5000);
    if (!online()) return toast('Para excluir é preciso estar com internet.', 5000);
    const { data: n, error } = await sb.rpc('excluir_paciente', { p_paciente: p.id, p_motivo: f.motivo });
    if (error) return toast(traduzirErro(error.message), 7000);
    await DB.del('pasta:' + p.id);
    fecharModal();
    toast(`${esc(p.nome)} foi excluído. ${n} registro(s) apagado(s).`, 6000);
    ir('#/pacientes');
  };
}

// ----------------------------------------------------------------- avaliação
async function novaAvaliacao(p) {
  modal(`<h3>Nova avaliação — ${esc(p.nome)}</h3><div class="spinner"></div>`);
  const { data: prots } = await sb.from('protocolo').select('id,nome,tipo').eq('ativo', true).order('nome');
  const cx = $('#modal .box'); if (!cx) return;
  cx.innerHTML = `<h3>Nova avaliação — ${esc(p.nome)}</h3>
    <p class="muted" style="margin:0 0 10px;font-size:13px">Aplique o protocolo no formulário original e registre aqui o resultado de cada item. Ao finalizar, o app mostra os objetivos sugeridos.</p>
    <form class="form" id="fa">
      <div><label>Protocolo</label><select name="protocolo_id" required>${(prots || []).map(x => `<option value="${x.id}">${esc(x.nome)}${x.tipo === 'REDUCAO' ? ' (comportamento-problema)' : ''}</option>`).join('')}</select></div>
      <div><label>Data da aplicação</label>${campoData('data_avaliacao', hoje())}</div>
      <div><label>Observações</label><input name="observacoes"></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Começar</button></div></form>`;
  $('#fa').onsubmit = async (ev) => {
    ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target));
    const d = lerDatas(ev.target);
    const reg = { id: uuid(), paciente_id: p.id, protocolo_id: f.protocolo_id, aplicador_id: estado.eu.id,
      data_avaliacao: d.data_avaliacao || hoje(), situacao: 'INICIADA', observacoes: f.observacoes || null };
    const r = await gravar('avaliacao', reg);
    if (!r.ok) return toast('Não foi possível criar: ' + r.erro, 6000);
    fecharModal(); ir('#/avaliacao/' + reg.id);
  };
}

rotas.avaliacao = async (app, id) => {
  app.innerHTML = shell('<div class="spinner"></div>', 'pacientes');
  const pk = await ler('avaliacao:' + id, async () => {
    const { data: av, error } = await sb.from('avaliacao').select('*, protocolo(id,nome,tipo), paciente(id,nome)').eq('id', id).single();
    if (error) return { error };
    const [{ data: itens }, { data: pont }, { data: niveis }, { data: habs }, { data: resp }] = await Promise.all([
      sb.from('protocolo_item').select('id,nivel_id,habilidade_id,marco,numero_item,ordem,texto,grupo_pontuacao,inverso').eq('protocolo_id', av.protocolo_id).eq('ativo', true).order('ordem'),
      sb.from('protocolo_pontuacao').select('id,grupo,ordem,rotulo,tipo_resposta,valor_pct').eq('protocolo_id', av.protocolo_id).order('ordem'),
      sb.from('protocolo_nivel').select('id,ordem,nome').eq('protocolo_id', av.protocolo_id).order('ordem'),
      sb.from('protocolo_habilidade').select('id,ordem,nome').eq('protocolo_id', av.protocolo_id).order('ordem'),
      sb.from('avaliacao_resposta').select('id,item_id,pontuacao_id,observacao').eq('avaliacao_id', id),
    ]);
    return { data: { av, itens: itens || [], pont: pont || [], niveis: niveis || [], habs: habs || [], resp: resp || [] }, error: null };
  });
  if (!pk) { $('.main', app).innerHTML = '<p class="erro">Avaliação não encontrada neste aparelho e sem conexão.</p>'; return; }
  const { av, itens, pont, niveis, habs } = pk;
  const fechada = av.situacao !== 'INICIADA';
  const podeEditar = !fechada && possoConfigurar();
  const corte = +estado.regras.PONTO_DE_CORTE || 75;
  const resp = (itemId) => pk.resp.find(r => r.item_id === itemId);
  const escalaDe = (it) => pont.filter(x => x.grupo === (it.grupo_pontuacao || 0)).sort((a, b) => a.ordem - b.ordem);
  const nome = (lista, id2) => lista.find(x => x.id === id2)?.nome || '';
  const posDe = (lista, id2) => { const i = lista.findIndex(x => x.id === id2); return i < 0 ? 9999 : i; };
  const grupos = [];
  for (const it of itens) {
    const chave = (it.nivel_id || '') + '|' + (it.habilidade_id || '');
    let g = grupos.find(x => x.chave === chave);
    if (!g) {
      g = { chave, nivel: nome(niveis, it.nivel_id), hab: nome(habs, it.habilidade_id),
            ordHab: posDe(habs, it.habilidade_id), ordNivel: posDe(niveis, it.nivel_id), itens: [] };
      grupos.push(g);
    }
    g.itens.push(it);
  }
  // area primeiro, faixa/nivel depois - e a ordem em que o protocolo e aplicado
  grupos.sort((a, b) => (a.ordHab - b.ordHab) || (a.ordNivel - b.ordNivel));
  let abertos = new Set();

  const desenhar = () => {
    const respondidos = pk.resp.length;
    const abaixo = pk.resp.filter(r => { const it = itens.find(i => i.id === r.item_id); const p = pctResposta(r, it, pont); return p !== null && p < corte; }).length;
    const blocos = grupos.map((g, gi) => {
      const feitos = g.itens.filter(i => resp(i.id)).length;
      const aberto = abertos.has(gi);
      return `<div class="grupo-av"><button class="cab-grupo" data-g="${gi}">
          <span><b>${esc(g.hab || g.nivel || 'Itens')}</b>${g.nivel && g.hab ? ` <span class="muted">· ${esc(g.nivel)}</span>` : ''}</span>
          <span class="tag ${feitos === g.itens.length ? 'b' : ''}">${feitos}/${g.itens.length}</span></button>
        ${aberto ? g.itens.map(it => {
          const r = resp(it.id), esc0 = escalaDe(it);
          const p = r ? pctResposta(r, it, pont) : null;
          return `<div class="item-av ${p === null ? '' : p < corte ? 'baixo' : 'ok'}">
            <div class="item-txt">${it.marco ? `<span class="tag">${esc(it.marco)}</span> ` : ''}${esc(it.texto)}${it.inverso ? ' <span class="tag w" title="pontuação alta = dificuldade">invertido</span>' : ''}</div>
            <div class="escala">${esc0.map(x => `<button class="nota ${r && r.pontuacao_id === x.id ? 'on' : ''}" data-item="${it.id}" data-pont="${x.id}" ${podeEditar ? '' : 'disabled'} title="${esc(x.tipo_resposta || '')}">${esc(x.rotulo)}</button>`).join('')}${r && podeEditar ? `<button class="nota limpar" data-item="${it.id}" data-limpar>apagar</button>` : ''}</div></div>`;
        }).join('') : ''}</div>`;
    }).join('');
    $('.main', app).innerHTML = `
      <div class="phead"><div><p style="margin:0"><button class="link" onclick="location.hash='#/paciente/${av.paciente_id}/avaliacoes'">← ${esc(av.paciente?.nome || 'Paciente')}</button></p>
        <h1>${esc(av.protocolo?.nome || 'Avaliação')}</h1>
        <p>${fmtData(av.data_avaliacao)} · ${respondidos} de ${itens.length} itens${respondidos ? ` · ${abaixo} abaixo de ${corte}%` : ''}${fechada ? ' · finalizada' : ''}</p></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${fechada ? `<button class="btn" id="props">Ver objetivos sugeridos</button>` : (podeEditar && respondidos ? `<button class="btn" id="fimav">Finalizar e sugerir objetivos</button>` : '')}</div></div>
      ${podeEditar ? `<p class="muted" style="font-size:12.5px;margin:0 0 10px">Abra um bloco e toque na nota de cada item. Não precisa responder tudo — só o que foi aplicado. Itens abaixo de ${corte}% viram sugestão de objetivo.</p>` : ''}
      <div class="busca"><input id="qav" placeholder="Procurar item…" autocomplete="off"><button class="btn ghost sm" id="abretudo">abrir/fechar tudo</button></div>
      ${blocos}`;
    app.querySelectorAll('.cab-grupo').forEach(b => b.onclick = () => { const g = +b.dataset.g; abertos.has(g) ? abertos.delete(g) : abertos.add(g); desenhar(); });
    app.querySelectorAll('.nota').forEach(b => b.onclick = () => responder(b.dataset.item, b.hasAttribute('data-limpar') ? null : b.dataset.pont));
    const bt = $('#abretudo', app); if (bt) bt.onclick = () => { if (abertos.size) abertos = new Set(); else grupos.forEach((_, i) => abertos.add(i)); desenhar(); };
    const bq = $('#qav', app); if (bq) bq.oninput = () => {
      const q = bq.value.trim().toLowerCase();
      if (q.length < 2) return;
      abertos = new Set(grupos.map((g, i) => g.itens.some(it => it.texto.toLowerCase().includes(q)) ? i : -1).filter(i => i >= 0));
      const v2 = bq.value; desenhar(); const n = $('#qav', app); n.value = v2; n.focus();
    };
    const bf = $('#fimav', app); if (bf) bf.onclick = () => finalizarAvaliacao();
    const bp = $('#props', app); if (bp) bp.onclick = () => verPropostas(av, id);
  };

  const responder = async (itemId, pontId) => {
    const atual = resp(itemId);
    if (!pontId) {
      if (atual) { pk.resp = pk.resp.filter(r => r !== atual); await DB.set('avaliacao:' + id, pk); sb.from('avaliacao_resposta').delete().eq('id', atual.id).then(() => {}); }
      return desenhar();
    }
    const reg = { id: atual?.id || uuid(), avaliacao_id: id, item_id: itemId, pontuacao_id: pontId };
    if (atual) Object.assign(atual, reg); else pk.resp.push(reg);
    await DB.set('avaliacao:' + id, pk);
    desenhar();
    const r = await gravar('avaliacao_resposta', reg);
    if (!r.ok) toast('Resposta não gravada: ' + r.erro, 5000);
  };

  const finalizarAvaliacao = () => {
    const faltam = itens.length - pk.resp.length;
    modal(`<h3>Finalizar avaliação</h3>
      <p class="muted" style="margin:0 0 10px;font-size:13px">${faltam ? `${faltam} item(ns) sem resposta — eles ficam de fora das sugestões.` : 'Todos os itens foram respondidos.'}</p>
      <form class="form" id="ffa"><div><label>Observações da avaliação</label><textarea name="observacoes">${esc(av.observacoes)}</textarea></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Voltar</button><button class="btn">Finalizar</button></div></form>`);
    $('#ffa').onsubmit = async (ev) => {
      ev.preventDefault();
      if (!online()) return toast('Para finalizar e gerar as sugestões é preciso estar com internet.');
      const up = { id, situacao: 'FINALIZADA', observacoes: new FormData(ev.target).get('observacoes') || null };
      const { error } = await sb.from('avaliacao').update(up).eq('id', id);
      if (error) return toast(error.message, 5000);
      Object.assign(av, up); await DB.set('avaliacao:' + id, pk);
      fecharModal(); verPropostas(av, id);
    };
  };
  desenhar();
};

// quando um objetivo é concluído: o que treinar em seguida
async function verProximos(objetivoId, nomeObjetivo, pacienteId) {
  modal('<h3>Próximos objetivos</h3><div class="spinner"></div>');
  const { data, error } = await sb.rpc('sugerir_proximos', { p_objetivo: objetivoId });
  if (error) { fecharModal(); return toast(error.message, 6000); }
  const props = data || [];
  const escolhidos = new Set(props.filter(p => p.origem === 'ITEM').map(p => p.programa_id));
  const desenhar = () => {
    const box = $('#modal .box');
    box.innerHTML = `<h3>Próximos objetivos</h3>
      <p class="muted" style="margin:0 0 10px;font-size:13px">Depois de "${esc(nomeObjetivo)}". ${props.length ? 'Os que vêm do item seguinte do protocolo já vêm marcados; os "por área" são parecidos, confira antes.' : ''}</p>
      ${props.length ? `<div class="lista" style="max-height:48vh;overflow:auto">${props.map(p => `<div class="it prop ${escolhidos.has(p.programa_id) ? 'on' : ''}" data-pg="${p.programa_id}" style="cursor:pointer">
        <div><b>${escolhidos.has(p.programa_id) ? '☑' : '☐'} ${esc(p.programa_nome)}</b>
        <small>${p.origem === 'ITEM' ? 'próximo item do protocolo' : 'por área (confira)'}${p.especialidade ? ' · ' + esc(p.especialidade) : ''}${p.item_texto ? ' · ' + esc(p.item_texto.slice(0, 80)) : ''}</small></div></div>`).join('')}</div>`
        : '<p class="muted">Não achei um próximo passo automático para este objetivo. Use "+ Objetivo do catálogo" na subpasta.</p>'}
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Fechar</button>${props.length ? `<button class="btn" id="addprox">Adicionar ${escolhidos.size}</button>` : ''}</div>`;
    box.querySelectorAll('.prop').forEach(b => b.onclick = () => { const k = b.dataset.pg; escolhidos.has(k) ? escolhidos.delete(k) : escolhidos.add(k); desenhar(); });
    const ba = $('#addprox'); if (ba) ba.onclick = async () => {
      if (!escolhidos.size) return toast('Marque pelo menos um.');
      const { data: n, error: e2 } = await sb.rpc('criar_objetivos_das_propostas',
        { p_paciente: pacienteId, p_avaliacao: null, p_programas: [...escolhidos] });
      if (e2) return toast(e2.message, 6000);
      fecharModal(); toast(msgCriados(n, escolhidos.size), n < escolhidos.size ? 8000 : 3000); render();
    };
  };
  desenhar();
}

// % de uma resposta (espelha resposta_pct do banco: normaliza a escala e inverte se o item for invertido)
function pctResposta(r, it, pont) {
  const p = pont.find(x => x.id === r.pontuacao_id);
  if (!p) return r.valor_pct ?? null;
  const grupo = pont.filter(x => x.grupo === p.grupo);
  const min = Math.min(...grupo.map(x => +x.valor_pct)), max = Math.max(...grupo.map(x => +x.valor_pct));
  let v2 = max > min ? 100 * (+p.valor_pct - min) / (max - min) : +p.valor_pct;
  if (it && it.inverso) v2 = 100 - v2;
  return Math.round(v2 * 100) / 100;
}

async function verPropostas(av, avaliacaoId) {
  const app = $('#app');
  app.innerHTML = shell('<div class="spinner"></div>', 'pacientes');
  const { data, error } = await sb.rpc('propor_objetivos', { p_avaliacao: avaliacaoId, p_especialidade: null });
  if (error) { $('.main', app).innerHTML = `<p class="erro">${esc(error.message)}</p>`; return; }
  const props = data || [];
  const porEsp = [];
  for (const p of props) {
    let g = porEsp.find(x => x.id === p.especialidade_id);
    if (!g) { g = { id: p.especialidade_id, nome: p.especialidade || 'Sem especialidade', itens: [] }; porEsp.push(g); }
    g.itens.push(p);
  }
  const escolhidos = new Set(props.filter(p => p.origem === 'ITEM').map(p => p.programa_id));
  const desenhar = () => {
    $('.main', app).innerHTML = `
      <div class="phead"><div><p style="margin:0"><button class="link" onclick="location.hash='#/paciente/${av.paciente_id}/avaliacoes'">← ${esc(av.paciente?.nome || 'Paciente')}</button></p>
        <h1>Objetivos sugeridos</h1><p>${esc(av.protocolo?.nome || '')} · ${props.length} sugestão(ões) a partir dos itens abaixo de ${+estado.regras.PONTO_DE_CORTE || 75}%</p></div>
        <button class="btn" id="aplicar">Adicionar ${escolhidos.size} à pasta</button></div>
      ${props.length ? '' : '<p class="muted">Nenhum item ficou abaixo do ponto de corte — nada a sugerir.</p>'}
      <p class="muted" style="font-size:12.5px;margin:0 0 12px">Vêm marcados os que ligam direto ao item da avaliação. Os marcados como "por área" são parecidos, confira antes. Eles entram em linha de base, na subpasta da especialidade.</p>
      ${porEsp.map(g => `<div class="card" style="margin-bottom:12px"><div class="phead" style="margin-bottom:8px"><h3>${esc(g.nome)}</h3><span class="tag">${g.itens.filter(p => escolhidos.has(p.programa_id)).length} de ${g.itens.length}</span></div>
        <div class="lista">${g.itens.map(p => `<div class="it prop ${escolhidos.has(p.programa_id) ? 'on' : ''}" data-pg="${p.programa_id}" style="cursor:pointer">
          <div><b>${escolhidos.has(p.programa_id) ? '☑' : '☐'} ${esc(p.programa_nome)}</b>
          <small>${p.origem === 'ITEM' ? 'ligado ao item' : 'por área (confira)'} · ${esc(p.habilidade || p.nivel || '')} · ${esc((p.item_texto || '').slice(0, 90))}${p.resposta_pct > 0 ? ` · pontuou ${p.resposta_pct}%` : ' · pontuou 0%'}</small></div></div>`).join('')}</div></div>`).join('')}`;
    app.querySelectorAll('.prop').forEach(b => b.onclick = () => { const k = b.dataset.pg; escolhidos.has(k) ? escolhidos.delete(k) : escolhidos.add(k); desenhar(); });
    $('#aplicar', app).onclick = async () => {
      if (!escolhidos.size) return toast('Marque pelo menos um objetivo.');
      const { data: n, error: e2 } = await sb.rpc('criar_objetivos_das_propostas',
        { p_paciente: av.paciente_id, p_avaliacao: avaliacaoId, p_programas: [...escolhidos] });
      if (e2) return toast(e2.message, 6000);
      toast(msgCriados(n, escolhidos.size), n < escolhidos.size ? 8000 : 4000);
      ir('#/paciente/' + av.paciente_id + '/avaliacoes');
    };
  };
  desenhar();
}

// ----------------------------------------------------------------- evolução
const PERIODOS = [['30', 'últimos 30 dias'], ['90', 'últimos 3 meses'], ['180', 'últimos 6 meses'], ['', 'tudo']];
function desde(dias) { if (!dias) return null; const d = new Date(); d.setDate(d.getDate() - (+dias)); return d.toISOString().slice(0, 10); }

// gráfico de linha simples em SVG: pontos {d: 'AAAA-MM-DD', v: 0..100}
function grafico(series, corte) {
  const todos = series.flatMap(s => s.pontos);
  if (todos.length < 1) return '<p class="muted" style="font-size:12.5px">Sem sessões registradas no período.</p>';
  const datas = [...new Set(todos.map(p => p.d))].sort();
  const L = 34, R = 10, T = 10, B = 26, W = 560, H = 170;
  const px = (d) => datas.length < 2 ? L + (W - L - R) / 2 : L + (W - L - R) * datas.indexOf(d) / (datas.length - 1);
  const py = (v) => T + (H - T - B) * (1 - v / 100);
  const cores = ['var(--brand)', '#b45309', '#1d4ed8', '#9333ea', '#be123c', '#0f766e'];
  const linhas = series.map((s, i) => {
    const ps = s.pontos.slice().sort((a, b) => a.d.localeCompare(b.d));
    if (!ps.length) return '';
    const dd = ps.map(p => `${px(p.d)},${py(p.v)}`).join(' ');
    return `<polyline points="${dd}" fill="none" stroke="${cores[i % cores.length]}" stroke-width="2" stroke-linejoin="round"/>
      ${ps.map(p => `<circle cx="${px(p.d)}" cy="${py(p.v)}" r="3" fill="${cores[i % cores.length]}"><title>${esc(s.nome)} · ${fmtData(p.d)} · ${p.v}%</title></circle>`).join('')}`;
  }).join('');
  const marcasY = [0, 50, 100].map(v => `<line x1="${L}" y1="${py(v)}" x2="${W - R}" y2="${py(v)}" stroke="var(--line)" stroke-dasharray="2 3"/><text x="4" y="${py(v) + 4}" font-size="10" fill="var(--ink3)">${v}%</text>`).join('');
  const mostra = datas.length <= 6 ? datas : [datas[0], datas[Math.floor(datas.length / 2)], datas[datas.length - 1]];
  const marcasX = mostra.map(d => `<text x="${px(d)}" y="${H - 8}" font-size="10" fill="var(--ink3)" text-anchor="middle">${fmtData(d).slice(0, 5)}</text>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" class="graf" role="img">${marcasY}
    <line x1="${L}" y1="${py(corte)}" x2="${W - R}" y2="${py(corte)}" stroke="var(--brand)" stroke-width="1.5" stroke-dasharray="5 3" opacity=".6"/>
    <text x="${W - R}" y="${py(corte) - 4}" font-size="10" fill="var(--brand-3)" text-anchor="end">critério ${corte}%</text>
    ${marcasX}${linhas}</svg>
    ${series.length > 1 ? `<div class="legenda">${series.map((s, i) => `<span><i style="background:${cores[i % cores.length]}"></i>${esc(s.nome)}</span>`).join('')}</div>` : ''}`;
}

// evolução dos programas de frequência e duração: o número medido ao longo do tempo
function evolucaoMedida(objetivoId, nomeObjetivo, dias, linhas) {
  const tipo = linhas[0].tipo, unidade = linhas[0].unidade || null;
  const meta = linhas[0].meta === null ? null : +linhas[0].meta;
  const dir = linhas[0].direcao;
  const alvos = [];
  for (const r of linhas) {
    let g = alvos.find(x => x.id === r.alvo_id);
    if (!g) { g = { id: r.alvo_id, nome: r.alvo, pontos: [] }; alvos.push(g); }
    g.pontos.push({ d: r.data_sessao, v: +r.valor, txt: r.texto });
  }
  const box = $('#modal .box');
  box.innerHTML = `<h3>Evolução — ${esc(nomeObjetivo)}</h3>
    <div class="busca"><select id="perevo">${PERIODOS.map(([v, t]) => `<option value="${v}" ${v === String(dias ?? '') ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <p class="muted" style="font-size:12.5px;margin:0 0 8px">${tipo === 'DUR' ? 'Duração' : 'Frequência'} por sessão.${meta === null ? ' Este objetivo ainda não tem meta definida, então a fase muda só manualmente.' : ` Meta: ${dir === 'DIMINUIR' ? 'no máximo' : 'pelo menos'} ${esc(txtMedida(tipo, meta, unidade))}.`}</p>
    ${graficoMedida(alvos, meta, tipo, unidade)}
    <b style="font-size:12px;color:var(--ink3);display:block;margin-top:14px">SESSÕES</b>
    <div class="lista" style="max-height:30vh;overflow:auto">${linhas.slice().reverse().map(r => `<div class="it" style="cursor:default"><div><b>${fmtData(r.data_sessao)} · ${esc(r.texto)}</b><small>${esc(r.alvo)}${r.atingiu === null ? '' : r.atingiu ? ' · na meta' : ' · fora da meta'}${r.profissional ? ' · ' + esc(r.profissional) : ''}${r.fase_mudou ? ' · passou para ' + (FASES[r.fase_mudou]?.[0] || r.fase_mudou) : ''}</small></div></div>`).join('')}</div>
    <div class="acoes"><button type="button" class="btn ghost" data-fechar>Fechar</button></div>`;
  $('#perevo').onchange = (e) => evolucaoObjetivo(objetivoId, nomeObjetivo, e.target.value);
}

// gráfico com escala própria (não é porcentagem) e a linha da meta
function graficoMedida(series, meta, tipo, unidade) {
  const todos = series.flatMap(s => s.pontos);
  if (!todos.length) return '<p class="muted" style="font-size:12.5px">Sem sessões registradas no período.</p>';
  const datas = [...new Set(todos.map(p => p.d))].sort();
  const vals = todos.map(p => p.v).concat(meta === null ? [] : [meta]);
  const topo = Math.max(1, ...vals) * 1.12;
  const L = 46, R = 10, T = 10, B = 26, W = 560, H = 170;
  const px = (d) => datas.length < 2 ? L + (W - L - R) / 2 : L + (W - L - R) * datas.indexOf(d) / (datas.length - 1);
  const py = (v) => T + (H - T - B) * (1 - v / topo);
  const cores = ['var(--brand)', '#b45309', '#1d4ed8', '#9333ea', '#be123c', '#0f766e'];
  const linhas = series.map((s, i) => {
    const ps = s.pontos.slice().sort((a, b) => a.d.localeCompare(b.d));
    return `<polyline points="${ps.map(p => `${px(p.d)},${py(p.v)}`).join(' ')}" fill="none" stroke="${cores[i % cores.length]}" stroke-width="2" stroke-linejoin="round"/>
      ${ps.map(p => `<circle cx="${px(p.d)}" cy="${py(p.v)}" r="3" fill="${cores[i % cores.length]}"><title>${esc(s.nome)} · ${fmtData(p.d)} · ${esc(p.txt)}</title></circle>`).join('')}`;
  }).join('');
  const marcasY = [0, topo / 2, topo].map(v => `<line x1="${L}" y1="${py(v)}" x2="${W - R}" y2="${py(v)}" stroke="var(--line)" stroke-dasharray="2 3"/><text x="4" y="${py(v) + 4}" font-size="10" fill="var(--ink3)">${esc(txtMedida(tipo, Math.round(v), unidade))}</text>`).join('');
  const mostra = datas.length <= 6 ? datas : [datas[0], datas[Math.floor(datas.length / 2)], datas[datas.length - 1]];
  const marcasX = mostra.map(d => `<text x="${px(d)}" y="${H - 8}" font-size="10" fill="var(--ink3)" text-anchor="middle">${fmtData(d).slice(0, 5)}</text>`).join('');
  const linhaMeta = meta === null ? '' : `<line x1="${L}" y1="${py(meta)}" x2="${W - R}" y2="${py(meta)}" stroke="var(--brand)" stroke-width="1.5" stroke-dasharray="5 3" opacity=".6"/>
    <text x="${W - R}" y="${py(meta) - 4}" font-size="10" fill="var(--brand-3)" text-anchor="end">meta ${esc(txtMedida(tipo, meta, unidade))}</text>`;
  return `<svg viewBox="0 0 ${W} ${H}" class="graf" role="img">${marcasY}${linhaMeta}${marcasX}${linhas}</svg>
    ${series.length > 1 ? `<div class="legenda">${series.map((s, i) => `<span><i style="background:${cores[i % cores.length]}"></i>${esc(s.nome)}</span>`).join('')}</div>` : ''}`;
}

async function evolucaoObjetivo(objetivoId, nomeObjetivo, dias) {
  modal('<h3>Evolução</h3><div class="spinner"></div>');
  const d = desde(dias);
  const [{ data: porAlvo }, { data: porObj }, { data: porMedida }] = await Promise.all([
    sb.rpc('evolucao_alvo', { p_objetivo: objetivoId, p_desde: d }),
    sb.rpc('evolucao_objetivo', { p_objetivo: objetivoId, p_desde: d }),
    sb.rpc('evolucao_medida', { p_objetivo: objetivoId, p_desde: d }),
  ]);
  if ((porMedida || []).length) return evolucaoMedida(objetivoId, nomeObjetivo, dias, porMedida);
  const corte = +estado.regras.CRIT_PCT || 80;
  const alvos = [];
  for (const r of porAlvo || []) {
    let g = alvos.find(x => x.id === r.alvo_id);
    if (!g) { g = { id: r.alvo_id, nome: r.alvo, fase: r.fase, pontos: [] }; alvos.push(g); }
    if (r.pct !== null) g.pontos.push({ d: r.data_sessao, v: +r.pct });
  }
  const serieObj = [{ nome: 'objetivo', pontos: (porObj || []).filter(r => r.pct !== null).map(r => ({ d: r.data_sessao, v: +r.pct })) }];
  const box = $('#modal .box');
  box.innerHTML = `<h3>Evolução — ${esc(nomeObjetivo)}</h3>
    <div class="busca"><select id="perevo">${PERIODOS.map(([v, t]) => `<option value="${v}" ${v === String(dias ?? '') ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <b style="font-size:12px;color:var(--ink3)">O OBJETIVO AO LONGO DO TEMPO</b>
    ${grafico(serieObj, corte)}
    ${alvos.length > 1 ? `<b style="font-size:12px;color:var(--ink3);display:block;margin-top:14px">ALVO A ALVO</b>${grafico(alvos, corte)}` : ''}
    <b style="font-size:12px;color:var(--ink3);display:block;margin-top:14px">SESSÕES</b>
    <div class="lista" style="max-height:30vh;overflow:auto">${(porObj || []).slice().reverse().map(r => `<div class="it" style="cursor:default"><div><b>${fmtData(r.data_sessao)} · ${r.pct}%</b><small>${r.independentes} de ${r.tentativas} independentes${r.profissional ? ' · ' + esc(r.profissional) : ''}${r.fase ? ' · passou para ' + (FASES[r.fase]?.[0] || r.fase) : ''}</small></div></div>`).join('') || '<p class="muted">Sem sessões no período.</p>'}</div>
    <div class="acoes"><button type="button" class="btn ghost" data-fechar>Fechar</button></div>`;
  $('#perevo').onchange = (e) => evolucaoObjetivo(objetivoId, nomeObjetivo, e.target.value);
}

async function corpoEvolucao(p, dias) {
  const d = desde(dias);
  const [{ data: resumo }, { data: marcos }] = await Promise.all([
    sb.rpc('resumo_paciente', { p_paciente: p.id, p_desde: d, p_especialidade: null }),
    sb.rpc('marcos_paciente', { p_paciente: p.id, p_desde: d }),
  ]);
  const rs = resumo || [], ms = marcos || [];
  const total = rs.reduce((a, r) => a + r.sessoes, 0), faltas = rs.reduce((a, r) => a + r.faltas, 0);
  const adq = rs.reduce((a, r) => a + r.adquiridos_no_periodo, 0), al = rs.reduce((a, r) => a + r.alertas, 0);
  const periodo = PERIODOS.find(x => x[0] === String(dias ?? ''))?.[1] || 'o período';
  const frases = [];
  frases.push(`Nos ${periodo}, ${esc(p.nome)} teve ${total} sessão(ões) registrada(s)${faltas ? ` e ${faltas} falta(s)` : ''}.`);
  if (adq) frases.push(`${adq} alvo(s) atingiram o critério e foram marcados como adquiridos.`);
  if (al) frases.push(`${al} alvo(s) tiveram queda de desempenho e estão sinalizados para revisão do nível de ajuda ou do procedimento.`);
  const ativas = rs.filter(r => r.sessoes || r.objetivos_ativos);
  if (ativas.length) frases.push('Por especialidade: ' + ativas.map(r =>
    `${r.especialidade} — ${r.objetivos_ativos} objetivo(s) ativo(s)` +
    (r.pct_geral !== null ? `, ${r.pct_geral}% de respostas independentes` : ', sem sessões no período') +
    ` (${r.em_linha_base} em linha de base, ${r.em_intervencao} em intervenção, ${r.adquiridos} adquirido(s))`).join('; ') + '.');
  return `<div class="phead" style="margin-bottom:10px"><div><h3>Evolução</h3><p class="muted">Números das sessões registradas no app. A evolução clínica de cada atendimento continua no Métodos.</p></div>
      <select id="perpac">${PERIODOS.map(([v, t]) => `<option value="${v}" ${v === String(dias ?? '') ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
    <div class="card" style="margin-bottom:12px"><b style="font-size:12px;color:var(--ink3)">RESUMO</b>
      <p style="margin:6px 0 0;font-size:13.5px;line-height:1.55">${frases.join(' ')}</p>
      <div class="acoes" style="margin-top:10px"><button class="btn ghost sm" id="copiarevo">Copiar texto</button></div></div>
    ${rs.filter(r => r.objetivos_ativos).map(r => `<div class="card" style="margin-bottom:10px"><div class="phead" style="margin-bottom:6px"><h3>${esc(r.especialidade)}</h3><span class="tag ${r.pct_geral >= (+estado.regras.CRIT_PCT || 80) ? 'b' : ''}">${r.pct_geral !== null ? r.pct_geral + '% independentes' : 'sem sessões'}</span></div>
      <dl class="dl"><dt>Sessões</dt><dd>${r.sessoes}${r.faltas ? ` (+${r.faltas} falta(s))` : ''} · ${r.tentativas} tentativa(s)</dd>
        <dt>Objetivos</dt><dd>${r.em_linha_base} linha de base · ${r.em_intervencao} intervenção · ${r.em_manutencao} manutenção · ${r.adquiridos} adquirido(s)</dd>
        <dt>No período</dt><dd>${r.adquiridos_no_periodo} alvo(s) adquirido(s)${r.alertas ? ` · ${r.alertas} alerta(s) de queda` : ''}</dd></dl></div>`).join('')}
    <h3 style="margin:18px 0 8px;font-size:14px">O que mudou</h3>
    ${ms.length ? `<div class="lista">${ms.slice(0, 40).map(m => `<div class="it" style="cursor:default"><div><b>${fmtData(m.quando)} · ${esc(m.especialidade)} · ${esc(m.alvo)}</b><small>${esc(m.objetivo)} — ${esc(m.motivo)}</small></div><span class="tag ${m.resultado === 'REGREDIU' ? 'w' : 'b'}">${FASES[m.fase_nova]?.[0] || m.fase_nova}</span></div>`).join('')}</div>` : '<p class="muted">Nenhuma mudança de fase no período.</p>'}`;
}

// ----------------------------------------------------------------- catálogo (consulta)
rotas.catalogo = async (app) => {
  app.innerHTML = shell(`<div class="phead"><div><h1>Catálogo de programas</h1><p id="catn">Busque pelo nome; para colocar na pasta de um paciente, use a subpasta dele.</p></div>${possoCadastrar() ? '<button class="btn" id="novoprog">+ Novo programa</button>' : ''}</div>
    <div class="busca"><input id="qb" placeholder="Buscar…" autocomplete="off"><select id="esp"><option value="">Todas as especialidades</option>${estado.especialidades.map(e => `<option value="${e.id}">${esc(e.nome)}</option>`).join('')}</select></div>
    <div id="res" class="lista"></div>`, 'catalogo');
  sb.from('programa').select('id', { count: 'exact', head: true }).eq('ativo', true).then(({ count }) => {
    const el = $('#catn', app);
    if (el && count) el.textContent = `${count.toLocaleString('pt-BR')} programas ativos. Busque pelo nome; para colocar na pasta de um paciente, use a subpasta dele.`;
  });
  let t;
  const buscar = async () => {
    const q = $('#qb', app).value.trim(); if (q.length < 2) return;
    let c = sb.from('programa_completo').select('id,nome,especialidade_nome,area_nome,item_texto,objetivo').eq('ativo', true).ilike('nome', `%${q}%`).order('nome').limit(60);
    const e = $('#esp', app).value; if (e) c = c.eq('especialidade_id', e);
    const { data } = await c;
    $('#res', app).innerHTML = (data || []).map(pr => `<div class="it" style="cursor:default"><div><b>${esc(pr.nome)}</b><small>${esc(pr.especialidade_nome || '')}${pr.area_nome ? ' · ' + esc(pr.area_nome) : ''}${pr.item_texto ? ' · avaliação: ' + esc(pr.item_texto.slice(0, 80)) : ''}</small>${pr.objetivo ? `<div class="muted" style="font-size:12.5px;margin-top:4px">${esc(pr.objetivo.slice(0, 200))}</div>` : ''}</div>${possoCadastrar() ? `<button class="btn ghost sm" data-edprog="${pr.id}">editar</button>` : ''}</div>`).join('') || '<p class="muted">Nada encontrado.</p>';
    app.querySelectorAll('[data-edprog]').forEach(b => b.onclick = () => formPrograma(b.dataset.edprog));
  };
  $('#qb', app).oninput = () => { clearTimeout(t); t = setTimeout(buscar, 250); };
  $('#esp', app).onchange = buscar;
  const bn = $('#novoprog', app); if (bn) bn.onclick = () => formPrograma(null);
};

// ----------------------------------------------------------------- cadastro de programa (a trava)
// Programa novo só entra completo: especialidade, área geral, ligação com a avaliação e nome
// que ainda não exista naquela especialidade. A regra de verdade está no banco (trigger
// tg_trava_cadastro_programa), para valer também em importação; aqui a tela só adianta o aviso.
async function carregarAreas() {
  if (estado.areas?.length) return estado.areas;
  const { data } = await sb.from('area_geral').select('codigo,nome').order('ordem');
  estado.areas = data || []; return estado.areas;
}
async function carregarProtocolos() {
  if (estado.protocolos?.length) return estado.protocolos;
  const { data } = await sb.from('protocolo').select('id,nome').order('nome');
  estado.protocolos = data || []; return estado.protocolos;
}
async function formPrograma(id) {
  const [areas, protos] = await Promise.all([carregarAreas(), carregarProtocolos()]);
  let pr = { nome: '', especialidade_id: estado.eu.especialidade_id || '', area_codigo: '', protocolo_id: '',
             item_id: '', marco: '', tipo_registro_id: '', alvos_por_sessao: 1, tentativas_alvo: 3 };
  let alvos = [];
  if (id) {
    const [{ data: p }, { data: a }] = await Promise.all([
      sb.from('programa').select('*').eq('id', id).single(),
      sb.from('programa_alvo').select('nome,ordem').eq('programa_id', id).eq('ativo', true).order('ordem'),
    ]);
    if (p) pr = p;
    alvos = a || [];
  }
  const ta = (n, rot, v) => `<div><label>${rot}</label><textarea name="${n}" style="min-height:62px">${esc(v || '')}</textarea></div>`;
  modal(`<h3>${id ? 'Editar programa' : 'Novo programa'}</h3>
    <p class="muted" style="margin:0 0 10px;font-size:13px">${id ? 'Mudar o nome só é aceito se não existir outro programa ativo com esse nome na mesma especialidade.' : 'Os quatro primeiros campos são obrigatórios. Sem especialidade o programa nunca é sugerido; sem área some das buscas; sem ligação com a avaliação ele não aparece depois de uma avaliação; e o nome não pode repetir outro da mesma especialidade.'}</p>
    <form class="form" id="fpr">
      <div><label>Nome *</label><input name="nome" required value="${esc(pr.nome)}"></div>
      <div class="row">
        <div><label>Especialidade *</label><select name="especialidade_id" required>${selEsp(pr.especialidade_id)}</select></div>
        <div><label>Área geral *</label><select name="area_codigo" required><option value="">—</option>${areas.map(a => `<option value="${esc(a.codigo)}" ${a.codigo === pr.area_codigo ? 'selected' : ''}>${esc(a.nome)}</option>`).join('')}</select></div>
      </div>
      <div class="row">
        <div><label>Protocolo de avaliação *</label><select name="protocolo_id" id="selprot" required><option value="">—</option>${protos.map(p => `<option value="${p.id}" ${p.id === pr.protocolo_id ? 'selected' : ''}>${esc(p.nome)}</option>`).join('')}</select></div>
        <div><label>Item do protocolo</label><select name="item_id" id="selitem"><option value="">—</option></select></div>
      </div>
      <div><label>Marco (use se o item não estiver na lista)</label><input name="marco" value="${esc(pr.marco || '')}" placeholder="ex.: C2, H1, marco 15"></div>
      <div class="row">
        <div><label>Tipo de registro</label><select name="tipo_registro_id"><option value="">—</option>${estado.tipos.map(x => `<option value="${x.id}" ${x.id === pr.tipo_registro_id ? 'selected' : ''}>${esc(x.nome)}</option>`).join('')}</select></div>
        <div><label>Alvos por sessão</label><input name="alvos_por_sessao" type="number" min="1" value="${pr.alvos_por_sessao || 1}"></div>
        <div><label>Tentativas por alvo</label><input name="tentativas_alvo" type="number" min="1" value="${pr.tentativas_alvo || 3}"></div>
      </div>
      ${ta('objetivo', 'Objetivo', pr.objetivo)}
      ${ta('instrucao_sd', 'Instrução (SD)', pr.instrucao_sd)}
      ${ta('procedimento_ensino', 'Procedimento de ensino', pr.procedimento_ensino)}
      ${ta('passo_dica', 'Passo da dica', pr.passo_dica)}
      ${ta('procedimento_correcao', 'Procedimento de correção', pr.procedimento_correcao)}
      ${ta('criterio_aprendizado', 'Critério de aprendizagem', pr.criterio_aprendizado)}
      ${ta('materiais', 'Materiais', pr.materiais)}
      ${ta('observacoes', 'Observações', pr.observacoes)}
      <div><label>Alvos (um por linha)</label><textarea name="alvos" style="min-height:90px">${esc(alvos.map(a => a.nome).join('\n'))}</textarea></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">${id ? 'Salvar' : 'Criar programa'}</button></div>
    </form>`);
  const carregarItens = async () => {
    const pid = $('#selprot').value, sel = $('#selitem');
    if (!pid) { sel.innerHTML = '<option value="">—</option>'; return; }
    sel.innerHTML = '<option value="">— carregando…</option>';
    const { data } = await sb.from('protocolo_item').select('id,marco,numero_item,texto').eq('protocolo_id', pid).eq('ativo', true).order('marco').limit(900);
    sel.innerHTML = '<option value="">— nenhum; vou informar o marco —</option>'
      + (data || []).map(i => `<option value="${i.id}" ${i.id === pr.item_id ? 'selected' : ''}>${esc((i.marco || i.numero_item || '') + ' · ' + (i.texto || '').slice(0, 70))}</option>`).join('');
  };
  $('#selprot').onchange = carregarItens;
  await carregarItens();
  $('#fpr').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    if (!f.item_id && !f.marco.trim()) return toast('Escolha o item do protocolo ou escreva o marco.', 6000);
    const linhas = f.alvos.split('\n').map(x => x.trim()).filter(Boolean);
    const dados = {
      nome: f.nome.trim(), especialidade_id: f.especialidade_id, area_codigo: f.area_codigo,
      protocolo_id: f.protocolo_id || null, item_id: f.item_id || null, marco: f.marco.trim() || null,
      tipo_registro_id: f.tipo_registro_id || null,
      alvos_por_sessao: +f.alvos_por_sessao || 1, tentativas_alvo: +f.tentativas_alvo || 3,
      objetivo: f.objetivo.trim() || null, instrucao_sd: f.instrucao_sd.trim() || null,
      procedimento_ensino: f.procedimento_ensino.trim() || null, passo_dica: f.passo_dica.trim() || null,
      procedimento_correcao: f.procedimento_correcao.trim() || null,
      criterio_aprendizado: f.criterio_aprendizado.trim() || null,
      materiais: f.materiais.trim() || null, observacoes: f.observacoes.trim() || null,
    };
    let pid = id;
    if (id) {
      const { error } = await sb.from('programa').update(dados).eq('id', id);
      if (error) return toast(traduzirErro(error.message), 9000);
    } else {
      dados.id = uuid(); dados.origem = 'CLIA'; dados.ativo = true; dados.criado_por = estado.eu.id;
      const { error } = await sb.from('programa').insert(dados);
      if (error) return toast(traduzirErro(error.message), 9000);
      pid = dados.id;
    }
    await sb.from('programa_alvo').delete().eq('programa_id', pid);
    if (linhas.length) {
      const { error } = await sb.from('programa_alvo').insert(linhas.map((nome, i) => ({ id: uuid(), programa_id: pid, ordem: i, nome, ativo: true })));
      if (error) return toast(traduzirErro(error.message), 8000);
    }
    fecharModal(); toast(id ? 'Programa salvo.' : 'Programa criado.'); render();
  };
}

// ----------------------------------------------------------------- direção: profissionais e convites
rotas.equipe = async (app) => {
  if (!souDirecao() && !souOrientador()) return rotas.pacientes(app);
  app.innerHTML = shell('<div class="spinner"></div>', 'equipe');
  const [{ data: profs }, { data: conv }, { data: subs }] = await Promise.all([
    sb.from('profissional').select('id,nome,email,ativo,unidade_id,especialidade_id,perfil(chave,nome)').order('nome'),
    souDirecao() ? sb.from('profissional_convite').select('*').is('usado_em', null).order('criado_em') : Promise.resolve({ data: [] }),
    sb.from('substituicao').select('id,inicio,fim,motivo,cancelado,substituto:substituto_id(nome),titular:titular_id(nome)')
      .eq('cancelado', false).gte('fim', hoje()).order('inicio'),
  ]);
  const unid = (id) => estado.unidades.find(u => u.id === id)?.nome || '—';
  const espn = (id) => estado.especialidades.find(e => e.id === id)?.nome || '';
  $('.main', app).innerHTML = `
    <div class="phead"><div><h1>${souDirecao() ? 'Profissionais' : 'Equipe'}</h1><p>${souDirecao() ? 'Quem já criou conta. Pendentes precisam ser liberados aqui.' : 'Substituições da sua unidade.'}</p></div>${souDirecao() ? '<button class="btn" id="conv">+ Convite</button>' : ''}</div>
    ${souDirecao() ? `<div class="card tabela"><table class="tb"><thead><tr><th>Nome</th><th>Perfil</th><th>Unidade</th><th>Especialidade</th><th></th></tr></thead><tbody>
    ${(profs || []).map(x => `<tr><td><b>${esc(x.nome)}</b><br><small class="muted">${esc(x.email)}</small></td><td>${esc(x.perfil?.nome)}</td><td>${esc(unid(x.unidade_id))}</td><td>${esc(espn(x.especialidade_id))}</td>
      <td>${x.ativo ? '<span class="tag b">ativo</span>' : '<span class="tag w">pendente</span>'} <button class="btn ghost sm" data-ed="${x.id}">editar</button></td></tr>`).join('')}</tbody></table></div>` : ''}

    <div class="phead" style="margin-top:22px"><div><h3 style="margin:0">Substituições</h3><p class="muted" style="margin:2px 0 0;font-size:12.5px">Quem cobre quem, e até quando. O substituto passa a ver e registrar nos pacientes do titular, sem poder criar ou editar objetivo. O acesso expira sozinho.</p></div><button class="btn" id="novasub">+ Substituição</button></div>
    <div class="card">${(subs || []).length ? '<dl class="dl">' + subs.map(s => `<dt>${esc(s.substituto?.nome || '')}</dt><dd>cobre <b>${esc(s.titular?.nome || '')}</b> · ${fmtData(s.inicio)} a ${fmtData(s.fim)}${s.motivo ? ' · ' + esc(s.motivo) : ''} <button class="btn ghost sm" data-cancsub="${s.id}">encerrar</button></dd>`).join('') + '</dl>' : '<p class="muted">Nenhuma substituição aberta.</p>'}</div>

    ${souDirecao() ? `<h3 style="margin:22px 0 10px">Convites aguardando cadastro</h3>
    <div class="card">${(conv || []).length ? '<dl class="dl">' + conv.map(c => `<dt>${esc(c.email)}</dt><dd>${esc(c.nome)} · ${esc(c.perfil_chave)} · ${esc(c.unidade_nome || '')} ${esc(c.especialidade_nome || '')}</dd>`).join('') + '</dl>' : '<p class="muted">Nenhum.</p>'}</div>` : ''}`;
  const bc = $('#conv', app); if (bc) bc.onclick = () => formConvite();
  $('#novasub', app).onclick = () => formSubstituicao(profs || []);
  app.querySelectorAll('[data-ed]').forEach(b => b.onclick = () => formProfissional(profs.find(x => x.id === b.dataset.ed)));
  app.querySelectorAll('[data-cancsub]').forEach(b => b.onclick = async () => {
    const { error } = await sb.from('substituicao').update({ cancelado: true }).eq('id', b.dataset.cancsub);
    if (error) return toast(traduzirErro(error.message), 6000);
    toast('Substituição encerrada.'); render();
  });
};

function formSubstituicao(profs) {
  const ativos = profs.filter(p => p.ativo && p.id !== estado.eu.id);
  const opc = (lista) => lista.map(p => `<option value="${p.id}">${esc(p.nome)}${p.perfil?.nome ? ' · ' + esc(p.perfil.nome) : ''}</option>`).join('');
  const d = new Date(); const iso = (x) => x.toISOString().slice(0, 10);
  modal(`<h3>Nova substituição</h3>
    <p class="muted" style="margin:0 0 10px;font-size:13px">Quem cobre passa a ver e registrar nos pacientes de quem está sendo coberto, pelo período marcado. Não pode criar nem editar objetivo.</p>
    <form class="form" id="fsub">
      <div><label>Quem vai cobrir</label><select name="substituto_id" required><option value="">—</option>${opc([...ativos, estado.eu].filter(Boolean))}</select></div>
      <div><label>Quem está sendo coberto</label><select name="titular_id" required><option value="">—</option>${opc(ativos)}</select></div>
      <div class="row"><div><label>De</label><input name="inicio" type="date" required value="${iso(d)}"></div>
        <div><label>Até</label><input name="fim" type="date" required value="${iso(d)}"></div></div>
      <div><label>Motivo (opcional)</label><input name="motivo" placeholder="ex.: atestado, férias"></div>
      <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Criar</button></div></form>`);
  $('#fsub').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    if (f.substituto_id === f.titular_id) return toast('Não dá para alguém cobrir a si mesmo.', 5000);
    if (f.fim < f.inicio) return toast('A data final não pode ser antes da inicial.', 5000);
    const { error } = await sb.from('substituicao').insert({
      substituto_id: f.substituto_id, titular_id: f.titular_id,
      inicio: f.inicio, fim: f.fim, motivo: f.motivo || null, criado_por: estado.eu.id });
    if (error) return toast(traduzirErro(error.message), 7000);
    fecharModal(); toast('Substituição criada.'); render();
  };
}
// recepção não entra no app (decisão da direção, 01/12/2026) — só aparece em cadastro antigo
function selPerfil(v) { return estado.perfis.filter(p => p.chave !== 'recepcao' || p.chave === v).map(p => `<option value="${p.chave}" ${p.chave === v ? 'selected' : ''}>${esc(p.nome)}</option>`).join(''); }
function selUnidade(v, porNome = false) { return '<option value="">—</option>' + estado.unidades.map(u => `<option value="${porNome ? esc(u.nome) : u.id}" ${(porNome ? u.nome : u.id) === v ? 'selected' : ''}>${esc(u.nome)}</option>`).join(''); }
function selEsp(v, porNome = false) { return '<option value="">—</option>' + estado.especialidades.map(e => `<option value="${porNome ? esc(e.nome) : e.id}" ${(porNome ? e.nome : e.id) === v ? 'selected' : ''}>${esc(e.nome)}</option>`).join(''); }
function formConvite() {
  modal(`<h3>Convite</h3><p class="muted" style="margin:0 0 10px;font-size:13px">A pessoa cria a conta com este e-mail e já entra com o perfil certo.</p><form class="form" id="fc">
    <div><label>E-mail</label><input name="email" type="email" required></div>
    <div><label>Nome</label><input name="nome" required></div>
    <div class="row"><div><label>Perfil</label><select name="perfil_chave">${selPerfil('terapeuta')}</select></div><div><label>Unidade</label><select name="unidade_nome">${selUnidade('', true)}</select></div></div>
    <div class="row"><div><label>Especialidade</label><select name="especialidade_nome">${selEsp('', true)}</select></div><div><label>Conselho / registro</label><div style="display:flex;gap:6px"><input name="conselho" placeholder="CRP" style="width:90px"><input name="registro"></div></div></div>
    <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Salvar convite</button></div></form>`);
  $('#fc').onsubmit = async (ev) => {
    ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target)); for (const k in f) if (f[k] === '') f[k] = null;
    const { error } = await sb.from('profissional_convite').upsert({ ...f, email: f.email.toLowerCase() });
    if (error) return toast(error.message, 5000);
    fecharModal(); render();
  };
}
function formProfissional(x) {
  modal(`<h3>${esc(x.nome)}</h3><form class="form" id="fpf">
    <div><label>Nome</label><input name="nome" value="${esc(x.nome)}" required></div>
    <div class="row"><div><label>Perfil</label><select name="perfil_chave">${selPerfil(x.perfil?.chave)}</select></div><div><label>Unidade</label><select name="unidade_id">${selUnidade(x.unidade_id)}</select></div></div>
    <div class="row"><div><label>Especialidade</label><select name="especialidade_id">${selEsp(x.especialidade_id)}</select></div><div><label>Situação</label><select name="ativo"><option value="true" ${x.ativo ? 'selected' : ''}>Ativo (liberado)</option><option value="false" ${!x.ativo ? 'selected' : ''}>Inativo / pendente</option></select></div></div>
    <div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Salvar</button></div></form>`);
  $('#fpf').onsubmit = async (ev) => {
    ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target));
    const perfil_id = estado.perfis.find(p => p.chave === f.perfil_chave)?.id;
    const { error } = await sb.from('profissional').update({ nome: f.nome, perfil_id, unidade_id: f.unidade_id || null, especialidade_id: f.especialidade_id || null, ativo: f.ativo === 'true' }).eq('id', x.id);
    if (error) return toast(error.message, 5000);
    fecharModal(); render();
  };
}

// ----------------------------------------------------------------- painel da direção
const podeVerPainel = () => ['direcao', 'supervisor'].includes(estado.eu?.perfil);
const ABAS_DIR = [['alertas', 'O que precisa de atenção'], ['numeros', 'Números'], ['pacientes', 'Pacientes'], ['equipe', 'Equipe']];
const GRAV = { 3: ['urg', 'Urgente'], 2: ['ate', 'Atenção'], 1: ['avi', 'Aviso'] };

function filtrosPainel(dias, unidade) {
  const sel = (id, ops, v) => `<select id="${id}">${ops.map(([k, t]) => `<option value="${k}"${k === v ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  return `<div class="busca">
    ${sel('pdias', [['30', 'últimos 30 dias'], ['60', 'últimos 2 meses'], ['90', 'últimos 3 meses'], ['180', 'últimos 6 meses']], dias)}
    ${souDirecao() ? sel('punid', [['', 'Todas as unidades'], ...estado.unidades.map(u => [u.id, u.nome])], unidade) : ''}
  </div>`;
}

rotas.direcao = async (app, aba = 'alertas') => {
  if (!podeVerPainel()) return rotas.pacientes(app);
  const dias = sessionStorage.getItem('pdias') || '30';
  const unid = souDirecao() ? (sessionStorage.getItem('punid') || '') : '';
  const abas = ABAS_DIR.map(([k, t]) => `<button class="${k === aba ? 'on' : ''}" onclick="location.hash='#/direcao/${k}'">${esc(t)}</button>`).join('');
  app.innerHTML = shell(`<div class="phead"><div><h1>Painel da direção</h1>
      <p>${souDirecao() ? 'Todas as unidades da CLIA.' : 'Sua unidade.'} Nada aqui muda o prontuário — é só leitura do que a equipe já registrou.</p></div></div>
    <div class="abas">${abas}</div>
    ${filtrosPainel(dias, unid)}
    <div id="corpo"><div class="spinner"></div></div>`, 'direcao');
  const trocar = (id) => { const el = $('#' + id, app); if (el) el.onchange = () => { sessionStorage.setItem(id, el.value); rotas.direcao(app, aba); }; };
  trocar('pdias'); trocar('punid');
  const alvo = $('#corpo', app);
  const u = unid || null;
  try {
    if (aba === 'numeros') await painelNumeros(alvo, dias, u);
    else if (aba === 'pacientes') await painelPacientes(alvo, dias, u);
    else if (aba === 'equipe') await painelEquipe(alvo, dias, u);
    else await painelAlertas(alvo, dias, u);
  } catch (e) {
    alvo.innerHTML = `<div class="card"><p class="muted">Não consegui carregar: ${esc(e.message || String(e))}</p></div>`;
  }
};

async function painelAlertas(alvo, dias, u) {
  const linhas = await ler('painel_alertas_' + dias + '_' + (u || 'all'),
    () => sb.rpc('alertas_direcao', { p_unidade: u, p_dias: +dias })) || [];
  if (!linhas.length) {
    alvo.innerHTML = '<div class="card"><p class="muted">Nenhum alerta. Nenhum paciente parado, nenhuma manutenção atrasada e nenhuma sessão esquecida aberta.</p></div>';
    return;
  }
  const porTipo = {};
  linhas.forEach(l => { (porTipo[l.tipo] = porTipo[l.tipo] || { rotulo: l.rotulo, gravidade: l.gravidade, itens: [] }).itens.push(l); });
  const ordem = Object.values(porTipo).sort((a, b) => b.gravidade - a.gravidade || b.itens.length - a.itens.length);
  const resumo = ordem.map(g => `<span class="pill ${GRAV[g.gravidade][0]}">${esc(g.rotulo)} <b>${g.itens.length}</b></span>`).join('');
  alvo.innerHTML = `<div class="pills">${resumo}</div>` + ordem.map(g => `
    <div class="card bloco-al ${GRAV[g.gravidade][0]}">
      <div class="cab-al"><h3>${esc(g.rotulo)}</h3><span class="tag ${GRAV[g.gravidade][0]}">${GRAV[g.gravidade][1]}</span><span class="muted">${g.itens.length}</span></div>
      <div class="lista">${g.itens.map(l => `<div class="it" data-p="${l.paciente_id}">
        <div><b>${esc(l.paciente)}</b><small>${[l.especialidade, l.profissional, l.objetivo].filter(Boolean).map(esc).join(' · ')}</small>
        <div class="muted" style="font-size:12.5px;margin-top:3px">${esc(l.detalhe || '')}</div></div>
        ${l.dias != null ? `<span class="dias">${l.dias}<small>${l.tipo === 'FALTAS' ? 'faltas' : 'dias'}</small></span>` : ''}
      </div>`).join('')}</div>
    </div>`).join('');
  alvo.querySelectorAll('.it[data-p]').forEach(el => { el.onclick = () => ir('#/paciente/' + el.dataset.p + '/evolucao'); });
}

async function painelNumeros(alvo, dias, u) {
  const nums = await ler('painel_num_' + dias + '_' + (u || 'all'),
    () => sb.rpc('painel_numeros', { p_dias: +dias, p_unidade: u })) || [];
  const v = (k) => nums.find(n => n.chave === k) || {};
  const num = (x) => String(x).replace('.', ',');
  const PCT = ['independencia'];
  const fmt = (n) => n.valor == null ? '—' : (PCT.includes(n.chave) ? num(n.valor) + '%' : num(n.valor));
  const cartao = (k) => { const n = v(k); return `<div class="stat"><span class="n">${fmt(n)}</span><span class="r">${esc(n.rotulo || '')}</span>${n.detalhe ? `<span class="d">${esc(n.detalhe)}</span>` : ''}</div>`; };
  const fases = ['linha_base', 'intervencao', 'manutencao', 'adquirido'];
  const tot = fases.reduce((s, k) => s + (+v(k).valor || 0), 0) || 1;
  alvo.innerHTML = `
    <div class="stats">${['pacientes', 'sessoes', 'faltas', 'independencia', 'objetivos', 'equipe'].map(cartao).join('')}</div>
    <div class="card"><h3 style="margin:0 0 10px">Onde estão os objetivos</h3>
      <div class="barra">${fases.map((k, i) => { const n = +v(k).valor || 0; return n ? `<span class="f f${i}" style="width:${100 * n / tot}%" title="${esc(v(k).rotulo)}: ${n}"></span>` : ''; }).join('')}</div>
      <div class="legfase">${fases.map((k, i) => `<span><i class="f${i}"></i>${esc(v(k).rotulo)} <b>${v(k).valor ?? 0}</b></span>`).join('')}</div>
      <p class="muted" style="font-size:12.5px;margin:10px 0 0">${esc(v('adquirido').detalhe || '')}. Objetivo em linha de base por muito tempo aparece como alerta na primeira aba.</p>
    </div>`;
}

async function painelPacientes(alvo, dias, u) {
  const linhas = await ler('painel_pac_' + dias + '_' + (u || 'all'),
    () => sb.rpc('panorama_pacientes', { p_dias: +dias, p_unidade: u })) || [];
  if (!linhas.length) { alvo.innerHTML = '<div class="card"><p class="muted">Nenhum paciente ativo.</p></div>'; return; }
  alvo.innerHTML = `<div class="card tabela"><table class="tb"><thead><tr>
      <th>Paciente</th><th>Fases</th><th class="c">Sessões</th><th class="c">Faltas</th><th class="c">Indep.</th><th class="c">Adquir.</th><th>Última sessão</th></tr></thead><tbody>
    ${linhas.map(l => `<tr data-p="${l.paciente_id}">
      <td><b>${esc(l.paciente)}</b><br><small class="muted">${esc(l.unidade || '')} · ${l.especialidades} especialidade(s) · ${l.objetivos} objetivo(s)</small></td>
      <td><span class="mini lb">${l.linha_base}</span><span class="mini iv">${l.intervencao}</span><span class="mini mn">${l.manutencao}</span><span class="mini ad">${l.adquirido}</span></td>
      <td class="c">${l.sessoes}</td>
      <td class="c ${l.faltas >= 3 ? 'ruim' : ''}">${l.faltas}</td>
      <td class="c">${l.pct == null ? '—' : String(l.pct).replace('.', ',') + '%'}</td>
      <td class="c">${l.adquiridos_periodo || '—'}</td>
      <td>${l.ultima_sessao ? fmtData(l.ultima_sessao) + ` <small class="muted">(${l.dias}d)</small>` : '<span class="ruim">nunca</span>'}</td></tr>`).join('')}
    </tbody></table></div>
    <p class="muted" style="font-size:12.5px">LB = linha de base · INT = intervenção · MAN = manutenção · ADQ = adquirido. Clique numa linha para abrir a evolução do paciente.</p>`;
  alvo.querySelectorAll('tr[data-p]').forEach(el => { el.onclick = () => ir('#/paciente/' + el.dataset.p + '/evolucao'); });
}

async function painelEquipe(alvo, dias, u) {
  const linhas = (await ler('painel_eq_' + dias + '_' + (u || 'all'),
    () => sb.rpc('producao_equipe', { p_dias: +dias, p_unidade: u })) || [])
    .filter(l => !['recepcao', 'Recepção'].includes(l.perfil) || l.sessoes);
  if (!linhas.length) { alvo.innerHTML = '<div class="card"><p class="muted">Ninguém cadastrado ainda.</p></div>'; return; }
  alvo.innerHTML = `<div class="card tabela"><table class="tb"><thead><tr>
      <th>Profissional</th><th class="c">Pacientes</th><th class="c">Sessões</th><th class="c">Faltas</th><th class="c">Tentativas</th><th class="c">Indep.</th><th class="c">Objetivos</th><th>Última sessão</th></tr></thead><tbody>
    ${linhas.map(l => `<tr>
      <td><b>${esc(l.profissional)}</b><br><small class="muted">${[l.perfil, l.especialidade, l.unidade].filter(Boolean).map(esc).join(' · ')}</small></td>
      <td class="c">${l.pacientes}</td><td class="c">${l.sessoes}</td><td class="c">${l.faltas}</td>
      <td class="c">${l.tentativas}</td><td class="c">${l.pct == null ? '—' : String(l.pct).replace('.', ',') + '%'}</td><td class="c">${l.objetivos}</td>
      <td>${l.ultima_sessao ? fmtData(l.ultima_sessao) + ` <small class="muted">(${l.dias}d)</small>` : '<span class="ruim">nunca</span>'}</td></tr>`).join('')}
    </tbody></table></div>
    <p class="muted" style="font-size:12.5px">"Objetivos" conta os objetivos ativos dos pacientes em que a pessoa está na equipe. "Indep." é o % de respostas independentes nas sessões que ela aplicou no período.</p>`;
}

// ----------------------------------------------------------------- conta
rotas.conta = async (app) => {
  const eu = estado.eu; const fila = await DB.filaTodos(); const locais = await contarLocal();
  app.innerHTML = shell(`<div class="phead"><div><h1>${esc(eu.nome)}</h1><p>${esc(eu.email)} · ${esc(eu.perfil_nome)} · ${esc(eu.unidade || 'todas as unidades')}${eu.especialidade ? ' · ' + esc(eu.especialidade) : ''}</p></div></div>
    <div class="card"><dl class="dl"><dt>Aparelho</dt><dd><code style="font-size:11.5px">${dispositivo.slice(0, 8)}</code></dd><dt>Pendentes</dt><dd>${fila.length} registro(s) aguardando sincronização</dd><dt>Versão</dt><dd>${CONFIG.versao}</dd><dt>Dados neste aparelho</dt><dd>${locais === 0 ? 'nenhum dado de paciente guardado' : locais + ' item(ns) de paciente guardado(s)'} <small class="muted">apagados sozinhos ${RETENCAO_H}h depois de sincronizar, e ao sair da conta</small></dd></dl>
      <div class="acoes" style="margin-top:14px"><button class="btn ghost" id="sync">Sincronizar agora</button><button class="btn ghost" id="limpar">Apagar os dados deste aparelho</button><button class="btn ghost" id="senha">Trocar senha</button><button class="btn danger" id="sair">Sair</button></div></div>`, 'conta');
  $('#limpar', app).onclick = async () => {
    if (fila.length) return toast(`Há ${fila.length} registro(s) aguardando envio. Sincronize antes de apagar.`, 5000);
    await limparLocal({ tudo: true });
    toast('Dados apagados deste aparelho. O que esta no servidor nao muda.');
    render();
  };
  $('#sync', app).onclick = () => sincronizar().then(() => render());
  $('#senha', app).onclick = () => {
    modal(`<h3>Nova senha</h3><form class="form" id="fs"><div><label>Senha (mín. 8)</label><input name="s" type="password" minlength="8" required></div><div class="acoes"><button type="button" class="btn ghost" data-fechar>Cancelar</button><button class="btn">Salvar</button></div></form>`);
    $('#fs').onsubmit = async (ev) => { ev.preventDefault(); const { error } = await sb.auth.updateUser({ password: new FormData(ev.target).get('s') }); if (error) return toast(error.message); fecharModal(); toast('Senha alterada.'); };
  };
  $('#sair', app).onclick = async () => {
    if (fila.length && online()) await sincronizar();
    const resta = (await DB.filaTodos()).length;
    if (resta && !confirm(`Há ${resta} registro(s) não sincronizados. Sair mesmo assim? Eles ficam guardados neste aparelho até a próxima entrada.`)) return;
    if (!resta) await limparLocal({ tudo: true });
    await sb.auth.signOut(); estado.eu = null; estado.mfa = null; ir('#/'); render();
  };
};

// ----------------------------------------------------------------- modal
function modal(html) {
  fecharModal();
  const m = document.createElement('div'); m.className = 'modal'; m.id = 'modal';
  m.innerHTML = `<div class="box">${html}</div>`;
  m.addEventListener('click', (e) => { if (e.target === m || e.target.hasAttribute('data-fechar')) fecharModal(); });
  document.body.appendChild(m);
  const first = m.querySelector('input,select,textarea'); if (first) first.focus();
}
function fecharModal() { const m = $('#modal'); if (m) m.remove(); }

// ----------------------------------------------------------------- início
sb.auth.onAuthStateChange((ev) => { if (ev === 'PASSWORD_RECOVERY') { render().then(() => rotas.conta($('#app'))); } });
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
atualizarBarraRede();
render();
