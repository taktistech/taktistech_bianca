const express = require("express");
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

let dbInstance = null;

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
- Os treinamentos são práticos, acessíveis (não exigem programação nem computador caro) e têm acesso imediato após confirmação do pagamento via Pix e envio do comprovante.
- Preço unitário: R$ 17,90 por módulo.
- Promoção de combo: comprando 2 módulos, o 3º sai com 50% de desconto -> 1 módulo = *R$ 17,90* | 2 módulos = *R$ 35,80* | 3 módulos (combo completo) = *R$ 44,75* (em vez de R$ 53,70).
- Módulos disponíveis:
  1) *IA Prática no Dia a Dia* (R$ 17,90): ferramentas gratuitas de IA, prompts prontos, automação de tarefas e criação de conteúdo.
  2) *Renda Extra com IA* (R$ 17,90): serviços digitais com IA, prospecção de clientes, produtos digitais, propostas e precificação.
  3) *Finanças Pessoais & Gestão* (R$ 17,90): separar contas, organizar gastos, reserva de emergência e planilha de controle inclusa.
- Pagamento: Pix na chave CNPJ *64.863.390/0001-06* (TAKTIS TECH) com envio do comprovante aqui mesmo, ou cartão/outras formas pelo site: https://taktistech.netlify.app/cursos.html.

SINALIZAÇÃO INTERNA DE CONVERSÃO (NUNCA APARECE AO CLIENTE):
- Somente quando o cliente demonstrar intenção clara de:
  1. AGENDAR visita técnica, atendimento, reunião ou horário;
  2. CONFIRMAR orçamento / aprovar proposta;
  3. COMPRAR módulo da TAKTIS TECH Academy (confirmou qual quer, pediu Pix para pagar ou avisou que pagou/enviou comprovante);
  acrescente ao FINAL da sua resposta a tag exata: [ACAO_TRELLO]
- Não use [ACAO_TRELLO] para dúvidas gerais, curiosidade sobre preços ou triagem inicial.`;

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
    .slice(0, 4);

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
  } else if (/\b(vou comprar|quero comprar|manda o pix|enviei o comprovante|fiz o pix|paguei|quero o combo|fechar o módulo)\b/i.test(texto)) {
    motivo = "Compra de Módulo";
  }

  return {
    deveCriarCard: temTag || Boolean(motivo),
    motivo: motivo || "Agendamento / Fechamento",
    textoLimpo,
  };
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

  const { deveCriarCard, motivo, textoLimpo: respostaBianca } = extrairSinalConversao(
    respostaBruta,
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

  // Card inicial na lista Leads apenas na primeira interação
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
    // Cliente recorrente: comenta no card existente em vez de duplicar lead
    comentarCardTrello(
      trelloCardId,
      `Retorno do cliente no WhatsApp:\n"${textoUnificado}"`
    ).catch((err) => console.error("Erro ao comentar retorno no Trello:", err));
  }

  await docRef.set(payloadFirestore, { merge: true });

  await enviarRespostaEmBaloes(telefone, respostaBianca);

  // Segundo card na lista Aprovado e Agendado apenas quando houver agendamento, orçamento aprovado ou compra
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
// ROTAS HTTP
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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor da Bianca rodando na porta ${PORT}`);
});
