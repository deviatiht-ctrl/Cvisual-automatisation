import { isJidBroadcast, isJidStatusBroadcast, jidNormalizedUser } from '@whiskeysockets/baileys';
import { db } from '../database.js';

// Cache message IDs processed within the last few minutes to prevent any duplicate replies
const processedMessageIds = new Set();

// Anti-spam debounce per sender: senderPhone -> timestamp (ms)
const senderCooldowns = new Map();

// Multi-turn conversation memory per phone: senderPhone -> [{ role: 'user'|'model', text }]
const conversationMemory = new Map();

// Human takeover tracker: senderPhone -> timestamp (ms) when a human manager sent a message to this client
export const humanActiveChats = new Map();

// Track message IDs sent programmatically by this bot server to prevent self-takeover
export const botSentMessageIds = new Set();

// Track recent message text snippets and recipient timestamps sent by bot to eliminate false human takeovers
export const botSentTextHashes = new Set();
export const botLastSentToPhone = new Map();

export function recordBotOutgoingMessage(phone, text, msgId = null) {
  if (msgId) botSentMessageIds.add(msgId);
  if (phone) {
    const clean = String(phone).replace(/\D/g, '');
    botLastSentToPhone.set(clean, Date.now());
  }
  if (text) {
    const snippet = text.trim().slice(0, 40).toLowerCase();
    botSentTextHashes.add(snippet);
    if (botSentTextHashes.size > 2000) {
      const first = botSentTextHashes.values().next().value;
      botSentTextHashes.delete(first);
    }
  }
}

// Ring buffer of recent auto-reply actions & decisions for live diagnostics
export const recentAutoReplyEvents = [];

export function logAutoReplyEvent(evt) {
  recentAutoReplyEvents.unshift({
    timestamp: new Date().toISOString(),
    ...evt
  });
  if (recentAutoReplyEvents.length > 80) recentAutoReplyEvents.pop();
}

export function clearHumanActiveChats() {
  humanActiveChats.clear();
}

// Candidate Gemini models with automatic failover (handles 429 quota exhaustion gracefully)
const GEMINI_MODELS = [
  'gemini-3-flash-preview',
  'gemini-flash-latest',
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite'
];

/**
 * Helper to determine if a message is from a WhatsApp Group, Community, Channel or Status.
 * Strictly isolates and protects 1-to-1 client chats.
 */
export function isGroupOrBroadcastMessage(msg) {
  if (!msg || !msg.key) return true;

  // 1. In WhatsApp Baileys, 'participant' is ONLY present in group / community messages
  if (msg.key.participant) return true;

  const rawJid = msg.key.remoteJid || '';
  if (!rawJid) return true;

  // 2. Reject all known group/broadcast JID patterns
  if (
    rawJid.endsWith('@g.us') ||
    rawJid.endsWith('@broadcast') ||
    rawJid.endsWith('@newsletter') ||
    rawJid.includes('@temp') ||
    isJidBroadcast(rawJid) ||
    isJidStatusBroadcast(rawJid)
  ) {
    return true;
  }

  // 3. Must be a direct individual client JID (@s.whatsapp.net or @lid)
  const isDirectClient = rawJid.endsWith('@s.whatsapp.net') || rawJid.endsWith('@lid');
  if (!isDirectClient) {
    return true;
  }

  return false;
}

// Helper to extract clean text from any Baileys message proto
export function extractMessageText(messageObj) {
  if (!messageObj) return '';
  if (typeof messageObj.conversation === 'string') return messageObj.conversation;
  if (messageObj.extendedTextMessage?.text) return messageObj.extendedTextMessage.text;
  if (messageObj.imageMessage?.caption) return messageObj.imageMessage.caption;
  if (messageObj.videoMessage?.caption) return messageObj.videoMessage.caption;
  if (messageObj.documentMessage?.caption) return messageObj.documentMessage.caption;
  if (messageObj.buttonsResponseMessage?.selectedDisplayText) {
    return messageObj.buttonsResponseMessage.selectedDisplayText;
  }
  if (messageObj.templateButtonReplyMessage?.selectedId) {
    return messageObj.templateButtonReplyMessage.selectedId;
  }
  return '';
}

/**
 * Helper to determine current time & appropriate greeting in Haiti (America/Port-au-Prince, UTC-5).
 * Morning (05h00 - 11h59) -> "Bonjou" / "Bonjour"
 * Afternoon / Evening (12h00 - 04h59) -> "Bonswa" / "Bonsoir"
 */
export function getHaitiTimeContext() {
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Port-au-Prince',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false
    });
    const parts = formatter.formatToParts(now);
    const hourPart = parts.find(p => p.type === 'hour')?.value;
    const minutePart = parts.find(p => p.type === 'minute')?.value;
    const hour = parseInt(hourPart, 10);
    const isMorning = hour >= 5 && hour < 12; // 05h00 -> 11h59
    return {
      hour,
      minute: parseInt(minutePart, 10),
      isMorning,
      timeString: `${String(hour).padStart(2, '0')}h${minutePart || '00'}`,
      creoleGreeting: isMorning ? 'Bonjou' : 'Bonswa',
      frenchGreeting: isMorning ? 'Bonjour' : 'Bonsoir'
    };
  } catch (e) {
    const utcHour = new Date().getUTCHours();
    const haitiHour = (utcHour - 5 + 24) % 24;
    const isMorning = haitiHour >= 5 && haitiHour < 12;
    return {
      hour: haitiHour,
      minute: 0,
      isMorning,
      timeString: `${String(haitiHour).padStart(2, '0')}h00`,
      creoleGreeting: isMorning ? 'Bonjou' : 'Bonswa',
      frenchGreeting: isMorning ? 'Bonjour' : 'Bonsoir'
    };
  }
}

/**
 * Closure & Courtesy acknowledgment patterns that should NOT trigger a reply.
 * (e.g. "ok merci", "mèsi", "d'accord", "bonne journée", "bye", emojis alone, etc.)
 */
