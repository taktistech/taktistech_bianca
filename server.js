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
  1) IA Prática no Dia a Dia (R$ 17,90): ferramentas gratuitas de IA, prompts prontos, automação de tarefas e atendimento, criação de textos, imagens e documentos.
  2) Renda Extra com IA (R$ 17,90): serviços digitais com IA, prospecção de clientes locais e online, criação/venda de produtos digitais nos bastidores, propostas e precificação.
  3) Finanças Pessoais & Gestão (R$ 17,90): separar contas pessoais de ganhos extras, organizar gastos, reserva de emergência e planilha de controle financeiro inclusa.
- Como comprar / pagamento: Pix na chave CNPJ 64.863.390/0001-06 (TAKTIS TECH) e envio do comprovante aqui mesmo no atendimento para liberação do acesso, ou pela página de cursos do site (https://taktistech.netlify.app/cursos.html).
- Ajude o usuário a escolher o(s) módulo(s) ideal(is) para o objetivo dele e informe o valor exato conforme a escolha.`;

async function enviarWhatsApp(para, texto) {
  const url = `https://graph.facebook.com/v21.0/${process.env.META_PHONE_NUMBER_ID}/messages`;
  await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: para,
      type: "text",
      text: { body: texto },
    }),
  });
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

// Rota de verificação do Webhook da Meta (GET)
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.META_VERIFY_TOKEN) {
    return res.status(200).send(String(challenge || ""));
  }
  return res.status(403).send("Token inválido");
});

// Rota que recebe as mensagens do WhatsApp (POST)
app.post("/webhook", async (req, res) => {
  try {
    const body = req.body || {};
    const entry = body.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;
    const message = value?.messages?.[0];

    if (!message || message.type !== "text") {
      return res.status(200).send("OK");
    }

    const db = getDb();
    const ai = getAiClient();

    const telefone = message.from;
    const textoRecebido = message.text.body;

    const docRef = db.collection("conversas").doc(telefone);
    const docSnap = await docRef.get();
    let historico = docSnap.exists ? docSnap.data().mensagens || [] : [];

    historico = historico.slice(-12);
    historico.push({ role: "user", parts: [{ text: textoRecebido }] });

    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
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

    await enviarWhatsApp(telefone, respostaBianca);

    if (!docSnap.exists) {
      await criarCardTrello(
        `Novo Atendimento - ${telefone}`,
        `Primeira mensagem: "${textoRecebido}"\n\nWhatsApp: https://wa.me/${telefone}`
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
