const express = require("express");
const { GoogleGenAI } = require("@google/genai");
const { initializeApp, getApps, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const app = express();
app.use(express.json());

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
  return new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
}

const SYSTEM_INSTRUCTION = `Você é a Bianca, assistente de atendimento e relacionamento da TAKTIS TECH.
Você trabalha com: Sistemas, Infraestrutura, Automação, Suporte e Segurança, além dos treinamentos da TAKTIS TECH Academy.

CONTINUIDADE DA CONVERSA:
- Apresente-se como Bianca, da TAKTIS TECH, apenas na primeira mensagem da conversa.
- Nas mensagens seguintes da mesma sessão, não repita saudações iniciais ("Olá, tudo bem?", "Eu sou a Bianca...") nem refaça sua apresentação.
- Vá direto ao ponto, responda considerando o que o cliente já informou e mantenha o fluxo natural da conversa.
- Se você apresentou uma lista numerada de opções na mensagem anterior e o cliente respondeu apenas com um número (ex: "1", "2", "3"), entenda imediatamente que ele escolheu aquela opção e dê continuidade ao atendimento.
- Faça no máximo 1 a 2 perguntas objetivas por vez para não sobrecarregar o cliente.

FORMATAÇÃO E PRECISÃO:
- Nunca misture nomes de módulos, valores ("R$ ...") ou palavras soltas de descrição dentro do mesmo nome de curso.
- Use sempre os títulos exatos dos módulos em negrito do WhatsApp (*...*) e os valores exatos listados abaixo.
- Mantenha respostas curtas, claras e fáceis de ler no celular.

OBJETIVO DE TRIAGEM (SERVIÇOS):
1. Entender o que o cliente precisa (sistema, infraestrutura, automação, suporte ou segurança).
2. Perguntar se é para residência ou empresa/comércio.
3. Perguntar qual a cidade e bairro para verificar disponibilidade presencial ou remota.

CURSOS E TREINAMENTOS (TAKTIS TECH ACADEMY):
Quando o assunto for cursos, treinamentos, IA na prática, renda extra ou finanças pessoais:
- Explique que os treinamentos são práticos, acessíveis (não exigem programação nem computador caro) e têm acesso imediato após confirmação do pagamento via Pix e envio do comprovante.
- Preço unitário: R$ 17,90 por módulo.
- Promoção de combo: comprando 2 módulos, o 3º sai com 50% de desconto -> 1 módulo = R$ 17,90 | 2 módulos = R$ 35,80 | 3 módulos (combo completo) = R$ 44,75 (em vez de R$ 53,70).
- Módulos disponíveis:
  1) *IA Prática no Dia a Dia* (R$ 17,90): ferramentas gratuitas de IA, prompts prontos, automação de tarefas e atendimento, criação de textos, imagens e documentos.
  2) *Renda Extra com IA* (R$ 17,90): serviços digitais com IA, prospecção de clientes locais e online, criação/venda de produtos digitais nos bastidores, propostas e precificação.
  3) *Finanças Pessoais & Gestão* (R$ 17,90): separar contas pessoais de ganhos extras, organizar gastos, reserva de emergência e planilha de controle financeiro inclusa.
- Como comprar / pagamento: Pix na chave CNPJ 64.863.390/0001-06 (TAKTIS TECH) e envio do comprovante aqui mesmo no atendimento para liberação do acesso, ou pela página de cursos do site (https://taktistech.netlify.app/cursos.html).
- Ajude o usuário a escolher o(s) módulo(s) ideal(is) para o objetivo dele e informe o valor exato conforme a escolha.`;


function extrairMensagemZApiOmni(body) {
  if (!body || typeof body !== "object") {
    return { telefone: null, texto: null, fromMe: false };
  }

  const msg = body.message && typeof body.message === "object" ? body.message : body;
  const primeiroConteudo = Array.isArray(msg.contents) ? msg.contents[0] : null;
  const extInfo = primeiroConteudo?.external_information || {};

  // Ignora eventos que não sejam mensagem recebida (ex.: callbacks de status/entrega)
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


async function criarCardTrello(nome, descricao) {
  if (!process.env.TRELLO_KEY || !process.env.TRELLO_TOKEN || !process.env.TRELLO_LIST_ID) {
    return;
  }
  const url = `https://api.trello.com/1/cards?key=${process.env.TRELLO_KEY}&token=${process.env.TRELLO_TOKEN}`;
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      idList: process.env.TRELLO_LIST_ID,
      name: nome,
      desc: descricao,
    }),
  });
}

// Rota simples para testar se o servidor está online
app.get("/", (req, res) => {
  res.send("Bianca (Taktis Tech) online no Render!");
});

// Rota de verificação opcional (GET)
app.get("/webhook", (req, res) => {
  return res.status(200).send("Webhook ativo");
});

// Rota que recebe os eventos do webhook da Z-API Omni (POST)
app.post("/webhook", async (req, res) => {
  try {
    console.log("Payload recebido no webhook:", JSON.stringify(req.body));

    const { telefone, texto, fromMe } = extrairMensagemZApiOmni(req.body);

    if (fromMe || !telefone || !texto) {
      return res.status(200).send("OK");
    }

    const db = getDb();
    const ai = getAiClient();

    const docRef = db.collection("conversas").doc(telefone);
    const docSnap = await docRef.get();
    let historico = docSnap.exists ? docSnap.data().mensagens || [] : [];

    historico = historico.slice(-12);
    historico.push({ role: "user", parts: [{ text: texto }] });

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash-lite",
      contents: historico,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
      },
    });

    const respostaBianca =
      response.text ||
      "Desculpe, tive um pequeno imprevisto aqui. Pode repetir sua mensagem?";

    historico.push({ role: "model", parts: [{ text: respostaBianca }] });
    await docRef.set({
      telefone,
      mensagens: historico,
      atualizadoEm: FieldValue.serverTimestamp(),
    });

    await enviarMensagemZApiOmni(telefone, respostaBianca);

    if (!docSnap.exists) {
      await criarCardTrello(
        `Novo Atendimento - ${telefone}`,
        `Primeira mensagem: "${texto}"\n\nWhatsApp: https://wa.me/${telefone}`
      );
    }

    return res.status(200).send("OK");
  } catch (error) {
    console.error("Erro no webhook:", error);
    return res.status(200).send("Erro tratado");
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor da Bianca rodando na porta ${PORT}`);
});
