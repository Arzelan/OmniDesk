/**
 * OmniDesk 快速翻译 & 学习中心（英语生词本 SM-2 遗忘曲线 + AI 口语陪练）后端引擎
 *
 * 数据持久化：
 * - data/translations.json   最近翻译历史（最多保留 120 条）
 * - data/vocab.json          生词本（含 SM-2 间隔重复复习状态）
 * - data/learning-meta.json  每日学习打卡与连续学习统计
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LANG_LABELS = {
  auto: '自动识别（中文↔英语）',
  zh: '中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  es: '西班牙语'
};

function uid(prefix = 'lrn') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function getTodayDateKey(now = Date.now()) {
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 标准 SM-2 间隔重复算法（简化并针对日常英语复习调优）
 * @param {object} card 当前生词卡片
 * @param {'again'|'hard'|'good'|'easy'} rating 复习反馈
 * @param {number} now 当前时间戳
 */
function applySm2Review(card, rating, now = Date.now()) {
  let ease = Number(card.easeFactor);
  if (!Number.isFinite(ease) || ease < 1.3) ease = 2.5;
  let reps = Math.max(0, Number(card.repetitions) || 0);
  let intervalDays = Math.max(0, Number(card.intervalDays) || 0);

  const DAY_MS = 24 * 60 * 60 * 1000;
  let nextReviewAt = now;

  if (rating === 'again') {
    reps = 0;
    intervalDays = 0;
    ease = Math.max(1.3, Number((ease - 0.2).toFixed(2)));
    // 10 分钟后再次出现复习，强化短期记忆
    nextReviewAt = now + 10 * 60 * 1000;
  } else if (rating === 'hard') {
    reps = Math.max(1, reps);
    intervalDays = intervalDays <= 1 ? 1 : Math.max(1, Math.round(intervalDays * 1.2));
    ease = Math.max(1.3, Number((ease - 0.15).toFixed(2)));
    nextReviewAt = now + intervalDays * DAY_MS;
  } else if (rating === 'good') {
    reps += 1;
    if (reps === 1) intervalDays = 1;
    else if (reps === 2) intervalDays = 4;
    else intervalDays = Math.max(1, Math.round(intervalDays * ease));
    nextReviewAt = now + intervalDays * DAY_MS;
  } else if (rating === 'easy') {
    reps += 1;
    ease = Math.min(3.2, Number((ease + 0.15).toFixed(2)));
    if (reps === 1) intervalDays = 3;
    else if (reps === 2) intervalDays = 7;
    else intervalDays = Math.max(4, Math.round(intervalDays * ease * 1.25));
    nextReviewAt = now + intervalDays * DAY_MS;
  } else {
    throw new Error('无效的复习评分，仅支持 again / hard / good / easy');
  }

  return {
    ...card,
    easeFactor: ease,
    repetitions: reps,
    intervalDays,
    lastReviewedAt: now,
    nextReviewAt,
    reviewCount: (Number(card.reviewCount) || 0) + 1,
    mastered: intervalDays >= 14
  };
}

/**
 * 简单判断文本是否以中文为主（用于 auto 模式明确翻译方向）
 */
function isMostlyChinese(text) {
  const s = String(text || '');
  const zhMatches = s.match(/[\u4e00-\u9fff]/g) || [];
  return zhMatches.length > 0 && zhMatches.length >= s.replace(/\s+/g, '').length * 0.25;
}

