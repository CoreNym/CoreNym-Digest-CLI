# 搭建本地知识库

CoreNym Digest 只需一个可读的本地目录。默认扫描 UTF-8 Markdown，TXT 需要在布局设置中开启。无需安装特定笔记软件，也不需要迁移或重命名现有文件。

## 日志放在哪里

推荐 `Journal/YYYY/YYYY-MM-DD.md`。以下只是路径示意，初始化只创建目录和本说明，不提供任何笔记正文：

```text
MyKnowledgeBase/
├── README.md
├── Journal/2026/2026-12-14.md
├── Projects/
├── Knowledge/
├── Resources/
├── Templates/
└── Summaries/2026/
```

`Projects` 放项目进度，`Knowledge` 放长期维护的知识，`Resources` 放参考资料，`Templates` 放模板，`Summaries` 可作导出位置。各分区均可选。请用相对路径链接原始资料，模板与正式记录分开维护，避免将日期占位符当作真实记录。

已有年度目录也可以直接保留，例如：

```text
MyKnowledgeBase/
├── 2026/2026-12-14.md
└── 2027/01 - January/
```

项目目录、扁平目录和混合结构同样可用。优先在 Markdown 顶部的 YAML frontmatter 中使用 `date`、`created`、`created_at` 或 `日期`，日期建议写成 `YYYY-MM-DD`，带时刻时注明时区偏移。没有日期字段时可从文件名识别；在布局设置中可以指定其他字段、`YYYYMMDD` 等命名方式，或选择正文时间、文件修改时间作为补充。修改时间可能因同步变化，默认关闭。无法判定日期的文件不纳入日历回顾。默认使用系统时区，周一为每周第一天，可修改；显式 ISO 周始终按周一计算。

## 使用

需要 Node.js 22.18 或更新版本。源码目录安装依赖后可用 `npm start -- setup`；安装 CLI 后使用以下命令：

```sh
corenym-digest setup
corenym-digest scan --dry-run
corenym-digest config
corenym-digest rescan
corenym-digest week 2026-W50 --dry-run
corenym-digest day 2026-12-14 --provider local
corenym-digest month 2026-12 --save
```

首次输入知识库根目录，核对扫描数量和依据。可以选择 Journal、年份归档或自定义范围，设置忽略模式、日期映射、时区和周起始日。配置远程接口后可以单独预览并确认发送布局样本，对照 AI 建议修改映射，再扫描确认。`config` 可更换布局、模板和导出目录；`vault select` 切换根目录；`rescan` 重建日期索引并显示变化。指定导出目录例如 `Summaries/2026` 不会触发自动写入。只有明确选择保存、导出或复制才会执行对应操作。`--yes` 仅用于已允许自动保存的新文件，不能强制覆盖。

`config set --include Journal --week-start 1 --output-dir Summaries` 可持久保存选项。临时选项直接跟在回顾命令后。自定义 Markdown 模板通过 `--template 路径.md` 传入；长资料按 `--max-chars` 拆成独立段落，逐段展示，不会跨段合并。引用编号对应来源列表，不能代替核实原文。

`auth login` 可选 Sign in with ChatGPT、自备兼容 Chat Completions 的 API Key 或本地模式。ChatGPT 在系统浏览器授权，并使用临时的本机回环回调。需符合 [OpenAI 开源客户端规则](https://developers.openai.com/siwc/token-sharing-open-source) 并授予套餐权限；用量见 [ChatGPT 设置](https://chatgpt.com/settings/usage)。密钥和令牌保存在系统安全存储；不可用时可选择仅在面板当前进程使用。`auth status` 查看状态，`auth logout` 清除本地授权。请勿在命令行输入密钥。

## 隐私

模板不包含任何真实知识库、个人资料或日志。默认本地扫描所选目录，排除隐藏目录、插件和附件等内容。索引位于用户缓存目录，`cache clear` 可清除。先用 `--dry-run` 查看来源；敏感项目请用 `--exclude 'Private/**'` 排除。仅本地模式只整理结构与统计。使用远程模型时，只有确认总结任务后才会发送所选材料及模板；非交互调用须显式 `--send`。可选的 AI 布局识别另行确认，不是总结授权。ChatGPT 套餐权限和登录分开，用量或 credits 受账户限制；API Key 按对应服务计费，不自动切换。凭证不应写进笔记或命令参数。
