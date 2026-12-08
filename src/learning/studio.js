/**
 * OmniDesk 学习中心专业进阶模块：
 * 1. 🏗️ 架构师知识图谱（6大领域 × 24核心专题）+ AI 深度精讲缓存 + 系统设计评审实验室
 * 2. 📷 摄影知识库 + 场景参数速查 + 自动抓取高清大师摄影大片（Bing 精选 + Wikimedia Commons 特色摄影）AI 视觉拉片（支持学完一张看下一张）+ 上传个人照片 AI 评片作品集
 *
 * 持久化文件：
 * - data/learning-arch.json   架构专题掌握度与 AI 精讲缓存
 * - data/learning-photo.json  摄影知识点掌握度、已看大片去重队列、收藏灵感库、个人评片作品集
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function uid(prefix = 'stu') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

/* ==================== 1. 架构师体系化知识图谱（6 领域 × 24 专题） ==================== */
const ARCH_CATALOG = [
  {
    domain: '高并发与稳定性',
    icon: '⚡',
    topics: [
      { id: 'arch-cache', title: '多级缓存架构与击穿/雪崩/穿透治理', level: '核心', brief: '本地缓存 + Redis + 布隆过滤器 + 逻辑过期与分布式互斥锁' },
      { id: 'arch-ratelimit', title: '分布式限流、熔断与降级体系', level: '核心', brief: '令牌桶/漏桶/滑动窗口、Sentinel/Resilience4j 与过载保护' },
      { id: 'arch-mq', title: '异步削峰与消息队列可靠投递', level: '核心', brief: 'Kafka/RocketMQ 顺序消息、事务消息、死信队列与消费幂等' },
      { id: 'arch-hotkey', title: '热点 Key 探测与大 Key 治理实战', level: '进阶', brief: '实时热键发现、本地多级副本、大 Key 拆分与无阻塞清理' }
    ]
  },
  {
    domain: '分布式系统核心',
    icon: '🌐',
    topics: [
      { id: 'arch-cap-raft', title: 'CAP / BASE 权衡与 Raft 共识原理', level: '核心', brief: 'Leader 选举、日志复制、脑裂防护与工程选型取舍' },
      { id: 'arch-tx', title: '分布式事务方案选型（2PC/TCC/Saga/本地消息表）', level: '进阶', brief: '强一致 vs 最终一致、补偿幂等与对账兜底闭环' },
      { id: 'arch-lock-idem', title: '分布式锁与接口全链路幂等设计', level: '核心', brief: 'Redlock 争议、Fencing Token、防重表与状态机幂等' },
      { id: 'arch-idgen', title: '分布式全局唯一 ID 生成架构', level: '基础', brief: 'Snowflake 时钟回拨处理、美团 Leaf 号段模式与 UUIDv7' }
    ]
  },
  {
    domain: '存储与数据库底层',
    icon: '🗄️',
    topics: [
      { id: 'arch-mysql', title: 'MySQL B+Tree 索引、MVCC 与锁机制', level: '核心', brief: '覆盖索引、回表优化、间隙锁死锁排查与事务隔离级别' },
      { id: 'arch-sharding', title: '分库分表、读写分离与平滑扩容', level: '进阶', brief: 'Sharding Key 选型、双写迁移、跨分片聚合与 TiDB/OceanBase 演进' },
      { id: 'arch-redis', title: 'Redis 线程模型、持久化与集群高可用', level: '核心', brief: 'IO 多路复用、RDB/AOF 混合持久化、主从复制与 Cluster Slot' },
      { id: 'arch-es', title: 'Elasticsearch 倒排索引与近实时检索优化', level: '进阶', brief: '分片规划、深度分页治理、冷热分离与 Hybrid 混合召回' }
    ]
  },
  {
    domain: '云原生与可观测性',
    icon: '☁️',
    topics: [
      { id: 'arch-k8s', title: 'Kubernetes 调度架构与弹性伸缩（HPA/VPA）', level: '核心', brief: 'Pod 生命周期、探针配置、优雅停机与资源配额治理' },
      { id: 'arch-obs', title: '可观测性三大支柱（Metrics/Logging/Tracing）', level: '核心', brief: 'OpenTelemetry、黄金指标、告警收敛与根因定位' },
      { id: 'arch-dr', title: '灰度发布、异地多活与单元化容灾', level: '高阶', brief: '流量染色、同城双活、异地多活数据同步与混沌工程演练' },
      { id: 'arch-gateway', title: 'API 网关架构与零信任安全防护', level: '核心', brief: '认证鉴权、动态路由、WAF 防护与东西向 mTLS' }
    ]
  },
  {
    domain: '系统设计实战模式',
    icon: '📐',
    topics: [
      { id: 'arch-ddd', title: 'DDD 领域驱动设计与微服务边界划分', level: '进阶', brief: '限界上下文、聚合根、防腐层与避免分布式单体陷阱' },
      { id: 'arch-cqrs', title: 'CQRS 命令查询分离与事件溯源', level: '高阶', brief: '读写模型解耦、CDC 变更同步与最终一致读视图' },
      { id: 'arch-scheduler', title: '高可用分布式定时调度与延迟队列', level: '进阶', brief: '时间轮、分片广播、任务防重与故障漂移' },
      { id: 'arch-im', title: '高并发 IM 即时通讯与长连接推送架构', level: '高阶', brief: '连接网关集群、消息扩散写/读扩散、已读回执与离线补偿' }
    ]
  },
  {
    domain: 'AI 工程架构',
    icon: '🤖',
    topics: [
      { id: 'arch-rag', title: '生产级 RAG 混合检索与重排架构', level: '核心', brief: '文档切片策略、BM25+向量双路召回、Rerank 与幻觉评估' },
      { id: 'arch-agent', title: 'AI Agent 工具编排、状态机与长期记忆', level: '进阶', brief: 'ReAct/Plan-Execute、安全审批网关、记忆压缩与可观测回放' },
      { id: 'arch-llmgw', title: '多模型 LLM 网关、语义缓存与成本治理', level: '核心', brief: '多厂商路由降级、Token 配额限流、Prompt 缓存与流式代理' },
      { id: 'arch-eval', title: '大模型应用评测（Eval）与上线质量门禁', level: '进阶', brief: '黄金测试集、LLM-as-a-Judge、回归基线与灰度效果对比' }
    ]
  }
];

