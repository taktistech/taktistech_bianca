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
const DEBOUNCE_MS = 2000; // Aguarda 2s para agrupar mensagens enviadas em sequência
const INTERVALO_BALOES_MS = 1000; // Pausa entre um balão e outro (ritmo natural)
const MAX_HISTORICO = 14; // Quantidade máxima de turnos mantidos no contexto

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
- Pagamento: Pix na chave CNPJ *64.863.390/0001-06* (TAKTIS TECH) com envio do comprovante aqui mesmo, ou cartão/outras formas pelo site: https://taktistech.netlify.app/cursos.html.`;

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

  // Ignora eventos que não sejam mensagem recebida (status, entrega, leitura, etc.)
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
  // Divide pelo marcador |||; se a IA não usar |||, envia como balão único
  const baloes = String(respostaCompleta || "")
    .split("|||")
    .map((parte) => parte.trim())
    .filter(Boolean)
    .slice(0, 4); // trava de segurança para nunca inundar o cliente

  if (baloes.length === 0) return;

  for (let i = 0; i < baloes.length; i++) {
    await enviarMensagemZApiOmni(para, baloes[i]);
    if (i < baloes.length - 1) {
      await dormir(INTERVALO_BALOES_MS);
    }
  }
}

// ==========================================
// INTEGRAÇÃO TRELLO (NÃO BLOQUEANTE)
// ==========================================
async function criarCardTrello(nome, descricao) {
  if (!process.env.TRELLO_KEY || !process.env.TRELLO_TOKEN || !process.env.TRELLO_LIST_ID) {
    return;
  }
  const url = `https://api.trello.com/1/cards?key=${process.env.TRELLO_KEY}&token=${process.env.TRELLO_TOKEN}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      idList: process.env.TRELLO_LIST_ID,
      name: nome,
      desc: descricao,
    }),
  });

  if (!response.ok) {
    const erro = await response.text();
    console.error(`Falha ao criar card no Trello (${response.status}): ${erro}`);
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
  const isPrimeiraInteracao = !docSnap.exists;
  let historico = docSnap.exists ? docSnap.data().mensagens || [] : [];

  // Mantém apenas as últimas mensagens e garante array válido
  historico = Array.isArray(historico) ? historico.slice(-MAX_HISTORICO) : [];
  historico.push({ role: "user", parts: [{ text: textoUnificado }] });

  const response = await ai.models.generateContent({
    model: GEMINI_MODEL,
    contents: historico,
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      temperature: 0.4, // mais consistente e menos propenso a inventar/misturar nomes
    },
  });

  const respostaBianca =
    response.text?.trim() ||
    "Desculpe, tive um pequeno imprevisto aqui. Pode repetir sua mensagem?";

  // Salva a resposta limpa (sem o marcador ||| virar ruído no texto para leitura humana)
  const respostaParaHistorico = respostaBianca.replace(/\s*\|\|\|\s*/g, "\n");
  historico.push({ role: "model", parts: [{ text: respostaParaHistorico }] });

  await docRef.set({
    telefone,
    mensagens: historico,
    atualizadoEm: FieldValue.serverTimestamp(),
  });

  await enviarRespostaEmBaloes(telefone, respostaBianca);

  if (isPrimeiraInteracao) {
    criarCardTrello(
      `Novo Atendimento - ${telefone}`,
      `Primeira mensagem: "${textoUnificado}"\n\nWhatsApp: https://wa.me/${telefone}`
    ).catch((err) => console.error("Erro no Trello:", err));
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

    // Responde 200 imediatamente para evitar reenvios da Z-API Omni
    res.status(200).send("OK");

    // Agrupa mensagens enviadas em sequência rápida pelo mesmo cliente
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
