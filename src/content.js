/**
 * AI Chat TOC - Content Script
 * 负责解析页面内容并生成目录
 */

// 配置项
const CONFIG = {
  selectors: {
    chatgpt: {
      // 查找所有用户提问的容器
      // 策略：多级回退，应对 ChatGPT DOM 大改版（角色识别见 getChatMsgRole）
      // v1 旧版（2026-10 前）：消息容器带 data-message-author-role="user"
      // v2 2026-10 匿名态新版（原子类重构）：ol[data-conversation-transcript] > li[data-message-role="user"]，
      //   用户文本在 [data-user-message-copy]，AI 回复在 [data-assistant-markdown-root]
      // v3 2026-10 登录态 app-shell 重写：消息单元 [data-content-search-unit-key]（user/assistant 交替），
      //   用户文本在 [data-user-message-bubble]，AI 单元含 h4[data-conversation-role="assistant"]
      userMessage: '[data-message-author-role="user"], [data-conversation-transcript] li[data-message-role="user"], [data-content-search-unit-key]',
      contentContainer: 'main', // 主要滚动区域
      scrollTarget: 'main .react-scroll-to-bottom--css-ikkyv-79elbk' // 或者是 html/body，视具体实现而定
    },
    gemini: {
      // Gemini 选择器
      userMessage: '.user-query-bubble-with-background .query-text',
      aiMessage: '.response-content .model-response-text',
      contentContainer: 'main'
    },
    claude: {
      // Claude 的用户消息选择器
      // 用户消息：.font-large 或 .font-user-message
      userMessage: '.font-large, .font-user-message',
      // AI 回复：.font-claude-response-body（每个段落都有这个类）
      aiMessage: '.font-claude-response-body',
      // 主容器包含所有对话（每个对话是独立的 DIV）
      contentContainer: '.flex-1.flex.flex-col.px-4.max-w-3xl.mx-auto.w-full.pt-1',
      scrollTarget: 'main'
    }
  },
  pollingInterval: 1000 // 轮询间隔（毫秒），用于 MutationObserver 之外的兜底
};

// ==================== 国际化 (i18n) ====================
// 按浏览器首选语言自动选择中文或英文：zh 开头用中文，其余一律英文
const UI_LANG = (() => {
  const lang = (navigator.language
    || (navigator.languages && navigator.languages[0])
    || 'en').toLowerCase();
  return lang.startsWith('zh') ? 'zh' : 'en';
})();

const I18N = {
  zh: {
    contents: '目录',
    exportMdTip: '导出为 Markdown',
    openTip: '展开完整目录',
    collapseTip: '收起目录',
    bookmarkTip: '收藏提问',
    unbookmarkTip: '取消收藏',
    filterBookmarkedTip: '只看已收藏',
    filterAllTip: '显示全部',
    noBookmarks: '还没有收藏的提问',
    noReply: '暂无回复',
    replyWord: '回复',
    dialogTitle: '选择要导出的对话',
    selectAll: '全选',
    deselectAll: '取消全选',
    invert: '反选',
    selected: '已选择',
    cancel: '取消',
    exportSelected: '导出为MD文档',
    selectAtLeastOne: '请至少选择一个对话',
    exportTime: '导出时间：',
    platformUnknown: '无法识别当前平台，导出失败。',
    extractImprecise: '无法精确提取对话结构，仅导出目录项。',
    extractGeminiFailed: '无法提取 Gemini 对话内容，可能选择器已失效。',
    extractClaudeNoContainer: '无法提取 Claude 对话内容，主容器未找到。',
    extractClaudeFailed: '无法提取 Claude 对话内容，可能选择器已失效。'
  },
  en: {
    contents: 'Contents',
    exportMdTip: 'Export as Markdown',
    openTip: 'Open full TOC',
    collapseTip: 'Collapse TOC',
    bookmarkTip: 'Bookmark',
    unbookmarkTip: 'Remove bookmark',
    filterBookmarkedTip: 'Bookmarked only',
    filterAllTip: 'Show all',
    noBookmarks: 'No bookmarked questions yet',
    noReply: 'No reply',
    replyWord: 'Reply',
    dialogTitle: 'Select Conversations to Export',
    selectAll: 'Select All',
    deselectAll: 'Deselect All',
    invert: 'Invert',
    selected: 'Selected',
    cancel: 'Cancel',
    exportSelected: 'Export as Markdown',
    selectAtLeastOne: 'Please select at least one conversation',
    exportTime: 'Export time: ',
    platformUnknown: 'Cannot identify the current platform, export failed.',
    extractImprecise: 'Could not extract conversation structure precisely, only TOC items exported.',
    extractGeminiFailed: 'Failed to extract Gemini conversation content, selectors may be outdated.',
    extractClaudeNoContainer: 'Failed to extract Claude conversation content, main container not found.',
    extractClaudeFailed: 'Failed to extract Claude conversation content, selectors may be outdated.'
  }
};

// 取当前语言对应的文案，缺失时回退到英文，再回退到 key 本身
function t(key) {
  return (I18N[UI_LANG] && I18N[UI_LANG][key]) || I18N.en[key] || key;
}

// 弹窗/预览打开期间临时隐藏右侧目录，避免 pinned 目录凭超高 z-index 盖住 modal
function setTocOverlayHidden(hidden) {
  const container = document.getElementById('ai-toc-container');
  if (!container) return;

  if (hidden) {
    hidePeek(true);
    container.dataset.modalHidden = 'true';
    container.style.setProperty('display', 'none', 'important');
  } else if (container.dataset.modalHidden === 'true') {
    delete container.dataset.modalHidden;
    container.style.removeProperty('display');
  }
}

function closeExportDialog(dialog) {
  if (dialog) dialog.remove();
  setTocOverlayHidden(false);
}

// 状态
let tocItems = [];
let currentPlatform = 'unknown';
// 从 localStorage 读取收藏状态，如果没有则初始化为空 Set
// 使用新的 stableId 格式（基于内容哈希），确保 DOM 重排后收藏状态不丢失
let bookmarkedItems; // 存储已收藏的项的 stableId
try {
  const raw = JSON.parse(localStorage.getItem('bookmarkedItems') || '[]');
  bookmarkedItems = new Set(Array.isArray(raw) ? raw : []);
} catch (e) {
  // localStorage 损坏时不致整个脚本启动失败
  bookmarkedItems = new Set();
}

// 上次渲染的数据签名，用于跳过无变化的 DOM 操作（防 hover 闪烁）
let lastRenderSignature = '';

// 实时 DOM 元素映射：stableId -> 最新解析到的页面消息元素
// 每次 parse 都刷新（即使文本 diff 未变），避免宿主框架重建节点或原生 id 变化导致锚点定位错位
const liveElementMap = new Map();

// ChatGPT 虚拟滚动缓存:曾经见过的 user 消息(即使被移出 DOM 也保留在目录里)
// ChatGPT 会把视口外的消息从 DOM 完全移除,parseChatGPT 查不到,导致目录缺项
// 持久化到 sessionStorage:刷新页面后目录立即显示全部历史消息,不用等滚动加载
// (用 sessionStorage 而非 localStorage:标签页隔离,避免多标签页互相污染;关闭标签页自动清理)
let knownUserOrder = []; // stableId 数组,按首次见到顺序
let knownUserMap = new Map(); // stableId -> item
try {
  const cached = JSON.parse(sessionStorage.getItem('aiTocChatgptCache') || '[]');
  if (Array.isArray(cached)) {
    cached.forEach(it => {
      if (it && it.stableId) {
        knownUserMap.set(it.stableId, it);
        knownUserOrder.push(it.stableId);
      }
    });
  }
} catch (e) { /* sessionStorage 损坏,忽略 */ }

// 会话标识:用 URL pathname 检测会话切换(比 stableId 碰撞检测可靠)
// 切换会话时清空虚拟滚动缓存,避免旧会话目录混入新会话
let lastConvKey = '';
let scannedConvKey = ''; // 已扫描的会话 pathname，持久化到 sessionStorage 避免刷新重复扫描
try { lastConvKey = sessionStorage.getItem('aiTocChatgptConvKey') || ''; } catch (e) {}
try { scannedConvKey = sessionStorage.getItem('aiTocChatgptScannedConvKey') || ''; } catch (e) {}

// 初始化
function init() {
  detectPlatform();

  if (currentPlatform === 'claude') {
    // Claude 是单页应用（SPA）：首次加载可能落在首页。
    // 首页不显示目录（isClaudeConversationPage 返回 false），
    // 但从首页点进对话页时，SPA 路由不会重新加载本脚本，
    // 导致目录不出现（只有手动刷新页面才显示）。
    // 解决：在对话页立即初始化；并监听路由变化，进入对话页时自动补初始化。
    if (isClaudeConversationPage()) {
      setupClaude();
    }
    watchClaudeRoute();
    return;
  }

  // 其他平台正常初始化
  setTimeout(() => {
    createContainer();
    startObserving();
  }, 1000);
}

// Claude 初始化（创建容器 + 启动监听），幂等：容器已存在则跳过
function setupClaude() {
  if (document.getElementById('ai-toc-container')) return;
  // 延迟一点，确保对话 DOM 渲染完成
  setTimeout(() => {
    createContainer();
    startObserving();
  }, 1000);
}

// 监听 Claude SPA 路由变化，进入对话页时自动初始化目录
// 覆盖：首页 → 对话页、对话间切换、新对话发消息后 DOM 出现等场景
function watchClaudeRoute() {
  // 幂等守卫：history hook / 事件监听只安装一次，避免重复包装与监听器叠加
  if (window.__tocRouteHooked) return;
  window.__tocRouteHooked = true;

  let lastPath = window.location.pathname;

  const check = () => {
    if (window.location.pathname !== lastPath) {
      lastPath = window.location.pathname;
    }
    // 进入对话态（URL 或 DOM 判定）且尚未创建容器 → 补初始化
    if (!document.getElementById('ai-toc-container') && isClaudeConversationPage()) {
      setupClaude();
    }
  };

  // hook history API：SPA 路由的主要触发方式（低延迟响应）
  ['pushState', 'replaceState'].forEach((type) => {
    const orig = history[type];
    history[type] = function (...args) {
      const ret = orig.apply(this, args);
      setTimeout(check, 50);
      return ret;
    };
  });
  // 浏览器前进/后退
  window.addEventListener('popstate', () => setTimeout(check, 50));

  // 兜底轮询：覆盖少数不触发上述事件的导航，以及"URL 不变但 DOM 出现消息"（新对话）的场景
  setInterval(check, 1500);
}

// 查找 Claude 对话主容器（多级回退，应对改版导致的选择器失效）
function findClaudeContainer() {
  const candidates = [
    CONFIG.selectors.claude.contentContainer, // 原精确选择器优先
    'main [class*="max-w-3xl"]',
    'main [class*="max-w"]',
    '[class*="conversation"] [class*="max-w"]',
    'main' // 最终兜底
  ];
  for (const sel of candidates) {
    try {
      const el = document.querySelector(sel);
      // 必须包含多个子元素才视为对话容器（避免选到过宽但无内容的元素）
      if (el && el.children.length >= 2) return el;
    } catch (e) { /* 非法选择器，跳过 */ }
  }
  return null;
}

// 查找 Claude AI 回复段落（多级回退，应对改版导致的选择器失效）
function findClaudeAiParagraphs(container) {
  const selectors = [
    '.font-claude-response-body', // 原精确选择器优先
    '[data-testid="message-content"]',
    '[class*="message-content"]',
    '[class*="response-content"]',
    '[class*="ai-content"]',
    'div.prose',
    'p'
  ];

  for (const sel of selectors) {
    try {
      const elements = container.querySelectorAll(sel);
      const validElements = Array.from(elements).filter(el => {
        const text = el.textContent?.trim();
        return text && text.length > 5;
      });
      if (validElements.length > 0) return validElements;
    } catch (e) { /* 非法选择器，跳过 */ }
  }

  return [];
}

// 查找 Gemini 用户消息（多级回退，应对改版导致的选择器失效）
function findGeminiUserMessages(container = document) {
  const selectors = [
    '.user-query-bubble-with-background .query-text', // 原精确选择器优先
    '[data-testid="user-query"]', // 常见的 data-testid 模式
    '[data-testid="user-message"]',
    '[class*="user-query"]', // 包含 user-query 的类
    '[class*="user-message"]', // 包含 user-message 的类
    '.query-text' // 兜底：所有 query-text 元素
  ];

  for (const sel of selectors) {
    try {
      const elements = container.querySelectorAll(sel);
      const validElements = Array.from(elements).filter(el => {
        const text = el.textContent?.trim();
        return text && text.length > 0;
      });
      if (validElements.length > 0) return validElements;
    } catch (e) { /* 非法选择器，跳过 */ }
  }

  return [];
}

