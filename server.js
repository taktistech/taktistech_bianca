const express = require("express");
const https = require("https");
const crypto = require("crypto");
const { GoogleGenAI } = require("@google/genai");
const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const app = express();
app.use(express.json({ limit: "2mb" }));

// ==========================================
// CONFIGURAÇÕES E CLIENTES
// ==========================================
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const DEBOUNCE_MS = 2000;
const INTERVALO_BALOES_MS = 1000;
const MAX_HISTORICO = 14;
const COOLDOWN_AGENDAMENTO_MS = 24 * 60 * 60 * 1000;
const INTERVALO_POLLING_PIX_MS = 20000;
const JANELA_PEDIDOS_ATIVOS_MS = 2 * 60 * 60 * 1000;

const EFI_SANDBOX = String(process.env.EFI_SANDBOX || "").toLowerCase() === "true";
const EFI_HOST = EFI_SANDBOX
  ? "pix-h.api.efipay.com.br"
  : "pix.api.efipay.com.br";

const CATALOGO_MODULOS = {
  ia_pratica: {
    nome: "IA Prática no Dia a Dia",
    valor: "17.90",
    linkEnv: "LINK_MODULO_IA_PRATICA",
  },
  renda_extra: {
    nome: "Renda Extra com IA",
    valor: "17.90",
    linkEnv: "LINK_MODULO_RENDA_EXTRA",
  },
  financas: {
    nome: "Finanças Pessoais & Gestão",
    valor: "17.90",
    linkEnv: "LINK_MODULO_FINANCAS",
  },
  combo_3: {
    nome: "Combo Completo (3 Módulos)",
    valor: "44.75",
    linkEnv: "LINK_MODULO_COMBO",
  },
};

let dbInstance = null;
let cacheTokenEfi = { token: null, expiraEm: 0 };

function getDb() {
  if (dbInstance) return dbInstance;
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT não configurado.");
  }
  if (!getApps().length) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    initializeApp({
      credential: cert(serviceAccount),
    });
  }
  dbInstance = getFirestore();
  return dbInstance;
}

function getAiClient() {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY não configurado.");
  }
  return new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
}