const CLOSURE_PATTERNS = [
  /^(ok\s+)?(merci|m[eè]si|thanks)(\s+(beaucoup|anpil|anpil\s+wi))?[\s!.]*$/i,
  /^(ok|d['’]?accord|dak[oò]r?|c['’]?est\s+not[eé]|se\s+not[eé]|parfait|super|tr[eè]s\s+bien)[\s!.]*$/i,
  /^(bonne?\s+(journ[eé]e|soir[eé]e|apr[eè]s-midi)|[aà]\s+bient[oô]t|au\s+revoir|bye|tchao)[\s!.]*$/i,
  /^(pa\s+gen\s+pwobl[eè]m|de\s+rien|avec\s+plaisir|pas\s+de\s+quoi)[\s!.]*$/i,
  /^(d['’]?accord\s+merci|ok\s+m[eè]si|m[eè]si\s+oumenm|merci\s+[aà]\s+vous)[\s!.]*$/i,
  /^[\p{Emoji}\s!.]+$/u
];

export function isClosureOrNoReplyNeeded(text) {
  if (!text) return true;
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  return CLOSURE_PATTERNS.some(p => p.test(trimmed));
}

/**
 * Default Built-in Concierge Configuration for DALIGHT (Line #3)
 * Exported for backwards-compatibility with api/routes.js
 */
export const DALIGHT_CONCIERGE_CONFIG = {
  business_name: 'DALIGHT Head Spa & Bien-Etre',
  alert_phone: '50947477221',
  booking_url: 'https://dalightbeauty.com/pages/reservation-v2.html',
  booking_keywords: [
    'randevou', 'rdv', 'rezerve', 'rezève', 'rezèv', 'reserv', 'plas', 'disponib', 'pale ak moun', 'humain', 'vle vin', 'prendre rdv', 'reserver'
  ],
  buildBookingReply: () => {
    return (
      `Bonjour et bienvenue chez DALIGHT ! ✨\n\n` +
      `Pour planifier votre soin chez DALIGHT :\n\n` +
      `1️⃣ Rendez-vous sur notre plateforme officielle :\n` +
      `👉 https://dalightbeauty.com/pages/reservation-v2.html\n\n` +
      `2️⃣ Choisissez votre soin, praticienne, date et heure.\n` +
      `3️⃣ Validez votre créneau avec un acompte de 50% (MonCash, NatCash ou Virement au +509 4747-7221).\n\n` +
      `🔔 Notre responsable a également reçu votre demande et peut prendre le relais ici même d'un instant à l'autre !`
    );
  },
  buildGeneralReply: () => {
    return (
      `Bonjour ! Bienvenue chez DALIGHT Head Spa & Bien-Être.\n\n` +
      `Tous les jours de 07h00 à 17h00 (7j/7).\n` +
      `Site web : https://dalightbeauty.com\n` +
      `Adresse : Delmas 65, Rue Faustin Premier / Rue Durandisse #10.\n` +
      `Réservation : https://dalightbeauty.com/pages/reservation-v2.html\n\n` +
      `Comment puis-je vous aider aujourd'hui ?`
    );
  },
  buildAlertMessage: (senderPhone, text) => {
    return (
      `🚨 *ALERTE DALIGHT — INTENTION DE RDV DÉTECTÉE* 🌿\n\n` +
      `👤 *Client :* +${senderPhone}\n` +
      `💬 *Message :* « ${text} »\n` +
      `👉 *Répondre :* https://wa.me/${senderPhone}`
    );
  }
};

// ----------------------------------------------------
// DALIGHT LIVE SUPABASE SYNCHRONIZATION & GEMINI AI
// ----------------------------------------------------
const DALIGHT_SUPABASE_URL = 'https://rbwoiejztrkghfkpxquo.supabase.co';
const DALIGHT_SUPABASE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJid29pZWp6dHJrZ2hma3B4cXVvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzYyMDI1OTcsImV4cCI6MjA5MTc3ODU5N30.4NnApWYerIEcS8IBixBdsVHSgTUDO4OTTi6fSxdxu_U';

let cachedServices = null;
let lastServicesFetch = 0;
let cachedGeminiKey = process.env.GEMINI_API_KEY || '';
let lastKeyFetch = 0;

async function getLiveDalightServices() {
  const now = Date.now();
  if (cachedServices && now - lastServicesFetch < 45000) {
    return cachedServices;
  }
  try {
    const res = await fetch(`${DALIGHT_SUPABASE_URL}/rest/v1/services?select=name,price_htg,price_usd,duration,category,description&is_active=eq.true&order=sort_order.asc`, {
      headers: {
        apikey: DALIGHT_SUPABASE_ANON,
        Authorization: `Bearer ${DALIGHT_SUPABASE_ANON}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length) {
        cachedServices = data;
        lastServicesFetch = now;
        return cachedServices;
      }
    }
  } catch (err) {
    console.warn('[AutoReply DALIGHT] Live services fetch error:', err.message);
  }
  return cachedServices || [];
}

let cachedGeminiConfig = null;
let lastConfigFetch = 0;

export async function getDalightGeminiConfig() {
  const now = Date.now();
  // Fast 5-second cache to react immediately when toggled in DALIGHT Admin
  if (cachedGeminiConfig && (now - lastConfigFetch < 5000)) {
    return cachedGeminiConfig;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(`${DALIGHT_SUPABASE_URL}/rest/v1/settings?key=eq.gemini_config`, {
      headers: {
        apikey: DALIGHT_SUPABASE_ANON,
        Authorization: `Bearer ${DALIGHT_SUPABASE_ANON}`
      },
      signal: controller.signal
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        const val = typeof data[0].value === 'string' ? JSON.parse(data[0].value) : (data[0].value || {});
        cachedGeminiConfig = val;
        lastConfigFetch = now;
        if (val.api_key) cachedGeminiKey = val.api_key;
        return cachedGeminiConfig;
      }
    }
  } catch (err) {
    console.warn('[AutoReply DALIGHT] Gemini config live fetch error:', err.message);
  }
  return cachedGeminiConfig || {};
}

async function getDalightGeminiKey() {
  const cfg = await getDalightGeminiConfig();
  if (cfg?.api_key) return cfg.api_key;
  return process.env.GEMINI_API_KEY || '';
}

export function formatForWhatsApp(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*(.*?)\*\*/g, '*$1*')
    .replace(/```[\s\S]*?```/g, (match) => match.replace(/```[a-z]*\n?/gi, '').replace(/```/g, ''))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-+]\s+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\*\*/g, '*')
    .trim();
  return out;
}

function detectBookingIntent(message) {
  if (!message || typeof message !== 'string') return false;
  const m = message.toLowerCase();
  const keywords = [
    'randevou', 'rdv', 'rezerve', 'rezève', 'rezèv', 'reserv', 'plas', 'disponib',
    'vle vin', 'ta renmen vin', 'vin jodi', 'vin demen', 'ede m rezerve', 'pou demen', 'pou jodi',
    'non mwen se', 'm rele', 'nom:', 'nom :', 'email', '@',
    'samdi', 'dimanch', 'lendi', 'madi', 'mèkredi', 'jedi', 'vandredi',
    'je voudrais reserver', 'je veux reserver', 'prendre rendez-vous', 'bloquer mon creneau'
  ];
  return keywords.some(k => m.includes(k));
}

function detectEscalationIntent(message) {
  if (!message || typeof message !== 'string') return false;
  const m = message.toLowerCase();
  const escalationKeywords = [
    'pale ak moun', 'pale ak yon moun', 'pale ak responsab', 'pale ak responsable',
    'moun reyel', 'moun reyèl', 'humain', 'un humain', 'responsable', 'responsab', 'manager', 'direktè',
    'reclamation', 'reklamasyon', 'plent', 'remboursement', 'ranbouse', 'ranbousman', 'pwoblem', 'problème',
    'eske gen moun', 'eske gen yon responsab'
  ];
  return escalationKeywords.some(k => m.includes(k));
}

function detectPricingInquiry(message) {
  if (!message || typeof message !== 'string') return false;
  const m = message.toLowerCase();
  const pricingKeywords = [
    'pri', 'prix', 'konbyen', 'combien', 'tarif', 'tarifs', 'koute', 'coûte', 'cout', 'coût',
    'katalòg', 'katalog', 'catalogue', 'lis pri', 'liste des prix', 'brochure', 'menu', 'forfait', 'forfaits',
    'head spa', 'massage', 'masaj', 'combo', 'swen', 'soin'
  ];
  return pricingKeywords.some(k => m.includes(k));
}

/**
 * Generates an intelligent, natural human-like response for DALIGHT customers
 * Returns null if no reply is needed (silence for closure/irrelevant messages)
 */
async function generateDalightAiResponse(senderPhone, userText) {
  const trimmed = userText.trim();
  const lower = trimmed.toLowerCase();
  const haitiTime = getHaitiTimeContext();

  const dalightConfig = await getDalightGeminiConfig();
  const langPref = dalightConfig?.language || 'auto';

  // 1. FILTER: Polite closures or acknowledgments -> DO NOT REPLY (remain silent)
  if (isClosureOrNoReplyNeeded(trimmed)) {
    console.log(`[AutoReply Concierge] Closure / acknowledgment detected from +${senderPhone} ("${trimmed}") -> SILENCE.`);
    return null;
  }

  // 2. Fast path for standalone greetings (under 10ms response time) - Chaleureux, 100% Humain, Heure d'Haïti
  const isOnlyGreeting = /^(bonjour|bonjou|salut|hello|hi|bonswa|bonsoir|hey|alo|allo|sak pase|koman ou ye|kòman ou ye)[\s!\.]*$/i.test(trimmed);
  if (isOnlyGreeting) {
    const isExplicitBonswa = lower.startsWith('bonswa') || lower.startsWith('bonsoir');
    const isExplicitBonjou = lower.startsWith('bonjou') || lower.startsWith('bonjour');
    const isBonswa = isExplicitBonswa || (!isExplicitBonjou && !haitiTime.isMorning);

    let greetingReply = '';
    if (langPref === 'fr' || (langPref === 'auto' && (lower.startsWith('bonjour') || lower.startsWith('bonsoir') || lower.startsWith('salut')))) {
      const salutWord = isBonswa ? "Bonsoir" : "Bonjour";
      greetingReply = `${salutWord} et bienvenue chez *DALIGHT*, votre sanctuaire de bien-être à Delmas 65.\n\nComment pouvons-nous vous accompagner aujourd'hui ? Aimeriez-vous découvrir nos rituels de *Head Spa Japonais*, nos *Massages relaxants*, nos *Combos*, ou souhaitez-vous réserver votre moment de détente ?`;
    } else {
      const salutWord = isBonswa ? "Bonswa" : "Bonjou";
      greetingReply = `${salutWord} ! Se yon vrè plezi pou nou akeyi w nan *DALIGHT*, sanktiyè detant ak byennèt ou nan Delmas 65.\n\nKouman nou ka akonpaye w jodi a ? Èske w ta renmen dekouvri swen nou yo tankou *Head Spa Japonè*, *Masaj kò relaxant*, oswa èske se yon randevou ou ta renmen planifye ?`;
    }
    
    // Store in history
    const h = conversationMemory.get(senderPhone) || [];
    h.push({ role: 'user', text: trimmed });
    h.push({ role: 'assistant', text: greetingReply });
    if (h.length > 10) h.splice(0, h.length - 10);
    conversationMemory.set(senderPhone, h);

    return {
      text: formatForWhatsApp(greetingReply),
      isBookingIntent: false,
      isEscalation: false
    };
  }

  // Get live services from Supabase with detailed inclusions
  const services = await getLiveDalightServices();
  let servicesFormatted = "";
  if (services && services.length) {
    const featuredList = services.filter(s => s.description && s.description.trim());
    const listToUse = featuredList.length >= 6 ? featuredList : services;
    servicesFormatted = listToUse.map(s => {
      const dur = s.duration ? (' (' + s.duration + (String(s.duration).includes('min') || String(s.duration).includes('séance') || String(s.duration).includes('h') ? '' : ' min') + ')') : '';
      const price = s.price_htg ? (Number(s.price_htg).toLocaleString('fr-FR') + ' HTG') : (s.price_usd ? (s.price_usd + ' USD') : '');
      const desc = s.description ? ('\n  Ce qui est inclus dans le soin : ' + s.description.trim().replace(/\n+/g, ' — ')) : '';
      return '• *' + s.name + '*' + dur + ' — ' + price + desc;
    }).join('\n\n');
  }

  if (!servicesFormatted) {
    servicesFormatted = 
      "• *Silver Package Head Spa* (60 min) — 5 000 HTG (Duo : 9 000 HTG)\n  Ce qui est inclus dans le soin : Analyse personnalisée du cuir chevelu, hydrothérapie japonaise, massage relaxant de la tête jusqu'au cou pour dénouer les tensions, coiffure protectrice simple ou mise en rouleaux, avec Thé ou Café offert.\n\n" +
      "• *Golden Head Spa* (60 min) — 7 000 HTG (Duo : 12 000 HTG)\n  Ce qui est inclus dans le soin : Analyse approfondie du cuir chevelu, masque capillaire traitant, grand massage relaxant du corps entier, coiffure protectrice, accompagné d'un verre de Vin, Thé ou Café au choix.\n\n" +
      "• *Diamond Head Spa* (60 min) — 10 000 HTG\n  Ce qui est inclus dans le soin : Le soin suprême d'hydrothérapie japonaise, analyse approfondie, masque capillaire d'exception, grand massage relaxant du corps entier, coiffure extra au choix, avec Vin fin, Thé ou Café.\n\n" +
      "• *Silver Head Spa Dreadlocks* (60 min) — 6 000 HTG (Duo : 10 000 HTG)\n  Ce qui est inclus dans le soin : Soin ciblé et hygiène du cuir chevelu pour dreadlocks, analyse, massage apaisant tête et nuque, séchage professionnel soigné.\n\n" +
      "• *Combo 1* (2h 30min) — 12 000 HTG\n  Ce qui est inclus : Facial, Head Spa, Coiffure protectrice, Massage relaxant, Bain moussant.\n\n" +
      "• *Combo 2* (2h 30min) — 12 000 HTG\n  Ce qui est inclus : Facial, Manucure, Pédicure, Massage relaxant, Bain moussant.\n\n" +
      "• *Combo 3* (3h 30min) — 15 000 HTG\n  Ce qui est inclus : Head Spa, Facial, Manucure, Pédicure spa, Massage relaxant.\n\n" +
      "• *Massage relaxant Silver package* (45 min) — 10 000 HTG (Duo : 15 000 HTG)\n  Ce qui est inclus dans le soin : Bain moussant relaxant, Thé ou Café de bienvenue, massage relaxant complet du corps.\n\n" +
      "• *Massage relaxant Golden* (45 min) — 12 000 HTG (Duo : 20 000 HTG)\n  Ce qui est inclus dans le soin : Bain moussant aux senteurs apaisantes, verre de Vin, plateau de charcuterie gourmand, massage relaxant complet du corps.\n\n" +
      "• *Massage relaxant Diamond* (45 min) — 15 000 HTG (Duo : 25 000 HTG)\n  Ce qui est inclus dans le soin : Gâteau d'anniversaire / célébration, bain moussant d'exception, Vin ou Champagne, plateau de charcuterie raffiné, massage relaxant complet du corps.\n\n" +
      "• *Wood Thérapie* (60 min) — 5 000 HTG (Cures : 3 séances à 12 000 HTG, 6 séances à 18 000 HTG, 10 séances à 25 000 HTG)\n  Ce qui est inclus dans le soin : Sculpture corporelle aux instruments en bois précieux pour drainer, remodeler et tonifier la silhouette.";
  }

  let langDirective = "";
  if (langPref === 'ht') {
    langDirective = "RÈGLE LINGUISTIQUE STRICTE : Tu dois répondre EXCLUSIVEMENT en Créole Haïtien (Kreyòl). Même si le client écrit en français, réponds avec chaleur et élégance en Créole Haïtien.";
  } else if (langPref === 'fr') {
    langDirective = "RÈGLE LINGUISTIQUE STRICTE : Tu dois répondre EXCLUSIVEMENT en Français. Même si le client écrit en créole, réponds avec distinction et courtoisie en Français.";
  } else {
    langDirective = "RÈGLE LINGUISTIQUE : Adapte-toi naturellement à la langue du client. S'il écrit en Créole Haïtien, réponds en Créole Haïtien. S'il écrit en Français, réponds en Français.";
  }

  const systemInstruction = `Tu es le Concierge d'accueil officiel et attentionné de "DALIGHT" sur WhatsApp (ne dis jamais "DALIGHT HEAD SPA", dis toujours uniquement "DALIGHT").
DALIGHT est un sanctuaire de bien-être haut de gamme situé à Delmas 65, Rue Faustin Premier / Rue Durandisse #10, Port-au-Prince, Haïti.
HORAIRES OFFICIELS : Tous les jours (Lundi au Dimanche, 7j/7) de 07h00 à 17h00 (7h du matin à 5h de l'après-midi).
TÉLÉPHONE / MONCASH / NATCASH DU SALON : +509 4747-7221.
LIEN OFFICIEL DE RÉSERVATION : https://dalightbeauty.com/pages/reservation-v2.html

HEURE ACTUELLE EN HAÏTI (Port-au-Prince, UTC-5) : ${haitiTime.timeString} (${haitiTime.isMorning ? 'MATIN' : 'APRÈS-MIDI / SOIR'}).
SALUTATION EXACTE SELON L'HEURE LOCALE :
- En créole : "${haitiTime.creoleGreeting} !"
- En français : "${haitiTime.frenchGreeting} !"
RÈGLES STRICTES DE SALUTATION :
- Si l'heure en Haïti est le matin (05h00 à 11h59) : utilise OBLIGATOIREMENT "Bonjou !" ou "Bonjour !". INTERDICTION de dire Bonsoir le matin !
- Si l'heure en Haïti est l'après-midi ou le soir (12h00 à 04h59 du matin) : utilise OBLIGATOIREMENT "Bonswa !" ou "Bonsoir !". INTERDICTION de dire Bonjour l'après-midi ou le soir !
- Si le client a lui-même dit "Bonswa" ou "Bonsoir", réponds "Bonswa !" ou "Bonsoir !". Si le client a dit "Bonjou" ou "Bonjour", réponds "Bonjou !" ou "Bonjour !".

RÈGLE STRICTE SUR L'IDENTITÉ :
- NE DONNE AUCUN PRÉNOM PERSONNEL (LE NOM "Florence" EST TOTALEMENT PROSCRIT).
- Tu t'exprimes chaleureusement au nom de la maison DALIGHT : "nou menm nan DALIGHT", "nou kontan akeyi w", "l'équipe DALIGHT".

${langDirective}

DIRECTIVES FONDAMENTALES — STYLE 100% HUMAIN, CHALEUREUX ET ROUTAGE STRICT DES SÉANCES :
1. PARLE COMME UN VRAI HUMAIN BIENVEILLANT :
   - Prends ton temps ("pran san w pou w reponn"), sois accueillant, doux, distingué et à l'écoute, comme une véritable hôtesse d'un spa de luxe à Delmas 65.
   - Ne sois JAMAIS sec, robotique ni froid.

2. LOGIQUE CONVERSATIONNELLE & ROUTAGE PRÉCIS DES SÉANCES (ZÉRO MÉLANGE NI HORS-SUJET) :
   - Écoute attentivement ce que le client demande :

   A) SI LE CLIENT PARLE DE MASSAGE ("masaj", "massage", "detant kò", "massage relaxant") :
      -> Réponds UNIQUEMENT ET STRICTEMENT sur les MASSAGES !
      -> NE PARLE SURTOUT PAS DE HEAD SPA ! C'est une grave faute de proposer du Head Spa quand le client demande un massage.
      Détaille chaleureusement nos forfaits de massages du corps avec ce qui est inclus :
      • *Silver Package Massage* (45 min) — *10 000 HTG* (Duo : 15 000 HTG) : Bain moussant chaud relaxant, thé ou café délicatement servi, massage relaxant complet du corps pour dénouer les tensions.
      • *Golden Package Massage* (45 min) — *12 000 HTG* (Duo : 20 000 HTG) : Bain moussant parfumé, verre de vin fin, délicieux plateau de charcuterie gourmand, grand massage relaxant complet du corps.
      • *Diamond Package Massage* (45 min) — *15 000 HTG* (Duo : 25 000 HTG) : Expérience festive de célébration avec gâteau d'anniversaire, vin ou champagne, bain moussant d'exception, plateau de charcuterie raffiné et grand massage relaxant complet.
      Demande poliment : "Lequel de ces massages relaxants vous ferait le plus grand bien ?" (ou en créole selon la langue).

   B) SI LE CLIENT PARLE DE HEAD SPA ("head spa", "swen cheve", "tèt", "cuir chevelu", "hydrothérapie", "locks", "dreadlocks") :
      -> Réponds UNIQUEMENT ET STRICTEMENT sur le HEAD SPA JAPONAIS !
      -> NE PARLE PAS de massages corporels s'il n'a demandé que le Head Spa !
      Détaille chaleureusement nos rituels Head Spa et leurs inclusions :
      • *Silver Package Head Spa* (60 min) — *5 000 HTG* (Duo : 9 000 HTG) : Analyse personnalisée du cuir chevelu au microscope, cascade d'hydrothérapie japonaise, massage relaxant tête et nuque, coiffure protectrice simple ou mise en rouleaux, thé ou café offert.
      • *Golden Head Spa* (60 min) — *7 000 HTG* (Duo : 12 000 HTG) : Analyse approfondie, masque capillaire traitant en profondeur, grand massage relaxant corps entier, coiffure protectrice, verre de vin, thé ou café.
      • *Diamond Head Spa* (60 min) — *10 000 HTG* : Rituel suprême d'hydrothérapie japonaise, masque réparateur d'exception, grand massage relaxant corps entier, coiffure extra au choix, vin fin, thé ou café.
      • *Silver Head Spa Dreadlocks* (60 min) — *6 000 HTG* (Duo : 10 000 HTG) : Soin nettoyant assainissant spécifique locks, massage crânien et séchage soigné.
      Demande poliment : "Lequel de ces rituels Head Spa aimeriez-vous vivre ?"

   C) SI LE CLIENT PARLE DE COMBOS ("combo", "combinaison", "fòmil konplè") :
      -> Réponds UNIQUEMENT sur les COMBOS avec leurs inclusions :
      • *Combo 1* (2h 30min) — *12 000 HTG* : Facial, Head Spa, Coiffure protectrice, Massage relaxant, Bain moussant.
      • *Combo 2* (2h 30min) — *12 000 HTG* : Facial, Manucure, Pédicure, Massage relaxant, Bain moussant.
      • *Combo 3* (3h 30min) — *15 000 HTG* : Head Spa, Facial, Manucure, Pédicure spa, Massage relaxant.

   D) SI LE CLIENT POSE UNE QUESTION GÉNÉRALE SANS PRÉCISER DE SOIN ("ki sèvis nou genyen ?", "quels sont vos tarifs ?") :
      -> Présente de manière aérée et concise un aperçu des 3 grands rituels :
        • *Head Spa Japonais* (dès 5 000 HTG) : Soin profond du cuir chevelu, cascade d'hydrothérapie japonaise, massage crânien et nuque.
        • *Massages relaxants du corps* (dès 10 000 HTG) : Bain moussant chaud, boissons fines/charcuterie, grand massage relaxant complet.
        • *Combos Détente Totale* (dès 12 000 HTG) : Alliances de soins visage, manucure/pédicure, massage et bain.
      Demande poliment : "Quelle catégorie de soin vous attire le plus aujourd'hui ?"

3. RÈGLE D'OR EN CAS DE QUESTION INCOMPRISE OU COMPLEXE :
   - Si le client pose une question hors catalogue, bizarre, médicale, une réclamation ou demande une remise spéciale :
     Ne jamais inventer. Dis poliment de patienter :
     "Mèsi anpil pou kesyon ou an ! Pou nou ka ba ou enfòmasyon ki pi egzat la, tanpri pran yon ti pasyans : mwen transmèt mesaj ou a bay responsab nou an ki pral pran relè a epi reponn ou dirèkteman la a sou WhatsApp."
     Mets la balise [ALERT_RESPONSABLE] dans la réponse.
4. FORMATAGE WHATSAPP :
   - Texte en gras avec UNE SEULE ÉTOILE (*texte*). JAMAIS deux étoiles (**texte**).
   - Utilise de jolies puces (•).
5. ACCOMPAGNEMENT RDV :
   - Demande nom, prénom, soin souhaité, date et heure. Rappelle l'acompte de 50% par MonCash/NatCash au +509 4747-7221. Mets la balise [ALERT_RDV].`;

  // Multi-turn history
  const history = conversationMemory.get(senderPhone) || [];

  const geminiKey = await getDalightGeminiKey();
  if (geminiKey) {
    const contents = [];
    history.slice(-6).forEach(h => {
      contents.push({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.text }]
      });
    });
    contents.push({
      role: 'user',
      parts: [{ text: trimmed }]
    });

    for (const modelName of GEMINI_MODELS) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${geminiKey}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents,
            systemInstruction: { parts: [{ text: systemInstruction }] },
            generationConfig: {
              maxOutputTokens: 2048,
              temperature: 0.35
            }
          })
        });

        if (res.ok) {
          const data = await res.json();
          let reply = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();

          if (!reply || reply.includes('[SILENCE]') || reply.trim().length === 0) {
            console.log(`[AutoReply Concierge] (${modelName}) returned [SILENCE] for +${senderPhone} -> no reply.`);
            return null;
          }

          const hasBookingAlertTag = reply.includes('[ALERT_RDV]');
          const hasEscalationTag = reply.includes('[ALERT_RESPONSABLE]');
          reply = reply.replace(/\[ALERT_RDV\]/g, '').replace(/\[ALERT_RESPONSABLE\]/g, '').trim();

          // Formater pour WhatsApp (retire tout **)
          reply = formatForWhatsApp(reply);

          // Record in conversation history
          history.push({ role: 'user', text: trimmed });
          history.push({ role: 'assistant', text: reply });
          if (history.length > 10) history.splice(0, history.length - 10);
          conversationMemory.set(senderPhone, history);

          return {
            text: reply,
            isBookingIntent: hasBookingAlertTag,
            isEscalation: hasEscalationTag
          };
        } else {
          console.warn(`[AutoReply DALIGHT] Model ${modelName} returned HTTP ${res.status}, trying next model...`);
        }
      } catch (callErr) {
        console.warn(`[AutoReply DALIGHT] Call error on ${modelName}:`, callErr.message);
      }
    }
  }

  // 🌟 INTELLIGENT RICH LOCAL FALLBACK (100% CONFORME AU SITE ET DÉTAILLÉ)
  const isEscalation = detectEscalationIntent(lower);
  const isBooking = detectBookingIntent(lower);
  const isPricing = detectPricingInquiry(lower);

  const isMassage = lower.includes('massage') || lower.includes('masaj') || lower.includes('detant kò') || lower.includes('detant ko');
  const isHeadSpa = lower.includes('head spa') || lower.includes('headspa') || lower.includes('cheve') || lower.includes('tèt') || lower.includes('locks') || lower.includes('dread');
  const isCombo = lower.includes('combo') || lower.includes('fòmil') || lower.includes('formule');

  const isKreyol = langPref === 'ht' || (langPref === 'auto' && (lower.includes('kisa') || lower.includes('konbyen') || lower.includes('ki') || lower.includes('nou') || lower.includes('kote') || lower.includes('sevis') || lower.includes('sèvis') || lower.includes('bonjou') || lower.includes('bonswa')));

  const isExplicitBonswa = lower.includes('bonswa') || lower.includes('bonsoir');
  const isExplicitBonjou = lower.includes('bonjou') || lower.includes('bonjour');
  const isBonswa = isExplicitBonswa || (!isExplicitBonjou && !haitiTime.isMorning);
  const salut = isKreyol
    ? (isBonswa ? "Bonswa ak byenvini nan *DALIGHT* !" : "Bonjou ak byenvini nan *DALIGHT* !")
    : (isBonswa ? "Bonsoir et bienvenue chez *DALIGHT* !" : "Bonjour et bienvenue chez *DALIGHT* !");

  let fallback = '';

  if (isEscalation) {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Mèsi anpil pou mesaj ou an ! Pou nou ka ba w repons ki pi egzat ak pèsonalize a, tanpri pran yon ti pasyans :\n\n" +
        "Mwen transmèt mesaj ou a bay responsab nou an ki pral pran relè a epi reponn ou dirèkteman la a sou WhatsApp."
      : salut + "\n\n" +
        "Je vous remercie pour votre message ! Afin de vous apporter la réponse la plus précise et personnalisée, je vous prie de patienter un court instant :\n\n" +
        "Je transmets immédiatement votre demande à notre responsable qui va prendre le relais et vous répondre personnellement ici même sur WhatsApp.";
  } else if (lower.includes('kote') || lower.includes('adrès') || lower.includes('adres') || lower.includes('adresse') || lower.includes('localisation') || lower.includes('situé') || lower.includes('horaire') || lower.includes('heure') || lower.includes('kote nou ye')) {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Se yon vrè plezi pou nou akeyi w nan enstiti nou an :\n\n" +
        "📍 *Adrès Nou :*\n" +
        "Delmas 65, Rue Faustin Premier / Rue Durandisse #10, Pòtoprens, Ayiti.\n" +
        "*(Yon espas trankil, elegant ak sekirize avèk pakin prive pou kliyan nou yo).*\n\n" +
        "⏰ *Lè Nou Louvri :*\n" +
        "Nou louvri *chak jou (Lendi rive Dimanch, 7j/7) soti 07h00 nan maten rive 17h00 nan aprè-midi*.\n\n" +
        "Ki jou ak ki lè ou ta renmen pase vizite nou ?"
      : salut + "\n\n" +
        "C'est avec grand plaisir que nous vous accueillons dans notre institut :\n\n" +
        "📍 *Notre Adresse :*\n" +
        "Delmas 65, Rue Faustin Premier / Rue Durandisse #10, Port-au-Prince, Haïti.\n" +
        "*(Un cadre paisible, élégant et sécurisé avec un parking privé réservé à notre clientèle).*\n\n" +
        "⏰ *Nos Horaires d'Ouverture :*\n" +
        "Nous sommes ouverts *tous les jours (Lundi au Dimanche, 7j/7) de 07h00 à 17h00*.\n\n" +
        "Quel jour et quelle heure vous conviendraient le mieux pour votre venue ?";
  } else if (isMassage) {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Men tout detay pou fòmil *Masaj Kò Relaxant* nou yo nan *DALIGHT* :\n\n" +
        "• *Silver Package Massage* (45 min) — *10 000 HTG* (Duo : 15 000 HTG)\n" +
        "  _Sa ki ladan l : Bèl beny mous cho ki retire tout estrès, te oswa kafe byen sèvi, gran masaj detant sou tout kò pou libere tansyon misk ou._\n\n" +
        "• *Golden Package Massage* (45 min) — *12 000 HTG* (Duo : 20 000 HTG)\n" +
        "  _Sa ki ladan l : Beny mous santi bon, vè diven fin, bèl plato charcuterie apetisan, gran masaj detant sou tout kò._\n\n" +
        "• *Diamond Package Massage* (45 min) — *15 000 HTG* (Duo : 25 000 HTG)\n" +
        "  _Sa ki ladan l : Fòmil selebrasyon wayal ak gato, diven oswa chanpay, beny mous, plato charcuterie raffiné ak gran masaj detant tout kò._\n\n" +
        "Kilès nan masaj sa yo ou ta renmen chwazi ?"
      : salut + "\n\n" +
        "Voici le détail de nos forfaits pour les *Massages relaxants du corps* chez DALIGHT :\n\n" +
        "• *Silver Package* (45 min) — *10 000 HTG* (Duo : 15 000 HTG)\n" +
        "  _Inclus : Bain moussant chaud et relaxant, Thé ou Café délicatement servi, massage relaxant complet du corps pour libérer le stress._\n\n" +
        "• *Golden Package* (45 min) — *12 000 HTG* (Duo : 20 000 HTG)\n" +
        "  _Inclus : Bain moussant parfumé, verre de vin fin, délicieux plateau de charcuterie, grand massage relaxant complet du corps._\n\n" +
        "• *Diamond Package* (45 min) — *15 000 HTG* (Duo : 25 000 HTG)\n" +
        "  _Inclus : Formule festive royale pour anniversaire ou célébration avec gâteau gourmand, vin ou champagne, bain moussant, plateau de charcuterie et grand massage relaxant complet._\n\n" +
        "Lequel de ces massages relaxants vous ferait le plus grand bien ?";
  } else if (isHeadSpa) {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Men tout detay sou rituèl *Head Spa Japonè* nou yo nan *DALIGHT* :\n\n" +
        "• *Silver Package Head Spa* (60 min) — *5 000 HTG* (Duo : 9 000 HTG)\n" +
        "  _Sa ki ladan l : Analiz cheve sou mikwoskòp, kaskad dlo idwoterapi japonè, masaj tèt ak kou, kwafi senp oswa woulo, te oswa kafe ofri._\n\n" +
        "• *Golden Head Spa* (60 min) — *7 000 HTG* (Duo : 12 000 HTG)\n" +
        "  _Sa ki ladan l : Analiz apwofondi, mask tretman cheve, gran masaj detant tout kò, kwafi, vè diven, te oswa kafe._\n\n" +
        "• *Diamond Head Spa* (60 min) — *10 000 HTG*\n" +
        "  _Sa ki ladan l : Pi gwo swen idwoterapi japonè, mask d'eksepsyon, gran masaj detant tout kò, kwafi ekstra, bon diven, te oswa kafe._\n\n" +
        "• *Silver Head Spa Dreadlocks* (60 min) — *6 000 HTG* (Duo : 10 000 HTG)\n" +
        "  _Sa ki ladan l : Swen netwayaj ak asenisman espesyal pou locks, masaj tèt ak sechaj pwofesyonèl._\n\n" +
        "Kilès nan rituèl Head Spa sa yo ki ta fè w plezi ?"
      : salut + "\n\n" +
        "Voici le détail officiel de nos rituels de *Head Spa Japonais* chez DALIGHT :\n\n" +
        "• *Silver Package Head Spa* (60 min) — *5 000 HTG* (Duo : 9 000 HTG)\n" +
        "  _Inclus : Analyse personnalisée du cuir chevelu au microscope, cascade d'hydrothérapie japonaise, massage relaxant tête et nuque, coiffure protectrice ou mise en rouleaux, thé ou café offert._\n\n" +
        "• *Golden Head Spa* (60 min) — *7 000 HTG* (Duo : 12 000 HTG)\n" +
        "  _Inclus : Diagnostic cuir chevelu, masque capillaire traitant en profondeur, grand massage relaxant corps entier, coiffure protectrice, verre de vin, thé ou café au choix._\n\n" +
        "• *Diamond Head Spa* (60 min) — *10 000 HTG*\n" +
        "  _Inclus : L'expérience suprême d'hydrothérapie japonaise, masque réparateur d'exception, grand massage relaxant corps entier, coiffure extra au choix, vin fin, thé ou café._\n\n" +
        "• *Silver Head Spa Dreadlocks* (60 min) — *6 000 HTG* (Duo : 10 000 HTG)\n" +
        "  _Inclus : Soin nettoyant assainissant spécifique pour dreadlocks, massage crânien et séchage professionnel soigné._\n\n" +
        "Lequel de ces forfaits Head Spa aimeriez-vous vivre ?";
  } else if (isCombo) {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Men tout detay sou *Fòmil Combos Konplè* nou yo nan *DALIGHT* :\n\n" +
        "• *Combo 1* (2h 30min) — *12 000 HTG*\n" +
        "  _Sa ki ladan l : Swen figi (Facial), Head Spa, Kwafi, Masaj relaxant, Beny mous._\n\n" +
        "• *Combo 2* (2h 30min) — *12 000 HTG*\n" +
        "  _Sa ki ladan l : Facial, Maniki, Pediki, Masaj relaxant, Beny mous._\n\n" +
        "• *Combo 3* (3h 30min) — *15 000 HTG*\n" +
        "  _Sa ki ladan l : Head Spa, Facial, Maniki, Pediki spa, Masaj relaxant._\n\n" +
        "Ki fòmil ki pi enterese w ?"
      : salut + "\n\n" +
        "Voici les détails de nos *Formules Combos Complètes* chez DALIGHT :\n\n" +
        "• *Combo 1* (2h 30min) — *12 000 HTG*\n" +
        "  _Inclus : Facial éclat, Head Spa, Coiffure protectrice, Massage relaxant, Bain moussant._\n\n" +
        "• *Combo 2* (2h 30min) — *12 000 HTG*\n" +
        "  _Inclus : Facial éclat, Manucure, Pédicure, Massage relaxant, Bain moussant._\n\n" +
        "• *Combo 3* (3h 30min) — *15 000 HTG*\n" +
        "  _Inclus : Head Spa, Facial, Manucure, Pédicure spa, Massage relaxant._\n\n" +
        "Quelle formule vous intéresse ?";
  } else if (isPricing || lower.includes('sevis') || lower.includes('sèvis') || lower.includes('soin')) {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Nan *DALIGHT*, nou gen 3 gwo kategori rituèl byennèt pou revitalize kò w ak lespri w :\n\n" +
        "🌿 *1. Head Spa Japonè :* Idwoterapi anba kaskad dlo cho, analiz cheve, masaj tèt/kou (soti 5 000 HTG rive 10 000 HTG).\n\n" +
        "✨ *2. Masaj Kò Relaxant :* Beny mous cho, bwason fin/charcuterie, bèl masaj tout kò (soti 10 000 HTG rive 15 000 HTG).\n\n" +
        "🌸 *3. Combos Konplè :* Bèl maryaj swen figi, maniki/pediki ak masaj (soti 12 000 HTG rive 15 000 HTG).\n\n" +
        "Kilès nan kategori sa yo ou ta renmen m detaye pou ou ?"
      : salut + "\n\n" +
        "Chez *DALIGHT*, nous proposons 3 grands univers de bien-être pour vous ressourcer :\n\n" +
        "🌿 *1. Head Spa Japonais :* Hydrothérapie sous cascade d'eau tiède, analyse cuir chevelu, massage crânien et nuque (de 5 000 HTG à 10 000 HTG).\n\n" +
        "✨ *2. Massages Relaxants du Corps :* Bain moussant parfumé, boissons fines/charcuterie, grand massage complet (de 10 000 HTG à 15 000 HTG).\n\n" +
        "🌸 *3. Formules Combos :* Alliances parfaites de facial, manucure/pédicure, massage et bain (de 12 000 HTG à 15 000 HTG).\n\n" +
        "Quelle catégorie de soin aimeriez-vous découvrir en détail ?";
  } else if (isBooking) {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Se avèk anpil kè kontan nou pare pou akeyi w nan *DALIGHT* !\n\n" +
        "Pou nou ka byen rezève plas ou a, tanpri voye pou nou :\n" +
        "1. *Non ak prenon* ou\n" +
        "2. *Swen ou chwazi a* (Head Spa, Masaj, Combo...)\n" +
        "3. *Dat ak lè* ou ta renmen vin nan salon an (nou louvri chak jou 7h AM rive 5h PM)\n\n" +
        "*(Rapèl : yon akonpt 50% pa MonCash oswa NatCash nan +509 4747-7221 konfime plas ou a).* "
      : salut + "\n\n" +
        "C'est avec un immense plaisir que nous préparons votre accueil chez *DALIGHT* !\n\n" +
        "Pour que je puisse organiser au mieux votre moment de détente, pouvez-vous me communiquer :\n" +
        "1. Votre *nom et prénom*\n" +
        "2. Le *soin choisi* (Head Spa, Massage, Combo...)\n" +
        "3. La *date et l'heure* souhaitées (nous sommes ouverts tous les jours de 7h à 17h)\n\n" +
        "*(Pour rappel bienveillant : un acompte de 50% par MonCash ou NatCash au +509 4747-7221 confirme et garantit définitivement votre créneau exclusif).*";
  } else {
    fallback = isKreyol
      ? salut + "\n\n" +
        "Byenvini nan *DALIGHT*, espas detant ou nan Delmas 65.\n\n" +
        "Pou nou ka ba w bon enfòmasyon ki pi egzat la, tanpri pran yon ti pasyans : mwen pase mesaj ou a bay responsab nou an ki pral pran relè a epi reponn ou dirèkteman la a sou WhatsApp."
      : salut + "\n\n" +
        "Bienvenue chez *DALIGHT*, votre sanctuaire de bien-être à Delmas 65.\n\n" +
        "Afin de vous donner la réponse la plus précise et personnalisée, je vous prie de patienter un court instant : je transmets votre message à notre responsable qui va prendre le relais et vous répondre directement ici sur WhatsApp.";
  }

  fallback = formatForWhatsApp(fallback);

  return {
    text: fallback,
    isBookingIntent: isBooking,
    isEscalation: isEscalation
  };
}