// 查找 Gemini AI 回复（多级回退，应对改版导致的选择器失效）
function findGeminiAiMessages(container = document) {
  const selectors = [
    '.response-content .model-response-text', // 原精确选择器优先
    'STRUCTURED-CONTENT-CONTAINER', // Gemini 特有的结构化内容标签
    '[data-testid="model-response"]', // 常见的 data-testid 模式
    '[data-testid="ai-response"]',
    '[class*="response-content"]', // 包含 response-content 的类
    '[class*="ai-response"]', // 包含 ai-response 的类
    '[class*="model-response"]', // 包含 model-response 的类
    'div.prose', // 常见的富文本类
    '.model-response-text' // 兜底：所有 model-response-text 元素
  ];

  for (const sel of selectors) {
    try {
      const elements = container.querySelectorAll(sel);
      const validElements = Array.from(elements).filter(el => {
        const text = el.textContent?.trim();
        return text && text.length > 0;
      });
      if (validElements.length > 0) return validElements;
    } catch (e) { /* 非法选择器，跳过 */ }
  }

  return [];
}

// 检查是否是 Gemini 用户消息元素
function isGeminiUserElement(el) {
  // 多级判断，应对改版
  if (el.classList.contains('query-text')) return true;
  if (el.closest('[class*="user-query"]')) return true;
  if (el.closest('[data-testid*="user-"]')) return true;
  return false;
}

// 检查是否是 Gemini AI 回复元素
function isGeminiAiElement(el) {
  // 多级判断，应对改版
  if (el.tagName === 'STRUCTURED-CONTENT-CONTAINER') return true;
  if (el.classList.contains('model-response-text')) return true;
  if (el.closest('[class*="response-content"]')) return true;
  if (el.closest('[data-testid*="response"]')) return true;
  return false;
}

// 检查是否在 Claude 对话详情页
function isClaudeConversationPage() {
  // 方法1：检查 URL 路径
  // Claude 对话详情页的 URL 格式类似：https://claude.ai/chat/conv-xxxxx
  // 首页的 URL 是：https://claude.ai/ 或 https://claude.ai/chat
  const pathname = window.location.pathname;
  // 如果路径是 /chat 或 / 或空，说明是在首页
  if (pathname === '/' || pathname === '/chat' || pathname === '' || pathname.endsWith('/chat')) {
    return false;
  }
  // 如果路径包含 /chat/conv-，说明是在对话详情页
  if (pathname.includes('/chat/conv-') || pathname.includes('/chat/archive')) {
    return true;
  }
  // 方法2：检查页面上是否有对话容器作为兜底
  const mainContainer = findClaudeContainer();
  if (!mainContainer) {
    return false;
  }
  // 检查容器内是否有用户消息或 AI 回复
  const hasUserMessage = mainContainer.querySelector(CONFIG.selectors.claude.userMessage);
  const hasAiMessage = findClaudeAiParagraphs(mainContainer).length > 0;
  return hasUserMessage || hasAiMessage;
}

// 识别当前平台
function detectPlatform() {
  const host = window.location.hostname;
  if (host.includes('chatgpt.com')) {
    currentPlatform = 'chatgpt';
  } else if (host.includes('gemini.google.com')) {
    currentPlatform = 'gemini';
  } else if (host.includes('claude.com') || host.includes('claude.ai')) {
    currentPlatform = 'claude';
  }
}

// SVG 图标常量
const BOOKMARK_ICON_SVG = `
  <svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path>
  </svg>
`;

const OPEN_PANEL_ICON_SVG = `
  <svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="1.9" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect width="18" height="18" x="3" y="3" rx="2"></rect>
    <path d="M15 3v18"></path>
  </svg>
`;

const COLLAPSE_ICON_SVG = `
  <svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="m9 18 6-6-6-6"></path>
  </svg>
`;

const DOWNLOAD_ICON_SVG = `
  <svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
    <polyline points="7 10 12 15 17 10"></polyline>
    <line x1="12" y1="15" x2="12" y2="3"></line>
  </svg>
`;

// 面板内是否只看收藏
let filterBookmarkedOnly = false;

// 探测宿主页面当前明暗主题（浅色/深色），使目录和浮卡在三平台双主题下都清晰自然
function detectIsLightTheme() {
  const candidates = [document.body, document.querySelector('main'), document.documentElement];
  for (const el of candidates) {
    if (!el) continue;
    const bg = getComputedStyle(el).backgroundColor;
    const m = bg && bg.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/);
    if (!m) continue;
    const alpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
    if (alpha < 0.1) continue;
    const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
    return lum > 150;
  }
  const root = document.documentElement;
  if (root.classList.contains('dark') || root.dataset.theme === 'dark') return false;
  if (root.classList.contains('light') || root.dataset.theme === 'light') return true;
  return !window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function syncTheme() {
  const isLight = detectIsLightTheme();
  const container = document.getElementById('ai-toc-container');
  if (container) container.classList.toggle('toc-light', isLight);
  if (peekEl) peekEl.classList.toggle('toc-light', isLight);
  const dialog = document.getElementById('ai-toc-export-dialog');
  if (dialog) dialog.classList.toggle('toc-light', isLight);
}

// 创建 UI 容器
function createContainer() {
  if (document.getElementById('ai-toc-container')) return;

  const container = document.createElement('div');
  container.id = 'ai-toc-container';

  const header = document.createElement('div');
  header.className = 'ai-toc-header';
  header.innerHTML = `
    <div class="ai-toc-title-group">
      <span class="ai-toc-title">${t('contents')}</span>
      <span class="ai-toc-count">0</span>
    </div>
    <div class="ai-toc-controls">
      <button type="button" class="ai-toc-icon-btn ai-toc-filter" title="${t('filterBookmarkedTip')}">${BOOKMARK_ICON_SVG}</button>
      <button type="button" class="ai-toc-icon-btn ai-toc-export" title="${t('exportMdTip')}">${DOWNLOAD_ICON_SVG}</button>
      <button type="button" class="ai-toc-icon-btn ai-toc-collapse" title="${t('collapseTip')}">${COLLAPSE_ICON_SVG}</button>
    </div>
  `;

  header.querySelector('.ai-toc-filter').onclick = toggleBookmarkFilter;
  header.querySelector('.ai-toc-export').onclick = showExportDialog;
  header.querySelector('.ai-toc-collapse').onclick = () => setPanelOpen(false);

  const list = document.createElement('div');
  list.id = 'ai-toc-list';

  // 空状态提示（面板内开启「只看收藏」且暂无收藏时显示）
  const emptyEl = document.createElement('div');
  emptyEl.className = 'ai-toc-empty';
  emptyEl.textContent = t('noBookmarks');

  container.appendChild(header);
  container.appendChild(list);
  container.appendChild(emptyEl);
  document.body.appendChild(container);

  // 独立于容器之外的悬浮预览卡（fixed 定位在细条左侧，绝不遮挡细条，支持丝滑纵滑与防裁切）
  // 展开完整目录的入口收纳在浮卡右上角，收起态细条保持纯粹横条、零多余图标
  peekEl = document.createElement('div');
  peekEl.className = 'ai-toc-peek';
  peekEl.innerHTML = `
    <div class="ai-toc-peek-header">
      <div class="ai-toc-peek-title"></div>
      <div class="ai-toc-peek-actions">
        <button type="button" class="ai-toc-peek-btn ai-toc-peek-bookmark" title="${t('bookmarkTip')}">${BOOKMARK_ICON_SVG}</button>
        <button type="button" class="ai-toc-peek-btn ai-toc-peek-open" title="${t('openTip')}">${OPEN_PANEL_ICON_SVG}</button>
      </div>
    </div>
    <div class="ai-toc-peek-snippet"></div>
  `;
  document.body.appendChild(peekEl);

  syncTheme();

  // 阻止滚动事件冒泡到页面，避免鼠标在目录上滚动时页面也滚动
  list.addEventListener('wheel', (e) => {
    e.stopPropagation();
  }, { passive: true });

  // 收起态交互：鼠标沿细条纵滑时波浪放大并同步更新左侧浮卡；移入浮卡保持展开
  container.addEventListener('mousemove', handleRailMove);
  container.addEventListener('mouseleave', () => scheduleHidePeek(180));

  peekEl.addEventListener('mouseenter', () => {
    cancelHidePeek();
  });
  peekEl.addEventListener('mouseleave', (e) => {
    if (e.relatedTarget && container.contains(e.relatedTarget)) return;
    scheduleHidePeek(140);
  });
  peekEl.addEventListener('click', handlePeekClick);

  // 细条自身滚动时隐藏浮卡，防止浮卡与滚动后的行错位
  list.addEventListener('scroll', () => {
    if (!container.classList.contains('pinned')) hidePeek(true);
  }, { passive: true });

  // Esc 关面板（导出弹窗打开时让给它）
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('ai-toc-export-dialog')) return;
    const c = document.getElementById('ai-toc-container');
    if (c && c.classList.contains('pinned')) setPanelOpen(false);
  });

  // 监听系统配色切换
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTheme);
  } catch (e) {}

  // 阅读位置跟踪 + ChatGPT 虚拟滚动即时补录
  let chatgptScrollSyncTimer = null;
  document.addEventListener('scroll', () => {
    scheduleActiveUpdate();
    if (currentPlatform === 'chatgpt' && !window.__tocScanning) {
      if (chatgptScrollSyncTimer) clearTimeout(chatgptScrollSyncTimer);
      chatgptScrollSyncTimer = setTimeout(() => {
        chatgptScrollSyncTimer = null;
        if (!window.__tocScanning) updateTOC();
      }, 160);
    }
  }, true);
}

// ==================== 面板开关与收藏筛选 ====================
function setPanelOpen(open) {
  const container = document.getElementById('ai-toc-container');
  if (!container) return;
  if (open) {
    hidePeek(true);
    clearRailWave();
    container.classList.add('pinned');
    applyPanelFilter();
    // 打开面板后把当前阅读项滚入可视区，避免长对话里找不到自己在哪
    requestAnimationFrame(() => {
      const active = container.querySelector('#ai-toc-list .ai-toc-item.active');
      if (active) active.scrollIntoView({ block: 'nearest' });
    });
  } else {
    container.classList.remove('pinned');
    if (filterBookmarkedOnly) {
      filterBookmarkedOnly = false;
      applyPanelFilter();
    }
  }
}

function toggleBookmarkFilter() {
  filterBookmarkedOnly = !filterBookmarkedOnly;
  applyPanelFilter();
}

function applyPanelFilter() {
  const container = document.getElementById('ai-toc-container');
  const list = document.getElementById('ai-toc-list');
  if (!container || !list) return;

  const filterBtn = container.querySelector('.ai-toc-filter');
  if (filterBtn) {
    filterBtn.classList.toggle('active', filterBookmarkedOnly);
    filterBtn.title = filterBookmarkedOnly ? t('filterAllTip') : t('filterBookmarkedTip');
  }

  let shown = 0;
  const isPinned = container.classList.contains('pinned');
  Array.from(list.children).forEach((div) => {
    const hide = isPinned && filterBookmarkedOnly && !div.classList.contains('bookmarked');
    div.classList.toggle('filtered-out', hide);
    if (!hide) shown++;
  });

  const emptyEl = container.querySelector('.ai-toc-empty');
  if (emptyEl) {
    emptyEl.classList.toggle('visible', isPinned && filterBookmarkedOnly && shown === 0);
  }
}

// ==================== 收起态：波浪细条 + 左侧悬浮预览卡 ====================
let peekEl = null;
let peekRow = null;
let peekHideTimer = null;
let lastRailX = 0;
let lastRailY = 0;
let aimLockUntil = 0;
let currentWaveRows = [];

function cancelHidePeek() {
  if (peekHideTimer) {
    clearTimeout(peekHideTimer);
    peekHideTimer = null;
  }
}

function scheduleHidePeek(delay = 160) {
  cancelHidePeek();
  peekHideTimer = setTimeout(() => {
    peekHideTimer = null;
    hidePeek(true);
  }, delay);
}

function clearRailWave() {
  currentWaveRows.forEach((el) => el.removeAttribute('data-wave'));
  currentWaveRows = [];
}

function applyRailWave(hoveredRow) {
  const list = document.getElementById('ai-toc-list');
  if (!list) return;
  const children = Array.from(list.children);
  const idx = children.indexOf(hoveredRow);
  clearRailWave();
  if (idx < 0) return;

  const radius = 3;
  for (let offset = -radius; offset <= radius; offset++) {
    const target = children[idx + offset];
    if (!target) continue;
    target.setAttribute('data-wave', String(Math.abs(offset)));
    currentWaveRows.push(target);
  }
}