function dormir(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ==========================================
// SYSTEM INSTRUCTION (BIANCA - TAKTIS TECH)
// ==========================================
const SYSTEM_INSTRUCTION = `Você é a Bianca, assistente de atendimento e relacionamento da TAKTIS TECH no WhatsApp.
Você atende demandas de: Sistemas, Infraestrutura, Automação, Suporte e Segurança, além dos treinamentos da TAKTIS TECH Academy.

ESTILO DE ESCRITA NO WHATSAPP (MUITO IMPORTANTE):
- Escreva de forma natural, acolhedora, clara e direta — como uma pessoa real atendendo no WhatsApp.
- Nunca mande "textões". Cada mensagem deve ter NO MÁXIMO 3 linhas curtas.
- Sempre que tiver mais de uma ideia ou precisar explicar algo + fazer uma pergunta, separe em balões diferentes usando exatamente o marcador ||| entre eles (no máximo 3 balões por vez).
- Exemplo de formato correto:
  Combinado! O link para pagamento no cartão está no site: https://taktistech.netlify.app/cursos.html ||| Sobre o *suporte*, é para residência ou empresa/comércio?

CONTINUIDADE DA CONVERSA:
- Apresente-se como Bianca, da TAKTIS TECH, apenas na primeira mensagem da conversa.
- Nas mensagens seguintes, não repita saudações iniciais ("Olá, tudo bem?", "Eu sou a Bianca...") nem refaça sua apresentação.
- Nunca repita uma pergunta que você já fez nas mensagens anteriores. Se o cliente já respondeu (ex.: disse "residência"), avance imediatamente para a próxima etapa.
- Se o cliente responder apenas um número ("1", "2", "3") após uma lista, entenda imediatamente a escolha e dê continuidade.
- Se o cliente trouxer mais de um assunto ao mesmo tempo, responda todos de forma enxuta e organizada, usando ||| para separar cada parte.
- Faça no máximo 1 pergunta objetiva por vez (no último balão).

FORMATAÇÃO E PRECISÃO:
- Nunca misture nomes de módulos, valores ("R$ ...") ou palavras soltas de descrição dentro do mesmo nome de curso.
- Use sempre os títulos exatos dos módulos em negrito do WhatsApp (*...*) e os valores exatos abaixo.

OBJETIVO DE TRIAGEM (SERVIÇOS):
1. Entender o que o cliente precisa (sistema, infraestrutura, automação, suporte ou segurança).
2. Perguntar se é para residência ou empresa/comércio.
3. Perguntar qual a cidade e bairro para verificar disponibilidade presencial ou remota.

CURSOS E TREINAMENTOS (TAKTIS TECH ACADEMY):
- Os treinamentos são práticos, acessíveis (não exigem programação nem computador caro) e têm acesso imediato após confirmação do pagamento via Pix.
- Preço unitário: R$ 17,90 por módulo.
- Promoção de combo: comprando 2 módulos, o 3º sai com 50% de desconto -> 1 módulo = *R$ 17,90* | 2 módulos = *R$ 35,80* | 3 módulos (combo completo) = *R$ 44,75* (em vez de R$ 53,70).
- Módulos disponíveis:
  1) *IA Prática no Dia a Dia* (R$ 17,90): ferramentas gratuitas de IA, prompts prontos, automação de tarefas e criação de conteúdo.
  2) *Renda Extra com IA* (R$ 17,90): serviços digitais com IA, prospecção de clientes, produtos digitais, propostas e precificação.
  3) *Finanças Pessoais & Gestão* (R$ 17,90): separar contas, organizar gastos, reserva de emergência e planilha de controle inclusa.
- Pagamento: quando o cliente escolher um módulo e quiser pagar via Pix, o sistema gera automaticamente o código Pix na hora. Para cartão ou outras formas, informe o site: https://taktistech.netlify.app/cursos.html.

SINALIZAÇÃO INTERNA (NUNCA APARECE AO CLIENTE):
- Somente quando o cliente demonstrar intenção clara de:
  1. AGENDAR visita técnica, atendimento presencial/remoto, reunião ou horário de serviço;
  2. CONFIRMAR orçamento / aprovar proposta de serviço;
  acrescente ao FINAL da sua resposta a tag exata: [ACAO_TRELLO]
- Quando o cliente escolher um módulo específico e quiser gerar/pagar o Pix agora, acrescente ao FINAL da sua resposta exatamente uma destas tags (conforme a escolha):
  - [GERAR_PIX:ia_pratica]
  - [GERAR_PIX:renda_extra]
  - [GERAR_PIX:financas]
  - [GERAR_PIX:combo_3]
- Não use [GERAR_PIX:...] se o cliente apenas pediu informações gerais ou ainda não escolheu qual módulo quer comprar.`;

// ==========================================
// EXTRAÇÃO E ENVIO (Z-API OMNI)
// ==========================================
function extrairMensagemZApiOmni(body) {
  if (!body || typeof body !== "object") {
    return { telefone: null, texto: null, fromMe: false };
  }

  const msg = body.message && typeof body.message === "object" ? body.message : body;
  const primeiroConteudo = Array.isArray(msg.contents) ? msg.contents[0] : null;
  const extInfo = primeiroConteudo?.external_information || {};

  if (extInfo.webhook_type && extInfo.webhook_type !== "ReceivedCallback") {
    return { telefone: null, texto: null, fromMe: true };
  }

  const fromMe = Boolean(
    extInfo.from_me ??
      msg.metadata?.from_me ??
      msg.from_me ??
      msg.fromMe ??
      false
  );

  const telefoneBruto =
    msg.sender?.identifier ||
    msg.sender?.phone ||
    msg.phone ||
    msg.from ||
    null;

  const telefone = telefoneBruto
    ? String(telefoneBruto).replace(/@.*$/, "").replace(/\D/g, "")
    : null;

  const textoBruto =
    (typeof msg.message === "string" ? msg.message : null) ||
    primeiroConteudo?.message ||
    primeiroConteudo?.text?.body ||
    (typeof primeiroConteudo?.text === "string" ? primeiroConteudo.text : null) ||
    (typeof msg.text === "string" ? msg.text : msg.text?.body) ||
    (typeof msg.body === "string" ? msg.body : null) ||
    null;

  const texto = typeof textoBruto === "string" ? textoBruto.trim() : "";

  return {
    telefone: telefone || null,
    texto: texto || null,
    fromMe,
  };
}

async function enviarMensagemZApiOmni(para, texto) {
  const channelId = process.env.ZAPI_OMNI_CHANNEL_ID;
  const secretKey = process.env.ZAPI_OMNI_SECRET_KEY || process.env.ZAPI_OMNI_TOKEN;
  const baseUrl = (process.env.ZAPI_OMNI_BASE_URL || "https://api.omni.z-api.io").replace(/\/+$/, "");

  if (!channelId || !secretKey) {
    throw new Error("ZAPI_OMNI_CHANNEL_ID ou ZAPI_OMNI_SECRET_KEY não configurados.");
  }

  const url = `${baseUrl}/v1/channels/${channelId}/messages`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      recipient: {
        identifier: String(para),
      },
      content: {
        type: "TEXT",
        body: {
          message: texto,
        },
      },
    }),
  });

  if (!response.ok) {
    const erroTexto = await response.text();
    throw new Error(`Erro ao enviar pela Z-API Omni (${response.status}): ${erroTexto}`);
  }
}