function createLearningManager({ dataDir, readJsonArrayFile, writeJsonArrayFile, callAssistantJson, writeAppLog }) {
  const TRANSLATIONS_FILE = path.join(dataDir, 'translations.json');
  const VOCAB_FILE = path.join(dataDir, 'vocab.json');
  const META_FILE = path.join(dataDir, 'learning-meta.json');

  function readMeta() {
    try {
      if (!fs.existsSync(META_FILE)) return { dailyStats: {}, streakDays: 0, lastActiveDate: '' };
      const parsed = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
      return {
        dailyStats: parsed && typeof parsed.dailyStats === 'object' ? parsed.dailyStats : {},
        streakDays: Number(parsed?.streakDays) || 0,
        lastActiveDate: String(parsed?.lastActiveDate || '')
      };
    } catch (_) {
      return { dailyStats: {}, streakDays: 0, lastActiveDate: '' };
    }
  }

  function writeMeta(meta) {
    const tmp = `${META_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
    fs.renameSync(tmp, META_FILE);
  }

  /**
   * 记录今日学习打卡动作（reviews / speaking / translations / added）
   */
  function recordDailyActivity(field, delta = 1) {
    const meta = readMeta();
    const today = getTodayDateKey();
    if (!meta.dailyStats[today]) {
      meta.dailyStats[today] = { reviews: 0, speaking: 0, translations: 0, added: 0 };
    }
    meta.dailyStats[today][field] = (Number(meta.dailyStats[today][field]) || 0) + delta;

    // 计算连续打卡天数
    if (meta.lastActiveDate !== today) {
      const yesterday = getTodayDateKey(Date.now() - 86400000);
      if (meta.lastActiveDate === yesterday) {
        meta.streakDays = (Number(meta.streakDays) || 0) + 1;
      } else {
        meta.streakDays = 1;
      }
      meta.lastActiveDate = today;
    }

    // 仅保留最近 90 天统计
    const keys = Object.keys(meta.dailyStats).sort();
    if (keys.length > 90) {
      for (const k of keys.slice(0, keys.length - 90)) {
        delete meta.dailyStats[k];
      }
    }

    writeMeta(meta);
    return meta;
  }

  /* ==================== 1. 快速翻译 ==================== */
  function listTranslations() {
    return readJsonArrayFile(TRANSLATIONS_FILE);
  }

  function deleteTranslation(id) {
    const list = readJsonArrayFile(TRANSLATIONS_FILE);
    const next = list.filter((x) => x.id !== id);
    writeJsonArrayFile(TRANSLATIONS_FILE, next);
    return next;
  }

  function clearTranslations() {
    writeJsonArrayFile(TRANSLATIONS_FILE, []);
    return [];
  }

  async function translateText({ text, targetLang = 'auto', overrideModelId = '' }) {
    const raw = String(text || '').trim();
    if (!raw) throw new Error('请输入需要翻译的内容');
    if (raw.length > 3000) throw new Error('单次翻译内容请控制在 3000 字以内');

    const inputIsZh = isMostlyChinese(raw);
    let resolvedTarget = targetLang && LANG_LABELS[targetLang] ? targetLang : 'auto';
    if (resolvedTarget === 'auto') {
      resolvedTarget = inputIsZh ? 'en' : 'zh';
    }
    const targetLabel = LANG_LABELS[resolvedTarget] || '英语';

    const systemPrompt = `你是一位精通多国语言的资深双语翻译专家与口语教练。
任务：将用户输入的文本精准翻译为「${targetLabel}（代码: ${resolvedTarget}）」。
要求：
1. 自动识别源语言代码（如 zh / en / ja / ko / fr / de / es）。
2. 提供自然、准确的核心译文（translation），拒绝机械直译。
3. 提供 2 句常用「书面例句」（writtenExamples，适合邮件、文档、正式沟通）和 2 句常用「口语例句」（spokenExamples，适合日常对话、开会交流）。
   - 如果目标语言是外语，例句用目标语言，并附带地道中文翻译（zh）；
   - 如果目标语言是中文（外语翻中文），例句用源语言（如英语），并附带地道中文翻译（zh），方便用户学习该表达怎么用。
4. 提炼 1~3 个核心词汇或地道短语（keyPhrases），含音标或读音说明（若有）与中文释义。
5. 给出一句简短实用的语境/避坑提示（usageTip，不超过 45 字）。
6. 严格只输出一个标准 JSON 对象，不要包含 Markdown 代码块之外的任何说明文字：
{
  "sourceLang": "zh",
  "targetLang": "${resolvedTarget}",
  "translation": "核心译文",
  "phonetic": "外语单词/短语的音标或假名读音（长句可留空）",
  "keyPhrases": [
    { "phrase": "核心表达", "phonetic": "", "meaning": "中文释义" }
  ],
  "writtenExamples": [
    { "text": "书面例句（外语）", "zh": "对应中文翻译" }
  ],
  "spokenExamples": [
    { "text": "口语例句（外语）", "zh": "对应中文翻译" }
  ],
  "usageTip": "一句话语境或用法提示"
}`;

    const { parsed, modelName, ms } = await callAssistantJson({
      actionLabel: '快速翻译',
      featureKey: 'translate',
      systemPrompt,
      userText: raw,
      overrideModelId,
      temperature: 0.25
    });

    const normalizeExamples = (arr) =>
      (Array.isArray(arr) ? arr : [])
        .map((x) => ({
          text: String(x?.text || '').trim(),
          zh: String(x?.zh || '').trim()
        }))
        .filter((x) => x.text)
        .slice(0, 3);

    const normalizePhrases = (arr) =>
      (Array.isArray(arr) ? arr : [])
        .map((x) => ({
          phrase: String(x?.phrase || '').trim(),
          phonetic: String(x?.phonetic || '').trim(),
          meaning: String(x?.meaning || '').trim()
        }))
        .filter((x) => x.phrase)
        .slice(0, 5);

    const record = {
      id: uid('tr'),
      sourceText: raw,
      sourceLang: String(parsed?.sourceLang || (inputIsZh ? 'zh' : 'en')).trim().toLowerCase(),
      targetLang: resolvedTarget,
      translation: String(parsed?.translation || '').trim(),
      phonetic: String(parsed?.phonetic || '').trim(),
      keyPhrases: normalizePhrases(parsed?.keyPhrases),
      writtenExamples: normalizeExamples(parsed?.writtenExamples),
      spokenExamples: normalizeExamples(parsed?.spokenExamples),
      usageTip: String(parsed?.usageTip || '').trim(),
      modelName,
      ms,
      createdAt: Date.now()
    };

    if (!record.translation) {
      throw new Error('模型未返回有效译文，请重试');
    }

    const list = readJsonArrayFile(TRANSLATIONS_FILE);
    // 同文本同目标语去重，保留最新
    const deduped = list.filter(
      (x) => !(x.sourceText === record.sourceText && x.targetLang === record.targetLang)
    );
    deduped.unshift(record);
    writeJsonArrayFile(TRANSLATIONS_FILE, deduped.slice(0, 120));
    recordDailyActivity('translations', 1);
    writeAppLog?.('INFO', 'LEARNING', `完成快速翻译 (${record.sourceLang}->${record.targetLang})`, { ms, modelName });

    return record;
  }

  /* ==================== 2. 英语生词本（SM-2 遗忘曲线） ==================== */
  function listVocab() {
    return readJsonArrayFile(VOCAB_FILE);
  }

  function addVocab(payload = {}) {
    const term = String(payload.term || '').trim();
    const meaning = String(payload.meaning || '').trim();
    if (!term || !meaning) {
      throw new Error('请填写英文单词/表达与中文释义');
    }

    const list = readJsonArrayFile(VOCAB_FILE);
    const exists = list.find((x) => String(x.term || '').toLowerCase() === term.toLowerCase());
    if (exists) {
      return { item: exists, items: list, duplicated: true };
    }

    const now = Date.now();
    const item = {
      id: uid('voc'),
      term,
      phonetic: String(payload.phonetic || '').trim(),
      meaning,
      lang: String(payload.lang || 'en').trim() || 'en',
      tag: String(payload.tag || '日常').trim() || '日常',
      writtenExamples: Array.isArray(payload.writtenExamples) ? payload.writtenExamples.slice(0, 3) : [],
      spokenExamples: Array.isArray(payload.spokenExamples) ? payload.spokenExamples.slice(0, 3) : [],
      usageTip: String(payload.usageTip || '').trim(),
      source: String(payload.source || 'manual'), // manual | translate | speaking | ai-pack
      easeFactor: 2.5,
      intervalDays: 0,
      repetitions: 0,
      reviewCount: 0,
      mastered: false,
      lastReviewedAt: 0,
      nextReviewAt: now, // 新词立即可复习
      createdAt: now
    };

    list.unshift(item);
    writeJsonArrayFile(VOCAB_FILE, list);
    recordDailyActivity('added', 1);
    writeAppLog?.('INFO', 'LEARNING', `收藏生词: ${item.term}`, { source: item.source });
    return { item, items: list, duplicated: false };
  }

  function updateVocab(id, patch = {}) {
    const list = readJsonArrayFile(VOCAB_FILE);
    const idx = list.findIndex((x) => x.id === id);
    if (idx === -1) throw new Error('生词条目不存在');
    const cur = list[idx];
    const updated = {
      ...cur,
      ...(patch.term !== undefined ? { term: String(patch.term).trim() || cur.term } : {}),
      ...(patch.phonetic !== undefined ? { phonetic: String(patch.phonetic).trim() } : {}),
      ...(patch.meaning !== undefined ? { meaning: String(patch.meaning).trim() || cur.meaning } : {}),
      ...(patch.tag !== undefined ? { tag: String(patch.tag).trim() || '日常' } : {}),
      ...(patch.usageTip !== undefined ? { usageTip: String(patch.usageTip).trim() } : {}),
      ...(patch.mastered !== undefined ? { mastered: Boolean(patch.mastered) } : {})
    };
    list[idx] = updated;
    writeJsonArrayFile(VOCAB_FILE, list);
    return { item: updated, items: list };
  }

  function deleteVocab(id) {
    const list = readJsonArrayFile(VOCAB_FILE);
    const next = list.filter((x) => x.id !== id);
    writeJsonArrayFile(VOCAB_FILE, next);
    return { items: next };
  }

  function reviewVocab(id, rating) {
    const list = readJsonArrayFile(VOCAB_FILE);
    const idx = list.findIndex((x) => x.id === id);
    if (idx === -1) throw new Error('生词条目不存在');
    const updated = applySm2Review(list[idx], rating, Date.now());
    list[idx] = updated;
    writeJsonArrayFile(VOCAB_FILE, list);
    recordDailyActivity('reviews', 1);
    return { item: updated, items: list };
  }

  async function aiGenerateVocabPack({ topic = '日常高频职场口语', count = 5, level = '中级', overrideModelId = '' }) {
    const safeCount = Math.max(2, Math.min(10, Number(count) || 5));
    const safeTopic = String(topic || '日常高频职场口语').trim().slice(0, 60);
    const existingTerms = new Set(listVocab().map((x) => String(x.term || '').toLowerCase()));

    const systemPrompt = `你是一位资深英语词汇与口语教练。
请围绕主题「${safeTopic}」（难度：${level}），精选 ${safeCount} 个最实用、母语者高频使用的英文单词或地道短语。
要求：
1. 每个词条提供：英文表达（term）、音标（phonetic）、简明中文释义（meaning）、1 句书面例句（writtenExamples）、1 句口语例句（spokenExamples，均附中文翻译）、1 句用法提示（usageTip）。
2. 严格只输出 JSON 对象：
{
  "items": [
    {
      "term": "英文单词或短语",
      "phonetic": "/音标/",
      "meaning": "中文释义",
      "writtenExamples": [{ "text": "书面例句", "zh": "中文翻译" }],
      "spokenExamples": [{ "text": "口语例句", "zh": "中文翻译" }],
      "usageTip": "一句话语境提示"
    }
  ]
}`;

    const { parsed, modelName, ms } = await callAssistantJson({
      actionLabel: 'AI 生成英语词包',
      featureKey: 'learning_vocab_oral',
      systemPrompt,
      userText: `请生成 ${safeCount} 个关于「${safeTopic}」的高频英文表达，尽量避开过于基础的词（如 hello/good）。`,
      overrideModelId,
      temperature: 0.55
    });

    const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
    const created = [];
    for (const r of rawItems) {
      const term = String(r?.term || '').trim();
      const meaning = String(r?.meaning || '').trim();
      if (!term || !meaning) continue;
      if (existingTerms.has(term.toLowerCase())) continue;
      existingTerms.add(term.toLowerCase());
      const res = addVocab({
        term,
        phonetic: r.phonetic || '',
        meaning,
        tag: safeTopic.slice(0, 12),
        writtenExamples: Array.isArray(r.writtenExamples) ? r.writtenExamples : [],
        spokenExamples: Array.isArray(r.spokenExamples) ? r.spokenExamples : [],
        usageTip: r.usageTip || '',
        source: 'ai-pack'
      });
      if (!res.duplicated) created.push(res.item);
    }

    writeAppLog?.('INFO', 'LEARNING', `AI 生成生词包「${safeTopic}」成功 (${created.length} 条)`, { ms, modelName });
    return { created, createdCount: created.length, items: listVocab(), modelName, ms };
  }

  /* ==================== 3. AI 场景口语陪练 ==================== */
  async function speakingChat({ scenario = '日常自由对话', level = '中级', history = [], userMessage = '', overrideModelId = '' }) {
    const msg = String(userMessage || '').trim();
    const isOpening = !msg;
    const safeHistory = (Array.isArray(history) ? history : []).slice(-10).map((h) => ({
      role: h.role === 'assistant' ? 'assistant' : 'user',
      content: String(h.content || '').slice(0, 600)
    }));

    const systemPrompt = `你是一位友善、地道的英语母语口语陪练教练（场景：${scenario}，学员水平：${level}）。
规则：
1. 回复（reply）必须使用自然地道的英语，长度控制在 1~3 句，结尾自然抛出一个开放式追问，引导学员继续开口。
2. 提供回复的中文翻译（replyZh）。
3. 如果学员发了消息（非开场白），必须给出「表达润色反馈」（polish）：
   - better：如果学员的英语有语法瑕疵或中式表达，给出母语者更自然的说法；如果学员说的是中文，帮他翻成地道英文；如果已经很棒，给一个更高级的同义替换；
   - explanation：用简洁中文指出亮点或改进原因（不超过 50 字）；
   - keyPhrase & keyPhraseZh：提炼 1 个本轮最值得收藏的地道英文短语及中文释义。
4. 严格只输出一个标准 JSON 对象：
{
  "reply": "地道英文回复",
  "replyZh": "中文翻译",
  "polish": {
    "better": "更地道的英文表达（开场白可留空）",
    "explanation": "中文点评（开场白可留空）",
    "keyPhrase": "值得收藏的核心短语",
    "keyPhraseZh": "短语中文释义"
  }
}`;

    const userText = isOpening
      ? `请以「${scenario}」场景用英语向我打招呼并开启第一轮对话（适合 ${level} 水平）。`
      : JSON.stringify({
          recentConversation: safeHistory,
          learnerLatestMessage: msg
        });

    const { parsed, modelName, ms } = await callAssistantJson({
      actionLabel: 'AI 英语口语陪练',
      featureKey: 'learning_vocab_oral',
      systemPrompt,
      userText,
      overrideModelId,
      temperature: 0.6
    });

    if (!isOpening) {
      recordDailyActivity('speaking', 1);
    }

    return {
      reply: String(parsed?.reply || '').trim() || "Hi! Let's practice English together. How is your day going?",
      replyZh: String(parsed?.replyZh || '').trim(),
      polish: parsed?.polish
        ? {
            original: msg,
            better: String(parsed.polish.better || '').trim(),
            explanation: String(parsed.polish.explanation || '').trim(),
            keyPhrase: String(parsed.polish.keyPhrase || '').trim(),
            keyPhraseZh: String(parsed.polish.keyPhraseZh || '').trim()
          }
        : null,
      modelName,
      ms,
      ts: Date.now()
    };
  }

  /* ==================== 4. 学习概览统计 ==================== */
  function getSummary() {
    const vocab = listVocab();
    const now = Date.now();
    const dueCount = vocab.filter((v) => !v.mastered && (Number(v.nextReviewAt) || 0) <= now).length;
    const masteredCount = vocab.filter((v) => v.mastered).length;
    const meta = readMeta();
    const today = getTodayDateKey(now);
    const yesterday = getTodayDateKey(now - 86400000);
    const activeStreak =
      meta.lastActiveDate === today || meta.lastActiveDate === yesterday ? meta.streakDays : 0;

    return {
      vocabTotal: vocab.length,
      dueCount,
      masteredCount,
      translationsCount: listTranslations().length,
      streakDays: activeStreak,
      today: meta.dailyStats[today] || { reviews: 0, speaking: 0, translations: 0, added: 0 }
    };
  }

  return {
    LANG_LABELS,
    translateText,
    listTranslations,
    deleteTranslation,
    clearTranslations,
    listVocab,
    addVocab,
    updateVocab,
    deleteVocab,
    reviewVocab,
    aiGenerateVocabPack,
    speakingChat,
    getSummary
  };
}

module.exports = {
  createLearningManager,
  applySm2Review
};