function hidePeek(clearWave = false) {
  cancelHidePeek();
  if (peekEl) {
    peekEl.classList.remove('visible', 'gliding');
  }
  peekRow = null;
  aimLockUntil = 0;
  if (clearWave) clearRailWave();
}

// 获取某条用户提问对应的预览摘要（优先下一条 AI 回复，其次用户多行正文续行）
function getReplySnippetForUser(userItem) {
  const idx = tocItems.findIndex(it => it.stableId === userItem.stableId);
  if (idx >= 0) {
    for (let i = idx + 1; i < tocItems.length; i++) {
      if (tocItems[i].type === 'user') break;
      if (tocItems[i].type === 'ai') {
        const snip = tocItems[i].snippet || tocItems[i].text;
        if (snip) return snip;
      }
    }
  }
  return userItem.replySnippet || userItem.extraText || '';
}

function showPeek(row) {
  const container = document.getElementById('ai-toc-container');
  if (!peekEl || !container) return;
  const item = tocItems.find(it => it.stableId === row.dataset.stableId);
  if (!item) return hidePeek(true);

  const wasVisible = peekEl.classList.contains('visible');
  peekRow = row;

  const titleEl = peekEl.querySelector('.ai-toc-peek-title');
  const snippetEl = peekEl.querySelector('.ai-toc-peek-snippet');
  const bmBtn = peekEl.querySelector('.ai-toc-peek-bookmark');

  if (titleEl) titleEl.textContent = item.text;
  const snippet = getReplySnippetForUser(item);
  if (snippetEl) {
    snippetEl.textContent = snippet;
    snippetEl.classList.toggle('has-content', !!snippet);
  }

  const isBm = bookmarkedItems.has(item.stableId);
  if (bmBtn) {
    bmBtn.classList.toggle('bookmarked', isBm);
    bmBtn.title = isBm ? t('unbookmarkTip') : t('bookmarkTip');
  }

  // 先让浮卡处于可测量状态以获取真实高度，再精确定位在细条左侧并做视口边界防裁切
  const cr = container.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const gap = 6;
  const rightPx = Math.max(12, Math.round(window.innerWidth - cr.left + gap));
  peekEl.style.setProperty('--toc-peek-right', rightPx + 'px');

  if (!wasVisible) {
    peekEl.classList.remove('gliding');
    peekEl.classList.add('visible');
  }

  const cardH = peekEl.offsetHeight || 64;
  const rowCenterY = rr.top + rr.height / 2;
  const margin = 12;
  const clampedY = Math.round(
    Math.min(Math.max(margin, rowCenterY - cardH / 2), window.innerHeight - cardH - margin)
  );
  peekEl.style.setProperty('--toc-peek-y', clampedY + 'px');

  if (!wasVisible) {
    // 下一帧启用平滑纵向滑动，避免首次出现时从顶部飞入
    requestAnimationFrame(() => {
      if (peekEl && peekEl.classList.contains('visible')) {
        peekEl.classList.add('gliding');
      }
    });
  }
}

function handleRailMove(e) {
  const container = document.getElementById('ai-toc-container');
  const list = document.getElementById('ai-toc-list');
  if (!peekEl || !container || !list) return;
  if (container.classList.contains('pinned')) return;

  const lr = list.getBoundingClientRect();
  if (e.clientY < lr.top || e.clientY > lr.bottom) {
    // 鼠标移到顶部展开按钮或列表外空白，不触发单条浮卡
    return;
  }

  cancelHidePeek();

  let row = null;
  for (const el of list.children) {
    const tr = el.getBoundingClientRect();
    if (e.clientY >= tr.top && e.clientY <= tr.bottom) {
      row = el;
      break;
    }
  }
  if (!row) return;

  const now = performance.now();
  const dx = e.clientX - lastRailX;
  const dy = e.clientY - lastRailY;
  lastRailX = e.clientX;
  lastRailY = e.clientY;

  // 方向意图保护：当浮卡已显示且鼠标明显向左滑向浮卡准备点击时，短时锁住当前行防斜向误切
  if (peekEl.classList.contains('visible') && peekRow && row !== peekRow) {
    if (dx < -2 && Math.abs(dx) > Math.abs(dy) * 0.85) {
      aimLockUntil = now + 150;
    }
    if (now < aimLockUntil) return;
  }

  if (row !== peekRow || !peekEl.classList.contains('visible')) {
    applyRailWave(row);
    showPeek(row);
  }
}

function handlePeekClick(e) {
  if (!peekEl) return;

  const openBtn = e.target.closest('.ai-toc-peek-open');
  if (openBtn) {
    e.stopPropagation();
    setPanelOpen(true);
    return;
  }

  if (!peekRow) return;
  const item = tocItems.find(it => it.stableId === peekRow.dataset.stableId);
  if (!item) return;

  const bmBtn = e.target.closest('.ai-toc-peek-bookmark');
  if (bmBtn) {
    e.stopPropagation();
    toggleBookmark(item.stableId, peekRow);
    const isBm = bookmarkedItems.has(item.stableId);
    bmBtn.classList.toggle('bookmarked', isBm);
    bmBtn.title = isBm ? t('unbookmarkTip') : t('bookmarkTip');
    return;
  }

  jumpToItem(item, peekRow);
}

// ==================== 阅读位置跟踪（收起态高亮横条 + 面板当前项）====================
// 判定：最后一条「顶部已越过视口 40% 线」的提问 = 当前读到的那条；若全部在下方则回退到首条可见提问。
let activeUpdatePending = false;
let manualActiveLockUntil = 0;

function scheduleActiveUpdate() {
  if (activeUpdatePending) return;
  activeUpdatePending = true;
  requestAnimationFrame(() => {
    activeUpdatePending = false;
    updateActiveItem();
  });
}

function updateActiveItem() {
  if (performance.now() < manualActiveLockUntil) return;
  const list = document.getElementById('ai-toc-list');
  if (!list || !list.children.length) return;

  const idToItem = new Map();
  tocItems.forEach(it => { if (it.type === 'user') idToItem.set(it.stableId, it); });

  const threshold = window.innerHeight * 0.4;
  let currentStableId = null;
  let firstVisibleId = null;
  for (const div of list.children) {
    const item = idToItem.get(div.dataset.stableId);
    const target = item ? getScrollAnchorElement(resolveTargetElement(item)) : null;
    if (!target) continue;
    const top = target.getBoundingClientRect().top;
    if (!firstVisibleId) firstVisibleId = div.dataset.stableId;
    if (top <= threshold) {
      currentStableId = div.dataset.stableId;
    }
  }
  const activeId = currentStableId || firstVisibleId;
  for (const div of list.children) {
    div.classList.toggle('active', div.dataset.stableId === activeId);
  }
}

// 提取单行干净预览摘要（用于悬浮预览卡）
function extractPreviewSnippet(rawText, maxLen = 150) {
  if (!rawText) return '';
  const cleaned = cleanChatText(rawText)
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/[#>*`_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() + '…' : cleaned;
}

// 开始监听 DOM 变化
function startObserving() {
  // 优先监听主内容区（范围更小、AI 流式输出时触发更少）；找不到才回退到 body
  const targetNode = document.querySelector('main') || document.body;

  const callback = function (mutationsList) {
    // 检查是否有需要处理的变化：
    // 1. 结构变化（节点增删）- 处理对话新增、删除等
    // 2. 文本变化 - 处理AI流式输出时的内容更新
    const hasRelevantChange = mutationsList.some(m =>
      m.addedNodes.length > 0 ||
      m.removedNodes.length > 0 ||
      m.type === 'attributes' || // ChatGPT 改 data-message-author-role 时不触发 childList
      (m.type === 'characterData' && m.target.textContent?.trim().length > 0)
    );

    if (!hasRelevantChange) return;

    // 防抖：流式输出时更新更频繁，用更短的防抖时间
    // 区分是否是流式输出场景：如果有文本变化，用150ms防抖；结构变化用300ms
    const hasTextChange = mutationsList.some(m => m.type === 'characterData');
    const debounceTime = hasTextChange ? 150 : 300;

    if (window.__tocUpdateTimer) clearTimeout(window.__tocUpdateTimer);
    window.__tocUpdateTimer = setTimeout(updateTOC, debounceTime);
  };

  const observer = new MutationObserver(callback);
  observer.observe(targetNode, {
    childList: true,
    subtree: true,
    characterData: true, // 监听文本变化，用于流式输出实时更新
    characterDataOldValue: false, // 不需要旧值，减少内存占用
    attributes: true, // 监听 data-message-author-role 变化（ChatGPT 改 role 时不触发 childList）
    attributeFilter: ['data-message-author-role', 'data-message-role'] // 新旧两代 role 属性
  });

  // 初始执行一次
  setTimeout(updateTOC, 1000);

  // 兜底轮询：observer 仍可能遗漏个别边缘变化（元素被原地替换、shadow DOM 等），
  // 导致 tocItems 与实际 DOM 不同步。典型表现：ChatGPT 单条消息时目录卡在显示状态
  // ——发消息瞬间捕获过第 2 个 user 元素，之后该元素 role 被改但未触发 updateTOC。
  // 每 2 秒兜底同步一次，确保 tocItems 最终与 DOM 一致。
  if (window.__tocFallbackPoll) clearInterval(window.__tocFallbackPoll);
  window.__tocFallbackPoll = setInterval(updateTOC, 2000);
}

// 更新目录的核心逻辑
function updateTOC() {
  // 全链路安全包装：单条异常消息不应拖垮整个目录功能
  try {
    if (currentPlatform === 'chatgpt') {
      parseChatGPT();
    } else if (currentPlatform === 'gemini') {
      parseGemini();
    } else if (currentPlatform === 'claude') {
      parseClaude();
    }
    renderTOC();
    syncTheme();
    hideOfficialToc(); // 隐藏 ChatGPT 官方长对话目录（CSS 未命中时的 JS 兜底）
  } catch (e) {
    console.error('[AI Chat TOC] updateTOC failed:', e);
  }
}

// 隐藏 ChatGPT 官方长对话目录（>5 轮自动出现的右侧竖条，与插件目录位置重叠）
// styles.css 已有同名 CSS 规则；此处 JS 兜底应对扩展 CSS 未重载 / 旧版本 / ChatGPT 动态重建等场景。
// 复用 updateTOC 的三重触发：初始执行(1s) + MutationObserver 变化 + 兜底轮询(2s)
function hideOfficialToc() {
  if (currentPlatform !== 'chatgpt') return;
  document.querySelectorAll(
    'div[class*="inset-e-4"][class*="top-1/2"][class*="translate-y-1/2"][class*="z-20"]'
  ).forEach(el => {
    if (el.id === 'ai-toc-container') return; // 防御：绝不隐藏插件自身目录
    el.style.setProperty('display', 'none', 'important');
  });
}

// 新版 ChatGPT 滚动容器不再固定是 main：匿名新版整页滚动，登录态 app-shell 是 .thread-scroll-container。
// 优先精确命中 .thread-scroll-container，否则从消息容器向上找覆盖会话的可滚动祖先
function getChatGPTScrollEl() {
  const direct = document.querySelector('.thread-scroll-container');
  if (direct && direct.scrollHeight > direct.clientHeight + 4) return direct;

  const anchor = document.querySelector('[data-virtualized-turn]')
    || document.querySelector('[data-content-search-unit-key]')
    || document.querySelector('[data-conversation-transcript]')
    || document.querySelector('main');
  let el = anchor ? anchor.parentElement : null;
  while (el && el !== document.documentElement) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
        el.scrollHeight > el.clientHeight + 8 && el.clientHeight >= 160) {
      return el;
    }
    el = el.parentElement;
  }
  return document.scrollingElement || document.documentElement;
}

// 读取 ChatGPT 虚拟列表（[data-virtualized-turn]）上方的占位高度（margin-top > 0 说明上方还有未挂载的早期对话）
function getChatGPTVirtualMarginTop() {
  const firstTurn = document.querySelector('[data-virtualized-turn]');
  if (!firstTurn || !firstTurn.parentElement) return 0;
  const mt = parseFloat(firstTurn.parentElement.style.marginTop || '0');
  return Number.isFinite(mt) ? mt : 0;
}

