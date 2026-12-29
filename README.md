# AI Chat TOC

<div align="center">
  <img src="src/icon.png" alt="Logo" width="128" height="128">

  <p><strong>AI 对话目录导航 · Side TOC navigation for AI chats</strong></p>
  <p>为 ChatGPT、Gemini、Claude 的长对话添加右侧悬浮目录,支持快速跳转、收藏重点提问和导出。</p>

  <a href="https://chromewebstore.google.com/detail/ai-chat-toc-ai-%E5%AF%B9%E8%AF%9D%E7%9B%AE%E5%BD%95%E5%AF%BC%E8%88%AA/ogjecajdbalhobcpigopjjpjkbhkeaak">
    <img src="https://img.shields.io/chrome-web-store/v/ogjecajdbalhobcpigopjjpjkbhkeaak.svg?label=Chrome%20Web%20Store&color=blue" alt="Chrome Web Store Version">
  </a>
  <img src="https://img.shields.io/chrome-web-store/users/ogjecajdbalhobcpigopjjpjkbhkeaak.svg?label=Users" alt="Chrome Web Store Users">
  <img src="https://img.shields.io/chrome-web-store/rating/ogjecajdbalhobcpigopjjpjkbhkeaak.svg?label=Rating" alt="Chrome Web Store Rating">
  <br>
  <sub><a href="CHANGELOG.md">📋 更新历史</a></sub>
</div>

---

## ✨ 功能

- **📑 右侧悬浮目录** — 自动识别你的每一条提问并生成锚点,点击即跳转。至少 2 条提问时才出现,不打扰单轮对话。
- **⭐ 收藏关键提问** — 点击星标标记重要问题,收藏状态跨会话保留(浏览器本地存储)。
- **📝 Markdown 导出** — 支持单选 / 多选 / 全选 / 反选,Obsidian 友好,完整保留代码块、列表、加粗等格式。
- **🧭 波浪细条 + 左侧预览卡 + 完整面板** — 收起时仅为右对齐极简横条并标出当前阅读位置;鼠标纵滑时鱼眼波浪放大,同时在细条左侧同步滑出该轮「提问 + 回复摘要 + 书签/展开」预览卡,绝不遮挡细条;点击细条直跳,点浮卡右上角展开完整面板(支持只看已收藏与导出)。自动适配宿主深浅双主题,导出弹窗打开时自动让位。
- **🌐 中英双语** — 界面、导出内容和扩展名称 / 描述跟随浏览器语言自动切换。
- **🌐 三平台一致体验** — ChatGPT / Gemini / Claude 统一的深色毛玻璃 UI,并提供选择器多级回退以应对平台改版。
- **🔒 100% 本地** — 无服务器、无埋点、无追踪,对话数据绝不离开浏览器。

## 🌐 支持平台

| 平台 | 域名 |
|------|------|
| ChatGPT | `chatgpt.com` |
| Google Gemini | `gemini.google.com` |
| Anthropic Claude | `claude.com` / `claude.ai` |

## 📦 安装

### 方式一:Chrome Web Store(推荐)

直接从商店安装,自动更新:
👉 [点击安装](https://chromewebstore.google.com/detail/ai-chat-toc-ai-%E5%AF%B9%E8%AF%9D%E7%9B%AE%E5%BD%95%E5%AF%BC%E8%88%AA/ogjecajdbalhobcpigopjjpjkbhkeaak)

### 方式二:开发者模式加载(立即体验)

1. 克隆仓库:`git clone https://github.com/pamler1004/AI-Chat-TOC.git`
2. 打开 `chrome://extensions/`,开启右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**,选择仓库下的 **`src/` 目录**(包含 `manifest.json`)
4. 打开任一支持的 AI 对话页,发 2 条以上提问,右侧即出现目录

> 💡 加载的是 `src/` 目录,**不是**项目根目录,也不是 `dist/` 目录或 zip 文件。

## 🛠️ 开发

本项目是**纯原生 JS、零依赖、无构建步骤**的 Manifest V3 扩展。

```
src/
├── manifest.json       # 扩展清单
├── _locales/           # Chrome 原生 i18n(扩展名称 / 描述)
│   ├── en/messages.json
│   └── zh_CN/messages.json
├── content.js          # 全部逻辑(注入三平台)
├── styles.css          # 面板样式
└── icon.png            # 扩展图标
```

修改 `src/` 内任意文件后,到 `chrome://extensions/` 点该扩展的 **刷新** 按钮即可生效。

语法快速自检:

```bash
node --check src/content.js
```

## 📦 打包发布

```bash
# 一键打包:语法自检 + 从 src/ 压缩为 zip(zip 内顶层即 manifest.json)
node scripts/package.mjs
```

生成 `dist/ai-chat-toc-<version>.zip`,上传到 [Chrome Web Store 开发者后台](https://chrome.google.com/webstore/devconsole)。

## 📁 项目结构

```
ai-chat-toc/
├── src/                # 扩展源代码(Chrome 加载 / Store 上传内容)
├── dist/               # 打包产物(zip),不纳入版本管理
├── docs/               # 规划与待办(roadmap.md / todo.md)
├── scripts/            # 打包脚本(package.mjs)
├── store/              # 商店素材(上架文案、截图等)
├── AGENTS.md           # 项目规则(CLAUDE.md 是它的 symlink)
├── README.md           # 项目说明(本文件)
├── CHANGELOG.md        # 更新历史
├── LICENSE             # MIT
└── .gitignore
```

## 🔒 隐私

本扩展**不收集、不存储、不上传**任何用户数据:

- 无 `fetch` / `XHR` / `WebSocket` 等任何网络请求
- 仅在 ChatGPT / Gemini / Claude 页面注入目录面板
- 不申请 `tabs` / `storage` / `cookies` / `history` 等任何其他权限
- 收藏状态通过浏览器 `localStorage` 保存,仅限本机

详见商店页「隐私实践」说明。

## 🛠️ 技术栈

- **Manifest V3** — 符合最新 Chrome 扩展标准
- **原生 JavaScript** — 零运行时依赖
- **Chrome i18n (`_locales`)** — 扩展名称 / 描述跟随浏览器语言
- **MutationObserver** — 实时监听 DOM 结构和流式文本变化,防抖更新目录
- **SPA 路由钩子** — 拦截 `pushState` / `replaceState` / `popstate`,适配 Claude 等单页应用
- **stableId DOM diff** — 用稳定哈希 + 出现次数后缀匹配,避免重复提问撞 ID 和重渲染闪烁
- **虚拟滚动自动扫描** — ChatGPT 激进虚拟滚动下,进入对话程序化扫描全程 + sessionStorage 缓存,目录始终完整
- **XSS 防护** — 全链路 `escapeHtml` / `textContent`

## 📝 许可证

MIT License