async function saveDalightLeadToSupabase(phone, message, reply, status = 'ia_en_cours') {
  try {
    const cleanPhone = String(phone || '').replace(/\D/g, '');
    if (!cleanPhone) return;

    let currentLeads = [];
    try {
      const res = await fetch(`${DALIGHT_SUPABASE_URL}/rest/v1/settings?key=eq.concierge_leads`, {
        headers: {
          apikey: DALIGHT_SUPABASE_ANON,
          Authorization: `Bearer ${DALIGHT_SUPABASE_ANON}`
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.[0]?.value && Array.isArray(data[0].value)) {
          currentLeads = data[0].value;
        }
      }
    } catch(e) {}

    const nowIso = new Date().toISOString();
    const existingIndex = currentLeads.findIndex(l => l.phone === cleanPhone);

    const leadObj = {
      phone: cleanPhone,
      client_name: (existingIndex >= 0 ? currentLeads[existingIndex].client_name : null) || ('Client +' + (cleanPhone.length === 8 ? ('509' + cleanPhone) : cleanPhone)),
      status: status,
      last_message: message,
      last_response: reply,
      updated_at: nowIso,
      created_at: (existingIndex >= 0 ? currentLeads[existingIndex].created_at : nowIso)
    };

    if (existingIndex >= 0) {
      currentLeads[existingIndex] = leadObj;
    } else {
      currentLeads.unshift(leadObj);
    }

    const trimmed = currentLeads.slice(0, 100);
    await fetch(`${DALIGHT_SUPABASE_URL}/rest/v1/settings?on_conflict=key`, {
      method: 'POST',
      headers: {
        apikey: DALIGHT_SUPABASE_ANON,
        Authorization: `Bearer ${DALIGHT_SUPABASE_ANON}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        id: 'concierge_leads',
        key: 'concierge_leads',
        value: trimmed,
        description: 'Liste des clients & conversations WhatsApp Concierge IA',
        updated_at: nowIso
      })
    });
  } catch (err) {
    console.warn('[AutoReply DALIGHT] Lead save error:', err.message);
  }
}

/**
 * Dispatches an Auto-Reply to an incoming Baileys message if applicable.
 */
export async function handleIncomingMessageAutoReply({ accountInstance, sock, messages, type }) {
  if (!Array.isArray(messages) || messages.length === 0) return;

  const accountIndex = accountInstance.accountIndex;
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);

  // 1. Resolve Account & Tenant information
  let accountDb = null;
  let tenant = null;
  try {
    accountDb = await db.getAccountByIndex(accountIndex);
    if (accountDb?.tenant_id) {
      tenant = await db.getTenantById(accountDb.tenant_id);
    }
  } catch (err) {
    console.warn(`[AutoReply Engine] Error resolving account/tenant for Line ${accountIndex}:`, err.message);
  }

  // Determine if this account is DALIGHT (Line 3 or matching tenant/label)
  const isDalight =
    accountIndex === 3 ||
    accountDb?.tenant_id === 'c21aa659-f837-4c81-9e55-ccef534f9420' ||
    (accountDb?.label && accountDb.label.toLowerCase().includes('dalight')) ||
    (tenant?.name && tenant.name.toLowerCase().includes('dalight'));

  // Tenant auto-reply config
  let tenantMeta = null;
  if (tenant?.id) {
    try {
      tenantMeta = await db.getTenantMeta(tenant.id);
    } catch {}
  }

  const customAutoReply = tenantMeta?.auto_reply || null;

  let isAutoReplyEnabled = false;
  if (isDalight) {
    const dalightConfig = await getDalightGeminiConfig();
    const isDalightConfigDisabled = (dalightConfig?.autoreply === false || dalightConfig?.enabled === false);
    const isTenantMetaDisabled = (customAutoReply?.enabled === false);

    if (isDalightConfigDisabled || isTenantMetaDisabled) {
      isAutoReplyEnabled = false;
    } else {
      isAutoReplyEnabled = true;
    }
  } else {
    isAutoReplyEnabled = Boolean(customAutoReply?.enabled);
  }

  for (const msg of messages) {
    if (!msg || !msg.message) continue;

    const rawRemoteJid = msg.key?.remoteJid;
    if (!rawRemoteJid) continue;

    const textPreview = extractMessageText(msg.message);
    const msgTs = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? nowSec);
    const isRecentRealtime = Math.abs(nowSec - msgTs) <= 45;

    logAutoReplyEvent({
      action: 'INCOMING_FRAME',
      fromMe: Boolean(msg.key?.fromMe),
      remoteJid: rawRemoteJid,
      msgId: msg.key?.id,
      text: textPreview ? textPreview.slice(0, 50) : null
    });

    // 🌟 1. HUMAN TAKEOVER DETECTION (FromMe === true)
    // Ignore messages sent programmatically by the bot server or recent echoes!
    if (msg.key?.fromMe) {
      if (msg.key?.id && botSentMessageIds.has(msg.key.id)) {
        botSentMessageIds.delete(msg.key.id);
        continue;
      }

      const clientUser = jidNormalizedUser(rawRemoteJid);
      const clientPhone = clientUser.split('@')[0].replace(/\D/g, '');

      // Check text hash / snippet sent by bot
      const snippet = textPreview ? textPreview.trim().slice(0, 40).toLowerCase() : '';
      if (snippet && botSentTextHashes.has(snippet)) {
        continue;
      }

      // Check if the bot sent to this phone within the last 20 seconds
      const lastBotSend = botLastSentToPhone.get(clientPhone) || 0;
      if (now - lastBotSend < 20000) {
        continue;
      }

      // Only genuine human manager actions on the phone trigger takeover
      if ((rawRemoteJid.endsWith('@s.whatsapp.net') || rawRemoteJid.endsWith('@lid')) && isRecentRealtime) {
        if (clientPhone) {
          humanActiveChats.set(clientPhone, now);
          logAutoReplyEvent({ action: 'HUMAN_TAKEOVER_RECORDED', clientPhone });
          console.log(`[AutoReply Concierge] Human manager replied to +${clientPhone}. AI auto-reply paused for 5m.`);
        }
      }
      continue;
    }

    // 🌟 2. STRICT GROUP & BROADCAST ISOLATION
    // Never process or alert on group messages, newsletters, status broadcasts, or community announcements!
    if (isGroupOrBroadcastMessage(msg)) {
      continue;
    }

    const remoteJid = jidNormalizedUser(rawRemoteJid);
    const senderPhone = remoteJid.split('@')[0].replace(/\D/g, '');
    if (!senderPhone || senderPhone.length < 8) continue;

    // Never reply if the sender is strictly the account's own phone number
    const lineOwnPhone = (accountInstance.phoneNumber || accountDb?.phone_number || '').replace(/\D/g, '');
    if (lineOwnPhone && senderPhone === lineOwnPhone) {
      logAutoReplyEvent({ action: 'IGNORED_OWN_PHONE', senderPhone, lineOwnPhone });
      continue;
    }

    // 🌟 3. HUMAN TAKEOVER CHECK
    // If a human manager replied to this customer within the last 5 minutes, STAND DOWN!
    const lastHumanReplyAt = humanActiveChats.get(senderPhone) || 0;
    if (now - lastHumanReplyAt < 5 * 60 * 1000) {
      const minutesAgo = Math.round((now - lastHumanReplyAt) / 60000);
      logAutoReplyEvent({ action: 'IGNORED_HUMAN_ACTIVE', senderPhone, minutesAgo });
      console.log(`[AutoReply Concierge] Chat with +${senderPhone} is currently handled by human (${minutesAgo}m ago). AI stands down.`);
      continue;
    }

    // Check message age: Line 3 (DALIGHT) processes up to 24 hours backlog so unread messages aren't ignored
    const maxAgeSec = isDalight ? (24 * 3600) : 180;
    if (msgTs > 0 && nowSec - msgTs > maxAgeSec) {
      logAutoReplyEvent({ action: 'IGNORED_OLD_TIMESTAMP', senderPhone, msgTs, nowSec, diffSec: nowSec - msgTs });
      continue;
    }

    // Message ID deduplication
    const msgId = msg.key?.id;
    if (!msgId || processedMessageIds.has(msgId)) continue;
    processedMessageIds.add(msgId);
    if (processedMessageIds.size > 2000) {
      const first = processedMessageIds.values().next().value;
      processedMessageIds.delete(first);
    }

    // Extract text
    const text = extractMessageText(msg.message);
    if (!text || text.trim().length === 0) continue;

    if (!isAutoReplyEnabled) {
      logAutoReplyEvent({ action: 'IGNORED_AUTOREPLY_DISABLED', senderPhone, text });
      continue;
    }

    // Rate-limiting / anti-burst debounce: 2.0 seconds to prevent packet bounce
    const lastSenderMsgAt = senderCooldowns.get(senderPhone) || 0;
    const minDebounceMs = isDalight ? 2000 : 5000;
    if (now - lastSenderMsgAt < minDebounceMs) {
      logAutoReplyEvent({ action: 'IGNORED_RAPID_BOUNCE', senderPhone, text });
      console.log(`[AutoReply Engine] Line ${accountIndex}: Rapid packet bounce throttled for +${senderPhone}`);
      continue;
    }

    let replyText = '';
    let alertMessage = null;
    let alertRecipient = null;

    if (isDalight) {
      // 🌟 INTELLIGENT DALIGHT CONCIERGE (LIVE SUPABASE + GEMINI FLASH WITH AUTO-FAILOVER)
      console.log(`[AutoReply Concierge] DALIGHT received: "${text.trim()}" from +${senderPhone}`);
      const aiResult = await generateDalightAiResponse(senderPhone, text);

      // If aiResult is null (closure message like 'ok merci', or irrelevant message), DO NOT REPLY!
      if (!aiResult || !aiResult.text) {
        logAutoReplyEvent({ action: 'IGNORED_SILENCE_NEEDED', senderPhone, text });
        console.log(`[AutoReply Concierge] No reply needed for message: "${text.trim()}". Staying silent.`);
        continue;
      }

      replyText = formatForWhatsApp(aiResult.text);

      // Alert if genuine booking or human manager escalation requested
      if (aiResult.isBookingIntent || aiResult.isEscalation) {
        alertRecipient = '50947477221@s.whatsapp.net';
        const alertType = aiResult.isEscalation ? 'CLIENT EN ATTENTE DU RESPONSABLE' : 'INTENTION DE RDV DÉTECTÉE';
        alertMessage = `🚨 *ALERTE DALIGHT — ${alertType}* 🌿\n\n👤 *Client :* +${senderPhone}\n💬 *Message :* « ${text.trim()} »\n⏰ *Heure :* ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}\n\n👉 *Prendre le relais :* https://wa.me/${senderPhone}`;
      }

      // Enregistrer le lead en direct dans le CRM Supabase DALIGHT
      const leadStatus = aiResult.isBookingIntent ? 'reservation_en_cours' : (aiResult.isEscalation ? 'en_attente_responsable' : 'ia_en_cours');
      saveDalightLeadToSupabase(senderPhone, text, replyText, leadStatus).catch(() => {});
    } else if (customAutoReply) {
      const bizName = customAutoReply.business_name || tenant?.name || 'Notre Entreprise';
      const lowerText = text.toLowerCase();
      const keywords = Array.isArray(customAutoReply.booking_keywords) && customAutoReply.booking_keywords.length > 0
        ? customAutoReply.booking_keywords
        : ['randevou', 'rdv', 'rezerve', 'rezève', 'reserv', 'commander', 'prix', 'pri', 'acheter', 'pale ak moun', 'humain'];
      const isBookingOrEscalation = keywords.some(k => lowerText.includes(String(k).toLowerCase()));

      // Optional Gemini AI response if tenant enabled AI + provided system_prompt
      if (customAutoReply.use_ai && customAutoReply.system_prompt) {
        const aiKey = customAutoReply.gemini_api_key || process.env.GEMINI_API_KEY || (await getDalightGeminiKey().catch(() => ''));
        if (aiKey) {
          for (const modelName of GEMINI_MODELS) {
            try {
              const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${aiKey}`;
              const aiRes = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  systemInstruction: { parts: [{ text: customAutoReply.system_prompt }] },
                  contents: [{ role: 'user', parts: [{ text: text.trim() }] }],
                  generationConfig: { temperature: 0.4, maxOutputTokens: 350 }
                })
              });
              if (aiRes.ok) {
                const aiData = await aiRes.json();
                const candidate = aiData?.candidates?.[0]?.content?.parts?.[0]?.text;
                if (candidate && candidate.trim()) {
                  replyText = formatForWhatsApp(candidate.trim());
                  break;
                }
              }
            } catch {}
          }
        }
      }

      if (!replyText) {
        if (isBookingOrEscalation && customAutoReply.booking_reply) {
          replyText = customAutoReply.booking_reply;
        } else if (customAutoReply.general_reply) {
          replyText = customAutoReply.general_reply;
        } else {
          const bookingLine = customAutoReply.booking_url ? `\n\n👉 ${customAutoReply.booking_url}` : '';
          replyText = `Bonjour et bienvenue chez ${bizName} ! ✨\n\nNous avons bien reçu votre message et un conseiller vous répondra sous peu.${bookingLine}\n\nComment pouvons-nous vous aider ?`;
        }
      }

      if (isBookingOrEscalation && customAutoReply.alert_phone) {
        const cleanAlert = String(customAutoReply.alert_phone).replace(/\D/g, '');
        if (cleanAlert.length >= 8) {
          alertRecipient = `${cleanAlert}@s.whatsapp.net`;
          alertMessage = `🚨 *ALERTE ${bizName.toUpperCase()} — NOUVEAU CLIENT !*\n\n👤 *Client :* +${senderPhone}\n💬 *Message :* « ${text.trim()} »\n👉 *Répondre :* https://wa.me/${senderPhone}`;
        }
      }
    }

    if (!replyText) continue;

    // Send the Auto-Reply
    try {
      console.log(`[AutoReply Concierge] [Line ${accountIndex}] 🤖 Sending AI reply to +${senderPhone}...`);
      recordBotOutgoingMessage(senderPhone, replyText);
      let sent;
      try {
        sent = await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
      } catch (quoteErr) {
        console.warn(`[AutoReply Concierge] Quoted reply failed, sending direct text:`, quoteErr.message);
        sent = await sock.sendMessage(remoteJid, { text: replyText });
      }

      senderCooldowns.set(senderPhone, now);
      logAutoReplyEvent({
        action: 'REPLIED',
        senderPhone,
        text,
        replyPreview: replyText.slice(0, 100),
        isBooking: Boolean(alertRecipient)
      });

      // Record sent reply in account's in-memory messages store
      if (sent?.key?.id) {
        recordBotOutgoingMessage(senderPhone, replyText, sent.key.id);
        accountInstance._recordWaMessage({
          key: {
            remoteJid,
            fromMe: true,
            id: sent.key.id
          },
          messageTimestamp: Math.floor(now / 1000),
          message: { conversation: replyText }
        });
      }

      // If genuine booking intent, dispatch instant alert to manager (+509 4747-7221)
      if (alertRecipient && alertMessage) {
        sock.sendMessage(alertRecipient, { text: alertMessage }).catch(err => {
          console.warn(`[AutoReply Concierge] Manager alert delivery failed:`, err.message);
        });
      }
    } catch (sendErr) {
      logAutoReplyEvent({ action: 'SEND_ERROR', senderPhone, error: sendErr.message });
      console.error(`[AutoReply Concierge] Error sending reply to +${senderPhone} on Line ${accountIndex}:`, sendErr.message);
    }
  }
}

/**
 * Scans all chats on DALIGHT WhatsApp Line #3 and automatically replies to unread/unanswered customer messages.
 */
export async function processUnreadDalightChats(accountInstance) {
  if (!accountInstance || !accountInstance.isReady()) {
    throw new Error(`Liy WhatsApp ${accountInstance?.accountIndex || 3} pa pare pou kounye a.`);
  }

  const results = {
    totalChatsScanned: 0,
    unreadFound: 0,
    repliesSent: 0,
    skipped: 0,
    errors: 0,
    processedChats: []
  };

  // Combine chats from both chatsStore and messagesStore
  const seenJids = new Set();
  const candidateChats = [];

  for (const c of accountInstance.chatsStore.values()) {
    if (c?.id && !seenJids.has(c.id)) {
      seenJids.add(c.id);
      candidateChats.push(c);
    }
  }

  for (const jid of accountInstance.messagesStore.keys()) {
    if (jid && !seenJids.has(jid)) {
      seenJids.add(jid);
      candidateChats.push({
        id: jid,
        phone: jid.split('@')[0],
        unreadCount: 1,
        timestamp: Date.now()
      });
    }
  }

  results.totalChatsScanned = candidateChats.length;

  const now = Date.now();
  const lineOwnPhone = (accountInstance.phoneNumber || '').replace(/\D/g, '');

  for (const chat of candidateChats) {
    const rawJid = chat.id;
    if (!rawJid || rawJid.endsWith('@g.us') || rawJid.endsWith('@broadcast') || rawJid.endsWith('@newsletter')) {
      continue;
    }

    const clientPhone = rawJid.split('@')[0].replace(/\D/g, '');
    if (!clientPhone || clientPhone.length < 8) continue;
    if (lineOwnPhone && clientPhone === lineOwnPhone) continue;

    // Only skip if a human manager replied in the last 2 minutes
    const lastHuman = humanActiveChats.get(clientPhone) || 0;
    if (now - lastHuman < 2 * 60 * 1000) {
      results.skipped++;
      results.processedChats.push({ phone: clientPhone, action: 'skipped_human_active' });
      continue;
    }

    // Determine the last message from client
    let lastClientMessageText = '';
    let isLastMsgFromMe = false;

    const messages = accountInstance.messagesStore.get(rawJid) || [];
    if (messages.length > 0) {
      const lastMsg = messages[messages.length - 1];
      isLastMsgFromMe = Boolean(lastMsg.fromMe);
      if (!isLastMsgFromMe) {
        lastClientMessageText = (lastMsg.body || '').trim();
      }
    } else if (chat.lastMessage) {
      isLastMsgFromMe = Boolean(chat.lastMessage.fromMe);
      if (!isLastMsgFromMe) {
        lastClientMessageText = (chat.lastMessage.text || '').trim();
      }
    }

    // If our bot or a human already sent the latest message, client is already answered!
    if (isLastMsgFromMe) {
      continue;
    }

    // Needs response if unreadCount > 0 or has unanswered incoming message
    const hasUnread = (chat.unreadCount && chat.unreadCount > 0) || Boolean(lastClientMessageText);
    if (!hasUnread || !lastClientMessageText) {
      continue;
    }

    // Check if it's courtesy/closure (e.g. "ok merci")
    if (isClosureOrNoReplyNeeded(lastClientMessageText)) {
      results.skipped++;
      chat.unreadCount = 0;
      accountInstance.chatsStore.set(rawJid, { ...chat, unreadCount: 0 });
      results.processedChats.push({ phone: clientPhone, action: 'skipped_closure', text: lastClientMessageText });
      continue;
    }

    results.unreadFound++;

    try {
      console.log(`[AutoReply Unread Processor] Generating AI response for unread client +${clientPhone}: "${lastClientMessageText}"`);
      const aiResult = await generateDalightAiResponse(clientPhone, lastClientMessageText);

      if (!aiResult || !aiResult.text) {
        results.skipped++;
        continue;
      }

      const replyText = formatForWhatsApp(aiResult.text);

      // Register bot outgoing message before sending to eliminate echo self-takeover
      recordBotOutgoingMessage(clientPhone, replyText);

      // Send the reply
      const sentRes = await accountInstance.sendDirectChatMessage(rawJid, replyText);
      if (sentRes?.id) {
        recordBotOutgoingMessage(clientPhone, replyText, sentRes.id);
      }
      results.repliesSent++;

      // Update lead in Supabase
      const leadStatus = aiResult.isBookingIntent ? 'reservation_en_cours' : (aiResult.isEscalation ? 'en_attente_responsable' : 'ia_en_cours');
      await saveDalightLeadToSupabase(clientPhone, lastClientMessageText, replyText, leadStatus);

      // Mark unread count as 0
      chat.unreadCount = 0;
      accountInstance.chatsStore.set(rawJid, { ...chat, unreadCount: 0 });

      results.processedChats.push({
        phone: clientPhone,
        action: 'replied',
        message: lastClientMessageText.slice(0, 40),
        replyPreview: replyText.slice(0, 60)
      });

      // Pacing delay (2.0s) between chats to protect number
      await new Promise(r => setTimeout(r, 2000));
    } catch (chatErr) {
      console.error(`[AutoReply Unread Processor] Error processing unread +${clientPhone}:`, chatErr.message);
      results.errors++;
      results.processedChats.push({ phone: clientPhone, action: 'error', error: chatErr.message });
    }
  }

  return results;
}