// 判断当前 ChatGPT 页面上方是否存在未挂载的早期对话，决定是否需要自动扫描补全目录
// 短对话（≤5 轮，无上方虚拟占位且无需向上滚）返回 false，避免开屏无意义抖动
function hasChatGPTUnmountedAbove(scrollEl) {
  if (!scrollEl) return false;
  const hasVirtualized = !!document.querySelector('[data-virtualized-turn]');
  if (hasVirtualized) {
    return getChatGPTVirtualMarginTop() > 2 ||
      scrollEl.scrollTop > 40 ||
      !!document.querySelector('[data-virtualized-turns-above="true"]');
  }
  return scrollEl.scrollHeight > scrollEl.clientHeight + 40;
}

// 进入长对话时自动扫描：沿 ChatGPT 虚拟滚动向上读取全部早期提问并按时间正序缓存进目录，结束后精确回到原阅读位置
// 仅在检测到上方存在未挂载消息、且当前会话尚未扫描时执行；用户手动滚动时立刻中止让权
async function scanWholeConversation() {
  if (currentPlatform !== 'chatgpt') return;
  const convKey = location.pathname;
  if (!convKey || scannedConvKey === convKey || window.__tocScanning) return;
  const scrollEl = getChatGPTScrollEl();
  if (!hasChatGPTUnmountedAbove(scrollEl)) {
    scannedConvKey = convKey;
    try { sessionStorage.setItem('aiTocChatgptScannedConvKey', convKey); } catch (e) {}
    return;
  }

  window.__tocScanning = true;
  let aborted = false;
  const onUserInput = (e) => {
    const container = document.getElementById('ai-toc-container');
    if (e.target && ((container && container.contains(e.target)) || (peekEl && peekEl.contains(e.target)))) return;
    aborted = true;
  };
  window.addEventListener('wheel', onUserInput, true);
  window.addEventListener('touchstart', onUserInput, true);
  window.addEventListener('pointerdown', onUserInput, true);

  // 记录距底部的像素距离：ChatGPT 向上翻页时会动态撑大 scrollHeight，用距底距离可 100% 回到原阅读像素
  const origDistFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop;
  const step = Math.max(Math.round(scrollEl.clientHeight * 0.65), 320);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  let lastCount = knownUserOrder.length;
  let lastScrollHeight = scrollEl.scrollHeight;
  let atTopStable = 0;

  try {
    for (let iter = 0; iter < 80 && !aborted; iter++) {
      const wasNearTop = scrollEl.scrollTop <= 4;
      const nextTop = Math.max(0, scrollEl.scrollTop - step);
      if (typeof scrollEl.scrollTo === 'function') {
        scrollEl.scrollTo({ top: nextTop, behavior: 'instant' });
      } else {
        scrollEl.scrollTop = nextTop;
      }
      // 触顶时给 ChatGPT 足够时间异步前插更早的历史批次；普通翻屏用短等待保持快速
      await wait(wasNearTop || nextTop <= 4 ? 480 : 170);
      if (aborted) break;
      parseChatGPT();
      renderTOC();

      const count = knownUserOrder.length;
      const curScrollHeight = scrollEl.scrollHeight;
      const atRealTop = scrollEl.scrollTop <= 2 && getChatGPTVirtualMarginTop() <= 2;
      if (atRealTop && count === lastCount && curScrollHeight === lastScrollHeight) {
        if (++atTopStable >= 2) break;
      } else {
        atTopStable = 0;
      }
      lastCount = count;
      lastScrollHeight = curScrollHeight;
    }

    if (!aborted) {
      const restoreTop = Math.max(0, scrollEl.scrollHeight - origDistFromBottom);
      if (typeof scrollEl.scrollTo === 'function') {
        scrollEl.scrollTo({ top: restoreTop, behavior: 'instant' });
      } else {
        scrollEl.scrollTop = restoreTop;
      }
      await wait(180);
      parseChatGPT();
      renderTOC();
      updateActiveItem();
      scannedConvKey = convKey;
      try { sessionStorage.setItem('aiTocChatgptScannedConvKey', convKey); } catch (e) {}
    }
  } catch (e) { /* 扫描失败不阻塞主功能 */ }

  window.removeEventListener('wheel', onUserInput, true);
  window.removeEventListener('touchstart', onUserInput, true);
  window.removeEventListener('pointerdown', onUserInput, true);
  window.__tocScanning = false;
}

// ChatGPT 三代 DOM 的消息角色识别
// v1: data-message-author-role；v2: li[data-message-role]；
// v3: 消息单元 [data-content-search-unit-key]，用户消息含 [data-user-message-bubble]，
//     AI 消息含 [data-conversation-role="assistant"]（归属标题 H4）
function getChatMsgRole(el) {
  const r = el.getAttribute('data-message-author-role') || el.getAttribute('data-message-role');
  if (r === 'user' || r === 'assistant') return r;
  if (el.hasAttribute('data-content-search-unit-key')) {
    if (el.querySelector('[data-user-message-bubble]')) return 'user';
    if (el.querySelector('[data-conversation-role="assistant"]')) return 'assistant';
  }
  return null;
}

// 布局无关的 DOM 文本提取：用纯节点遍历还原换行（不依赖 innerText 的 CSS 布局计算）
// 修复 ChatGPT content-visibility:auto 下，未渲染元素 innerText 丢失 <br>/<p> 换行导致
// 滚动前后标题与 stableId 突变、目录产生幽灵重复项并错位跳转的问题
const TOC_BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'PRE', 'BLOCKQUOTE', 'TR', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER'
]);
const TOC_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'BUTTON']);

function extractDomTextWithBreaks(root) {
  if (!root) return '';
  let out = '';
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.nodeValue || '';
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName;
    if (TOC_SKIP_TAGS.has(tag)) return;
    if (tag === 'BR') {
      out += '\n';
      return;
    }
    const isBlock = TOC_BLOCK_TAGS.has(tag);
    if (isBlock && out.length > 0 && !out.endsWith('\n')) out += '\n';
    for (let c = node.firstChild; c; c = c.nextSibling) {
      walk(c);
    }
    if (isBlock && out.length > 0 && !out.endsWith('\n')) out += '\n';
  };
  walk(root);
  return out;
}

// 将当前 DOM 窗口里连续正序的提问列表，按真实时间顺序归并进 knownUserOrder（不倒序、不重复、不丢失）
function mergeChatGPTUserWindow(domUsers) {
  if (!domUsers.length) return;
  const domIds = domUsers.map(u => u.stableId);

  if (knownUserOrder.length === 0) {
    knownUserOrder = [...domIds];
    return;
  }

  // 找当前窗口与 knownUserOrder 的重叠锚点 [(domIdx, knownIdx), ...]
  const anchors = [];
  domIds.forEach((sid, di) => {
    const ki = knownUserOrder.indexOf(sid);
    if (ki >= 0) anchors.push({ di, ki });
  });

  if (anchors.length === 0) {
    // 大跨度拖滚动条跳过了一段：按 distFromBottom 降序（距底越远 = 越早）找准确插入点
    const firstDist = domUsers[0].distFromBottom;
    let insertAt = knownUserOrder.length;
    if (typeof firstDist === 'number') {
      for (let i = 0; i < knownUserOrder.length; i++) {
        const cached = knownUserMap.get(knownUserOrder[i]);
        if (cached && typeof cached.distFromBottom === 'number' && firstDist > cached.distFromBottom) {
          insertAt = i;
          break;
        }
      }
    }
    const fresh = domIds.filter(sid => !knownUserOrder.includes(sid));
    knownUserOrder.splice(insertAt, 0, ...fresh);
    return;
  }

  // 1) 第一个重叠锚点之前的新项 -> 插到该锚点紧前方（向上翻页发现的更早提问）
  const firstAnchor = anchors[0];
  const beforeIds = domIds.slice(0, firstAnchor.di).filter(sid => !knownUserOrder.includes(sid));
  if (beforeIds.length) {
    knownUserOrder.splice(firstAnchor.ki, 0, ...beforeIds);
  }

  // 2) 相邻锚点之间新冒出的项 -> 插到后一个锚点前方
  for (let a = 0; a < anchors.length - 1; a++) {
    const betweenIds = domIds.slice(anchors[a].di + 1, anchors[a + 1].di)
      .filter(sid => !knownUserOrder.includes(sid));
    if (betweenIds.length) {
      const nextKi = knownUserOrder.indexOf(domIds[anchors[a + 1].di]);
      if (nextKi >= 0) knownUserOrder.splice(nextKi, 0, ...betweenIds);
    }
  }

  // 3) 最后一个重叠锚点之后的新项 -> 插到该锚点紧后方（向下翻页或新发消息）
  const lastAnchor = anchors[anchors.length - 1];
  const afterIds = domIds.slice(lastAnchor.di + 1).filter(sid => !knownUserOrder.includes(sid));
  if (afterIds.length) {
    const lastKi = knownUserOrder.indexOf(domIds[lastAnchor.di]);
    if (lastKi >= 0) knownUserOrder.splice(lastKi + 1, 0, ...afterIds);
  }
}