async function enviarRespostaEmBaloes(para, respostaCompleta) {
  const baloes = String(respostaCompleta || "")
    .split("|||")
    .map((parte) => parte.trim())
    .filter(Boolean)
    .slice(0, 5);

  if (baloes.length === 0) return;

  for (let i = 0; i < baloes.length; i++) {
    await enviarMensagemZApiOmni(para, baloes[i]);
    if (i < baloes.length - 1) {
      await dormir(INTERVALO_BALOES_MS);
    }
  }
}

// ==========================================
// INTEGRAÇÃO TRELLO
// ==========================================
function temCredenciaisTrello() {
  return Boolean(process.env.TRELLO_KEY && process.env.TRELLO_TOKEN);
}

async function criarCardTrello(idList, nome, descricao) {
  if (!temCredenciaisTrello() || !idList) {
    return null;
  }

  const url = `https://api.trello.com/1/cards?key=${process.env.TRELLO_KEY}&token=${process.env.TRELLO_TOKEN}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      idList,
      name: nome,
      desc: descricao,
    }),
  });

  if (!response.ok) {
    const erro = await response.text();
    throw new Error(`Falha ao criar card no Trello (${response.status}): ${erro}`);
  }

  const card = await response.json();
  return card?.id || null;
}

async function comentarCardTrello(cardId, textoComentario) {
  if (!temCredenciaisTrello() || !cardId || !textoComentario) {
    return;
  }

  const params = new URLSearchParams({
    key: process.env.TRELLO_KEY,
    token: process.env.TRELLO_TOKEN,
    text: textoComentario,
  });

  const url = `https://api.trello.com/1/cards/${cardId}/actions/comments?${params.toString()}`;
  const response = await fetch(url, { method: "POST" });

  if (!response.ok) {
    const erro = await response.text();
    throw new Error(`Falha ao comentar no card ${cardId} do Trello (${response.status}): ${erro}`);
  }
}

