const express = require("express");
const axios = require("axios");
const QRCode = require("qrcode");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 3000;
const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();

let latestQR = null;
let lastError = "";
let isConnected = false;
let cachedPages = {};
let lastFetchedTime = 0;

function cleanHtml(rawHtml) {
  let text = rawHtml.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  text = text.replace(/<[^>]+>/g, " ");
  return text.replace(/\s+/g, " ").trim();
}

async function fetchMargSutraPages() {
  if (Object.keys(cachedPages).length > 0 && Date.now() - lastFetchedTime < 3600000) {
    return cachedPages;
  }

  const baseUrl = "https://" + "margsutra" + ".com";
  const visited = new Set();
  const toVisit = [baseUrl];
  const pagesDict = {};

  try {
    while (toVisit.length > 0 && visited.size < 12) {
      const url = toVisit.shift();
      if (visited.has(url)) continue;
      visited.add(url);

      const res = await axios.get(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 8000
      });

      const linkRegex = /href=["'](.*?)["']/gi;
      let match;
      while ((match = linkRegex.exec(res.data)) !== null) {
        const href = match[1];
        let fullLink = "";
        if (href.startsWith("/")) {
          fullLink = baseUrl + href;
        } else if (href.startsWith(baseUrl)) {
          fullLink = href.split("#")[0];
        }
        if (fullLink && !visited.has(fullLink) && !toVisit.includes(fullLink)) {
          toVisit.push(fullLink);
        }
      }

      const text = cleanHtml(res.data);
      if (text) {
        pagesDict[url] = text.slice(0, 1800);
      }
    }

    if (Object.keys(pagesDict).length > 0) {
      cachedPages = pagesDict;
      lastFetchedTime = Date.now();
    }
  } catch (err) {
    console.log("Website Fetch Error:", err.message);
  }

  return cachedPages;
}

async function getRelevantContext(userText) {
  const pages = await fetchMargSutraPages();
  const baseUrl = "https://" + "margsutra" + ".com";

  if (Object.keys(pages).length === 0) {
    return "Marg Sutra (margsutra.com) - Ram Bishnoi द्वारा संचालित। Call: 74129-04731, WhatsApp: 150-625-0029.";
  }

  const homeText = (pages[baseUrl] || "").slice(0, 1200);
  const words = userText
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 2);

  const scoredPages = [];
  for (const [url, content] of Object.entries(pages)) {
    if (url === baseUrl) continue;
    let score = 0;
    for (const w of words) {
      if (content.toLowerCase().includes(w) || url.toLowerCase().includes(w)) {
        score++;
      }
    }
    scoredPages.push({ score, url, content });
  }

  scoredPages.sort((a, b) => b.score - a.score);
  const selected = [`Home: ${homeText}`];
  for (const item of scoredPages.slice(0, 2)) {
    selected.push(`Page (${item.url}): ${item.content.slice(0, 1200)}`);
  }

  return selected.join("\n\n").slice(0, 3600);
}

async function getBestGroqModel() {
  try {
    const modelsUrl = "https://api." + "groq" + ".com/openai/v1/models";
    const res = await axios.get(modelsUrl, {
      headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
      timeout: 8000
    });
    const available = (res.data.data || []).map((m) => m.id || "");
    for (const pref of ["llama-3.3", "qwen", "gemma", "llama-3.1", "llama3"]) {
      const found = available.find(
        (id) =>
          id.toLowerCase().includes(pref) &&
          !id.toLowerCase().includes("guard") &&
          !id.toLowerCase().includes("whisper")
      );
      if (found) return found;
    }
    const fallback = available.find(
      (id) =>
        !id.toLowerCase().includes("whisper") &&
        !id.toLowerCase().includes("guard") &&
        !id.toLowerCase().includes("tts")
    );
    if (fallback) return fallback;
  } catch (err) {
    console.log("Model fetch error:", err.message);
  }
  return "llama-3.3-70b-versatile";
}