// 解析 ChatGPT 页面
function parseChatGPT() {
  // 会话切换检测(主):URL pathname 变化即视为切换会话,立即清空所有虚拟滚动与节点缓存
  const convKey = location.pathname;
  if (lastConvKey && convKey !== lastConvKey) {
    knownUserMap.clear();
    knownUserOrder = [];
    liveElementMap.clear();
    scannedConvKey = '';
    try {
      sessionStorage.removeItem('aiTocChatgptCache');
      sessionStorage.removeItem('aiTocChatgptScannedConvKey');
    } catch (e) {}
  }
  lastConvKey = convKey;
  try { sessionStorage.setItem('aiTocChatgptConvKey', convKey); } catch (e) {}

  const userSelector = CONFIG.selectors.chatgpt.userMessage;
  // AI 回复选择器 - 查找 assistant 角色的消息（三代 DOM 多级回退，单元容器由 getChatMsgRole 分类）
  const aiSelector = '[data-message-author-role="assistant"], [data-conversation-transcript] li[data-message-role="assistant"], [data-content-search-unit-key]';

  // 获取所有消息（用户 + AI），按页面顺序排列
  const allElements = document.querySelectorAll(`${userSelector}, ${aiSelector}`);

  const newItems = [];
  const scrollEl = getChatGPTScrollEl();
  const scrollH = scrollEl ? scrollEl.scrollHeight : 0;
  const scrollT = scrollEl ? scrollEl.scrollTop : 0;

  // 建立 turnKey -> 已有 stableId 索引，避免虚拟滚动窗口中同文案提问（如多条「嗯」）撞 ID 或重复
  const turnKeyToStableId = new Map();
  knownUserMap.forEach((cached, sid) => {
    if (cached && cached.turnKey) turnKeyToStableId.set(cached.turnKey, sid);
  });

  // 跟踪相同文本出现的次数，用于无 turnKey 的旧版 DOM 解决哈希冲突
  const textCount = new Map();

  // 先过滤掉嵌套元素，只保留顶层元素
  const topLevelElements = [];
  allElements.forEach(el => {
    if (el.offsetParent === null) return; // 跳过隐藏元素

    const isChild = topLevelElements.some(parent => parent.contains(el));
    if (!isChild) {
      // 如果是顶层元素，移除已经在这个列表中的子元素
      for (let i = topLevelElements.length - 1; i >= 0; i--) {
        if (el.contains(topLevelElements[i])) {
          topLevelElements.splice(i, 1);
        }
      }
      topLevelElements.push(el);
    }
  });

  topLevelElements.forEach((el) => {
    const role = getChatMsgRole(el);
    const isUser = role === 'user';
    const isAi = role === 'assistant';

    if (!isUser && !isAi) return;

    // 尝试获取文本内容
    // 新版 DOM 优先从精确文本容器取，且用布局无关的 DOM 遍历提取换行：
    // content-visibility:auto 下直接读 innerText 会在视口外丢失 <br>/<p> 换行，滚动入视口后文本突变导致 stableId 错位
    const textSource = el.querySelector('[data-user-message-copy], [data-user-message-bubble], [data-assistant-markdown-root]');
    const textDiv = extractDomTextWithBreaks(textSource || el);
    let text = textDiv.trim();
    // 统一只取第一行作为标题；跳过单独成行的归属标签行（新版 DOM 兜底）
    const lines = text.split('\n').map(l => l.trim()).filter(
      l => l && !/^(你说|You said|ChatGPT 说|ChatGPT said)[：:]?\s*$/i.test(l)
    );
    text = lines[0] || '';
    if (!text) return;

    const unitKey = el.getAttribute('data-content-search-unit-key') || '';
    const turnKey = el.closest('[data-turn-key]')?.getAttribute('data-turn-key')
      || (unitKey ? unitKey.split(':')[0] : '');

    // 生成稳定唯一 ID：优先复用同一 turnKey 已分配的 stableId；不同 turnKey 若撞文案哈希则追加短 turnKey 后缀
    const hash = hashCode(text);
    let stableId = '';
    if (isUser && turnKey && turnKeyToStableId.has(turnKey)) {
      stableId = turnKeyToStableId.get(turnKey);
    } else {
      const count = textCount.get(hash) || 0;
      textCount.set(hash, count + 1);
      stableId = `ai-toc-msg-${isUser ? 'user' : 'ai'}-${hash}${count > 0 ? `-${count + 1}` : ''}`;
      if (isUser && turnKey) {
        const existing = knownUserMap.get(stableId);
        if (existing && existing.turnKey && existing.turnKey !== turnKey) {
          stableId = `ai-toc-msg-user-${hash}-${turnKey.slice(0, 6)}`;
        }
        turnKeyToStableId.set(turnKey, stableId);
      }
    }

    if (!el.id) {
      el.id = stableId;
    }
    el.dataset.aiTocSid = stableId;
    liveElementMap.set(stableId, el);

    const newItem = {
      id: el.id,
      stableId: stableId,
      unitKey: unitKey,
      turnKey: turnKey,
      text: text,
      type: isUser ? 'user' : 'ai',
    };
    if (isUser) {
      const anchorEl = el.querySelector('[data-user-message-bubble], [data-user-message-copy]') || el;
      const topInViewport = anchorEl.getBoundingClientRect().top;
      if (scrollH > 0) {
        newItem.distFromBottom = Math.round(scrollH - (scrollT + topInViewport));
      }
      if (lines.length > 1) {
        newItem.extraText = extractPreviewSnippet(lines.slice(1).join(' '), 140);
      }
      if (bookmarkedItems.has(stableId)) {
        newItem.bookmarked = true;
      }
    } else if (isAi) {
      newItem.snippet = extractPreviewSnippet(lines.join(' '), 160);
    }
    newItems.push(newItem);
  });

  // 收集当前 DOM 窗口里的用户提问，并把紧跟其后的 AI 摘要挂到对应用户提问上
  const domUsers = [];
  const liveAiAfterUser = new Map(); // userStableId -> [aiItem, ...]
  let currentUserSid = null;
  newItems.forEach((it) => {
    if (it.type === 'user') {
      currentUserSid = it.stableId;
      domUsers.push(it);
      liveAiAfterUser.set(currentUserSid, []);
    } else if (it.type === 'ai' && currentUserSid) {
      liveAiAfterUser.get(currentUserSid).push(it);
    }
  });

  // 先更新每条已见提问的元数据与 AI 摘要，再按真实时间顺位归并进 knownUserOrder
  domUsers.forEach((it) => {
    const aiList = liveAiAfterUser.get(it.stableId) || [];
    const nextAi = aiList[0] || null;
    const prevCached = knownUserMap.get(it.stableId);
    const replySnippet = (nextAi && (nextAi.snippet || nextAi.text))
      || (prevCached && prevCached.replySnippet)
      || '';
    if (replySnippet) it.replySnippet = replySnippet;
    knownUserMap.set(it.stableId, { ...prevCached, ...it });
  });
  mergeChatGPTUserWindow(domUsers);

  // 同步缓存到 sessionStorage(刷新后可恢复,目录立即显示全部历史消息)
  try {
    sessionStorage.setItem('aiTocChatgptCache', JSON.stringify(
      knownUserOrder.map(sid => knownUserMap.get(sid)).filter(Boolean)
    ));
  } catch (e) { /* 存储失败(空间不足等),忽略 */ }

  // 检测是否需要自动扫描上方未挂载的虚拟滚动消息（短对话自动跳过，长虚拟对话仅扫一次）
  if (convKey && scannedConvKey !== convKey && !window.__tocScanning && !window.__tocScanScheduled) {
    if (hasChatGPTUnmountedAbove(scrollEl)) {
      window.__tocScanScheduled = true;
      setTimeout(() => { window.__tocScanScheduled = false; scanWholeConversation(); }, 700);
    } else if (domUsers.length > 0) {
      scannedConvKey = convKey;
      try { sessionStorage.setItem('aiTocChatgptScannedConvKey', convKey); } catch (e) {}
    }
  }

  // 按严格时间正序组装完整目录（已卸载消息保留在原位不消失，已挂载消息携带实时 AI 回复供预览与导出）
  const mergedItems = [];
  knownUserOrder.forEach((sid) => {
    const u = knownUserMap.get(sid);
    if (!u) return;
    mergedItems.push(u);
    const aiList = liveAiAfterUser.get(sid);
    if (aiList && aiList.length) {
      mergedItems.push(...aiList);
    }
  });

  // Diff 检查
  if (tocItems.length === mergedItems.length &&
      tocItems.every((item, i) =>
        item.stableId === mergedItems[i].stableId &&
        item.type === mergedItems[i].type &&
        item.text === mergedItems[i].text)) {
    return;
  }
  tocItems = mergedItems;
}

// 简单的字符串哈希函数，用于生成稳定的 ID
function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32bit integer
  }
  return Math.abs(hash).toString(36); // 转换为字母数字混合的字符串
}

// 解析 Gemini 页面
function parseGemini() {
  // 获取所有用户消息和AI回复
  const userElements = findGeminiUserMessages();
  const aiElements = findGeminiAiMessages();

  // 合并并按文档顺序排序
  const allElements = [...userElements, ...aiElements].sort((a, b) => {
    const position = a.compareDocumentPosition(b);
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });

  const newItems = [];

  // 跟踪相同文本出现的次数，用于解决哈希冲突
  const textCount = new Map();

  // 先过滤掉嵌套元素，只保留顶层元素
  const topLevelElements = [];
  allElements.forEach(el => {
    if (el.offsetParent === null) return; // 跳过隐藏元素

    const isChild = topLevelElements.some(parent => parent.contains(el));
    if (!isChild) {
      // 如果是顶层元素，移除已经在这个列表中的子元素
      for (let i = topLevelElements.length - 1; i >= 0; i--) {
        if (el.contains(topLevelElements[i])) {
          topLevelElements.splice(i, 1);
        }
      }
      topLevelElements.push(el);
    }
  });

  topLevelElements.forEach((el) => {
    const isUser = isGeminiUserElement(el);
    const isAi = isGeminiAiElement(el);

    if (!isUser && !isAi) return;

    // 尝试获取文本内容
    let textDiv = el.innerText || el.textContent;
    // 移除用户消息前面的"你说 "前缀
    if (isUser) {
      textDiv = textDiv.replace(/^你说\s*/, '').replace(/^You said\s*/i, '').trim();
    }
    // 统一只取第一行作为标题
    const lines = textDiv.trim().split('\n');
    const text = lines[0].trim();

    // 生成唯一 ID：哈希 + 出现次数后缀（解决相同内容冲突）
    const hash = hashCode(text);
    const count = textCount.get(hash) || 0;
    textCount.set(hash, count + 1);
    const stableId = `ai-toc-msg-gemini-${isUser ? 'user' : 'ai'}-${hash}${count > 0 ? `-${count + 1}` : ''}`;
    if (!el.id) {
      el.id = stableId;
    }
    el.dataset.aiTocSid = stableId;
    liveElementMap.set(stableId, el);

    if (text) {
      const newItem = {
        id: el.id,
        stableId: stableId,
        text: text,
        type: isUser ? 'user' : 'ai',
      };
      if (isUser && lines.length > 1) {
        newItem.extraText = extractPreviewSnippet(lines.slice(1).join(' '), 140);
      } else if (isAi) {
        newItem.snippet = extractPreviewSnippet(textDiv, 160);
      }
      // 保留收藏状态 - 只对用户消息有效
      if (isUser && bookmarkedItems.has(stableId)) {
        newItem.bookmarked = true;
      }
      newItems.push(newItem);
    }
  });

  // 简单的 Diff 检查 - 使用 stableId 比较更可靠
  if (tocItems.length === newItems.length &&
      tocItems.every((item, i) =>
        item.stableId === newItems[i].stableId &&
        item.type === newItems[i].type &&
        item.text === newItems[i].text)) {
    // console.log('[AI Chat TOC] No changes detected');
    return;
  }

  // console.log('[AI Chat TOC] Updating TOC:', newItems.length, 'items');
  tocItems = newItems;
}

// 解析 Claude 页面
function parseClaude() {
  // Claude 的结构：主容器包含所有对话，每个对话是独立的 DIV
  // 用户消息：有 .font-large 类
  // AI 回复：有 .font-claude-response-body 类（但每个段落都有这个类，所以需要找到第一个段落）
  const mainContainer = findClaudeContainer();

  if (!mainContainer) {
    return;
  }

  const allElements = [];

  // 跟踪相同文本出现的次数，用于解决哈希冲突
  const textCount = new Map();

  // 获取主容器的所有直接子元素
  const children = Array.from(mainContainer.children);

  // console.log('[Claude] Found children:', children.length);

  // 用于跟踪已处理的 AI 回复容器
  const processedAiContainers = new Set();

  children.forEach(child => {
    if (child.offsetParent === null) return; // 跳过隐藏元素

    // 检查是否是用户消息
    const userMsg = child.querySelector(CONFIG.selectors.claude.userMessage);
    if (userMsg) {
      let userText = userMsg.textContent.trim();
      // 只取第一行作为标题
      const lines = userText.split('\n');
      userText = lines[0].trim();
      if (userText) {
        // 生成唯一 ID：哈希 + 出现次数后缀（解决相同内容冲突）
        const hash = hashCode(userText);
        const count = textCount.get(hash) || 0;
        textCount.set(hash, count + 1);
        const stableId = `ai-toc-msg-claude-user-${hash}${count > 0 ? `-${count + 1}` : ''}`;
        if (!userMsg.id) {
          userMsg.id = stableId;
        }
        allElements.push({
          el: userMsg,
          type: 'user',
          text: userText,
          extraText: lines.length > 1 ? extractPreviewSnippet(lines.slice(1).join(' '), 140) : ''
        });
      }
    }

    // 检查是否是 AI 回复 - 查找包含 AI 段落的容器
    // AI 回复容器通常包含多个 AI 段落
    const aiParagraphs = findClaudeAiParagraphs(child);
    if (aiParagraphs.length > 0 && !userMsg) {
      // 这是一个 AI 回复容器
      // 检查是否已经处理过这个容器（通过第一个段落的引用）
      const firstParagraph = aiParagraphs[0];
      const containerKey = firstParagraph.textContent?.trim().substring(0, 50);

      if (!processedAiContainers.has(containerKey)) {
        processedAiContainers.add(containerKey);

        // 取第一段的文本作为标题
        let aiText = '';
        aiParagraphs.forEach(p => {
          const text = p.textContent.trim();
          if (text && text.length > 5 && !aiText) {
            aiText = text; // 取第一段作为标题
          }
        });

        // 只取第一行作为标题
        let displayText = aiText;
        const aiLines = displayText.split('\n');
        if (aiLines.length > 1) {
          displayText = aiLines[0].trim();
        }

        if (displayText && displayText.length > 5) {
          // 生成唯一 ID：哈希 + 出现次数后缀（解决相同内容冲突）
          const hash = hashCode(displayText);
          const count = textCount.get(hash) || 0;
          textCount.set(hash, count + 1);
          const stableId = `ai-toc-msg-claude-ai-${hash}${count > 0 ? `-${count + 1}` : ''}`;
          if (!firstParagraph.id) {
            firstParagraph.id = stableId;
          }
          allElements.push({
            el: firstParagraph,
            type: 'ai',
            text: displayText,
            snippet: extractPreviewSnippet(aiText, 160)
          });
        }
      }
    }
  });

  // console.log('[Claude] Final elements:', allElements.length, 'User:', allElements.filter(e => e.type === 'user').length, 'AI:', allElements.filter(e => e.type === 'ai').length);

  const newItems = [];
  const finalTextCount = new Map();
  allElements.forEach(({ el, type, text, snippet, extraText }) => {
    // 生成唯一 ID（含同文本计数后缀，避免相同提问撞 ID）
    const hash = hashCode(text);
    const count = finalTextCount.get(hash) || 0;
    finalTextCount.set(hash, count + 1);
    const stableId = `ai-toc-msg-claude-${type}-${hash}${count > 0 ? `-${count + 1}` : ''}`;
    if (!el.id) {
      el.id = stableId;
    }
    el.dataset.aiTocSid = stableId;
    liveElementMap.set(stableId, el);

    if (text) {
      const newItem = {
        id: el.id,
        stableId: stableId,
        text: text,
        type: type,
      };
      if (extraText) newItem.extraText = extraText;
      if (snippet) newItem.snippet = snippet;
      // 保留收藏状态 - 只对用户消息有效
      if (type === 'user' && bookmarkedItems.has(stableId)) {
        newItem.bookmarked = true;
      }
      newItems.push(newItem);
    }
  });

  // 简单的 Diff 检查 - 使用 stableId 比较更可靠
  if (tocItems.length === newItems.length &&
      tocItems.every((item, i) =>
        item.stableId === newItems[i].stableId &&
        item.type === newItems[i].type &&
        item.text === newItems[i].text)) {
    // console.log('[AI Chat TOC] No changes detected');
    return;
  }

  // console.log('[AI Chat TOC] Updating TOC:', newItems.length, 'items');
  tocItems = newItems;
}