const ARCH_DESIGN_CASES = [
  { id: 'case-shorturl', title: '设计一个支撑 10 万 QPS 的高可用短链系统', hint: '重点考虑发号器、301/302 选择、布隆过滤器防穿透、热点短链缓存与统计异步化' },
  { id: 'case-seckill', title: '设计一个防超卖、抗瞬时百万流量的电商秒杀系统', hint: '重点考虑静动分离、前端限流、Redis Lua 预扣减、MQ 异步落单与超时回滚' },
  { id: 'case-feed', title: '设计一个亿级用户的社交 Feed 信息流系统', hint: '重点考虑推模式/拉模式/推拉结合（大V与普通用户）、多级缓存与游标分页' },
  { id: 'case-delaymq', title: '设计一个支持亿级任务、秒级精度的分布式延迟队列', hint: '重点考虑时间轮/Redis ZSet/RocketMQ 定时消息对比、分片扩容与消费幂等' },
  { id: 'case-pay', title: '设计一个高可靠支付系统与资金对账闭环', hint: '重点考虑幂等防重复扣款、状态机流转、掉单主动查询、T+1 资金对账与差错处理' },
  { id: 'case-ai-gw', title: '设计一个企业级多模型 AI Gateway 平台', hint: '重点考虑多协议适配、流式 SSE 透传、Token 计量限流、故障自动切流与审计脱敏' }
];

/* ==================== 2. 摄影核心知识库（8 大基础与进阶专题） ==================== */
const PHOTO_CATALOG = [
  { id: 'ph-exposure', title: '曝光三角：光圈、快门与 ISO 的实战权衡', tag: '基础', brief: '不只是调亮画面，更是控制景深、动态凝固与画质纯净度' },
  { id: 'ph-comp', title: '构图六大核心法则（三分/引导线/框式/留白/对称/前景）', tag: '构图', brief: '用几何与视觉动线让观众第一眼锁定你的主体' },
  { id: 'ph-light', title: '用光艺术：黄金时刻、蓝调时刻与侧逆光塑形', tag: '用光', brief: '摄影是光的艺术——读懂光的方向、软硬与色温情绪' },
  { id: 'ph-focal', title: '镜头焦段与空间透视（24/35/50/85/200mm 实战）', tag: '器材', brief: '不同焦段不只是拍远拍近，而是彻底改变背景压缩感与叙事距离' },
  { id: 'ph-color', title: '色彩搭配与电影感色调（互补色/邻近色/冷暖对比）', tag: '色彩', brief: '减少画面杂色，用 1~2 组主色调建立高级视觉氛围' },
  { id: 'ph-street', title: '人文扫街心法：决定性瞬间、等待与情绪捕捉', tag: '题材', brief: '先找好光影舞台，再守株待兔等人物走入画面' },
  { id: 'ph-night', title: '城市夜景与低光拍摄：防抖、高光保护与车轨长曝', tag: '题材', brief: '宁欠勿爆保护霓虹高光，善用倒影与蓝调天空层次' },
  { id: 'ph-post', title: '后期调色底层逻辑：直方图、曲线与局部光影重塑', tag: '后期', brief: 'Lightroom / 手机醒图从曝光定调到 HSL 控色的标准工作流' }
];