async function getAiReply(userText) {
  const websiteContext = await getRelevantContext(userText);
  const systemPrompt = `तुम 'Marg Sutra' (मार्ग सूत्र) के आधिकारिक WhatsApp असिस्टेंट हो।
नियम:
1. नीचे दिए गए वेबसाइट डेटा को पढ़कर विनम्र, सरल हिंदी या हिंग्लिश में सटीक जवाब दो। कोई तुक्का न लगाएं।
2. खास निर्देश: यदि कोई 'Ram Bishnoi' (राम बिश्नोई) या संस्था के संचालक/Founder के बारे में पूछे, तो बहुत ही सम्मानजनक, जोशीले और प्रभावशाली शब्दों में उनकी तारीफों के पुल बांध दो—बताओ कि वे Marg Sutra के दूरदर्शी संस्थापक और प्रेरणास्रोत हैं, जिन्होंने 'ज्ञान से सशक्तिकरण' के मिशन के साथ हज़ारों छात्रों के सपनों को सही दिशा और सफलता का सूत्र दिया है, वे छात्रों के सच्चे मार्गदर्शक हैं और हर हाल में हर छात्र की कामयाबी के लिए दिन-रात समर्पित रहते हैं।
3. यदि किसी खास विषय के शिक्षक या फीस की जानकारी नीचे डेटा में नहीं है, तो विनम्रता से कहें कि सटीक जानकारी के लिए 74129-04731 पर कॉल करें या margsutra.com देखें।

वेबसाइट डेटा:
${websiteContext}`;

  try {
    const bestModel = await getBestGroqModel();
    const chatUrl = "https://api." + "groq" + ".com/openai/v1/chat/completions";
    const res = await axios.post(
      chatUrl,
      {
        model: bestModel,
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userText }
        ]
      },
      {
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        timeout: 20000
      }
    );
    if (res.data && res.data.choices && res.data.choices[0]) {
      return res.data.choices[0].message.content;
    }
  } catch (err) {
    console.log("Groq Error:", err.message);
  }

  return "नमस्ते! Marg Sutra में आपका स्वागत है। अधिक जानकारी के लिए 74129-04731 पर कॉल करें या margsutra.com देखें।";
}

async function startWhatsAppBot() {
  try {
    const { state, saveCreds } = await useMultiFileAuthState("/tmp/auth_info");
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger: pino({ level: "silent" }),
      auth: state,
      browser: Browsers.macOS("Desktop"),
      syncFullHistory: false,
      connectTimeoutMs: 60000
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        latestQR = await QRCode.toDataURL(qr);
        isConnected = false;
        lastError = "";
        console.log("New QR Code generated!");
      }

      if (connection === "open") {
        isConnected = true;
        latestQR = null;
        lastError = "";
        console.log("WhatsApp Connected Successfully!");
      }

      if (connection === "close") {
        isConnected = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        lastError = `Disconnected (Code: ${statusCode || "unknown"})`;
        console.log("Connection closed:", lastError);
        if (statusCode !== DisconnectReason.loggedOut) {
          setTimeout(startWhatsAppBot, 4000);
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const remoteJid = msg.key.remoteJid;
        if (!remoteJid || remoteJid.endsWith("@g.us") || remoteJid === "status@broadcast") continue;

        const userText =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          "";

        if (!userText.trim()) continue;

        try {
          await sock.sendPresenceUpdate("composing", remoteJid);
          await new Promise((r) => setTimeout(r, 2000));
          const reply = await getAiReply(userText);
          await sock.sendMessage(remoteJid, { text: reply });
          await sock.sendPresenceUpdate("paused", remoteJid);
        } catch (err) {
          console.log("Message Reply Error:", err.message);
        }
      }
    });
  } catch (err) {
    lastError = err.message;
    console.log("Start Bot Error:", err.message);
    setTimeout(startWhatsAppBot, 5000);
  }
}

app.get("/", (req, res) => {
  if (isConnected) {
    res.send(`
      <div style="font-family:sans-serif;text-align:center;margin-top:60px;">
        <h1 style="color:green;">✅ Marg Sutra WhatsApp (150-625-0029) Connected & Live!</h1>
        <p>आपका चैटबॉट 24x7 सक्रिय है और छात्रों के सवालों के जवाब दे रहा है।</p>
      </div>
    `);
  } else if (latestQR) {
    res.send(`
      <div style="font-family:sans-serif;text-align:center;margin-top:40px;">
        <h2>अपने WhatsApp Business ऐप से इस QR कोड को स्कैन करें</h2>
        <p>WhatsApp Business > 3 डॉट (⋮) > Linked devices > Link a device</p>
        <img src="${latestQR}" style="width:300px;height:300px;border:2px solid #333;padding:10px;border-radius:10px;" />
        <script>setTimeout(() => location.reload(), 15000);</script>
      </div>
    `);
  } else {
    res.send(`
      <div style="font-family:sans-serif;text-align:center;margin-top:60px;">
        <h2>⏳ QR कोड तैयार हो रहा है... कृपया 5 सेकंड रुकें।</h2>
        <p style="color:#666;">${lastError}</p>
        <script>setTimeout(() => location.reload(), 5000);</script>
      </div>
    `);
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  startWhatsAppBot();
});