// 导出为 Markdown
function exportToMarkdown(selectedItems = null) {
  let markdownContent = '';

  // 添加标题
  const title = document.title || 'AI Chat Export';
  markdownContent += `# ${title}\n\n`;
  markdownContent += `> ${t('exportTime')}${new Date().toLocaleString()}\n\n---\n\n`;

  if (currentPlatform === 'chatgpt') {
    markdownContent += extractChatGPTContent(selectedItems);
  } else if (currentPlatform === 'gemini') {
    markdownContent += extractGeminiContent(selectedItems);
  } else if (currentPlatform === 'claude') {
    markdownContent += extractClaudeContent(selectedItems);
  } else {
    markdownContent += '> ' + t('platformUnknown') + '\n';
  }

  downloadFile(markdownContent, `chat-export-${new Date().toISOString().slice(0,10)}.md`);

  // 导出后清理对话框
  const existingDialog = document.getElementById('ai-toc-export-dialog');
  if (existingDialog) {
    closeExportDialog(existingDialog);
  }
}

// 显示导出选择对话框
function showExportDialog() {
  // 如果已存在对话框，先移除
  const existingDialog = document.getElementById('ai-toc-export-dialog');
  if (existingDialog) {
    existingDialog.remove();
  }
  setTocOverlayHidden(true);

  // 创建对话框容器
  const dialog = document.createElement('div');
  dialog.id = 'ai-toc-export-dialog';

  // 从 DOM 提取完整的对话分组（用户全文 + AI 全文），列表 / Markdown / 图片共用同一份数据
  // 避免使用目录摘要（只取首行）导致导出内容过短
  const conversationGroups = getConversationGroups();

  // 生成对话框 HTML
  let itemsHtml = '';
  const aiLabel = getAILabel();
  conversationGroups.forEach((group, groupIndex) => {
    const userText = truncateForImage(group.user.text, 80);
    const aiCount = group.aiReplies.length;
    // 获取第一条 AI 回复的前 60 个字符作为预览
    const aiPreview = aiCount > 0
      ? truncateForImage(group.aiReplies[0], 60)
      : t('noReply');
    itemsHtml += `
      <div class="export-item" data-group-index="${groupIndex}">
        <label class="export-item-label">
          <input type="checkbox" class="export-checkbox" data-group-index="${groupIndex}" checked>
          <div class="export-item-content">
            <div class="export-item-user">🙋 ${escapeHtml(userText)}</div>
            <div class="export-item-ai">🤖 ${aiLabel} ${t('replyWord')} × ${aiCount} · ${escapeHtml(aiPreview)}</div>
          </div>
        </label>
      </div>
    `;
  });

  dialog.innerHTML = `
    <div class="export-dialog-content">
      <div class="export-dialog-header">
        <h3>${t('dialogTitle')}</h3>
        <div class="export-controls">
          <button id="export-select-all" class="export-btn">${t('selectAll')}</button>
          <button id="export-select-none" class="export-btn">${t('deselectAll')}</button>
          <button id="export-select-inverse" class="export-btn">${t('invert')}</button>
        </div>
      </div>
      <div class="export-items-container">
        ${itemsHtml}
      </div>
      <div class="export-dialog-footer">
        <span class="export-count">${t('selected')}: <span id="export-selected-count">${conversationGroups.length}</span> / ${conversationGroups.length}</span>
        <div class="export-actions">
          <button id="export-cancel" class="export-btn export-btn-secondary">${t('cancel')}</button>
          <button id="export-confirm" class="export-btn export-btn-primary">${t('exportSelected')}</button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(dialog);

  // 绑定事件
  const selectAllBtn = dialog.querySelector('#export-select-all');
  const selectNoneBtn = dialog.querySelector('#export-select-none');
  const selectInverseBtn = dialog.querySelector('#export-select-inverse');
  const cancelBtn = dialog.querySelector('#export-cancel');
  const confirmBtn = dialog.querySelector('#export-confirm');
  const checkboxes = dialog.querySelectorAll('.export-checkbox');
  const selectedCountEl = dialog.querySelector('#export-selected-count');

  // 全选
  selectAllBtn.onclick = () => {
    checkboxes.forEach(cb => cb.checked = true);
    updateSelectedCount();
  };

  // 取消全选
  selectNoneBtn.onclick = () => {
    checkboxes.forEach(cb => cb.checked = false);
    updateSelectedCount();
  };

  // 反选
  selectInverseBtn.onclick = () => {
    checkboxes.forEach(cb => cb.checked = !cb.checked);
    updateSelectedCount();
  };

  // 取消
  cancelBtn.onclick = () => {
    closeExportDialog(dialog);
  };

  // 收集当前勾选的对话组索引（导出 Markdown 用）
  const getSelectedIndices = () => {
    const indices = [];
    checkboxes.forEach((cb, index) => {
      if (cb.checked) indices.push(index);
    });
    return indices;
  };

  // 确认导出 Markdown
  confirmBtn.onclick = () => {
    const selectedIndices = getSelectedIndices();

    if (selectedIndices.length === 0) {
      alert(t('selectAtLeastOne'));
      return;
    }

    if (selectedIndices.length === conversationGroups.length) {
      // 全选，直接导出所有
      exportToMarkdown();
    } else {
      // 导出选中的
      exportToMarkdown(selectedIndices);
    }
  };

  // 单个复选框变化
  checkboxes.forEach(cb => {
    cb.onchange = updateSelectedCount;
  });

  // 更新选中数量
  function updateSelectedCount() {
    const checkedCount = Array.from(checkboxes).filter(cb => cb.checked).length;
    selectedCountEl.textContent = checkedCount;
  }
}

// HTML 转义函数
function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// 根据平台获取 AI 回复标签
function getAILabel() {
  switch (currentPlatform) {
    case 'chatgpt':
      return 'ChatGPT';
    case 'gemini':
      return 'Gemini';
    case 'claude':
      return 'Claude';
    default:
      return 'AI';
  }
}

// 提取 ChatGPT 内容 (问答对)
// ==================== 对话分组提取（导出列表 / Markdown 导出 共用）====================
// 从 DOM 提取完整的对话分组：[{ user: { text }, aiReplies: [text, ...] }]
// 这样列表、Markdown、图片用同一份数据，避免目录摘要（只取首行）导致导出内容过短
function getConversationGroups() {
  switch (currentPlatform) {
    case 'chatgpt': return getChatGPTGroups();
    case 'gemini': return getGeminiGroups();
    case 'claude': return getClaudeGroups();
    default: return [];
  }
}

function getChatGPTGroups() {
  // 三代 DOM 多级回退（角色识别见 getChatMsgRole）
  const messages = document.querySelectorAll(
    '[data-message-author-role], [data-conversation-transcript] li[data-message-role], [data-content-search-unit-key]'
  );
  const conversationGroups = [];
  if (messages.length === 0) return conversationGroups;

  let currentGroup = null;
  messages.forEach(msg => {
    const role = getChatMsgRole(msg);
    if (!role) return;
    // 新版 DOM 从精确文本容器取全文，避免混入「你说：/ChatGPT 说：」标签和操作按钮
    let text;
    if (role === 'user') {
      const copies = msg.querySelectorAll('[data-user-message-copy]');
      if (copies.length > 0) {
        text = Array.from(copies).map(c => c.innerText).join('\n\n');
      } else {
        const bubble = msg.querySelector('[data-user-message-bubble]');
        text = (bubble && bubble.innerText) || msg.innerText || msg.textContent;
      }
    } else {
      const mdRoot = msg.querySelector('[data-assistant-markdown-root]');
      text = (mdRoot && mdRoot.innerText) || msg.innerText || msg.textContent;
    }
    text = cleanChatText(text);
    if (!text.trim()) return;

    if (role === 'user') {
      currentGroup = { user: { text }, aiReplies: [] };
      conversationGroups.push(currentGroup);
    } else if (currentGroup) {
      currentGroup.aiReplies.push(text);
    }
  });
  return conversationGroups;
}

function getGeminiGroups() {
  const userElements = findGeminiUserMessages();
  const aiElements = findGeminiAiMessages();

  // 合并并按文档顺序排序
  const allElements = [...userElements, ...aiElements].sort((a, b) => {
    const position = a.compareDocumentPosition(b);
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });

  // 过滤掉嵌套元素
  const topLevelElements = [];
  allElements.forEach(el => {
    if (el.offsetParent === null) return;
    const isChild = topLevelElements.some(parent => parent.contains(el));
    if (!isChild) {
      for (let i = topLevelElements.length - 1; i >= 0; i--) {
        if (el.contains(topLevelElements[i])) {
          topLevelElements.splice(i, 1);
        }
      }
      topLevelElements.push(el);
    }
  });

  const conversationGroups = [];
  let currentGroup = null;
  const recentTexts = [];

  topLevelElements.forEach(el => {
    const isUser = isGeminiUserElement(el);
    const isAi = isGeminiAiElement(el);
    if (!isUser && !isAi) return;

    let text = el.innerText || el.textContent;
    if (isUser) {
      text = text.replace(/^你说\s*/, '').replace(/^You said\s*/i, '').trim();
    }
    text = cleanChatText(text);
    if (!text.trim()) return;

    const normalizedText = text.trim().replace(/\s+/g, ' ');
    if (recentTexts.includes(normalizedText)) return;
    recentTexts.push(normalizedText);
    if (recentTexts.length > 5) recentTexts.shift();

    if (isUser) {
      currentGroup = { user: { text }, aiReplies: [] };
      conversationGroups.push(currentGroup);
    } else if (currentGroup) {
      currentGroup.aiReplies.push(text);
    }
  });
  return conversationGroups;
}

function getClaudeGroups() {
  const mainContainer = findClaudeContainer();
  if (!mainContainer) return [];

  const children = Array.from(mainContainer.children);
  const recentTexts = [];
  const processedAiContainers = new Set();
  const conversationGroups = [];
  let currentGroup = null;

  children.forEach(child => {
    if (child.offsetParent === null) return;

    const userMsg = child.querySelector(CONFIG.selectors.claude.userMessage);
    if (userMsg) {
      let text = userMsg.textContent.trim();
      text = cleanChatText(text);
      if (!text.trim()) return;

      const normalizedText = text.trim().replace(/\s+/g, ' ');
      if (recentTexts.includes(normalizedText)) return;
      recentTexts.push(normalizedText);
      if (recentTexts.length > 5) recentTexts.shift();

      currentGroup = { user: { text }, aiReplies: [] };
      conversationGroups.push(currentGroup);
    }

    // 提取 AI 回复 - 获取整个容器的完整内容
    const aiParagraphs = findClaudeAiParagraphs(child);
    if (aiParagraphs.length > 0 && !userMsg) {
      const firstParagraph = aiParagraphs[0];
      const containerKey = firstParagraph.textContent?.trim().substring(0, 50);

      if (!processedAiContainers.has(containerKey)) {
        processedAiContainers.add(containerKey);

        let aiContainer = null;
        for (const el of child.children) {
          if (findClaudeAiParagraphs(el).length > 0) {
            aiContainer = el;
            break;
          }
        }

        let aiText = '';
        if (aiContainer) {
          aiText = aiContainer.textContent.trim();
        } else {
          const paragraphs = [];
          aiParagraphs.forEach(p => {
            const text = p.textContent.trim();
            if (text && text.length > 5) paragraphs.push(text);
          });
          aiText = paragraphs.join('\n\n');
        }

        if (aiText && aiText.length > 5) {
          aiText = cleanChatText(aiText);
          const normalizedText = aiText.trim().replace(/\s+/g, ' ');
          if (recentTexts.includes(normalizedText)) return;
          recentTexts.push(normalizedText);
          if (recentTexts.length > 5) recentTexts.shift();

          if (currentGroup) currentGroup.aiReplies.push(aiText);
        }
      }
    }
  });
  return conversationGroups;
}

// 把对话分组格式化为 Markdown（按选中索引过滤）
function groupsToMarkdown(conversationGroups, selectedIndices = null) {
  let md = '';
  conversationGroups.forEach((group, index) => {
    if (selectedIndices !== null && !selectedIndices.includes(index)) return;
    md += `## 🙋 ${group.user.text}\n\n`;
    group.aiReplies.forEach(aiText => {
      md += `**🤖 ${getAILabel()} ${t('replyWord')}**:\n\n${formatForMarkdown(aiText)}\n\n`;
      md += `---\n\n`;
    });
  });
  return md;
}