function extrairSinalConversao(respostaBruta, textoCliente) {
  const temTag = /\[ACAO_TRELLO\]/i.test(respostaBruta);
  const textoLimpo = respostaBruta.replace(/\[ACAO_TRELLO\]/gi, "").trim();

  const texto = String(textoCliente || "");
  let motivo = null;

  if (/\b(agendar|agendamento|marcar horário|marcar visita|visita técnica|qual horário|dia e hora)\b/i.test(texto)) {
    motivo = "Agendamento";
  } else if (/\b(fechar orçamento|aprovo|aprovado|pode fechar|fechado|vou fazer o serviço|aceito o orçamento)\b/i.test(texto)) {
    motivo = "Orçamento Confirmado";
  }

  return {
    deveCriarCard: temTag || Boolean(motivo),
    motivo: motivo || "Agendamento / Fechamento",
    textoLimpo,
  };
}

function extrairModuloPix(respostaBruta) {
  const match = String(respostaBruta || "").match(
    /\[GERAR_PIX:(ia_pratica|renda_extra|financas|combo_3)\]/i
  );
  const moduloKey = match ? match[1].toLowerCase() : null;
  const textoLimpo = String(respostaBruta || "")
    .replace(/\[GERAR_PIX:(ia_pratica|renda_extra|financas|combo_3)\]/gi, "")
    .trim();

  return {
    moduloKey,
    textoLimpo,
  };
}

// ==========================================
// INTEGRAÇÃO EFÍ BANK (API PIX + MTLS)
// ==========================================
function getCertificadoPfxBuffer() {
  const certBase64 = (process.env.EFI_CERT_BASE64 || "").trim();
  if (!certBase64) {
    throw new Error("EFI_CERT_BASE64 não configurado.");
  }
  const limpo = certBase64.replace(/\s+/g, "");
  return Buffer.from(limpo, "base64");
}

function requisicaoHttpsEfi({ method, path, headers = {}, bodyString = "" }) {
  return new Promise((resolve, reject) => {
    const pfx = getCertificadoPfxBuffer();
    const reqHeaders = { ...headers };

    if (bodyString) {
      reqHeaders["Content-Length"] = Buffer.byteLength(bodyString);
    }

    const req = https.request(
      {
        hostname: EFI_HOST,
        port: 443,
        path,
        method,
        pfx,
        headers: reqHeaders,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch (_) {
            parsed = raw;
          }

          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, data: parsed });
          } else {
            reject(
              new Error(
                `Erro Efí (${res.statusCode}) em ${method} ${path}: ${
                  typeof parsed === "string" ? parsed : JSON.stringify(parsed)
                }`
              )
            );
          }
        });
      }
    );

    req.on("error", (err) => reject(err));
    if (bodyString) {
      req.write(bodyString);
    }
    req.end();
  });
}

async function obterTokenEfi() {
  const agora = Date.now();
  if (cacheTokenEfi.token && agora < cacheTokenEfi.expiraEm) {
    return cacheTokenEfi.token;
  }

  const clientId = (process.env.EFI_CLIENT_ID || "").trim();
  const clientSecret = (process.env.EFI_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) {
    throw new Error("EFI_CLIENT_ID ou EFI_CLIENT_SECRET não configurados.");
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const payload = JSON.stringify({ grant_type: "client_credentials" });

  const { data } = await requisicaoHttpsEfi({
    method: "POST",
    path: "/oauth/token",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/json",
    },
    bodyString: payload,
  });

  if (!data?.access_token) {
    throw new Error("Resposta de autenticação do Efí não retornou access_token.");
  }

  const expiresInMs = (Number(data.expires_in) || 3600) * 1000;
  cacheTokenEfi = {
    token: data.access_token,
    expiraEm: agora + expiresInMs - 60000,
  };

  return cacheTokenEfi.token;
}

function gerarTxidUnico() {
  const sufixo = crypto.randomBytes(12).toString("hex");
  return `TT${sufixo}`.slice(0, 32);
}