const PHOTO_THEMES = {
  featured: { label: '🌍 每日全球摄影精选（Bing + 维基特色）', wikiQueries: ['landscape photography golden hour', 'street photography', 'architecture photography'] },
  landscape: { label: '🏔️ 自然风光与日出日落', wikiQueries: ['landscape mountain sunset photography', 'seascape sunrise photography', 'autumn forest landscape photo'] },
  street: { label: '🚶 城市人文与街头摄影', wikiQueries: ['street photography city', 'urban night street photography', 'candid street photo'] },
  architecture: { label: '🏛️ 建筑几何与极简构图', wikiQueries: ['architecture geometric photography', 'minimalist architecture photo', 'bridge symmetry photography'] },
  night: { label: '🌃 夜景星轨与蓝调城市', wikiQueries: ['night city skyline photography', 'milky way night sky photography', 'blue hour city reflection'] },
  portrait: { label: '👤 人像光影与情绪表达', wikiQueries: ['portrait photography natural light', 'environmental portrait photography'] }
};

function createLearningStudio({ dataDir, callAssistantJson, callVisionJson, httpRequestBuffer, getSystemProxyUrl, writeAppLog }) {
  const ARCH_FILE = path.join(dataDir, 'learning-arch.json');
  const PHOTO_FILE = path.join(dataDir, 'learning-photo.json');

  function readJsonFile(file, fallback) {
    try {
      if (!fs.existsSync(file)) return fallback;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writeJsonFile(file, data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  function readArchState() {
    const s = readJsonFile(ARCH_FILE, {});
    return {
      progress: s.progress && typeof s.progress === 'object' ? s.progress : {}, // { [topicId]: 'todo'|'learning'|'mastered' }
      notesCache: s.notesCache && typeof s.notesCache === 'object' ? s.notesCache : {} // { [topicId]: { ... } }
    };
  }

  function readPhotoState() {
    const s = readJsonFile(PHOTO_FILE, {});
    return {
      progress: s.progress && typeof s.progress === 'object' ? s.progress : {},
      notesCache: s.notesCache && typeof s.notesCache === 'object' ? s.notesCache : {},
      seenUrls: Array.isArray(s.seenUrls) ? s.seenUrls : [],
      studiedCount: Number(s.studiedCount) || 0,
      savedGallery: Array.isArray(s.savedGallery) ? s.savedGallery : [], // 收藏的大师拉片学习笔记
      myCritiques: Array.isArray(s.myCritiques) ? s.myCritiques : []    // 上传个人照片的 AI 评片记录
    };
  }

  /* ==================== A. 架构师模块 ==================== */
  function getArchOverview() {
    const state = readArchState();
    const allTopics = ARCH_CATALOG.flatMap((d) => d.topics);
    const masteredCount = allTopics.filter((t) => state.progress[t.id] === 'mastered').length;
    const learningCount = allTopics.filter((t) => state.progress[t.id] === 'learning').length;
    return {
      catalog: ARCH_CATALOG,
      cases: ARCH_DESIGN_CASES,
      progress: state.progress,
      cachedTopicIds: Object.keys(state.notesCache),
      stats: {
        total: allTopics.length,
        mastered: masteredCount,
        learning: learningCount
      }
    };
  }

  function setArchProgress(topicId, status) {
    if (!['todo', 'learning', 'mastered'].includes(status)) {
      throw new Error('无效的掌握状态');
    }
    const state = readArchState();
    state.progress[topicId] = status;
    writeJsonFile(ARCH_FILE, state);
    return getArchOverview();
  }

  async function explainArchTopic(topicId, { force = false } = {}) {
    const allTopics = ARCH_CATALOG.flatMap((d) => d.topics.map((t) => ({ ...t, domain: d.domain })));
    const topic = allTopics.find((t) => t.id === topicId);
    if (!topic) throw new Error('未找到对应的架构师专题');

    const state = readArchState();
    if (!force && state.notesCache[topicId]) {
      return { topic, detail: state.notesCache[topicId], cached: true };
    }

    const systemPrompt = `你是一位拥有 15 年一线大厂高并发与分布式架构经验的首席架构师兼导师。
请围绕架构专题「${topic.title}」（所属领域：${topic.domain}，要点：${topic.brief}），输出一份高度精炼、直击生产本质的深度精讲笔记。
严格只输出一个 JSON 对象：
{
  "coreConcept": "核心原理与设计本质（120~220字，通俗但有深度）",
  "asciiDiagram": "清晰易读的分层/数据流 ASCII 架构图（6~12行，使用 -> 和 [] 表示组件流向）",
  "bestPractices": ["一线生产落地最佳实践 1", "实践 2", "实践 3"],
  "pitfalls": ["真实生产踩坑 TOP1（含现象与解法）", "踩坑 TOP2", "踩坑 TOP3"],
  "tradeoffs": "架构选型权衡（什么时候该用，什么时候不要过度设计）",
  "interviewQuestions": [
    { "q": "高频架构评审/面试追问 1", "a": "高分回答思路要点" },
    { "q": "高频追问 2", "a": "高分回答思路要点" }
  ]
}`;

    const { parsed, modelName, ms } = await callAssistantJson({
      actionLabel: `架构师精讲 · ${topic.title}`,
      featureKey: 'learning_studio_text',
      systemPrompt,
      userText: `请为我深度精讲「${topic.title}」，偏重真实生产环境落地与架构取舍。`,
      temperature: 0.35
    });

    const detail = {
      coreConcept: String(parsed?.coreConcept || '').trim(),
      asciiDiagram: String(parsed?.asciiDiagram || '').trim(),
      bestPractices: Array.isArray(parsed?.bestPractices) ? parsed.bestPractices.map(String) : [],
      pitfalls: Array.isArray(parsed?.pitfalls) ? parsed.pitfalls.map(String) : [],
      tradeoffs: String(parsed?.tradeoffs || '').trim(),
      interviewQuestions: Array.isArray(parsed?.interviewQuestions) ? parsed.interviewQuestions.slice(0, 4) : [],
      modelName,
      ms,
      generatedAt: Date.now()
    };

    state.notesCache[topicId] = detail;
    if (!state.progress[topicId] || state.progress[topicId] === 'todo') {
      state.progress[topicId] = 'learning';
    }
    writeJsonFile(ARCH_FILE, state);
    writeAppLog?.('INFO', 'LEARNING', `生成架构专题精讲: ${topic.title}`, { ms, modelName });
    return { topic, detail, cached: false };
  }

  async function reviewSystemDesign({ caseTitle, userAnswer, history = [], wantReference = false }) {
    const title = String(caseTitle || '').trim();
    if (!title) throw new Error('请选择或输入一道系统设计题目');
    const ans = String(userAnswer || '').trim();
    if (!wantReference && !ans) throw new Error('请先输入你的架构设计思路');

    const systemPrompt = wantReference
      ? `你是一位首席系统架构师。请针对系统设计题「${title}」给出工业级参考架构方案。
严格只输出 JSON：
{
  "score": 95,
  "strengths": ["该参考方案的核心架构亮点 1", "亮点 2"],
  "risks": ["仍需关注的生产风险与成本点 1", "点 2"],
  "referenceArchitecture": "完整分层架构方案（含容量估算、核心链路、高可用与容灾设计，300~500字）",
  "asciiDiagram": "清晰的分层 ASCII 架构图（6~12行）",
  "followUpQuestions": ["延伸思考题 1", "延伸思考题 2"]
}`
      : `你是一位严格但建设性的大厂首席架构师评审官，正在对候选人的系统设计方案进行苏格拉底式评审。
题目：「${title}」
请根据候选人的回答，指出亮点、隐藏的架构短板/单点故障/性能瓶颈，并提出 1~2 个犀利的追问，引导他继续完善方案。
严格只输出 JSON：
{
  "score": 78,
  "strengths": ["肯定做得好的点 1", "点 2"],
  "risks": ["明显短板或线上高危隐患 1", "隐患 2", "隐患 3"],
  "suggestions": "具体的架构优化建议（100~200字）",
  "followUpQuestions": ["犀利追问 1（如边界故障、极端流量或数据一致性）", "追问 2"]
}`;

    const userText = wantReference
      ? `请给出「${title}」的工业级标准参考架构方案。`
      : JSON.stringify({
          recentRounds: (Array.isArray(history) ? history : []).slice(-6),
          candidateLatestDesign: ans
        });

    const { parsed, modelName, ms } = await callAssistantJson({
      actionLabel: '系统设计评审',
      featureKey: 'learning_studio_text',
      systemPrompt,
      userText,
      temperature: 0.4
    });

    return {
      score: Math.max(0, Math.min(100, Number(parsed?.score) || 0)),
      strengths: Array.isArray(parsed?.strengths) ? parsed.strengths.map(String) : [],
      risks: Array.isArray(parsed?.risks) ? parsed.risks.map(String) : [],
      suggestions: String(parsed?.suggestions || '').trim(),
      referenceArchitecture: String(parsed?.referenceArchitecture || '').trim(),
      asciiDiagram: String(parsed?.asciiDiagram || '').trim(),
      followUpQuestions: Array.isArray(parsed?.followUpQuestions) ? parsed.followUpQuestions.map(String) : [],
      modelName,
      ms,
      ts: Date.now()
    };
  }

  /* ==================== B. 摄影知识库 & 场景参数助手 ==================== */
  function getPhotoOverview() {
    const state = readPhotoState();
    const masteredCount = PHOTO_CATALOG.filter((t) => state.progress[t.id] === 'mastered').length;
    return {
      catalog: PHOTO_CATALOG,
      themes: Object.entries(PHOTO_THEMES).map(([key, val]) => ({ key, label: val.label })),
      progress: state.progress,
      cachedTopicIds: Object.keys(state.notesCache),
      studiedCount: state.studiedCount,
      savedGallery: state.savedGallery,
      myCritiques: state.myCritiques,
      stats: {
        totalTopics: PHOTO_CATALOG.length,
        masteredTopics: masteredCount,
        studiedPhotos: state.studiedCount,
        savedCount: state.savedGallery.length,
        critiqueCount: state.myCritiques.length
      }
    };
  }

  function setPhotoProgress(topicId, status) {
    if (!['todo', 'learning', 'mastered'].includes(status)) throw new Error('无效状态');
    const state = readPhotoState();
    state.progress[topicId] = status;
    writeJsonFile(PHOTO_FILE, state);
    return getPhotoOverview();
  }

  async function explainPhotoTopic(topicId, { force = false } = {}) {
    const topic = PHOTO_CATALOG.find((t) => t.id === topicId);
    if (!topic) throw new Error('未找到对应的摄影专题');
    const state = readPhotoState();
    if (!force && state.notesCache[topicId]) {
      return { topic, detail: state.notesCache[topicId], cached: true };
    }

    const systemPrompt = `你是一位擅长把专业摄影讲得通俗易懂的摄影导师。
请围绕摄影专题「${topic.title}」（简介：${topic.brief}），输出一份适合实战上手的精讲指南。
严格只输出 JSON：
{
  "coreConcept": "核心原理解析（120~200字，避开枯燥术语，讲清画面视觉变化）",
  "actionSteps": ["实战操作步骤 1", "步骤 2", "步骤 3"],
  "commonMistakes": ["新手常见误区 1 及避坑方法", "误区 2"],
  "phoneTip": "如果手头只有手机，如何应用这一技巧（40~80字）",
  "practiceMission": "今天在家或通勤路上就能完成的 1 个 5 分钟实拍小作业"
}`;

    const { parsed, modelName, ms } = await callAssistantJson({
      actionLabel: `摄影精讲 · ${topic.title}`,
      featureKey: 'learning_studio_text',
      systemPrompt,
      userText: `请精讲摄影知识「${topic.title}」。`,
      temperature: 0.4
    });

    const detail = {
      coreConcept: String(parsed?.coreConcept || '').trim(),
      actionSteps: Array.isArray(parsed?.actionSteps) ? parsed.actionSteps.map(String) : [],
      commonMistakes: Array.isArray(parsed?.commonMistakes) ? parsed.commonMistakes.map(String) : [],
      phoneTip: String(parsed?.phoneTip || '').trim(),
      practiceMission: String(parsed?.practiceMission || '').trim(),
      modelName,
      ms,
      generatedAt: Date.now()
    };

    state.notesCache[topicId] = detail;
    if (!state.progress[topicId] || state.progress[topicId] === 'todo') {
      state.progress[topicId] = 'learning';
    }
    writeJsonFile(PHOTO_FILE, state);
    return { topic, detail, cached: false };
  }

  async function suggestShootingParams({ scene, gear = '微单或手机' }) {
    const cleanScene = String(scene || '').trim();
    if (!cleanScene) throw new Error('请描述你要拍摄的场景，例如：傍晚海边拍剪影、夜景人像');

    const systemPrompt = `你是一位经验丰富的摄影指导。根据用户描述的拍摄场景和器材，给出直接可用的推荐拍摄参数与构图机位要点。
严格只输出 JSON：
{
  "aperture": "建议光圈及原因（如 f/2.8 虚化杂乱背景）",
  "shutter": "建议快门及原因（如 1/250s 防止人物轻微晃动）",
  "iso": "建议 ISO 策略（如 ISO 100~400 自动上限 1600）",
  "meteringAndFocus": "测光与对焦模式建议",
  "compositionTips": ["机位与构图建议 1", "建议 2", "建议 3"],
  "postTip": "后期修图一句话重点"
}`;

    const { parsed, modelName, ms } = await callAssistantJson({
      actionLabel: '摄影场景参数建议',
      featureKey: 'learning_studio_text',
      systemPrompt,
      userText: `拍摄场景：${cleanScene}\n使用器材：${gear}`,
      temperature: 0.35
    });

    return { ...parsed, modelName, ms };
  }

  /* ==================== C. 自动抓取精选摄影大片 + AI 视觉拉片（学完一张看下一张） ==================== */
  async function fetchBingPhotoCandidates() {
    const candidates = [];
    for (const idx of [0, 8]) {
      try {
        const url = `https://cn.bing.com/HPImageArchive.aspx?format=js&idx=${idx}&n=8&mkt=zh-CN`;
        const resp = await httpRequestBuffer(url, { method: 'GET', timeoutMs: 12000, useProxy: false });
        if (resp.status !== 200) continue;
        const json = JSON.parse(resp.buffer.toString('utf8'));
        const images = Array.isArray(json?.images) ? json.images : [];
        for (const img of images) {
          if (!img?.url) continue;
          const fullUrl = img.url.startsWith('http') ? img.url : `https://cn.bing.com${img.url}`;
          // 使用 1280/1920 清晰版
          candidates.push({
            imageUrl: fullUrl,
            title: String(img.title || 'Bing 每日精选摄影').trim(),
            credit: String(img.copyright || 'Bing 精选摄影').trim(),
            source: 'Bing 每日精选',
            exifText: ''
          });
        }
      } catch (_) {}
    }
    return candidates;
  }

  async function fetchWikimediaPhotoCandidates(themeKey) {
    const theme = PHOTO_THEMES[themeKey] || PHOTO_THEMES.featured;
    const query = theme.wikiQueries[Math.floor(Math.random() * theme.wikiQueries.length)];
    const useProxy = Boolean(getSystemProxyUrl?.());
    try {
      const apiUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(query + ' filetype:bitmap')}&gsrlimit=18&prop=imageinfo&iiprop=url|extmetadata|mime|size&iiurlwidth=1280&format=json`;
      const resp = await httpRequestBuffer(apiUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'OmniDesk-LearningStudio/2.0 (Personal Study)' },
        timeoutMs: 14000,
        useProxy
      });
      if (resp.status !== 200) return [];
      const data = JSON.parse(resp.buffer.toString('utf8'));
      const pages = Object.values(data?.query?.pages || {});
      const out = [];
      for (const p of pages) {
        const info = p?.imageinfo?.[0];
        if (!info) continue;
        if (!/^image\/(jpeg|jpg|png|webp)$/i.test(info.mime || '')) continue;
        if ((info.width || 0) < 800 || (info.height || 0) < 500) continue;
        const imgUrl = info.thumburl || info.url;
        if (!imgUrl) continue;
        const meta = info.extmetadata || {};
        const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        const title = stripHtml(meta.ObjectName?.value || p.title?.replace(/^File:/i, '').replace(/\.[^.]+$/, '') || '精选摄影作品');
        const artist = stripHtml(meta.Artist?.value || 'Wikimedia Commons');
        const desc = stripHtml(meta.ImageDescription?.value || '').slice(0, 160);
        out.push({
          imageUrl: imgUrl,
          title: title.slice(0, 80),
          credit: artist.slice(0, 80),
          source: 'Wikimedia Commons',
          exifText: desc
        });
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  async function downloadImageAsDataUrl(imageUrl) {
    const isCnDirect = /^https?:\/\/(cn\.bing\.com|www\.bing\.com)/i.test(imageUrl);
    const useProxy = !isCnDirect && Boolean(getSystemProxyUrl?.());
    const resp = await httpRequestBuffer(imageUrl, {
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0 OmniDesk-LearningStudio/2.0' },
      timeoutMs: 20000,
      useProxy
    });
    if (resp.status < 200 || resp.status >= 300 || !resp.buffer?.length) {
      throw new Error(`拉取摄影图失败 (HTTP ${resp.status})`);
    }
    const ct = String(resp.headers?.['content-type'] || 'image/jpeg').split(';')[0].trim();
    const mime = /^image\//i.test(ct) ? ct : 'image/jpeg';
    return `data:${mime};base64,${resp.buffer.toString('base64')}`;
  }

  async function analyzeMasterPhotoWithAi({ imageDataUrl, title, credit, exifText, isUserOwnPhoto = false }) {
    const systemPrompt = isUserOwnPhoto
      ? `你是一位专业且善意鼓励的摄影评片导师。请仔细观察学员上传的摄影作品，从构图、光影曝光、色彩氛围、主体叙事、后期建议 5 个维度给出专业评片和可落地的改进建议。
严格只输出一个 JSON 对象：
{
  "score": 82,
  "oneLineSummary": "一句话总评（不超过 35 字）",
  "composition": "构图分析（肯定亮点 + 指出裁剪或机位可优化处）",
  "lightingAndColor": "曝光、光影层次与色彩搭配分析",
  "storytelling": "主体突出度与画面情绪/故事感评价",
  "estimatedParams": "推测的等效焦段/景深/拍摄时机特征",
  "improvementSteps": ["立即可做的改进建议 1（构图/裁剪）", "改进建议 2（下次同场景怎么拍更好）", "改进建议 3（后期调色方向）"],
  "postProcessing": "具体后期参数调整思路（高光/阴影/色温/饱和度等）"
}`
      : `你是一位顶级的摄影拉片导师，正在带学员通过赏析大师/精选摄影作品学习“这张大片是怎么拍出来的”。
请仔细观察这张摄影图，拆解它的拍摄技法，让没出门拍照的学员也能真正看懂并学会复刻！
严格只输出一个 JSON 对象：
{
  "score": 93,
  "styleTag": "风格题材标签（如：蓝调建筑 / 黄金时刻风光 / 街头光影）",
  "oneLineSummary": "一句话点破这张照片高级在哪（不超过 35 字）",
  "composition": "构图拆解：使用了什么构图法、前景中景背景层次、视觉引导线如何运作",
  "lightingAndColor": "用光与色彩拆解：光线方向/时段、明暗对比、主辅色搭配",
  "estimatedParams": "推测拍摄参数思路：等效焦段、光圈景深、快门速度与 ISO 策略",
  "howToRecreate": ["普通人拿着相机或手机复刻这类大片的步骤 1（机位与视角）", "步骤 2（拍摄时间与光线选择）", "步骤 3（构图避坑要点）"],
  "postProcessing": "后期调色方向（影调、色温、局部提亮压暗建议）",
  "takeaway": "学完这张图最该记住的 1 条黄金摄影法则"
}`;

    const userText = isUserOwnPhoto
      ? `请帮我专业点评这张我拍摄的照片${title ? `（标题/说明：${title}）` : ''}。`
      : `请带我深度拉片解析这张摄影作品：\n作品标题：${title || '精选摄影'}\n来源/作者：${credit || '精选图库'}${exifText ? `\n背景说明：${exifText}` : ''}`;

    return callVisionJson({
      actionLabel: isUserOwnPhoto ? 'AI 摄影评片' : 'AI 大师摄影拉片解析',
      featureKey: 'vision_photo_review',
      systemPrompt,
      userText,
      imageDataUrl,
      temperature: 0.4
    });
  }

  /**
   * 自动抓取下一张未学过的高清精选摄影图 + AI 视觉拉片解析
   */
  async function discoverAndAnalyzePhoto({ theme = 'featured' } = {}) {
    const state = readPhotoState();
    const seenSet = new Set(state.seenUrls);

    let candidates = [];
    if (theme === 'featured') {
      const [bingList, wikiList] = await Promise.all([
        fetchBingPhotoCandidates(),
        fetchWikimediaPhotoCandidates('featured')
      ]);
      candidates = [...bingList, ...wikiList];
    } else {
      const wikiList = await fetchWikimediaPhotoCandidates(theme);
      candidates = wikiList.length ? wikiList : await fetchBingPhotoCandidates();
    }

    if (!candidates.length) {
      throw new Error('暂时未能抓取到外部摄影图片，请检查网络或代理设置后重试');
    }

    // 优先选未看过的图片；若全部看过则重置去重池循环
    let unseen = candidates.filter((c) => !seenSet.has(c.imageUrl));
    if (!unseen.length) {
      state.seenUrls = [];
      unseen = candidates;
    }

    // 随机挑一张（Bing featured 优先按顺序让每天都能刷到新鲜感）
    const picked = theme === 'featured'
      ? unseen[0]
      : unseen[Math.floor(Math.random() * unseen.length)];

    // 下载图片转为 Base64 data URL（既保证前端无防盗链裂图，又可直接喂给 Vision 大模型）
    const imageDataUrl = await downloadImageAsDataUrl(picked.imageUrl);
    const { parsed, modelName, ms, usedVision } = await analyzeMasterPhotoWithAi({
      imageDataUrl,
      title: picked.title,
      credit: picked.credit,
      exifText: picked.exifText,
      isUserOwnPhoto: false
    });

    // 记录已看去重与学习计数
    state.seenUrls.push(picked.imageUrl);
    if (state.seenUrls.length > 200) state.seenUrls = state.seenUrls.slice(-200);
    state.studiedCount = (Number(state.studiedCount) || 0) + 1;
    writeJsonFile(PHOTO_FILE, state);

    const photoStudy = {
      id: uid('pstd'),
      theme,
      imageUrl: picked.imageUrl,
      imageDataUrl,
      title: picked.title,
      credit: picked.credit,
      source: picked.source,
      analysis: {
        score: Number(parsed?.score) || 90,
        styleTag: String(parsed?.styleTag || '精选摄影').trim(),
        oneLineSummary: String(parsed?.oneLineSummary || '').trim(),
        composition: String(parsed?.composition || '').trim(),
        lightingAndColor: String(parsed?.lightingAndColor || '').trim(),
        estimatedParams: String(parsed?.estimatedParams || '').trim(),
        howToRecreate: Array.isArray(parsed?.howToRecreate) ? parsed.howToRecreate.map(String) : [],
        postProcessing: String(parsed?.postProcessing || '').trim(),
        takeaway: String(parsed?.takeaway || '').trim()
      },
      usedVision,
      modelName,
      ms,
      createdAt: Date.now()
    };

    writeAppLog?.('INFO', 'LEARNING', `完成精选摄影拉片解析: ${picked.title}`, { theme, source: picked.source, ms, modelName });
    return { item: photoStudy, studiedCount: state.studiedCount };
  }

  /**
   * 收藏拉片学习笔记到灵感库
   */
  function savePhotoInspiration(payload = {}) {
    if (!payload.imageUrl && !payload.imageDataUrl) throw new Error('缺少图片信息');
    const state = readPhotoState();
    const exists = state.savedGallery.find((x) => x.imageUrl && x.imageUrl === payload.imageUrl);
    if (exists) return { duplicated: true, item: exists, savedGallery: state.savedGallery };

    // 收藏时保留外链或压缩/原图数据（限制数量最多 40 张避免 JSON 过大）
    const entry = {
      id: payload.id || uid('pinsp'),
      title: String(payload.title || '精选摄影灵感').trim(),
      credit: String(payload.credit || '').trim(),
      source: String(payload.source || '').trim(),
      imageUrl: String(payload.imageUrl || '').trim(),
      thumbnail: payload.imageUrl ? '' : String(payload.imageDataUrl || '').slice(0, 600000),
      analysis: payload.analysis || {},
      savedAt: Date.now()
    };
    state.savedGallery.unshift(entry);
    state.savedGallery = state.savedGallery.slice(0, 40);
    writeJsonFile(PHOTO_FILE, state);
    return { duplicated: false, item: entry, savedGallery: state.savedGallery };
  }

  function deletePhotoInspiration(id) {
    const state = readPhotoState();
    state.savedGallery = state.savedGallery.filter((x) => x.id !== id);
    writeJsonFile(PHOTO_FILE, state);
    return { savedGallery: state.savedGallery };
  }

  /**
   * 上传个人照片进行 AI 视觉评片并保存到作品集
   */
  async function critiqueUserPhoto({ imageDataUrl, title = '' }) {
    const rawUrl = String(imageDataUrl || '').trim();
    if (!rawUrl.startsWith('data:image/')) {
      throw new Error('请上传有效的图片文件（JPG / PNG / WebP）');
    }
    if (rawUrl.length > 8 * 1024 * 1024) {
      throw new Error('图片体积过大，请上传 5MB 以内的照片');
    }

    const { parsed, modelName, ms, usedVision } = await analyzeMasterPhotoWithAi({
      imageDataUrl: rawUrl,
      title,
      isUserOwnPhoto: true
    });

    const entry = {
      id: uid('pcrit'),
      title: String(title || '我的摄影作品').trim(),
      imageDataUrl: rawUrl,
      analysis: {
        score: Math.max(0, Math.min(100, Number(parsed?.score) || 80)),
        oneLineSummary: String(parsed?.oneLineSummary || '').trim(),
        composition: String(parsed?.composition || '').trim(),
        lightingAndColor: String(parsed?.lightingAndColor || '').trim(),
        storytelling: String(parsed?.storytelling || '').trim(),
        estimatedParams: String(parsed?.estimatedParams || '').trim(),
        improvementSteps: Array.isArray(parsed?.improvementSteps) ? parsed.improvementSteps.map(String) : [],
        postProcessing: String(parsed?.postProcessing || '').trim()
      },
      usedVision,
      modelName,
      ms,
      createdAt: Date.now()
    };

    const state = readPhotoState();
    state.myCritiques.unshift(entry);
    state.myCritiques = state.myCritiques.slice(0, 20);
    writeJsonFile(PHOTO_FILE, state);
    writeAppLog?.('INFO', 'LEARNING', `完成个人摄影 AI 评片 (得分 ${entry.analysis.score})`, { ms, modelName });
    return { item: entry, myCritiques: state.myCritiques };
  }

  function deleteUserCritique(id) {
    const state = readPhotoState();
    state.myCritiques = state.myCritiques.filter((x) => x.id !== id);
    writeJsonFile(PHOTO_FILE, state);
    return { myCritiques: state.myCritiques };
  }

  return {
    getArchOverview,
    setArchProgress,
    explainArchTopic,
    reviewSystemDesign,
    getPhotoOverview,
    setPhotoProgress,
    explainPhotoTopic,
    suggestShootingParams,
    discoverAndAnalyzePhoto,
    savePhotoInspiration,
    deletePhotoInspiration,
    critiqueUserPhoto,
    deleteUserCritique
  };
}

module.exports = {
  createLearningStudio,
  ARCH_CATALOG,
  PHOTO_CATALOG
};