// 截断到指定字数（用于导出列表预览，避免长内容撑爆列表项）
// 同时把换行/连续空白压缩为单空格，保持列表单行整洁
function truncateForImage(text, max = 140) {
  if (!text) return '';
  const str = String(text).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return str.length > max ? str.substring(0, max) + '…' : str;
}

function extractChatGPTContent(selectedIndices = null) {
  const conversationGroups = getChatGPTGroups();
  if (conversationGroups.length === 0) {
    // 兜底策略：未识别到消息结构
    let md = '> ⚠️ ' + t('extractImprecise') + '\n\n';
    tocItems.forEach(item => {
      md += `## Question\n\n${item.text}\n\n`;
    });
    return md;
  }
  return groupsToMarkdown(conversationGroups, selectedIndices);
}

// 提取 Gemini 内容
function extractGeminiContent(selectedIndices = null) {
  const conversationGroups = getGeminiGroups();
  if (conversationGroups.length === 0) {
    return '> ⚠️ ' + t('extractGeminiFailed') + '\n';
  }
  return groupsToMarkdown(conversationGroups, selectedIndices);
}

// 提取 Claude 内容
function extractClaudeContent(selectedIndices = null) {
  const mainContainer = findClaudeContainer();
  if (!mainContainer) {
    return '> ⚠️ ' + t('extractClaudeNoContainer') + '\n';
  }

  const conversationGroups = getClaudeGroups();
  if (conversationGroups.length === 0) {
    return '> ⚠️ ' + t('extractClaudeFailed') + '\n';
  }
  return groupsToMarkdown(conversationGroups, selectedIndices);
}

// 清理多余文本
function cleanChatText(text) {
  if (!text) return '';

  let cleaned = text.trim();

  // 针对 Gemini 的 "你说 " / "You said" 标签进行清理
  // 移除开头的 "你说" 或 "You said" 以及随后的空白字符（包括换行）
  const labels = [
    /^你说[：:]?\s*/, /^You said[：:]?\s*/i, // Gemini 及新版 ChatGPT 的用户归属标签
    /^ChatGPT 说[：:]?\s*/, /^ChatGPT said[：:]?\s*/i // 新版 ChatGPT 的 AI 归属标签
  ];

  for (const label of labels) {
    if (label.test(cleaned)) {
      cleaned = cleaned.replace(label, '').trim();
    }
  }

  // 移除末尾的 "ChatGPT can make mistakes..." 等
  return cleaned;
}

