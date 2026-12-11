/* ============================================================
   Conexão do boletim com o CARD (planilha) — Fase do fluxo de notas.
   Reaproveita a MESMA API do Apps Script do termo-atraso:
     · fn=escolas / fn=profs / fn=turmas / fn=turma  → cascata ao vivo
     · fn=turma já traz, por aluno: linhaCard, book, notasAv1, notasAv2
     · fn=lancarNota(prof, linhaCard, av, texto, mediaBaixa, escola) → grava
   Dois papéis:
     1) LANÇAR a nota do boletim na célula compacta do card ao finalizar
        (formato canônico "[EST] dd/mm/aaaa · média M,M\nA.. B.. ...";
         média < 6 pinta a célula de vermelho = gatilho da 2ª chance).
     2) PUXAR a 1ª avaliação do card na 2ª (dispensa subir o PDF).
   Escopo desta fase: SÓ sincronia de notas (nada de Drive/planner ainda).
   Depende de globais de script.js (mesmo escopo de <script> clássico):
     $, STATE, period, loadedState, finalGrade, fmt, renderScale, applyLoaded,
     updateProgress.
   ============================================================ */
(function () {
  /* mesma implantação e chave do termo-atraso (App da Web do card) */
  var API_URL = 'https://script.google.com/macros/s/AKfycbw13tpIVD3Ji9XhWW1VwDSw8qAZOmtMGPV0FI1rlHpEQ7HABumVpi_aMWQXfo7dwkd1/exec';

  /* vínculo atual com um aluno do card. null = boletim sem vínculo (modo antigo). */
  var cardLink = null;   // { escola, prof, linhaCard, book, nome }

  /* ── A TRAVA DO PLACEHOLDER (Pedro, 15/09/2026) ──────────────────────────
     Nasceu como a regra do criador de planners (só aluno com os placeholders lançados pela secretaria). Desde
     13/10/2026 o placeholder não trava mais (ver abaixo): sem aluno escolhido ou com aluno fora do card
     ("sem vínculo"), "Montar boletim" e "Baixar PDF" não andam (script.js pergunta aqui). */
  var MSG_TRAVA = {
    escolha: '🔒 Escolha a turma e o aluno no card para montar o boletim.',
    fora: '🔒 Aluno fora do card não tem linha onde lançar a nota: o boletim não pode ser criado por aqui. Avise a secretaria para cadastrar o aluno no card.'
  };
  /* O PLACEHOLDER DEIXOU DE TRAVAR (Pedro, 13/10/2026). "Quero que o professor consiga fazer o boletim de todo
     modo, independente do placeholder." A regra de 15/09 barrava o aluno do card sem cronograma, e barrou também
     quem tinha TERMINADO o livro (feito o TEST2, não sobra placeholder nenhum): o Claudinei acabou fazendo o
     boletim à mão, fora do gerador, e a nota não foi para o card. Aluno escolhido no card sempre pode. Continuam
     travados só quem não escolheu aluno e o aluno fora do card ("sem vínculo"), que não tem linha onde lançar. */
  var trava = { ok: false, motivo: 'escolha', msg: MSG_TRAVA.escolha };
  window.fiskPodeCriarBoletim = function () { return trava; };

  var LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  var FIELDS  = ['listeningTest', 'writtenTest', 'fluency', 'pronunciation',
                 'vocabulary', 'participation', 'dedication', 'socialization'];
  var LETTER2FIELD = {}; LETTERS.forEach(function (L, i) { LETTER2FIELD[L] = FIELDS[i]; });

  function el(id) { return document.getElementById(id); }
  function setStatus(msg, kind) {
    var s = el('cardStatus'); if (!s) return;
    s.textContent = msg || '';
    s.className = 'status' + (kind ? ' ' + kind : '');
  }
  /* UMA LINHA POR DESTINO (08/10/2026). O status era um texto só: salvar na pasta apagava a linha do card, e o
     E-counseling não aparecia nem quando falhava. Agora cada destino tem a sua linha e uma não apaga a outra:
     card, counseling, planner (pode ter mais de uma) e pasta. */
  var LIN = { card: '', couns: '', planner: [], pasta: '' };
  function linha(html, color, pequena) {
    return '<span style="' + (pequena ? 'font-size:12px;' : '') + 'color:' + (color || 'inherit') + '">' + html + '</span>';
  }
  function txtSeguro(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function pintaLinhas() {
    var p = el('cardPushStatus'); if (!p) return;
    p.style.color = '';
    p.innerHTML = [LIN.card, LIN.couns].concat(LIN.planner).concat([LIN.pasta]).filter(Boolean).join('<br>');
  }
  function setPush(msg, color) {
    if (!msg) LIN = { card: '', couns: '', planner: [], pasta: '' };
    else LIN.card = linha(txtSeguro(msg), color);
    pintaLinhas();
  }
  function setPasta(msg, color) { LIN.pasta = msg ? linha(txtSeguro(msg), color, true) : ''; pintaLinhas(); }
  function counselingTxt(j) {
    if (!j) return '⚠️ não registrou (sem resposta do servidor ou sem login no Hub)';
    if (j.ok) return j.jaExistia ? '✓ já estava registrado' : '✓ registrado';
    if (j.code === 'sem_documento') return '⚠️ o aluno não tem documento de counseling na pasta';
    if (j.code === 'pasta_nao_encontrada') return '⚠️ pasta do aluno não encontrada';
    return '⚠️ ' + (j.erro || j.error || 'não registrou');
  }

  /* ---- helper de API (mesmo esquema do termo) ---- */
  /* A CHAVE DO CARD NÃO VIVE MAIS AQUI. Este repositório é público: enquanto
     ela estava neste arquivo, qualquer pessoa na internet lia nome, notas e
     faltas de todas as turmas — e escrevia nota. Quem fala com o card agora é
     o backend (action=card), que valida a sessão e só então carimba a chave.
     Ver cardProxy_ no fisk-hub-backend. NUNCA reintroduzir a chave aqui. */
  function tokenSessao() {
    try { var s = JSON.parse(localStorage.getItem('fisk_prof') || 'null'); return (s && s.token) || ''; }
    catch (e) { return ''; }
  }
  function comSessao(p) {
    var o = { action: 'card', token: tokenSessao() };
    Object.keys(p).forEach(function (k) { o[k] = p[k]; });
    return o;
  }
  /* ── Resposta que não é JSON ─────────────────────────────────────────────
     O Apps Script devolve uma PÁGINA HTML (<!DOCTYPE …>) sempre que a execução
     não chega ao fim por conta dele: tempo estourado, cota do dia, deployment
     fora do ar ou o Google pedindo login. Chamar `r.json()` direto estourava
     com «Unexpected token '<', "<!DOCTYPE "… is not valid JSON» na cara do
     professor — foi o que apareceu em 06/08/2026 no Abridor de Planners, ao
     abrir a turma do card. A ponte do servidor (cardProxy_) só traduz o HTML
     que vem DO CARD; quando é a execução do próprio Hub que morre, não sobra
     código nosso rodando lá — a última defesa é esta, aqui no navegador.
     Usa o fiskJson do fisk-shared.js quando existir; senão faz o mesmo aqui,
     porque a tag do CDN é anterior a este arquivo (cópia local de propósito,
     como o resto deste arquivo — ver o cabeçalho). */
  function jsonSeguro(r) {
    if (typeof window !== 'undefined' && typeof window.fiskJson === 'function') return window.fiskJson(r);
    return r.text().then(function (txt) {
      var limpo = String(txt || '').replace(/^\uFEFF/, '').trim();
      if (limpo.charAt(0) === '{' || limpo.charAt(0) === '[') {
        try { return JSON.parse(limpo); } catch (e) {}
      }
      if (/accounts\.google\.com|Fa(ç|c)a login|Sign in/i.test(limpo)) {
        throw new Error('O Google pediu login para responder. Abra o Fisk Hub numa aba, ' +
          'entre com a conta da escola e tente de novo.');
      }
      throw new Error('O servidor não respondeu com dados (o Google devolveu uma página de ' +
        'erro' + (r.status ? ', HTTP ' + r.status : '') + '). Quase sempre é a leitura ' +
        'estourando o tempo do Google: espere alguns instantes e tente de novo.');
    });
  }

  /* Chamada a uma rota do PRÓPRIO Hub (não à ponte do card): o `comSessao`
     carimba `action: 'card'`, que é o que a ponte espera, e rotas como o
     `faltasEstagio` têm ação própria. Só o token é comum às duas. */
  function apiHub(params) {
    var P = { token: tokenSessao() };
    Object.keys(params).forEach(function (k) { P[k] = params[k]; });
    var qs = Object.keys(P).map(function (k) {
      return k + '=' + encodeURIComponent(P[k]);
    }).join('&');
    return fetch(API_URL + '?' + qs).then(jsonSeguro);
  }

  function api(params) {
    var P = comSessao(params);
    var qs = Object.keys(P).map(function (k) {
      return k + '=' + encodeURIComponent(P[k]);
    }).join('&');
    return fetch(API_URL + '?' + qs)
      .then(jsonSeguro)
      .then(function (j) { if (j && j.erro) throw new Error(j.erro); return j; });
  }

  /* ---- estágio → código canônico do card ([TRA1], [ESS2], [FOCUS]...) ---- */
  function stageCode(level) {
    var s = (level || '').trim(); if (!s) return 'EST';
    var norm = s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    /* o Inmediato vai até 3 e o card pode escrever "Español Inmediato 2": casa em qualquer ponto */
    var inm = norm.match(/inmediato\s*([123])/); if (inm) return 'INM' + inm[1];
    var m = norm.match(/([12])\s*$/); var digit = m ? m[1] : '';
    var base = norm.replace(/\s*[12]\s*$/, '').trim();
    var MAP = [
      ['essentials', 'ESS'], ['transitions', 'TRA'], ['fluency', 'FLU'],
      ['pathways', 'PATH'], ['teens connect', 'TC'], ['teens elementary', 'TE'],
      ['in focus', 'FOCUS'], ['focus', 'FOCUS'], ['magic way', 'MW']
    ];
    for (var i = 0; i < MAP.length; i++) {
      if (base.indexOf(MAP[i][0]) === 0) {
        var c = MAP[i][1];
        return c + (c === 'FOCUS' || c === 'MW' ? '' : digit);
      }
    }
    return (base.replace(/[^a-z]/g, '').slice(0, 4).toUpperCase() || 'EST') + digit;
  }

  /* ---- nota curta para o card: 8 / 7,5 ---- */
  function short(v) {
    if (v === null || v === undefined || v === '') return '?';
    var n = +v; if (isNaN(n)) return '?';
    return (Math.round(n * 10) % 10 === 0) ? String(Math.round(n)) : n.toFixed(1).replace('.', ',');
  }
  function hoje() {
    var d = new Date(), p = function (x) { return String(x).padStart(2, '0'); };
    return p(d.getDate()) + '/' + p(d.getMonth() + 1) + '/' + d.getFullYear();
  }

  /* ---- monta o registro legível da nota no card a partir de STATE[pk] ----
     Formato humano (a célula fica "cortada" no card — só aparece ao clicar):
       Lançamento de nota - dd/mm/aaaa
       PROFESSOR
       prova de escuta: 10
       prova de escrita: 9
       oral: 9,5
       participação: 10
       (linha em branco)
       média (com todos os critérios do boletim): 9,8
     Oral e participação entraram em 16/10/2026 (o Claudinei digitava as duas à mão no planner, porque a 1ª coluna
     da tabela das provas vem desta célula e só tinha escuta e escrita). São os mesmos resultados que a média usa
     (oralResult/partResult do script da página). Quem lê a célula procura cada rótulo, e a média continua por último. */
  function buildCell(p, level) {
    var escuta = short(p[FIELDS[0]]);   // A = prova de escuta (Listening)
    var escrita = short(p[FIELDS[1]]);  // B = prova de escrita (Written)
    var oral = typeof oralResult === 'function' ? oralResult(p) : null;
    var part = typeof partResult === 'function' ? partResult(p) : null;
    var prof = (cardLink && cardLink.prof) || '';
    var dataStr = (p.date && String(p.date).trim()) || hoje();
    /* O LIVRO DA NOTA (Pedro, 10/12/2026). Sem ele, a nota do livro anterior continuava na coluna quando o BOOK da
       linha mudava (troca de livro, card do ano seguinte) e o portal a mostrava à família como do livro novo. O
       servidor (boletinsDoAluno_) só trata a nota como atual se este livro for o BOOK da linha. */
    var livro = String(level || '').replace(/\s+/g, ' ').trim();
    return 'Lançamento de nota - ' + dataStr + '\n' +
           (prof ? prof + '\n' : '') +
           (livro ? 'livro: ' + livro + '\n' : '') +
           'prova de escuta: ' + escuta + '\n' +
           'prova de escrita: ' + escrita + '\n' +
           (oral != null ? 'oral: ' + short(oral) + '\n' : '') +
           (part != null ? 'participação: ' + short(part) + '\n' : '') + '\n' +
           'média (com todos os critérios do boletim): ' + fmt(finalGrade(p));
  }

  /* ---- lê de volta as notas do card ---- Aceita o formato NOVO
     ("prova de escuta: X" / "prova de escrita: Y") e, por compatibilidade,
     o ANTIGO ("[EST] … · média M\nA.. B.. …").
     ORAL, PARTICIPAÇÃO E DATA (12/11/2026). Desde 16/10 a célula traz também "oral:" e "participação:" (as médias,
     não os critérios), mas esta leitura continuava só com escuta e escrita: a 1ª coluna do boletim saía com oral e
     participação em branco e a nota final da 1ª avaliação errada (num caso real de 12/11: 6,8 no boletim, 7,6 no
     card). As médias entram como oralCard/partCard, que o oralResult/partResult da página usa quando
     não há critério; os critérios ficam em branco, porque o card não os guarda e inventar a nota de cada um seria
     pior. A data vem da linha "Lançamento de nota - dd/mm/aaaa". */
  function parseCardNotes(cellText) {
    var res = {}, txt = String(cellText || '');
    var NUM = '([0-9]+(?:[.,][0-9]+)?)';
    var mE = txt.match(new RegExp('prova de escuta:\\s*' + NUM, 'i'));
    var mW = txt.match(new RegExp('prova de escrita:\\s*' + NUM, 'i'));
    var mO = txt.match(new RegExp('(?:^|\\n)\\s*oral:\\s*' + NUM, 'i'));
    var mP = txt.match(new RegExp('participa(?:ç|c)(?:ã|a)o:\\s*' + NUM, 'i'));
    var mD = txt.match(/lan(?:ç|c)amento de nota\s*-\s*(\d{2}\/\d{2}\/\d{4})/i);
    if (mE) res[LETTER2FIELD['A']] = +mE[1].replace(',', '.');
    if (mW) res[LETTER2FIELD['B']] = +mW[1].replace(',', '.');
    if (mO) res.oralCard = +mO[1].replace(',', '.');
    if (mP) res.partCard = +mP[1].replace(',', '.');
    if (mD) res.date = mD[1];
    if (!mE && !mW) { // formato antigo: última linha "A.. B.."
      var lines = txt.split('\n'), noteLine = lines[lines.length - 1];
      var re = /(?:^|\s)([A-H])\s*([0-9]+(?:[.,][0-9]+)?)/g, m;
      while ((m = re.exec(noteLine))) { res[LETTER2FIELD[m[1]]] = +m[2].replace(',', '.'); }
    }
    return res;
  }

  /* ---- helpers de <select> da cascata ---- */
  function fill(sel, ph, itens) {
    sel.innerHTML = '<option value="" disabled selected>' + ph + '</option>' +
      itens.map(function (i) {
        return '<option value="' + i.v + '">' + String(i.t).replace(/</g, '&lt;') + '</option>';
      }).join('');
    sel.disabled = false;
  }
  function resetSel(sel, ph) {
    sel.innerHTML = '<option value="" disabled selected>' + ph + '</option>';
    sel.disabled = true;
  }
  /* indicador de carregamento do dropdown: '' | 'spin' | 'ok' */
  function ind(id, estado) { var e = el(id); if (e) e.className = 'ind' + (estado ? ' ' + estado : ''); }

  /* ============ SESSÃO DO PROFESSOR (SSO do Fisk Hub) ============
     O boletim roda no MESMO origin do Hub (pedro-fisk.github.io), então a
     sessão gravada no login do Hub vale aqui — dá para pular escola e
     professor(a) e ir direto na turma. */
  function sessao() { try { return JSON.parse(localStorage.getItem('fisk_prof') || 'null'); } catch (e) { return null; } }
  function actingSaved() { try { return JSON.parse(localStorage.getItem('fisk_actas') || 'null'); } catch (e) { return null; } }
  /* quem a ferramenta deve assumir: o professor logado ou, no acesso da
     direção, aquele escolhido em "Ver como professor" no Hub. */
  function profDaSessao() {
    var s = sessao(); if (!s || !s.name) return null;
    if (s.master) { var a = actingSaved(); return (a && a.name) ? { name: a.name, escolas: a.escolas || '' } : null; }
    return { name: s.name, escolas: String(s.escolas || s.escola || '') };
  }

  /* a turma carrega sozinha ao ser escolhida — o valor do <option> carrega
     junto a escola porque o professor pode dar aula nas duas unidades */
  function carregarTurma(escola, prof, linha) {
    ind('indTurma', 'spin'); setStatus('🔄 Lendo a turma ao vivo…');
    return api({ fn: 'turma', escola: escola, prof: prof, linha: linha })
      .then(function (d) { ind('indTurma', 'ok'); onTurmaLoaded(d); })
      .catch(function (e) { ind('indTurma', ''); setStatus('⚠️ ' + e.message, 'err'); });
  }

  /* ============ MODO LOGADO: só a turma ============ */
  function initSessao(p) {
    var escolas = String(p.escolas || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (!escolas.length) return initCascade();

    el('cardCascade').hidden = false;
    el('wrapEscola').hidden = true; el('wrapProf').hidden = true;
    el('cardEuSou').hidden = false;
    el('cardEuNome').textContent = p.name;
    el('cardEuEscola').textContent = escolas.join(' + ');
    setStatus('Escolha a turma, escola e professor(a) já vêm do seu login.');

    var selTurma = el('selTurma');
    resetSel(selTurma, 'Turma…'); ind('indTurma', 'spin');
    Promise.all(escolas.map(function (esc) {
      return api({ fn: 'turmas', escola: esc, prof: p.name })
        .then(function (j) {
          return (j.turmas || []).map(function (t) {
            return { escola: esc, linha: t.linhaTitulo, titulo: t.titulo };
          });
        })
        .catch(function () { return []; });   // escola sem aba desse professor não derruba a outra
    })).then(function (listas) {
      var todas = [].concat.apply([], listas);
      if (!todas.length) {
        /* nome da sessão sem aba correspondente no card (professor novo,
           aba renomeada): cai na cascata em vez de deixar a tela travada */
        ind('indTurma', '');
        el('cardEuSou').hidden = true;
        initCascade();
        setStatus('Não achei turmas de "' + p.name + '" no card, escolha na mão.', 'err');
        return;
      }
      fill(selTurma, 'Turma…', todas.map(function (t) {
        return { v: t.escola + '|' + t.linha, t: (escolas.length > 1 ? t.escola + ' · ' : '') + t.titulo };
      }));
      ind('indTurma', 'ok');
      selTurma.onchange = function () {
        if (!selTurma.value) return;
        var ref = selTurma.value.split('|');
        carregarTurma(ref[0], p.name, ref[1]);
      };
    });

    el('btnTrocarProf').onclick = function () {
      el('cardEuSou').hidden = true;
      initCascade();
    };
  }

  /* ============ CASCATA COMPLETA (escola → prof → turma) ============
     Usada sem sessão e no "trocar professor(a)" — substituições são
     frequentes e todo professor precisa alcançar a turma de qualquer colega. */
  function initCascade() {
    el('cardCascade').hidden = false;
    el('wrapEscola').hidden = false; el('wrapProf').hidden = false;
    setStatus('Escolha escola, professor(a) e turma, os dados vêm ao vivo do card.');
    var selEscola = el('selEscola'), selProf = el('selProf'), selTurma = el('selTurma');
    resetSel(selProf, 'Professor(a)…'); resetSel(selTurma, 'Turma…');
    ind('indProf', ''); ind('indTurma', '');

    ind('indEscola', 'spin');
    api({ fn: 'escolas' }).then(function (j) {
      fill(selEscola, 'Escola…', (j.escolas || []).map(function (e) { return { v: e, t: e }; }));
      ind('indEscola', 'ok');
    }).catch(function (e) { ind('indEscola', ''); setStatus('⚠️ ' + e.message, 'err'); });

    selEscola.onchange = function () {
      if (!selEscola.value) return;
      resetSel(selProf, 'Professor(a)…'); resetSel(selTurma, 'Turma…');
      ind('indProf', 'spin'); ind('indTurma', '');
      api({ fn: 'profs', escola: selEscola.value }).then(function (j) {
        fill(selProf, 'Professor(a)…', (j.profs || []).map(function (p) { return { v: p, t: p }; }));
        ind('indProf', 'ok');
      }).catch(function (e) { ind('indProf', ''); setStatus('⚠️ ' + e.message, 'err'); });
    };
    selProf.onchange = function () {
      if (!selProf.value) return;
      resetSel(selTurma, 'Turma…'); ind('indTurma', 'spin');
      api({ fn: 'turmas', escola: selEscola.value, prof: selProf.value }).then(function (j) {
        fill(selTurma, 'Turma…', (j.turmas || []).map(function (t) {
          return { v: t.linhaTitulo, t: t.titulo };
        }));
        ind('indTurma', 'ok');
      }).catch(function (e) { ind('indTurma', ''); setStatus('⚠️ ' + e.message, 'err'); });
    };
    /* ao escolher a turma (último dropdown) ela carrega AUTOMATICAMENTE */
    selTurma.onchange = function () {
      if (!selTurma.value) return;
      carregarTurma(selEscola.value, selProf.value, selTurma.value);
    };
  }

  /* ============ ABERTURA PELO CARD (#t=escola|prof|linha) ============ */
  function initFromFragment() {
    /* escola|prof|linha[|linhaCard[|notas]] — os dois últimos vêm do Buddy (Hub), que recolhe as notas na conversa e
       abre o boletim já no aluno e com o campo "Escreva as notas" preenchido. Nada é lançado por isso: o professor
       confere o boletim montado e finaliza aqui, como sempre. */
    var ref = decodeURIComponent(location.hash.slice(3)).split('|');
    setStatus('🔄 Lendo a turma do card…');
    api({ fn: 'turma', escola: ref[0], prof: ref[1], linha: ref[2] })
      .then(function (dados) {
        onTurmaLoaded(dados);
        if (!ref[3]) return;
        var alunos = (dados.alunos || []).filter(function (a) { return a && a.nome; }), i = -1;
        alunos.forEach(function (a, k) { if (String(a.linhaCard) === String(ref[3])) i = k; });
        var sel = el('selAluno');
        if (i < 0 || !sel) { setStatus('⚠️ Não achei o aluno indicado nesta turma. Escolha na lista.', 'err'); return; }
        sel.value = String(i); if (typeof sel.onchange === 'function') sel.onchange();
        var notas = el('notes');
        if (ref[4] && notas) { notas.value = ref.slice(4).join('|'); notas.dispatchEvent(new Event('input', { bubbles: true })); }
      })
      .catch(function (e) { setStatus('⚠️ ' + e.message + ', use a cascata abaixo.', 'err'); initCascade(); });
  }

  /* ============ TURMA CARREGADA → picker de alunos ============ */
  function onTurmaLoaded(dados) {
    trava = { ok: false, motivo: 'escolha', msg: MSG_TRAVA.escolha };   /* turma nova: nenhum aluno escolhido ainda */
    var alunos = (dados.alunos || []).filter(function (a) { return a && a.nome; });
    el('cardTurmaNome').textContent = dados.turma ? '- ' + dados.turma : '';
    var sel = el('selAluno');
    sel.innerHTML = '<option value="" disabled selected>Escolha o aluno…</option>' +
      alunos.map(function (a, i) {
        var tag = (a.notasAv1 && String(a.notasAv1).trim()) ? ' • já tem 1ª nota' : '';
        return '<option value="' + i + '">' + String(a.nome).replace(/</g, '&lt;') + tag + '</option>';
      }).join('') +
      '<option value="__none__">sem vínculo (digitar à mão), </option>';
    el('cardAlunoWrap').hidden = false;
    el('cardCascade').hidden = false; // mantém visível para trocar de turma
    setStatus('Turma "' + (dados.turma || '') + '" carregada, escolha o aluno.', 'ok');

    sel.onchange = function () {
      if (sel.value === '__none__') {
        cardLink = null; window.RAF_DO_CARD = ''; window.FISK_VINCULO = null; syncPushBtn();
        ONDE_ESTAVA = { escola: dados.escola, prof: dados.aba, turma: dados.turma || '' };
        trava = { ok: false, motivo: 'fora', msg: MSG_TRAVA.fora };
        setStatus(MSG_TRAVA.fora, 'err');
        return;
      }
      ONDE_ESTAVA = null;
      var a = alunos[+sel.value]; if (!a) return;
      selecionarAluno(a, dados);
    };
  }

  /* ============ SELEÇÃO DE UM ALUNO ============ */
  function selecionarAluno(a, dados) {
    /* `turma` entra no vínculo porque é o nome da PASTA da turma no Drive
       (o boletim é salvo em Planners <escola> → prof → turma → aluno). */
    cardLink = { escola: dados.escola, prof: dados.aba, turma: dados.turma || '',
                 linhaCard: a.linhaCard, book: a.book, nome: a.nome, raf: a.raf || '' };
    /* o RAF entra no NOME DO ARQUIVO do PDF (fileBase em script.js) — permite,
       no futuro, localizar os boletins do aluno no Drive sem mexer em permissões */
    window.RAF_DO_CARD = String(a.raf || '').trim();
    /* escola e turma para o botão Solicitar impressão (fisk-hub/assets/fisk-imprimir.js, 20/10/2026) */
    window.FISK_VINCULO = { escola: cardLink.escola, turma: cardLink.turma, nome: cardLink.nome, professor: cardLink.prof, linha: cardLink.linhaCard, raf: cardLink.raf || '' };
    window.ultimoPDF = null;   // trocou de aluno: o PDF em memória é do anterior
    esconderVerPasta();
    var hits = el('driveHits'); if (hits) { hits.hidden = true; hits.innerHTML = ''; }
    var level = (a.book || '').trim();

    if (a.notasAv1 && String(a.notasAv1).trim()) {
      /* já existe 1ª avaliação no card: reconstrói a 1ª e vai direto para a 2ª
         (reaproveita o mesmo caminho do upload de PDF, via loadedState). */
      loadedState = {
        student: { name: a.nome, level: level, teacher: (el('s_teacher').value || '') },
        p1: parseCardNotes(a.notasAv1), p2: {}
      };
      applyLoaded('1ª avaliação de ' + a.nome + ' puxada do card. Preencha a 2ª.');
      setStatus('✓ ' + a.nome + ', 1ª avaliação carregada do card. Preencha a 2ª avaliação.', 'ok');
      pdfDaPrimeira(cardLink, loadedState, level);
    } else {
      el('s_name').value = a.nome;
      el('s_level').value = level;
      if (typeof renderScale === 'function') renderScale();
      if (typeof updateProgress === 'function') updateProgress();
      setStatus('✓ ' + a.nome + ' selecionado(a) · estágio ' + (level || '-') +
                '. A nota será lançada no card ao final.', 'ok');
    }
    if (/focus/i.test(level)) {
      setStatus('⚠️ ' + a.nome + 'é do Focus. O curso usa simulados MET, não boletim formal.' +
                'Você ainda pode lançar, mas confirme com a coordenação.', 'err');
    }
    trava = { ok: true, motivo: '', msg: '' };
    syncPushBtn();
    buscarFaltasDoEstagio(a, level);
  }

  /* ============ FALTAS DO ESTÁGIO ============
     O boletim é do estágio e o card é do semestre: quem começou o estágio no
     semestre passado tem as faltas partidas em dois cards. O servidor soma as
     duas pontas (faltasDoEstagio_) e devolve a parcela de cada turma; aqui a
     tela mostra a SOMA no campo e a ORIGEM embaixo, porque essa soma tem um
     caso que ela não sabe resolver sozinha (aluno que trocou de estágio no
     meio do semestre entra com a linha inteira). Com a origem à vista, o
     professor confere e corrige; sem ela, o número teria cara de exato.
     Nunca sobrescreve o que o professor já digitou. */
  function faltasMsg(txt, cor) {
    var el0 = el('absOrigem'); if (!el0) return;
    el0.textContent = txt || '';
    el0.style.color = cor || 'var(--gray)';
  }

  function buscarFaltasDoEstagio(a, level) {
    var campo = el('s_absences'); if (!campo) return;
    var raf = String((a && a.raf) || '').trim();
    if (!raf) { faltasMsg(''); return; }
    faltasMsg('⏳ procurando as faltas deste estágio (inclui o semestre anterior)…');
    apiHub({ action: 'faltasEstagio', raf: raf, book: level || '' })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.erro) || 'resposta vazia');
        var linhas = (r.linhas || []).filter(function (l) { return l.casa; });
        if (!linhas.length) {
          faltasMsg('não achei este estágio no card para somar as faltas, preencha à mão.');
          return;
        }
        /* só preenche campo vazio: o que o professor digitou vale mais */
        if (!String(campo.value || '').trim()) {
          campo.value = String(r.total);
          campo.dispatchEvent(new Event('input', { bubbles: true }));
        }
        var partes = linhas.map(function (l) {
          return l.faltas + ' ' + (l.semestre === 'anterior' ? 'no semestre anterior' : 'neste semestre') +
                 ' (' + l.turma + ')';
        }).join(' + ');
        var aviso = '';
        if ((r.semCardAnterior || []).length) {
          aviso = ' ⚠️ não consegui abrir o card do semestre anterior de ' +
                  r.semCardAnterior.join(' e ') + ', o total pode estar incompleto.';
        }
        faltasMsg('somei ' + r.total + ' falta(s) do estágio ' + r.estagio + ': ' + partes +
                  '. Confira e ajuste se o aluno trocou de estágio no meio do semestre.' + aviso,
                  '#1e8f4e');
      })
      .catch(function (e) {
        faltasMsg('não consegui buscar as faltas no card (' + e.message + '), preencha à mão.', '#c0392b');
      });
  }

  /* ============ LANÇAR NO CARD ============ */
  function currentPk() { return (period === '2') ? 'p2' : 'p1'; }

  function pushToCard() {
    if (!cardLink || !STATE) return Promise.resolve();
    var pk = currentPk();
    var p = STATE[pk] || {};
    /* os campos da página (o espanhol tem nove: fluencia, comportamiento, cyber...); o inglês cai no FIELDS */
    var faltando = (typeof GRADE_FIELDS !== 'undefined' ? GRADE_FIELDS : FIELDS).filter(function (f) { return p[f] == null || p[f] === ''; });
    if (faltando.length) {
      setPush('⚠️ Notas incompletas, não lancei no card.', '#c0392b');
      return Promise.resolve();
    }
    var level = (STATE.student && STATE.student.level) || cardLink.book || '';
    var texto = buildCell(p, level);
    var media = finalGrade(p);
    var av = (pk === 'p2') ? 2 : 1;
    var btn = el('cardPushBtn'); if (btn) btn.disabled = true;
    LIN.couns = ''; LIN.planner = [];
    setPush('⏳ Lançando no card…', '');
    return api({
      fn: 'lancarNota', escola: cardLink.escola, prof: cardLink.prof,
      linhaCard: cardLink.linhaCard, av: av, texto: texto, mediaBaixa: media < 6 ? '1' : '0'
    }).then(function () {
      setPush('✓ ' + av + 'ª avaliação lançada no card' +
              (media < 6 ? '(média baixa, célula vermelha)' : '') + '.', '#1e8f4e');
      /* A MESMA NOTA NO E-COUNSELING DO ALUNO (20/09/2026). O documento de
         acompanhamento fica na mesma pasta onde este boletim é salvo, e a
         média da avaliação é justamente o que se procura nele um semestre
         depois. Silencioso e sem bloquear: o card é o registro oficial, e
         uma falha aqui não pode virar "não lancei a nota". O servidor recusa
         linha repetida, então relançar a mesma nota não duplica. */
      if (typeof fiskCounseling === 'function') {
        LIN.couns = linha('💬 Counseling: ⏳', '#5a6b74', true); pintaLinhas();
        fiskCounseling({
          escola: cardLink.escola, professor: cardLink.prof, turma: cardLink.turma,
          aluno: cardLink.nome, origem: 'nota',
          campos: { avaliacao: String(av), nota: String(media).replace('.', ','), estagio: level }
        }).then(function (j) {
          /* a falha continua sem travar nada, mas agora aparece (08/10/2026) */
          LIN.couns = linha('💬 Counseling: ' + txtSeguro(counselingTxt(j)), j && j.ok ? '#1e8f4e' : '#b8860b', true); pintaLinhas();
        });
      }
      // o card é o registro oficial; o planner é um extra que nunca pode
      // derrubar o lançamento — por isso vem depois e engole os próprios erros
      return atualizarPlannerNoDrive(p, av, level);
    }).catch(function (e) {
      setPush('⚠️ Não consegui lançar: ' + e.message, '#c0392b');
    }).finally(function () { if (btn) btn.disabled = false; });
  }

  /* ============ A MESMA NOTA NO PLANNER DO ALUNO ============
     Depois de lançar no card, a nota vai para a tabela do cabeçalho do planner
     que já está salvo na pasta do aluno no Drive: baixa o PDF, preenche os
     campos do formulário e regrava por cima (o backend substitui arquivo de
     mesmo nome).

     ⚠️ ARMADILHA DOS NOMES DOS CAMPOS. Os nomes internos do formulário NÃO
     batem com os rótulos impressos — estão deslocados uma linha. O campo
     chamado "…TESTWRITING" fica na linha do LISTENING, o "…TESTLISTENING" na
     do ORAL, e assim por diante; a linha de cima (WRITING) é um widget do
     campo AVERAGE. Conferido em 30/07/2026 cruzando as coordenadas dos
     widgets com o texto da página do PDF. O mapa abaixo é POR POSIÇÃO —
     nunca "corrigir" isto para os nomes baterem, senão a nota de escrita sai
     impressa na linha de listening do planner do aluno.

     COLUNAS: cada TEST tem 3 sub-colunas. A nota vai na PRIMEIRA de cada
     bloco — sufixo vazio na 1ª avaliação, "_4" na 2ª. */
  var PLANNER_LINHAS = [
    { rotulo: 'WRITING', v2: 'writing',       campo: '1st TEST 2nd TESTAVERAGE.1',     valor: function (p) { return num(p.writtenTest); } },
    { rotulo: 'LISTENING', v2: 'listening',     campo: '1st TEST 2nd TESTWRITING',       valor: function (p) { return num(p.listeningTest); } },
    { rotulo: 'ORAL', v2: 'oral',          campo: '1st TEST 2nd TESTLISTENING',     valor: function (p) { return p.fluencia !== undefined ? avg([p.fluencia, p.pronunciacion]) : avg([p.fluency, p.pronunciation]); } },
    { rotulo: 'PARTICIPATION', v2: 'participation', campo: '1st TEST 2nd TESTORAL',          valor: function (p) { return p.comportamiento !== undefined ? avg([p.comportamiento, p.social, p.tarea]) : num(p.participation); } },
    { rotulo: 'CYBER', v2: 'cyber',         campo: '1st TEST 2nd TESTPARTICIPATION', valor: function (p) { return p.cyber !== undefined ? num(p.cyber) : num(p.dedication); } },
    { rotulo: 'AVERAGE', v2: 'average',       campo: '1st TEST 2nd TESTAVERAGE.0',     valor: function (p) { return finalGrade(p); } }
  ];

  /* 1ª avaliação = 1ª coluna do bloco "1st TEST" (nome base).
     2ª avaliação = 1ª coluna do bloco "2nd TEST" (sufixo _4, antes do .0/.1). */
  function campoDaAvaliacao(campo, av) {
    if (Number(av) !== 2) return campo;
    var m = campo.match(/^(.+?)(\.\d+)$/);
    return m ? m[1] + '_4' + m[2] : campo + '_4';
  }

  /* Estágio lido do NOME do arquivo do planner — "Planner - Essentials 1 -
     João.pdf", ou o padrão antigo com underline. Devolve o mesmo código
     canônico do stageCode, para dar para comparar com o estágio do boletim.
     É função separada de propósito: o stageCode casa por PREFIXO (recebe só o
     nível) e é usado no texto que vai para a célula do card — mexer nele para
     aceitar nome de arquivo mudaria o que o card registra.
     A ordem do MAP importa: "in focus" antes de "focus", e "review" no fim,
     senão "In Focus Review" cairia em REV. */
  function stageCodeDoNome(nome) {
    var norm = String(nome || '').toLowerCase().normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '').replace(/[_\-]+/g, ' ');
    var MAP = [['essentials', 'ESS'], ['transitions', 'TRA'], ['fluency', 'FLU'],
               ['pathways', 'PATH'], ['teens connect', 'TC'], ['teens elementary', 'TE'],
               ['inmediato', 'INM'], ['in focus', 'FOCUS'], ['focus', 'FOCUS'],
               ['magic way', 'MW'], ['review', 'REV']];
    for (var i = 0; i < MAP.length; i++) {
      var k = MAP[i][0], at = norm.indexOf(k);
      if (at < 0) continue;
      var d = (norm.slice(at + k.length, at + k.length + 4).match(/^\s*([123])/) || [])[1] || '';
      var c = MAP[i][1];
      return c + (c === 'FOCUS' || c === 'MW' ? '' : d);
    }
    return '';
  }

  function plannerMsg(html, color) {
    /* o "Procurando o planner…" é provisório: a linha seguinte entra no lugar dele */
    if (LIN.planner.length && /🔄/.test(LIN.planner[LIN.planner.length - 1])) LIN.planner.pop();
    LIN.planner.push(linha(html, color || '#5a6b74', true));
    pintaLinhas();
  }

  function atualizarPlannerNoDrive(p, av, nivel) {
    if (!cardLink) return;
    if (typeof PDFLib === 'undefined' || typeof fiskBuscarNoDrive !== 'function') {
      plannerMsg('Planner não atualizado (biblioteca de PDF não carregou).', '#c0392b');
      return;
    }
    var base = { token: tokenSessao(), escola: cardLink.escola, professor: cardLink.prof,
                 turma: cardLink.turma, aluno: cardLink.nome };
    var lista = {}; for (var k in base) lista[k] = base[k];
    lista.padrao = 'planner';
    plannerMsg('🔄 Procurando o planner de ' + esc(cardLink.nome) + ' no Drive…', '#0e7fb5');
    return fiskBuscarNoDrive(lista).then(function (r) {
      var arqs = r.arquivos || [];
      if (!arqs.length) {
        plannerMsg('Nenhum planner na pasta de ' + esc(cardLink.nome) +
                   '. A nota foi para o card, mas não para o planner.', '#b8860b');
        return;
      }
      /* Escolher pelo ESTÁGIO, não pelo mais recente. O aluno que subiu de
         estágio tem dois planners na pasta; se o professor lança o boletim do
         estágio ANTERIOR, "o mais recente" é o planner novo e a nota iria para
         o documento errado. Sem estágio reconhecido nos dois lados, não
         escreve: nota na linha errada é pior do que nota faltando, e o card
         (que é o registro oficial) já recebeu. */
      var alvo = stageCode(nivel || '');
      var doEstagio = arqs.filter(function (a) { return stageCodeDoNome(a.nome) === alvo; });
      if (!doEstagio.length) {
        if (!nivel || alvo === 'EST') {
          plannerMsg('Boletim sem estágio definido: usei o planner mais recente (' +
                     esc(arqs[0].nome) + '). Confira.', '#b8860b');
          return preencherPlanner(base, arqs[0].nome, p, av, stageCodeDoNome(arqs[0].nome));
        }
        plannerMsg('A nota foi para o card. No planner NÃO: não achei planner de ' +
                   esc(nivel) + ' na pasta de ' + esc(cardLink.nome) + ' (lá tem ' +
                   arqs.map(function (a) { return esc(a.nome); }).join(', ') +
                   '). O planner online desse estágio é feito toda noite na pasta, quando a secretaria lança o cronograma no card. ' +
                   'Lance de novo pelo botão no dia seguinte.', '#b8860b');
        return;
      }
      // mais de um do mesmo estágio (planner refeito): o mais recente é o certo
      return preencherPlanner(base, doEstagio[0].nome, p, av, alvo);
    }).catch(function (e) {
      plannerMsg('Não deu para atualizar o planner: ' + esc(e.message || String(e)), '#c0392b');
    });
  }

  function preencherPlanner(base, nome, p, av, codigo) {
    var opts = {}; for (var k in base) opts[k] = base[k];
    opts.filename = nome;
    return fiskBuscarNoDrive(opts).then(function (f) {
      return PDFLib.PDFDocument.load(f.bytes).then(function (pdf) {
        var form = pdf.getForm();
        /* o planner NOVO (v2 e v3) não tem formulário: a nota vai por coordenada na tabela das provas do cabeçalho.
           O "- online.pdf" que a rotina da noite gera é v3; a tabela fica no mesmo lugar do v2 (conferido em
           08/10/2026 no modelo do Fluency 2). Só com "v2" aqui, o v3 caía no aviso de "não tem tabela de notas". */
        if (!form.getFields().length && /\bv[23]\b/.test(String(pdf.getTitle() || ''))) return escreverNoV2(pdf, base, nome, p, av, codigo || stageCodeDoNome(nome));
        var escritos = [], faltando = [];
        PLANNER_LINHAS.forEach(function (linha) {
          var v = linha.valor(p);
          if (v === null || v === undefined || v === '') return;
          var alvo = campoDaAvaliacao(linha.campo, av);
          try {
            form.getTextField(alvo).setText(fmt(v));
            escritos.push(linha.rotulo);
          } catch (err) {
            /* modelo sem tabela de notas: New Focus, In Focus Review, Pathways
               e Review (conferido nos 13 PDFs em 03/08/2026 — antes este
               comentario esquecia o Review) */
            faltando.push(linha.rotulo);
          }
        });
        if (!escritos.length) {
          plannerMsg('O planner “' + esc(nome) + '” não tem tabela de notas,' +
                     'estágios sem avaliação formal não recebem nota.', '#b8860b');
          return;
        }
        return pdf.embedFont(PDFLib.StandardFonts.Helvetica).then(function (font) {
          form.updateFieldAppearances(font);
          return pdf.save();
        }).then(function (bytes) {
          var envio = {}; for (var k2 in base) envio[k2] = base[k2];
          envio.tipo = 'aluno'; envio.filename = nome; envio.bytes = bytes;
          return fiskSalvarNoDrive(envio).then(function () {
            plannerMsg('✓ Planner “' + esc(nome) + '” atualizado com a ' + av +
                       'ª avaliação (' + escritos.join(', ') + ').', '#1e8f4e');
          });
        });
      });
    });
  }

  /* ============ A NOTA NO PLANNER NOVO (v2) ============
     O planner v2 (planner-fisk/gabarito-v2) não tem campo de formulário. Desde 15/09/2026 (Pedro) a tabela das
     provas mora no CABEÇALHO, como no papel antigo: Listening, Written, Oral, Participation e Average, com três
     colunas por prova (a prova e duas recuperações). O gerador escreve na coluna 1 de cada prova; as recuperações
     são à mão. Não há linha de Cyber (a do CYBER fica sem caixa e é pulada). As coordenadas vêm do
     planner-v2-notas.js, gerado junto com o PDF. A nota vai por cima, com o fundo da célula por baixo: lançar de
     novo corrige, não sobrepõe. O título do PDF diz o desenho: só "v2 · cab-notas" tem a tabela no cabeçalho (o
     "v2 · notas" de antes tinha o quadro na faixa da prova, em outro lugar da folha). */
  function escreverNoV2(pdf, base, nome, p, av, codigo) {
    var mapa = window.PLANNER_V2_NOTAS && window.PLANNER_V2_NOTAS[codigo];
    if (codigo === 'FOCUS') {
      plannerMsg('O In Focus não tem tabela de provas no planner (os simulados do MET são a nota). A nota foi só para o card.', '#b8860b');
      return;
    }
    if (!/cab-notas/.test(String(pdf.getTitle() || ''))) {
      plannerMsg('O planner “' + esc(nome) + '” é do modelo novo, mas foi gerado antes da tabela das provas no cabeçalho. ' +
                 'O planner online é refeito toda noite: lance a nota outra vez pelo botão no dia seguinte.', '#b8860b');
      return;
    }
    var caixas = mapa && mapa[String(av)];
    if (!caixas) {
      plannerMsg('Não sei onde fica o quadro de notas do planner “' + esc(nome) + '” (estágio ' + esc(codigo || '?') + '). A nota foi só para o card.', '#b8860b');
      return;
    }
    var escritos = [];
    return pdf.embedFont(PDFLib.StandardFonts.HelveticaBold).then(function (font) {
      var pages = pdf.getPages();
      PLANNER_LINHAS.forEach(function (linha) {
        var v = linha.valor(p), c = caixas[linha.v2];
        if (v === null || v === undefined || v === '' || !c || !pages[c.page]) return;
        var pg = pages[c.page], txt = fmt(v);
        /* o fundo da célula: branco, e o azul-claro da linha Average */
        pg.drawRectangle({ x: c.x + 1, y: c.y + 0.8, width: c.w - 2, height: c.h - 1.6, color: linha.v2 === 'average' ? PDFLib.rgb(0.933, 0.949, 0.98) : PDFLib.rgb(1, 1, 1) });
        var tam = Math.min(c.h * 0.62, 9);
        while (tam > 5 && font.widthOfTextAtSize(txt, tam) > c.w - 3) tam -= 0.5;
        pg.drawText(txt, { x: c.x + (c.w - font.widthOfTextAtSize(txt, tam)) / 2, y: c.y + (c.h - tam * 0.72) / 2,
                           size: tam, font: font, color: PDFLib.rgb(0.114, 0.212, 0.522) });
        escritos.push(linha.rotulo);
      });
      if (!escritos.length) return null;
      return pdf.save();
    }).then(function (bytes) {
      if (!bytes) return;
      var envio = {}; for (var k2 in base) envio[k2] = base[k2];
      envio.tipo = 'aluno'; envio.filename = nome; envio.bytes = bytes;
      return fiskSalvarNoDrive(envio).then(function () {
        plannerMsg('✓ Planner “' + esc(nome) + '” atualizado com a ' + av + 'ª avaliação na tabela das provas do cabeçalho' +
                   ' (' + escritos.join(', ') + ').', '#1e8f4e');
      });
    });
  }

  /* ---- aluno fora do card: aviso automático para a secretaria ----
     A saída à mão CONTINUA existindo: cadastro atrasado (matrícula ou
     transferência que a secretaria ainda não concluiu) não pode travar o
     professor. Mas a secretaria precisa saber, então a ferramenta avisa
     sozinha quando o PDF sai sem vínculo. Dedup é no servidor, por
     escola+turma+aluno. Ver fisk-fora-do-card.js. */
  var ONDE_ESTAVA = null;      // escola/prof/turma de onde o professor estava
  var JA_AVISOU = '';          // não repete o aviso do mesmo nome na mesma sessão

  function avisarForaDoCard(documento) {
    var nome = (el('s_name') && el('s_name').value || '').trim();
    if (!nome || cardLink) return;
    if (JA_AVISOU === nome.toLowerCase()) return;
    JA_AVISOU = nome.toLowerCase();
    var onde = ONDE_ESTAVA || {};
    if (typeof window.fiskAvisarForaDoCard !== 'function') return;
    window.fiskAvisarForaDoCard({ documento: documento, aluno: nome,
      escola: onde.escola, professor: onde.prof, turma: onde.turma })
      .then(function (r) {
        if (r.avisado) setStatus('⚠️ Aluno fora do card: a secretaria foi avisada para arrumar o cadastro.', 'err');
        else if (r.motivo === 'sem_sessao') setStatus('⚠️ Aluno fora do card. Você não está logado no Fisk Hub, então não deu para avisar a secretaria automaticamente — avise você mesmo.', 'err');
        else setStatus('⚠️ Aluno fora do card. Não consegui avisar a secretaria automaticamente — avise você mesmo.', 'err');
      });
  }

  function syncPushBtn() {
    var b = el('cardPushBtn'); if (b) b.hidden = !cardLink;
    syncDriveBtn();
  }

  /* ============ SALVAR NA PASTA DO ALUNO (Drive) ============
     Só aparece com vínculo ao card (é de lá que vêm escola/professor/turma,
     os nomes das pastas) E depois que o PDF existe (window.ultimoPDF). */
  function syncDriveBtn() {
    var b = el('btnDrive'); if (!b) return;
    b.hidden = !(cardLink && window.ultimoPDF);
  }
  window.onPDFGerado = function () {   // script.js chama ao terminar de gerar
    syncDriveBtn();
    /* UM CLIQUE (Pedro, 08/10/2026): baixar o PDF já salva na pasta do aluno, além de lançar no card, no
       counseling e no planner. O botão da pasta continua para refazer. */
    if (cardLink && window.ultimoPDF) salvarNaPasta();
    avisarForaDoCard(window.BOLETIM_DOCUMENTO || 'boletim Jovens/Adultos');
  };

  /* depois de salvar, o professor precisa CONFERIR onde caiu (a pasta é achada
     por aproximação): o botão leva direto à pasta do aluno no Drive. */
  function mostrarVerPasta(r) {
    var b = el('btnVerPasta'); if (!b) return;
    var url = (r && (r.pastaUrl || r.url)) || '';
    if (!url) { b.hidden = true; return; }
    b.href = url;
    b.title = 'Abrir no Drive a pasta "' + ((r && r.pasta) || '') + '"';
    b.hidden = false;
  }
  function esconderVerPasta() { var b = el('btnVerPasta'); if (b) b.hidden = true; }

  function salvarNaPasta() {
    var pdf = window.ultimoPDF;
    if (!pdf) { alert('Baixe o PDF primeiro. É ele que vai para a pasta.'); return; }
    if (!cardLink) { alert('Sem vínculo com o card: escolha escola, professor(a), turma e aluno para eu saber em que pasta salvar.'); return; }
    if (typeof fiskEnviarParaPasta !== 'function') { alert('Helper de Drive não carregou (fisk-drive.js).'); return; }
    fiskEnviarParaPasta(el('btnDrive'), {
      token: tokenSessao(), tipo: 'aluno',
      escola: cardLink.escola, professor: cardLink.prof, turma: cardLink.turma,
      aluno: cardLink.nome || pdf.aluno,
      filename: pdf.filename, bytes: pdf.bytes
    }).then(function (r) {
      setPasta('📁 Pasta: ✓ boletim salvo em "' + (r && r.pasta ? r.pasta : cardLink.nome) + '".', '#1e8f4e');
      mostrarVerPasta(r);
    }).catch(function () { setPasta('📁 Pasta: ⚠️ o boletim NÃO foi salvo. Tente pelo botão.', '#c0392b'); });
  }

  /* ============ BUSCAR O BOLETIM DA 1ª AVALIAÇÃO NO DRIVE ============
     Poupa o professor de procurar o PDF no Drive e subir à mão: a pasta do
     aluno é a mesma em que o "Salvar na pasta do aluno" grava. Depende do
     vínculo com o card (escola/professor/turma/aluno = nomes das pastas). */
  function driveMsg(html, color) {
    var box = el('driveHits'); if (!box) return;
    box.hidden = false;
    box.innerHTML = '<span style="font-weight:700;font-size:12.5px;color:' + (color || '#5a6b74') + '">' + html + '</span>';
  }

  /* A 1ª AVALIAÇÃO VEM DO PDF DA PASTA, NÃO SÓ DO CARD (02/12/2026, Carlos). O card guarda só as MÉDIAS (e quem foi
     lançado antes de 16/10 nem tem oral e participação na célula): o boletim da 2ª avaliação saía com a 1ª coluna sem
     fluência, pronúncia, vocabulário, participação, dedicação e socialização, e o professor achava que o "Buscar no
     Drive" é que falhava. Agora, logo depois de puxar do card, a tela procura sozinha o boletim salvo na pasta do aluno
     e, se ele é do mesmo estágio e tem a 1ª avaliação, usa as notas dele (todas, com os critérios). Só PDF com dados
     embutidos (nunca o OCR, que trava a tela), no máximo dois arquivos, e nada muda se o professor já carregou outra
     coisa ou trocou de aluno enquanto a busca corria. */
  function normNv(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function primeiraCompleta(p) { return !!p && ['fluency', 'participation', 'fluencia', 'participacion', 'comportamiento'].some(function (k) { return p[k] != null && p[k] !== ''; }); }
  /* o PDF só vale se é DESTE aluno e DESTA 1ª avaliação: o nome bate, o estágio bate e as notas de escuta e escrita que o
     card guardou são as mesmas do PDF (em 02/12/2026 havia um boletim do Matheus salvo na pasta do Inácio) */
  function mesmoAluno(st, doCard, link, level) {
    var s = st.student || {}, p = st.p1 || {}, c = (doCard && doCard.p1) || {};
    if (normNv(s.name) !== normNv(link.nome)) return false;
    if (level && s.level && normNv(s.level) !== normNv(level)) return false;
    var mesmaNota = function (a, b) { return a == null || a === '' || (b != null && Math.abs(Number(a) - Number(b)) < 0.051); };
    return mesmaNota(c.listeningTest, p.listeningTest) && mesmaNota(c.writtenTest, p.writtenTest);
  }
  function pdfDaPrimeira(link, doCard, level) {
    if (typeof fiskBuscarNoDrive !== 'function' || typeof window.loadFromPDF !== 'function' || !link) return;
    var aindaVale = function () { return cardLink === link && loadedState === doCard; };
    var base = { token: tokenSessao(), escola: link.escola, professor: link.prof, turma: link.turma, aluno: link.nome };
    var c1 = (doCard && doCard.p1) || {};
    var aviso = primeiraCompleta(c1) ? ''
      : (c1.oralCard != null && c1.partCard != null)
        ? '⚠️ O card guarda só as médias de oral e participação da 1ª avaliação: os critérios (fluência, pronúncia, vocabulário, participação, dedicação, socialização) ficam em branco nela. Para trazê-los, '
        : '⚠️ O card só guardou parte da 1ª avaliação (sem as notas de oral e participação). Para trazer tudo, ';
    driveMsg('🔄 Procurando na pasta de ' + esc(link.nome) + ' o boletim da 1ª avaliação, com todas as notas…', '#0e7fb5');
    fiskBuscarNoDrive(base).then(function (r) {
      if (!aindaVale()) return null;
      var arqs = (r.arquivos || []).slice(0, 2), i = 0;
      function tenta() {
        if (i >= arqs.length) return null;
        var nome = arqs[i++].nome, o = {}; for (var k in base) o[k] = base[k]; o.filename = nome;
        return fiskBuscarNoDrive(o).then(function (f) { return window.loadFromPDF(f.bytes.buffer); }).then(function (res) {
          var st = res && res.state;
          if (st && primeiraCompleta(st.p1) && mesmoAluno(st, doCard, link, level)) return { st: st, nome: nome };
          return tenta();
        }).catch(function () { return tenta(); });
      }
      return tenta();
    }).then(function (achou) {
      if (!aindaVale()) return;
      if (achou) {
        loadedState = achou.st;
        applyLoaded('1ª avaliação de ' + link.nome + ' lida do boletim salvo na pasta, com todas as notas.');
        setStatus('✓ ' + link.nome + ', 1ª avaliação carregada do boletim da pasta (todas as notas). Preencha a 2ª avaliação.', 'ok');
        driveMsg('✓ Usei o boletim da pasta: “' + esc(achou.nome) + '”.', '#1e8f4e');
        return;
      }
      if (aviso) driveMsg(aviso + 'suba o PDF da 1ª avaliação abaixo (não achei na pasta do aluno um boletim desta 1ª avaliação).', '#c0392b');
      else { var box = el('driveHits'); if (box) { box.hidden = true; box.innerHTML = ''; } }
    }).catch(function () {
      if (aindaVale() && aviso) driveMsg(aviso + 'toque em “Buscar no Drive” ou suba o PDF da 1ª avaliação abaixo.', '#c0392b');
    });
  }

  function buscarNoDrive() {
    if (!cardLink) {
      driveMsg('Escolha escola, professor(a), turma e aluno em “Conectar ao card”. É de lá que eu sei em que pasta procurar.', '#c0392b');
      return;
    }
    if (typeof fiskBuscarNoDrive !== 'function') { driveMsg('Helper de Drive não carregou (fisk-drive.js).', '#c0392b'); return; }
    var btn = el('btnBuscarDrive'), old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Procurando no Drive…'; }
    var base = { token: tokenSessao(), escola: cardLink.escola, professor: cardLink.prof,
                 turma: cardLink.turma, aluno: cardLink.nome };
    driveMsg('🔄 Procurando o boletim de ' + cardLink.nome + ' na pasta do aluno…', '#0e7fb5');
    fiskBuscarNoDrive(base).then(function (r) {
      var arqs = r.arquivos || [];
      if (!arqs.length) {
        /* a busca só lista os boletins gerados aqui; outros PDFs da pasta são
           contados para o professor entender por que não apareceram */
        driveMsg('Nenhum boletim desta ferramenta na pasta “' + esc(r.pasta || cardLink.nome) + '”' +
                 (r.outros ? ' (há ' + r.outros + 'outro(s) PDF lá, de outras origens. Esses precisam ser subidos à mão)' : '') +
                 '. Suba o arquivo abaixo.', '#c0392b');
        return;
      }
      /* um só: baixa direto. Vários: o professor escolhe — os nomes repetem
         entre semestres e adivinhar carregaria a avaliação errada. */
      if (arqs.length === 1) return baixarEcarregar(base, arqs[0].nome);
      var box = el('driveHits');
      box.hidden = false;
      box.innerHTML = '<div style="font-weight:700;font-size:12.5px;margin-bottom:6px">Achei na pasta “' +
        esc(r.pasta || cardLink.nome) + '”. Qual é o boletim da 1ª avaliação?</div>';
      arqs.forEach(function (a) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn-ghost btn-sm';
        b.style.cssText = 'display:block;margin:4px 0;text-align:left';
        b.textContent = '📄 ' + a.nome;
        b.onclick = function () { baixarEcarregar(base, a.nome); };
        box.appendChild(b);
      });
    }).catch(function (e) {
      if (e.code === 'pasta_nao_encontrada') {
        driveMsg('⚠️ A pasta de ' + esc(cardLink.nome) + ' não foi encontrada no drive compartilhado. ' +
                 'Confira a pasta no Drive ou suba o PDF abaixo.' + (e.message ? ' (' + esc(e.message) + ')' : ''), '#c0392b');
      } else {
        driveMsg('Não deu para buscar no Drive: ' + esc(e.message || String(e)), '#c0392b');
      }
    }).finally(function () { if (btn) { btn.disabled = false; btn.textContent = old; } });
  }

  function baixarEcarregar(base, nome) {
    driveMsg('⬇️ Baixando “' + esc(nome) + '”…', '#0e7fb5');
    var opts = {}; for (var k in base) opts[k] = base[k];
    opts.filename = nome;
    return fiskBuscarNoDrive(opts).then(function (f) {
      if (typeof window.ingestBoletimPDF !== 'function') throw new Error('leitor de PDF não carregou');
      driveMsg('✓ “' + esc(nome) + '” carregado do Drive.', '#1e8f4e');
      /* .buffer é o ArrayBuffer que o loadFromPDF/ocrPDF esperam */
      return window.ingestBoletimPDF(f.bytes.buffer, 'do Drive');
    }).catch(function (e) {
      driveMsg('Não deu para abrir “' + esc(nome) + '”: ' + esc(e.message || String(e)), '#c0392b');
    });
  }

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  /* ============ BOOT ============ */
  function boot() {
    var standalone = (window.parent === window);
    if (location.hash.indexOf('#t=') === 0) initFromFragment();
    else {
      var eu = profDaSessao();
      if (eu) initSessao(eu); else initCascade();
    }

    var pushBtn = el('cardPushBtn');
    if (pushBtn) pushBtn.onclick = function () { pushToCard(); };
    var driveBtn = el('btnDrive');
    if (driveBtn) driveBtn.onclick = salvarNaPasta;
    var buscarBtn = el('btnBuscarDrive');
    if (buscarBtn) buscarBtn.onclick = buscarNoDrive;
    /* ao baixar o PDF, lança automaticamente no card (idempotente) */
    var pdfBtn = el('pdfBtn');
    if (pdfBtn) pdfBtn.addEventListener('click', function () { if (cardLink) setTimeout(pushToCard, 300); });
    /* 🧹 Limpar: solta o vínculo e reabre a escolha de aluno da turma */
    var clearBtn = el('confirmClearBtn');
    if (clearBtn) clearBtn.addEventListener('click', function () {
      /* zera também o PDF em memória: ele é de OUTRO aluno a partir daqui */
      cardLink = null; window.RAF_DO_CARD = ''; window.FISK_VINCULO = null; window.ultimoPDF = null;
      esconderVerPasta();
      var h = el('driveHits'); if (h) { h.hidden = true; h.innerHTML = ''; }
      syncPushBtn(); setPush('');
      var sel = el('selAluno'); if (sel && sel.options.length) sel.selectedIndex = 0;
    });
    syncPushBtn();
  }
  boot();
})();