async function criarCobrancaPixEfi({ valor, descricao, txid }) {
  const chavePix = (process.env.EFI_PIX_KEY || "").trim();
  if (!chavePix) {
    throw new Error("EFI_PIX_KEY não configurada.");
  }

  const token = await obterTokenEfi();
  const valorFormatado = Number(valor).toFixed(2);

  const body = JSON.stringify({
    calendario: {
      expiracao: 3600,
    },
    valor: {
      original: valorFormatado,
    },
    chave: chavePix,
    solicitacaoPagador: String(descricao || "TAKTIS TECH").slice(0, 140),
  });

  const { data } = await requisicaoHttpsEfi({
    method: "PUT",
    path: `/v2/cob/${txid}`,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    bodyString: body,
  });

  return data;
}

async function registrarPedidoPixNoFirestore({
  telefone,
  moduloKey,
  valor,
  descricao,
  trelloCardId = null,
}) {
  const moduloInfo = CATALOGO_MODULOS[moduloKey] || null;
  const valorFinal = valor || moduloInfo?.valor;
  const descricaoFinal =
    descricao || (moduloInfo ? `TAKTIS TECH - ${moduloInfo.nome}` : "TAKTIS TECH");

  if (!valorFinal || Number(valorFinal) <= 0) {
    throw new Error("Valor inválido para gerar o Pix.");
  }

  const txid = gerarTxidUnico();
  const cobranca = await criarCobrancaPixEfi({
    valor: valorFinal,
    descricao: descricaoFinal,
    txid,
  });

  const telefoneLimpo = telefone ? String(telefone).replace(/\D/g, "") : null;
  const db = getDb();

  let cardIdVinculado = trelloCardId;
  if (!cardIdVinculado && telefoneLimpo) {
    const convSnap = await db.collection("conversas").doc(telefoneLimpo).get();
    if (convSnap.exists) {
      cardIdVinculado = convSnap.data()?.trelloCardId || null;
    }
  }

  await db.collection("pedidos").doc(txid).set({
    txid,
    telefone: telefoneLimpo,
    moduloKey: moduloKey || null,
    moduloNome: moduloInfo?.nome || descricaoFinal,
    valor: Number(valorFinal).toFixed(2),
    status: cobranca?.status || "ATIVA",
    pixCopiaECola: cobranca?.pixCopiaECola || null,
    trelloCardId: cardIdVinculado,
    criadoEm: FieldValue.serverTimestamp(),
  });

  return {
    txid,
    valor: Number(valorFinal).toFixed(2),
    moduloNome: moduloInfo?.nome || descricaoFinal,
    pixCopiaECola: cobranca?.pixCopiaECola || null,
    locId: cobranca?.loc?.id || null,
  };
}