// 格式化文本为 Markdown，确保在 Obsidian 中正确渲染
function formatForMarkdown(text) {
  if (!text) return '';

  // 1. 处理代码块 ```code``` → 保持原样
  let formatted = text.replace(/```([\s\S]*?)```/g, (match, code) => {
    return '```\n' + code.trim() + '\n```';
  });

  // 2. 处理行内代码 `code` → 保持原样
  formatted = formatted.replace(/`([^`]+)`/g, '`$1`');

  // 3. 处理加粗 **text** 或 __text__ → 保持原样
  formatted = formatted.replace(/(\*\*|__)([^*]+)\1/g, '$1$2$1');

  // 4. 处理列表项 - 或 * 开头，确保前面有空行
  formatted = formatted.replace(/^[\-\*]\s+/gm, '\n$&');

  // 5. 处理数字列表 1. 2. 开头，确保前面有空行
  formatted = formatted.replace(/^\d+\.\s+/gm, '\n$&');

  // 6. 确保段落之间有空行（连续两个以上换行压缩为一个空行）
  formatted = formatted.replace(/\n{3,}/g, '\n\n');

  return formatted;
}

// 专门用于提取标题的清理函数
function cleanGeminiTitle(rawText) {
  const cleaned = cleanChatText(rawText);
  // 取第一行非空文本
  const lines = cleaned.split('\n').map(l => l.trim()).filter(l => l);
  return lines.length > 0 ? lines[0] : '';
}

// 专门用于 Claude 提取标题的清理函数
function cleanClaudeTitle(rawText) {
  const cleaned = cleanChatText(rawText);
  // 取第一行非空文本
  const lines = cleaned.split('\n').map(l => l.trim()).filter(l => l);
  return lines.length > 0 ? lines[0] : '';
}

// 触发下载
function downloadFile(content, filename) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// 渲染目录
function renderTOC() {
  const list = document.getElementById('ai-toc-list');
  if (!list) return;

  // 目录只展示用户提问作为锚点（AI 回复不进目录，但仍保留在 tocItems 中供导出使用）
  const visibleItems = tocItems.filter(i => i.type === 'user');

  // 至少 2 条用户提问才显示目录：
  // 1. 单问场景没必要做目录（用户一眼能看到唯一的问题）
  // 2. 顺带挡住 Gemini 等平台首页将欢迎语/示例卡片误识别成 1 条提问的情况
  if (visibleItems.length < 2) {
    const container = document.getElementById('ai-toc-container');
    if (container) {
      container.classList.add('hidden');
      // 同时清掉 pinned 状态：固定不持久化，下次符合条件再展示时回到默认收起态
      container.classList.remove('pinned');
      hidePeek(true);
    }
    list.innerHTML = ''; // 清空内容
    lastRenderSignature = ''; // 重置签名
    return;
  }

  // 如果有目录项，确保容器显示
  const container = document.getElementById('ai-toc-container');
  if (container && container.classList.contains('hidden')) {
    container.classList.remove('hidden');
  }
  const countEl = container && container.querySelector('.ai-toc-count');
  if (countEl) countEl.textContent = String(visibleItems.length);

  // 数据签名：stableId+收藏+文本 完全一致则跳过 DOM 操作。
  // Claude 页面后台 DOM 变化频繁（会触发 observer→updateTOC→本函数），
  // 若每次都 appendChild 重排，hover 锚点时会闪烁。数据没变就不碰 DOM。
  const signature = visibleItems.map(i =>
    i.stableId + ':' + (bookmarkedItems.has(i.stableId) ? 1 : 0) + ':' + i.text
  ).join('|');
  if (signature === lastRenderSignature) return;
  lastRenderSignature = signature;

  // 基于 stableId 的增量更新：复用/新建/删除，并按数据顺序重排
  // 避免按 index 匹配导致的错位（编辑/重试消息后点 A 跳 B、星标贴错条目）
  const existingMap = new Map();
  Array.from(list.children).forEach(div => {
    if (div.dataset.stableId) existingMap.set(div.dataset.stableId, div);
  });

  const seen = new Set();
  visibleItems.forEach(item => {
    seen.add(item.stableId);
    let div = existingMap.get(item.stableId);
    if (!div) {
      div = document.createElement('div');
      div.className = 'ai-toc-item';
      div.dataset.stableId = item.stableId;

      const textSpan = document.createElement('span');
      textSpan.className = 'ai-toc-item-text';
      const bmBtn = document.createElement('button');
      bmBtn.type = 'button';
      bmBtn.className = 'ai-toc-item-bookmark';
      bmBtn.innerHTML = BOOKMARK_ICON_SVG;

      div.appendChild(textSpan);
      div.appendChild(bmBtn);
    }

    // 根据类型设置不同的类名
    div.classList.remove('user', 'ai');
    div.classList.add(item.type);

    const textSpan = div.querySelector('.ai-toc-item-text');
    const bmBtn = div.querySelector('.ai-toc-item-bookmark');

    // 更新文本（纯文本，用 textContent 防 XSS）
    if (div.dataset.tocFp !== item.text) {
      if (textSpan) textSpan.textContent = item.text;
      div.dataset.tocFp = item.text;
      div.title = item.text;
    }

    // 更新收藏状态
    const isBm = bookmarkedItems.has(item.stableId);
    div.classList.toggle('bookmarked', isBm);
    if (bmBtn) {
      bmBtn.title = isBm ? t('unbookmarkTip') : t('bookmarkTip');
      bmBtn.onclick = (e) => {
        e.stopPropagation();
        toggleBookmark(item.stableId, div);
      };
    }

    // 更新点击事件（按 stableId 实时查最新 item，避免旧闭包）
    div.onclick = createClickHandler(item.stableId, div);

    // 按数据顺序挂载：已在正确位置时跳过 DOM 移动，避免触发悬停中断
    const desiredIndex = visibleItems.indexOf(item);
    if (list.children[desiredIndex] !== div) {
      list.insertBefore(div, list.children[desiredIndex] || null);
    }
  });

  // 删除已不存在的项
  existingMap.forEach((div, sid) => {
    if (!seen.has(sid)) div.remove();
  });

  applyPanelFilter();
  // 列表变了，重算当前读到的那条（高亮横条）
  scheduleActiveUpdate();
}

// 切换收藏状态
function toggleBookmark(stableId, div) {
  const willBookmark = !bookmarkedItems.has(stableId);
  if (willBookmark) {
    bookmarkedItems.add(stableId);
    div.classList.add('bookmarked');
  } else {
    bookmarkedItems.delete(stableId);
    div.classList.remove('bookmarked');
  }
  const bmBtn = div.querySelector('.ai-toc-item-bookmark');
  if (bmBtn) {
    bmBtn.title = willBookmark ? t('unbookmarkTip') : t('bookmarkTip');
  }
  // 持久化到 localStorage
  localStorage.setItem('bookmarkedItems', JSON.stringify([...bookmarkedItems]));
  applyPanelFilter();
}

// 提取点击处理函数：按 stableId 实时读取最新 item，避免闭包持有旧对象
// 无论收起态细条还是展开态面板，点击条目本身一律直接跳转；收藏统一由显式书签按钮触发
function createClickHandler(stableId, div) {
  return (e) => {
    try {
      if (e.target && e.target.closest && e.target.closest('.ai-toc-item-bookmark')) return;
      const latest = tocItems.find(it => it.stableId === stableId);
      if (latest) jumpToItem(latest, div);
    } catch (err) {
      console.error('[AI Chat TOC] click handler failed:', err);
    }
  };
}

// 解析某条目录项对应的实时页面 DOM 元素（优先实时 Map -> unitKey -> turnKey -> data-ai-toc-sid -> id）
function resolveTargetElement(item) {
  if (!item) return null;
  const cached = liveElementMap.get(item.stableId);
  if (cached && cached.isConnected) return cached;

  if (item.unitKey) {
    const byUnit = document.querySelector(`[data-content-search-unit-key="${CSS.escape(item.unitKey)}"]`);
    if (byUnit && byUnit.isConnected) {
      liveElementMap.set(item.stableId, byUnit);
      return byUnit;
    }
  }

  if (item.turnKey && item.type === 'user') {
    const turnEl = document.querySelector(`[data-turn-key="${CSS.escape(item.turnKey)}"]`);
    const userUnit = turnEl && (turnEl.querySelector('[data-content-search-unit-key]:has([data-user-message-bubble])') || turnEl.querySelector('[data-user-message-bubble]'));
    if (userUnit && userUnit.isConnected) {
      liveElementMap.set(item.stableId, userUnit);
      return userUnit;
    }
  }

  if (item.stableId) {
    const byAttr = document.querySelector(`[data-ai-toc-sid="${CSS.escape(item.stableId)}"]`);
    if (byAttr && byAttr.isConnected) {
      liveElementMap.set(item.stableId, byAttr);
      return byAttr;
    }
  }

  if (item.id) {
    const byId = document.getElementById(item.id);
    if (byId && byId.isConnected) return byId;
  }

  return null;
}

// 获取最贴近视觉气泡顶部的滚动锚点元素（避免外层大容器或内层深节点带来上下偏移）
function getScrollAnchorElement(target) {
  if (!target) return null;
  if (currentPlatform === 'chatgpt') {
    return target.querySelector('[data-user-message-bubble], [data-user-message-copy]') || target;
  }
  if (currentPlatform === 'gemini') {
    return target.closest('.user-query-bubble-with-background, user-query, [class*="user-query-container"]') || target;
  }
  return target;
}

// 从目标元素向上查找真正的会话滚动容器
// 避免误命中单条消息内部的 overflow-y:auto / overflow-x:auto 折叠气泡：优先选包含全部已挂载提问的滚动容器
function getScrollContainerFor(el) {
  const connectedUsers = [];
  for (const it of tocItems) {
    if (it.type !== 'user') continue;
    const node = liveElementMap.get(it.stableId);
    if (node && node.isConnected) connectedUsers.push(node);
  }
  const firstUser = connectedUsers[0] || null;
  const lastUser = connectedUsers.length > 1 ? connectedUsers[connectedUsers.length - 1] : null;

  const candidates = [];
  let cur = el ? el.parentElement : null;
  while (cur && cur !== document.documentElement && cur !== document.body) {
    const oy = getComputedStyle(cur).overflowY;
    const scrollableRange = cur.scrollHeight - cur.clientHeight;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && scrollableRange > 8 && cur.clientHeight >= 160) {
      const coversConversation = (!firstUser || cur.contains(firstUser)) && (!lastUser || cur.contains(lastUser));
      candidates.push({ el: cur, coversConversation, scrollableRange });
    }
    cur = cur.parentElement;
  }

  // 最优：覆盖整段会话的最内层滚动容器
  const convScroller = candidates.find(c => c.coversConversation);
  if (convScroller) return convScroller.el;

  // 次优：可滚范围最大的容器（避开小气泡）
  if (candidates.length > 0) {
    candidates.sort((a, b) => b.scrollableRange - a.scrollableRange);
    return candidates[0].el;
  }

  return document.scrollingElement || document.documentElement;
}

// 计算目标气泡顶部应停靠的视口 Y 坐标：避开 ChatGPT / Gemini / Claude 顶部固定栏并留出呼吸边距
function getDesiredTopForScroll(scrollEl) {
  const isDocScroll = (
    scrollEl === document.documentElement ||
    scrollEl === document.body ||
    scrollEl === document.scrollingElement
  );
  const containerTop = isDocScroll ? 0 : Math.max(0, scrollEl.getBoundingClientRect().top);
  let stickyBottom = containerTop;

  const headers = document.querySelectorAll('header, [role="banner"], nav, [class*="header"], [class*="topbar"], [class*="top-bar"]');
  for (const h of headers) {
    if (h.id === 'ai-toc-container' || h.closest('#ai-toc-container')) continue;
    const style = getComputedStyle(h);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) continue;
    if (style.position !== 'fixed' && style.position !== 'sticky') continue;
    const r = h.getBoundingClientRect();
    // 仅计入覆盖页面顶部的横条导航（排除侧边栏）
    if (r.height > 24 && r.height <= 110 && r.width > window.innerWidth * 0.35 &&
        r.top <= containerTop + 8 && r.bottom > stickyBottom) {
      stickyBottom = r.bottom;
    }
  }
  return Math.round(stickyBottom + 16);
}

// 兼容普通布局与 flex-direction:column-reverse 的瞬时增量滚动
function scrollByInstant(scrollEl, deltaY) {
  if (!scrollEl || Math.abs(deltaY) < 1) return false;
  const before = scrollEl.scrollTop;
  if (typeof scrollEl.scrollBy === 'function') {
    scrollEl.scrollBy({ top: deltaY, behavior: 'instant' });
  } else {
    scrollEl.scrollTop = before + deltaY;
  }
  return Math.abs(scrollEl.scrollTop - before) >= 1;
}

// 进行中的跳转收敛控制器：新跳转或用户手动滚动时立即中止旧校正
let activeJumpCancel = null;

// 迭代收敛滚动：原生 scrollIntoView({ behavior:'instant' }) 保障命中真正滚动链 + scrollBy 精准避让顶栏 + 多帧收敛防 content-visibility 漂移
function scrollToElementPrecisely(item, div) {
  if (activeJumpCancel) activeJumpCancel();

  let cancelled = false;
  const timers = [];
  let rafId = null;

  const onUserInterrupt = (e) => {
    const container = document.getElementById('ai-toc-container');
    if (e.target && ((container && container.contains(e.target)) || (peekEl && peekEl.contains(e.target)))) {
      return;
    }
    cleanup();
  };

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    timers.forEach(clearTimeout);
    if (rafId !== null) cancelAnimationFrame(rafId);
    window.removeEventListener('wheel', onUserInterrupt, true);
    window.removeEventListener('touchstart', onUserInterrupt, true);
    window.removeEventListener('pointerdown', onUserInterrupt, true);
    if (activeJumpCancel === cleanup) activeJumpCancel = null;
  };

  activeJumpCancel = cleanup;
  window.addEventListener('wheel', onUserInterrupt, true);
  window.addEventListener('touchstart', onUserInterrupt, true);
  window.addEventListener('pointerdown', onUserInterrupt, true);

  manualActiveLockUntil = performance.now() + 700;
  if (div) highlightActive(div);

  let settledStreak = 0;
  const debugLog = {
    platform: currentPlatform,
    stableId: item.stableId,
    text: (item.text || '').slice(0, 40),
    passes: []
  };

  const alignOnce = (passName) => {
    if (cancelled) return false;
    let target = resolveTargetElement(item);
    if (!target) {
      if (currentPlatform === 'chatgpt') parseChatGPT();
      else if (currentPlatform === 'gemini') parseGemini();
      else if (currentPlatform === 'claude') parseClaude();
      const refreshed = tocItems.find(t => t.stableId === item.stableId);
      target = resolveTargetElement(refreshed || item);
    }
    const anchor = getScrollAnchorElement(target);
    if (!anchor) return false;

    const scrollEl = getScrollContainerFor(anchor);
    const desiredTop = getDesiredTopForScroll(scrollEl);
    let delta = anchor.getBoundingClientRect().top - desiredTop;

    if (Math.abs(delta) <= 4) {
      debugLog.passes.push({ passName, delta: Math.round(delta), settled: true });
      window.__aiTocLastJump = debugLog;
      settledStreak++;
      if (settledStreak >= 2) {
        cleanup();
        return true;
      }
      return false;
    }
    settledStreak = 0;

    let moved = false;
    // 大跨度时先走浏览器原生 instant scrollIntoView，确保即使存在嵌套/特殊滚动容器也一定把目标带进视口
    if (Math.abs(delta) > 120) {
      const beforeTop = scrollEl.scrollTop;
      try {
        anchor.scrollIntoView({ behavior: 'instant', block: 'start' });
      } catch (e) {
        anchor.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
      if (Math.abs(scrollEl.scrollTop - beforeTop) >= 1) moved = true;
      delta = anchor.getBoundingClientRect().top - desiredTop;
    }

    if (Math.abs(delta) > 4) {
      if (scrollByInstant(scrollEl, delta)) moved = true;
    }

    const afterTop = Math.round(anchor.getBoundingClientRect().top);
    debugLog.scrollEl = scrollEl.className || scrollEl.tagName;
    debugLog.desiredTop = desiredTop;
    debugLog.passes.push({ passName, afterTop, errorPx: afterTop - desiredTop, moved });
    window.__aiTocLastJump = debugLog;

    // 既未到达目标也无法继续滚动（如最后一条提问已触底），直接结束
    if (!moved && Math.abs(afterTop - desiredTop) > 4) {
      cleanup();
      return true;
    }
    return false;
  };

  alignOnce('t0');

  rafId = requestAnimationFrame(() => {
    rafId = null;
    if (alignOnce('raf')) return;
    [60, 140, 260, 420, 620].forEach((ms, i, arr) => {
      timers.push(setTimeout(() => {
        const done = alignOnce(`t${ms}`);
        if (!done && i === arr.length - 1) cleanup();
      }, ms));
    });
  });
}

// 虚拟滚动定向寻址：当目标消息被宿主移出 DOM 时，先按比例定位，再按当前已挂载消息序号分步上下搜寻直到挂载后精准落位
function seekVirtualizedItem(item, div) {
  if (activeJumpCancel) activeJumpCancel();

  const userItems = tocItems.filter(t => t.type === 'user');
  const targetIdx = userItems.findIndex(t => t.stableId === item.stableId);
  if (targetIdx < 0) return;

  const scrollEl = getChatGPTScrollEl();
  if (!scrollEl) return;

  let cancelled = false;
  let timer = null;

  const onUserInterrupt = (e) => {
    const container = document.getElementById('ai-toc-container');
    if (e.target && ((container && container.contains(e.target)) || (peekEl && peekEl.contains(e.target)))) {
      return;
    }
    cleanup();
  };

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    if (timer) clearTimeout(timer);
    window.removeEventListener('wheel', onUserInterrupt, true);
    window.removeEventListener('touchstart', onUserInterrupt, true);
    window.removeEventListener('pointerdown', onUserInterrupt, true);
    if (activeJumpCancel === cleanup) activeJumpCancel = null;
  };

  activeJumpCancel = cleanup;
  window.addEventListener('wheel', onUserInterrupt, true);
  window.addEventListener('touchstart', onUserInterrupt, true);
  window.addEventListener('pointerdown', onUserInterrupt, true);

  manualActiveLockUntil = performance.now() + 2000;
  if (div) highlightActive(div);

  // 第 0 步：优先用记录的距底像素距离（distFromBottom）一步直达目标虚拟窗口，缺失时退回按比例估算
  const desiredTop = getDesiredTopForScroll(scrollEl);
  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const cachedItem = knownUserMap.get(item.stableId) || item;
  let estTop;
  if (typeof cachedItem.distFromBottom === 'number') {
    estTop = Math.min(maxScroll, Math.max(0, Math.round(scrollEl.scrollHeight - cachedItem.distFromBottom - desiredTop)));
  } else {
    const ratio = userItems.length > 1 ? targetIdx / (userItems.length - 1) : 0;
    estTop = Math.round(maxScroll * ratio);
  }
  if (typeof scrollEl.scrollTo === 'function') {
    scrollEl.scrollTo({ top: estTop, behavior: 'instant' });
  } else {
    scrollEl.scrollTop = estTop;
  }

  let attempts = 0;
  const maxAttempts = 12;

  const stepSearch = () => {
    if (cancelled) return;
    parseChatGPT();
    const matched = tocItems.find(t => t.stableId === item.stableId)
      || tocItems.find(t => t.type === 'user' && t.text === item.text);
    if (matched && resolveTargetElement(matched)) {
      cleanup();
      scrollToElementPrecisely(matched, div);
      return;
    }

    if (++attempts >= maxAttempts) {
      cleanup();
      return;
    }

    // 根据当前已挂载在 DOM 里的提问索引判断目标在上方还是下方
    const latestUsers = tocItems.filter(t => t.type === 'user');
    const latestTargetIdx = latestUsers.findIndex(t => t.stableId === item.stableId);
    const mountedIndices = [];
    latestUsers.forEach((u, i) => {
      if (resolveTargetElement(u)) mountedIndices.push(i);
    });
    const stepPx = Math.max(Math.round(scrollEl.clientHeight * 0.72), 260);
    let dir = 0;
    if (mountedIndices.length > 0 && latestTargetIdx >= 0) {
      const minMounted = mountedIndices[0];
      const maxMounted = mountedIndices[mountedIndices.length - 1];
      if (latestTargetIdx < minMounted) dir = -1;
      else if (latestTargetIdx > maxMounted) dir = 1;
    }
    if (dir === 0) {
      cleanup();
      return;
    }
    if (!scrollByInstant(scrollEl, dir * stepPx)) {
      cleanup();
      return;
    }
    timer = setTimeout(stepSearch, 180);
  };

  timer = setTimeout(stepSearch, 200);
}

// 跳转到某条提问对应的页面元素（目录行与悬停浮卡共用）
function jumpToItem(item, div) {
  try {
    let target = resolveTargetElement(item);

    // 动态页面中节点可能刚被重建：先强制刷新一次 DOM 解析，优先按 stableId 精确回找
    if (!target) {
      if (currentPlatform === 'chatgpt') parseChatGPT();
      else if (currentPlatform === 'gemini') parseGemini();
      else if (currentPlatform === 'claude') parseClaude();

      const newItem = tocItems.find(t => t.stableId === item.stableId)
        || tocItems.find(t => t.type === item.type && t.text === item.text);
      if (newItem) {
        item = newItem;
        target = resolveTargetElement(newItem);
      }
    }

    if (target) {
      scrollToElementPrecisely(item, div);
    } else if (item.type === 'user' && currentPlatform === 'chatgpt') {
      seekVirtualizedItem(item, div);
    }
  } catch (err) {
    console.error('[AI Chat TOC] jump failed:', err);
  }
}

function highlightActive(activeDiv) {
  document.querySelectorAll('.ai-toc-item').forEach(el => el.classList.remove('active'));
  activeDiv.classList.add('active');
}


// 启动
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
