const express = require("express");
const axios = require("axios");
const QRCode = require("qrcode");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 3000;
const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();
const ADMIN_JID = "919782935829@s.whatsapp.net";

let latestQR = null;
let lastError = "";
let isConnected = false;
let cachedPages = {};
let lastFetchedTime = 0;
const greetedUsers = new Set();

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
      const res = await axios.get(url, { headers: { "User-Agent": "Mozilla/5.0" }, timeout: 8000 });
      const linkRegex = /href=["'](.*?)["']/gi;
      let match;
      while ((match = linkRegex.exec(res.data)) !== null) {
        const href = match[1];
        let fullLink = href.startsWith("/") ? baseUrl + href : (href.startsWith(baseUrl) ? href.split("#")[0] : "");
        if (fullLink && !visited.has(fullLink) && !toVisit.includes(fullLink)) toVisit.push(fullLink);
      }
      const text = cleanHtml(res.data);
      if (text) pagesDict[url] = text.slice(0, 1800);
    }
    if (Object.keys(pagesDict).length > 0) {
      cachedPages = pagesDict;
      lastFetchedTime = Date.now();
    }
  } catch (err) { console.log("Fetch Error:", err.message); }
  return cachedPages;
}
async function getRelevantContext(userText) {
  const pages = await fetchMargSutraPages();
  const baseUrl = "https://" + "margsutra" + ".com";
  if (Object.keys(pages).length === 0) {
    return "Marg Sutra (margsutra.com) - Ram Bishnoi द्वारा संचालित। Call: 74129-04731, WhatsApp: 150-625-0029.";
  }
  const homeText = (pages[baseUrl] || "").slice(0, 1200);
  const words = userText.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const scoredPages = [];
  for (const [url, content] of Object.entries(pages)) {
    if (url === baseUrl) continue;
    let score = 0;
    for (const w of words) {
      if (content.toLowerCase().includes(w) || url.toLowerCase().includes(w)) score++;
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
    const res = await axios.get(modelsUrl, { headers: { Authorization: `Bearer ${GROQ_API_KEY}` }, timeout: 8000 });
    const available = (res.data.data || []).map((m) => m.id || "");
    for (const pref of ["llama-3.3", "qwen", "gemma", "llama-3.1", "llama3"]) {
      const found = available.find((id) => id.toLowerCase().includes(pref) && !id.toLowerCase().includes("guard") && !id.toLowerCase().includes("whisper"));
      if (found) return found;
    }
  } catch (err) { console.log("Model Error:", err.message); }
  return "llama-3.3-70b-versatile";
}

async function getAiReply(userText, isFirstTime) {
  const websiteContext = await getRelevantContext(userText);
  const greetingRule = isFirstTime
    ? "यह छात्र का पहला मैसेज है, इसलिए शुरुआत में एक बार संक्षिप्त 'नमस्ते!' कहकर स्वागत करें।"
    : "सख्त नियम: तुम इस छात्र से पहले बात कर चुके हो। जवाब की शुरुआत में 'नमस्ते', 'स्वागत है' या कोई भी अभिवादन बिल्कुल मत लिखो—सीधे सवाल का टू-द-पॉइंट जवाब दो।";

  const systemPrompt = `तुम 'Marg Sutra' (मार्ग सूत्र, margsutra.com) के आधिकारिक WhatsApp असिस्टेंट हो।
नियम:
1. ${greetingRule}
2. नीचे दिए गए वेबसाइट डेटा को पढ़कर विनम्र, सरल हिंदी या हिंग्लिश में सटीक जवाब दो। बार-बार फोन नंबर मत रटो।
3. खास निर्देश (Ram Bishnoi के बारे में): यदि कोई 'Ram Bishnoi' (राम बिश्नोई) या संस्था के संचालक/Founder के बारे में पूछे, तो बहुत ही सम्मानजनक, जोशीले और प्रभावशाली शब्दों में उनकी तारीफों के पुल बांध दो—बताओ कि वे Marg Sutra के दूरदर्शी संस्थापक और प्रेरणास्रोत हैं, जिन्होंने 'ज्ञान से सशक्तिकरण' के मिशन के साथ हज़ारों छात्रों के सपनों को सही दिशा और सफलता का सूत्र दिया है, वे छात्रों के सच्चे मार्गदर्शक हैं और हर हाल में हर छात्र की कामयाबी के लिए दिन-रात समर्पित रहते हैं।

वेबसाइट डेटा:
${websiteContext}`;

  try {
    const bestModel = await getBestGroqModel();
    const chatUrl = "https://api." + "groq" + ".com/openai/v1/chat/completions";
    const res = await axios.post(chatUrl, {
      model: bestModel,
      temperature: 0.25,
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userText }]
    }, { headers: { Authorization: `Bearer ${GROQ_API_KEY}`, "Content-Type": "application/json" }, timeout: 20000 });
    if (res.data && res.data.choices && res.data.choices[0]) return res.data.choices[0].message.content;
  } catch (err) { console.log("Groq Error:", err.message); }
  return "कृपया अपना सवाल थोड़ा स्पष्ट लिखें ताकि मैं आपकी सही मदद कर सकूँ।";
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
      if (qr) { latestQR = await QRCode.toDataURL(qr); isConnected = false; lastError = ""; }
      if (connection === "open") { isConnected = true; latestQR = null; lastError = ""; }
      if (connection === "close") {
        isConnected = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        lastError = `Disconnected (Code: ${statusCode || "unknown"})`;
        if (statusCode !== DisconnectReason.loggedOut) setTimeout(startWhatsAppBot, 4000);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;
        const remoteJid = msg.key.remoteJid;
        if (!remoteJid || remoteJid.endsWith("@g.us") || remoteJid === "status@broadcast") continue;

        const senderNumber = remoteJid.split("@")[0];
        const senderName = msg.pushName || "Student";
        const imgMsg = msg.message.imageMessage;
        const docMsg = msg.message.documentMessage || msg.message.documentWithCaptionMessage?.message?.documentMessage;

        if (imgMsg || docMsg) {
          try {
            const buffer = await downloadMediaMessage(msg, "buffer", {});
            const infoHeader = `📩 *Marg Sutra छात्र का डॉक्यूमेंट/फाइल*\n👤 नाम: ${senderName}\n📱 नंबर: +${senderNumber}`;
            if (imgMsg) {
              await sock.sendMessage(ADMIN_JID, { image: buffer, caption: infoHeader + (imgMsg.caption ? `\n📝 विवरण: ${imgMsg.caption}` : "") });
            } else if (docMsg) {
              await sock.sendMessage(ADMIN_JID, { document: buffer, fileName: docMsg.fileName || "Document", mimetype: docMsg.mimetype || "application/octet-stream", caption: `${infoHeader}\n📄 फाइल: ${docMsg.fileName || "Document"}` });
            }
            await sock.sendMessage(remoteJid, { text: "✅ आपका डॉक्यूमेंट/फाइल सफलतापूर्वक प्राप्त हो गई है और आगे की कार्यवाही के लिए हमारी टीम को भेज दी गई है।" });
          } catch (e) { console.log("Forward Error:", e.message); }
          continue;
        }

        const userText = msg.message.conversation || msg.message.extendedTextMessage?.text || "";
        if (!userText.trim()) continue;
        const isFirstTime = !greetedUsers.has(remoteJid);
        greetedUsers.add(remoteJid);

        try {
          await sock.sendPresenceUpdate("composing", remoteJid);
          await new Promise((r) => setTimeout(r, 1500));
          const reply = await getAiReply(userText, isFirstTime);
          await sock.sendMessage(remoteJid, { text: reply });
          await sock.sendPresenceUpdate("paused", remoteJid);
        } catch (err) { console.log("Reply Error:", err.message); }
      }
    });
  } catch (err) { lastError = err.message; setTimeout(startWhatsAppBot, 5000); }
}

app.get("/", (req, res) => {
  if (isConnected) {
    res.send(`<div style="font-family:sans-serif;text-align:center;margin-top:60px;"><h1 style="color:green;">✅ Marg Sutra WhatsApp (150-625-0029) Connected & Live!</h1><p>24x7 सक्रिय है और डॉक्यूमेंट 9782935829 पर फॉरवर्ड हो रहे हैं।</p></div>`);
  } else if (latestQR) {
    res.send(`<div style="font-family:sans-serif;text-align:center;margin-top:40px;"><h2>WhatsApp Business से QR स्कैन करें</h2><img src="${latestQR}" style="width:300px;height:300px;border:2px solid #333;padding:10px;" /><script>setTimeout(() => location.reload(), 15000);</script></div>`);
  } else {
    res.send(`<div style="font-family:sans-serif;text-align:center;margin-top:60px;"><h2>⏳ QR तैयार हो रहा है... 5 सेकंड रुकें।</h2><p>${lastError}</p><script>setTimeout(() => location.reload(), 5000);</script></div>`);
  }
});

app.listen(PORT, () => { console.log(`Running on ${PORT}`); startWhatsAppBot(); });