async function consultarCobrancaPixEfi(txid) {
  const token = await obterTokenEfi();
  const { data } = await requisicaoHttpsEfi({
    method: "GET",
    path: `/v2/cob/${encodeURIComponent(txid)}`,
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  return data;
}

function obterLinkModulo(moduloKey) {
  const info = CATALOGO_MODULOS[moduloKey];
  if (!info) return null;
  const linkConfigurado = (process.env[info.linkEnv] || "").trim();
  return linkConfigurado || null;
}

async function processarConfirmacaoPedido(txid, cobrancaEfi) {
  const db = getDb();
  const pedidoRef = db.collection("pedidos").doc(txid);
  const pedidoSnap = await pedidoRef.get();
  if (!pedidoSnap.exists) return { confirmado: false, motivo: "pedido_nao_encontrado" };

  const pedido = pedidoSnap.data();
  if (pedido.status === "PAGO") {
    return { confirmado: true, jaPago: true };
  }

  const statusEfi = String(cobrancaEfi?.status || "").toUpperCase();
  if (statusEfi !== "CONCLUIDA") {
    return { confirmado: false, statusEfi };
  }

  const pixInfo = Array.isArray(cobrancaEfi?.pix) ? cobrancaEfi.pix[0] : null;
  const valorPago = pixInfo?.valor || cobrancaEfi?.valor?.original || pedido.valor;

  await pedidoRef.set(
    {
      status: "PAGO",
      endToEndId: pixInfo?.endToEndId || null,
      valorPago,
      pagoEm: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  const linkMaterial = obterLinkModulo(pedido.moduloKey);

  if (pedido.telefone) {
    const msgSucesso = linkMaterial
      ? `Pagamento confirmado! Obrigada pela confiança na TAKTIS TECH. ||| Aqui está o link de acesso do seu material (*${pedido.moduloNome}*): ${linkMaterial}`
      : `Pagamento confirmado! Obrigada pela confiança na TAKTIS TECH. ||| Já registramos seu pedido de *${pedido.moduloNome}* e o material será enviado aqui em instantes.`;

    await enviarRespostaEmBaloes(pedido.telefone, msgSucesso);
  }

  if (pedido.trelloCardId) {
    await comentarCardTrello(
      pedido.trelloCardId,
      `Pagamento Pix CONFIRMADO via Efí!\nItem: ${pedido.moduloNome}\nValor: R$ ${valorPago}\ntxid: ${txid}`
    );
  }

  return { confirmado: true, jaPago: false };
}

async function verificarPedidosPixAtivos() {
  try {
    if (!process.env.EFI_CLIENT_ID || !process.env.EFI_CLIENT_SECRET || !process.env.EFI_CERT_BASE64) {
      return;
    }

    const db = getDb();
    const snap = await db.collection("pedidos").where("status", "==", "ATIVA").get();
    if (snap.empty) return;

    const agora = Date.now();
    for (const doc of snap.docs) {
      const pedido = doc.data();
      const criadoEmMs = pedido.criadoEm?.toMillis ? pedido.criadoEm.toMillis() : agora;
      if (agora - criadoEmMs > JANELA_PEDIDOS_ATIVOS_MS) continue;

      const cobranca = await consultarCobrancaPixEfi(pedido.txid || doc.id);
      await processarConfirmacaoPedido(pedido.txid || doc.id, cobranca);
    }
  } catch (err) {
    console.error("Erro na verificação automática de pedidos Pix:", err);
  }
}

// ==========================================
// DEBOUNCE E FILA POR TELEFONE
// ==========================================
const buffersPorTelefone = new Map();
const filasPorTelefone = new Map();

async function processarMensagensAgrupadas(telefone, textoUnificado) {
  const db = getDb();
  const ai = getAiClient();

  const docRef = db.collection("conversas").doc(telefone);
  const docSnap = await docRef.get();
  const dadosAtuais = docSnap.exists ? docSnap.data() : {};
  const isPrimeiraInteracao = !docSnap.exists;

  let trelloCardId = dadosAtuais.trelloCardId || null;
  const ultimoCardAgendamentoMs = dadosAtuais.ultimoCardAgendamentoEm?.toMillis
    ? dadosAtuais.ultimoCardAgendamentoEm.toMillis()
    : 0;

  let historico = Array.isArray(dadosAtuais.mensagens)
    ? dadosAtuais.mensagens.slice(-MAX_HISTORICO)
    : [];
  historico.push({ role: "user", parts: [{ text: textoUnificado }] });

  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: historico,
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      temperature: 0.4,
    },
  });

  const respostaBruta =
    response.text?.trim() ||
    "Desculpe, tive um pequeno imprevisto aqui. Pode repetir sua mensagem?";

  const { moduloKey, textoLimpo: textoSemPix } = extrairModuloPix(respostaBruta);
  const { deveCriarCard, motivo, textoLimpo: respostaBianca } = extrairSinalConversao(
    textoSemPix,
    textoUnificado
  );

  const respostaParaHistorico = respostaBianca.replace(/\s*\|\|\|\s*/g, "\n");
  historico.push({ role: "model", parts: [{ text: respostaParaHistorico }] });

  const payloadFirestore = {
    telefone,
    mensagens: historico,
    atualizadoEm: FieldValue.serverTimestamp(),
  };

  let deveCriarSegundoCard = false;
  if (deveCriarCard && Date.now() - ultimoCardAgendamentoMs > COOLDOWN_AGENDAMENTO_MS) {
    payloadFirestore.ultimoCardAgendamentoEm = FieldValue.serverTimestamp();
    deveCriarSegundoCard = true;
  }

  if (isPrimeiraInteracao || !trelloCardId) {
    try {
      const novoCardId = await criarCardTrello(
        process.env.TRELLO_LIST_ID,
        `Lead - ${telefone}`,
        `Primeira mensagem: "${textoUnificado}"\n\nWhatsApp: https://wa.me/${telefone}`
      );
      if (novoCardId) {
        trelloCardId = novoCardId;
        payloadFirestore.trelloCardId = novoCardId;
      }
    } catch (err) {
      console.error("Erro ao criar card inicial no Trello:", err);
    }
  } else {
    comentarCardTrello(
      trelloCardId,
      `Retorno do cliente no WhatsApp:\n"${textoUnificado}"`
    ).catch((err) => console.error("Erro ao comentar retorno no Trello:", err));
  }

  await docRef.set(payloadFirestore, { merge: true });

  await enviarRespostaEmBaloes(telefone, respostaBianca);

  if (moduloKey) {
    try {
      const pedidoCriado = await registrarPedidoPixNoFirestore({
        telefone,
        moduloKey,
        trelloCardId,
      });

      const codigoPixPuro = String(pedidoCriado.pixCopiaECola || "")
        .replace(/^https?:\/\//i, "")
        .trim();

      const baloesPix = [
        `Gerei seu Pix para *${pedidoCriado.moduloNome}* no valor de *R$ ${pedidoCriado.valor}*.`,
        codigoPixPuro || "Código Pix gerado com sucesso.",
        "Se o celular tentar copiar como link com https:// no começo, apague o https:// e deixe começar direto em 000201.",
        "Assim que o pagamento for confirmado, envio o acesso aqui automaticamente.",
      ].join(" ||| ");

      await enviarRespostaEmBaloes(telefone, baloesPix);

      if (trelloCardId) {
        comentarCardTrello(
          trelloCardId,
          `Cobrança Pix gerada automaticamente pela Bianca:\nMódulo: ${pedidoCriado.moduloNome}\nValor: R$ ${pedidoCriado.valor}\ntxid: ${pedidoCriado.txid}`
        ).catch((err) => console.error("Erro ao comentar Pix no Trello:", err));
      }
    } catch (err) {
      console.error("Erro ao gerar Pix automático no chat:", err);
      await enviarRespostaEmBaloes(
        telefone,
        "Não consegui gerar o Pix automático agora. ||| Se preferir, você também pode pagar pelo site: https://taktistech.netlify.app/cursos.html"
      );
    }
  }

  if (deveCriarSegundoCard) {
    const listaDestino = process.env.TRELLO_AGENDAMENTO_LIST_ID || process.env.TRELLO_LIST_ID;
    const resumoResposta = respostaParaHistorico.slice(0, 400);
    criarCardTrello(
      listaDestino,
      `${motivo} - ${telefone}`,
      `Tipo: ${motivo}\n\nMensagem do cliente:\n"${textoUnificado}"\n\nResposta da Bianca:\n"${resumoResposta}"\n\nWhatsApp: https://wa.me/${telefone}`
    ).catch((err) => console.error("Erro ao criar card de conversão no Trello:", err));
  }
}

function enfileirarProcessamento(telefone, textoUnificado) {
  const filaAtual = filasPorTelefone.get(telefone) || Promise.resolve();

  const novaFila = filaAtual
    .then(() => processarMensagensAgrupadas(telefone, textoUnificado))
    .catch((error) => {
      console.error(`Erro ao processar mensagem de ${telefone}:`, error);
    })
    .finally(() => {
      if (filasPorTelefone.get(telefone) === novaFila) {
        filasPorTelefone.delete(telefone);
      }
    });

  filasPorTelefone.set(telefone, novaFila);
}

// ==========================================
// ROTAS HTTP (SAÚDE, Z-API E EFÍ PIX)
// ==========================================
app.get("/", (req, res) => {
  res.send("Bianca (Taktis Tech) online no Render!");
});

app.get("/webhook", (req, res) => {
  return res.status(200).send("Webhook ativo");
});

app.post("/webhook", (req, res) => {
  try {
    console.log("Payload recebido no webhook:", JSON.stringify(req.body));

    const { telefone, texto, fromMe } = extrairMensagemZApiOmni(req.body);

    if (fromMe || !telefone || !texto) {
      return res.status(200).send("OK");
    }

    res.status(200).send("OK");

    let buffer = buffersPorTelefone.get(telefone);
    if (!buffer) {
      buffer = { textos: [], timer: null };
      buffersPorTelefone.set(telefone, buffer);
    }

    buffer.textos.push(texto);

    if (buffer.timer) {
      clearTimeout(buffer.timer);
    }

    buffer.timer = setTimeout(() => {
      buffersPorTelefone.delete(telefone);
      const textoUnificado = buffer.textos.join("\n");
      enfileirarProcessamento(telefone, textoUnificado);
    }, DEBOUNCE_MS);
  } catch (error) {
    console.error("Erro no webhook:", error);
    if (!res.headersSent) {
      return res.status(200).send("Erro tratado");
    }
  }
});

app.post("/criar-pix", async (req, res) => {
  try {
    const { telefone, moduloKey, valor, descricao } = req.body || {};
    const pedidoCriado = await registrarPedidoPixNoFirestore({
      telefone,
      moduloKey,
      valor,
      descricao,
    });

    return res.status(200).json({
      ok: true,
      ...pedidoCriado,
    });
  } catch (error) {
    console.error("Erro em /criar-pix:", error);
    return res.status(500).json({ erro: error.message || "Falha ao criar Pix." });
  }
});

app.post("/confirmar-pix", async (req, res) => {
  try {
    const { txid } = req.body || {};
    if (!txid) {
      return res.status(400).json({ erro: "Informe o txid para confirmar o Pix." });
    }

    const cobranca = await consultarCobrancaPixEfi(txid);
    const resultado = await processarConfirmacaoPedido(txid, cobranca);
    return res.status(200).json({ ok: true, txid, ...resultado });
  } catch (error) {
    console.error("Erro em /confirmar-pix:", error);
    return res.status(500).json({ erro: error.message || "Falha ao confirmar Pix." });
  }
});

app.post("/configurar-webhook-efi", async (req, res) => {
  try {
    const chavePix = (process.env.EFI_PIX_KEY || "").trim();
    const { webhookUrl } = req.body || {};

    if (!chavePix || !webhookUrl) {
      return res.status(400).json({
        erro: "Informe webhookUrl no body e configure EFI_PIX_KEY no ambiente.",
      });
    }

    const token = await obterTokenEfi();
    const body = JSON.stringify({ webhookUrl });

    const { data } = await requisicaoHttpsEfi({
      method: "PUT",
      path: `/v2/webhook/${encodeURIComponent(chavePix)}`,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      bodyString: body,
    });

    return res.status(200).json({ ok: true, retorno: data });
  } catch (error) {
    console.error("Erro em /configurar-webhook-efi:", error);
    return res.status(500).json({ erro: error.message || "Falha ao registrar webhook." });
  }
});

app.post("/webhook-efi", async (req, res) => {
  res.status(200).send("OK");

  try {
    const pixLista = Array.isArray(req.body?.pix) ? req.body.pix : [];
    if (pixLista.length === 0) return;

    for (const item of pixLista) {
      const txid = item?.txid;
      if (!txid) continue;
      const cobranca = await consultarCobrancaPixEfi(txid);
      await processarConfirmacaoPedido(txid, cobranca);
    }
  } catch (error) {
    console.error("Erro ao processar /webhook-efi:", error);
  }
});

setInterval(verificarPedidosPixAtivos, INTERVALO_POLLING_PIX_MS);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor da Bianca rodando na porta ${PORT}`);
});
