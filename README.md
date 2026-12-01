# Newton — SecondBrain 的 AI 中枢插件（Obsidian）

Newton（牛顿）是 [SecondBrain](https://github.com/nehcuh/SecondBrain) 卡片式第二大脑的 AI 对话插件：在 Obsidian 侧边栏与 AI 对话，它能**安全地**建任务、改属性、查统计、写周报——所有写入都走动作块 + 卡片契约校验，AI 无法绕过，也不会污染你的库。

## 它能做什么

| 能力 | 说明 |
|------|------|
| 💬 对话式操作 | 模板建卡 / 记待办 / 完成任务 / 改属性 / 习惯打卡 / 全库搜索，动作块执行、幂等可回滚（git） |
| 🛡️ 契约校验 | 写入前过卡片契约（枚举 / 路径 / 受控词表 / 断链检查），坏数据当场拒绝 |
| 🧭 长任务执行 | 多步任务先发计划再逐轮执行，清单打勾以工具结果为准，预算断路、可中断续跑 |
| ⚡ 快速捕获 | 弹窗标题即建卡（支持语音听写），属性留给 AI 分诊补全；新建默认 due=当日 |
| 📅 会议与报告 | 会议卡创建 / 行动项派生任务；日记、周报、月报自动聚合真实数据生成 |
| 🧠 后台沉淀 | 历史会话自动蒸馏成知识卡（脱敏 + 防重），空会话自动清理 |
| 🔔 提醒 | 逾期 / 今日到期摘要（可接系统通知） |

## 安装

**方式一：搭配 SecondBrain 模板（推荐）**——模板已捆绑本插件：

```bash
git clone https://github.com/nehcuh/SecondBrain.git
```

用 Obsidian 打开后启用社区插件即可（详见模板 README）。

**方式二：装进现有 vault**：

```bash
cd <你的vault>/.obsidian/plugins
git clone https://github.com/nehcuh/newton.git
cd newton && npm install && npm run build   # 产物 main.js
```

然后 Obsidian → 设置 → 第三方插件 → 启用 Newton。

> 插件默认遵循 SecondBrain 的目录结构与卡片契约（`AGENTS.md`）；独立使用时请先阅读模板仓库的契约说明。

## 配置

设置 → Newton：

1. **API Key**（兼容 OpenAI Responses 接口）——只存在本机 `data.json`，已 gitignore
2. 可选：模型名、自动日记 / 周报 / 后台沉淀开关、提醒推送

## 开发

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # 契约/动作屏障/模板建卡/会话清理/沉淀幂等等回归测试
npm run build       # esbuild → main.js
```

将 `main.js` / `manifest.json` / `styles.css` 复制到 vault 的 `.obsidian/plugins/newton/` 即可调试。

## 设计原则

- **AI 只能通过动作块写库**：自由文本永远不落盘，写前校验、写后可回滚
- **读侧口径统一**：due 一律当真、三关联决定 Inbox、owner 非空即等待中
- **证据化执行**：长任务清单只认工具结果打勾，模型不得自评完成

## License

[MIT](LICENSE)
