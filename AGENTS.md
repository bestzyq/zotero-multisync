# AGENTS.md

给在本仓库工作的 AI/人类协作者的约定。**先读这里再改代码。**

## 项目是什么

Zotero 桌面端插件：以本机个人文库为准，一主双向、多备单向推送到 WebDAV / S3 / 360AI云盘。
不使用 zotero.org 同步，不直接读写 `zotero.sqlite`，全部走 Zotero 数据 API。

```
addon/                 # 插件本体（打包成 XPI）
  manifest.json        # 插件清单（version 在这里）
  bootstrap.js         # 生命周期入口：startup/shutdown
  content/
    service.js         # 同步服务：配置/状态、定时器、按钮接管、同步调度
    zotero-adapter.js  # Zotero 数据读写适配
    preferences.xhtml  # 设置页标记（被 Zotero 作为 fragment 载入）
    preferences.js     # 设置页逻辑（与 service.js 同作用域，由内联 onload 挂载）
    preferences.css
    lib/               # merge / repo / webdav / s3 / cloud360 / http / util
scripts/
  build.mjs            # 打包 dist/zotero-multisync-<version>.xpi
  build-updates.mjs    # 生成 updates.json（只在发布时跑）
test/                  # node:test 套件
```

## 版本号规则（重要）

**只有确认发布时才改版本号。** 日常开发、自测、修 bug 都用「后缀续号」：

| 场景 | 版本写法 | 说明 |
| --- | --- | --- |
| 正式发布 | `0.3.5` | 三位；同时更新 README、`updates.json` |
| 开发/自测 | `0.3.5.1`、`0.3.5.2`… | 在**当前基线**后加第四位序号，递增即可 |

- 第四位序号保证 `0.3.5 < 0.3.5.1 < 0.3.5.2`，Zotero 按升级安装，不会当成降级。
- **不要**为自测占用发布号（`0.3.6`、`0.4.0` 这类），否则发布历史会乱。
- 三个地方的版本必须一致：`addon/manifest.json`、`package.json`、`addon/content/service.js` 的 `this.version`。`test/version-consistency.test.js` 会检查。
- 已误用的开发号（`0.3.6` … `0.3.10`）不再回收；下一个正式版本号由维护者在发布时决定（建议 `0.4.0`）。
- 发布才做的事：跑 `npm run build:updates` 生成 `updates.json`、更新 README 的版本说明、打 tag / 上传 release。

## 命令

```bash
npm test          # node --test test/*.test.js（当前 33 项）
npm run build     # dist/zotero-multisync-<version>.xpi（Linux 需要 zip 命令）
npm run build:updates   # 生成 updates.json（仅发布时）
```

Windows 上如果没有 `zip`，用 Node 的 `zipfile`/Python `zipfile` 打同样内容：
`manifest.json`、`bootstrap.js`、`prefs.js`、`content/`、`locale/`，且 `manifest.json` 必须在压缩包根目录。

## 代码约定

- UMD 风格（`(function (root, factory) {...})`），浏览器里挂 `ZMS.*`，Node 测试里 `module.exports`。
- 不引入构建步骤、不新增运行时依赖；纯 ES2020 + Zotero API。
- 界面文案、日志、错误信息用中文；错误用 `Util.ZmsError(message, code)` 带错误码。
- 所有磁盘写入走 `IOUtils`/`PathUtils`，配置与状态放 `<数据目录>/zotero-multisync/`。
- 改行为就补测试；修 bug 优先补一条能复现的回归测试。

## Zotero 10 插件硬约束（踩过的坑，别再踩）

1. **设置页不要自己写标题**。Zotero 10 会用 pane 的 `label` 自动插入 `<h1>`，面板里再写 `<h2>多源同步</h2>` 就会出现两个标题。
2. **不要缓存 DOM 节点**。热升级 / 窗口重载后缓存的按钮、label 都属于已销毁的文档，一碰就 `can't access dead object`。每次更新按 id 重新查。
3. **工具栏接管优先用窗口作用域的内联 handler**（`oncommand` / `onpopupshowing`），不要用插件 sandbox 里的 `addEventListener`。前者在 chrome 窗口里编译，插件被替换后仍能工作，点击时现查 `Zotero.ZoteroMultiSync`。
4. **`bootstrap.js` 必须把 service 存进 `pluginService`**，否则 `shutdown()` 拿不到实例，升级/禁用后观察者、菜单、定时器、设置面板都会残留。
5. **设置面板里的动作不要弹 `Zotero.ProgressWindow`**。它是真正的 dialog（`dependent=yes`），会抢焦点并把设置窗口压到后台。面板自己显示状态和日志即可；`Services.prompt.alert` 也要锚定用户操作的窗口（`parentWindow`），否则会把主窗口提到前面。
6. **设置面板不要用 `scripts:`**。这是本仓库踩坑最多的地方：pane 的 sandbox 脚本里 `Zotero` 不保证能看见插件挂的属性，且热升级后整个 sandbox 直接变死对象。正确做法（zotero-format-metadata、zotero-llm 等成熟插件一致）：
   - `PreferencePanes.register({ src, stylesheets })` **不传 `scripts`**；
   - `preferences.xhtml` 根节点写内联 `onload="Zotero.ZoteroMultiSync && Zotero.ZoteroMultiSync.onPrefsLoad(window)"`（`onunload` 同理）；
   - `preferences.js` 由 `bootstrap.js` 和 `service.js` 一起加载进插件作用域，导出 `ZMS.PrefsUI.mount(win, service)`，所有 DOM/状态操作在插件作用域里做。
   内联属性在 chrome 窗口的作用域编译，能可靠拿到 `Zotero.ZoteroMultiSync`；不再需要 bridge、全局指针夺回、轮询等待这些补丁（历史实现已删除，别加回来）。
7. **不要主动 reload 设置窗口**。Zotero 注册面板时自己会 reload；插件再补一次会和面板初始化竞争，把 sandbox 打成死对象。
8. **面板失败要能看见**：`mount()` 用 `step` 变量记录失败阶段（找元素/读状态/渲染），失败时直接把阶段和错误写进状态栏并用 `Zotero.logError` 记录，不静默。

## 数据与诊断文件

```
<Zotero 数据目录>/zotero-multisync/
  config.json        # 同步源配置（含明文凭据，提醒用户注意）
  state.json         # 上次同步基线、md5 缓存、lastSync、lastSummary
  360-session.json   # 360 OAuth 会话
  startup-error.log  # 插件 startup 抛错时
```

## 交付

- 不要擅自 `git commit` / `git push`，除非用户明确要求。
- `dist/` 已 gitignore；给用户可安装文件时用 `present` 展示 XPI。
- 汇报时写清：改了什么、为什么、怎么验证、还有什么没验证。

## 自测（不需要用户反复安装）

仓库自带无头集成测试，跑在**独立临时 profile** 里，不碰用户的文库、设置和正在运行的 Zotero：

```bash
npm test        # 单元/回归测试
npm run build   # 先打包
npm run selftest  # 隔离 profile + headless Zotero，验证面板能挂载
```

`selftest` 会：建临时 profile（独立 dataDir）、把 dist 里的 XPI 装成侧载插件并启用、设置
`extensions.zotero.multisync.selfTest=true`、用 `-headless -no-remote -new-instance` 启动 Zotero、
等插件自己调用 `openPreferences()` 打开面板，然后断言 `diag.log` 里：

- `pane mounted: primaryEls=N`（N>0，说明字段真的渲染了）；
- `hasPrefsWindow=true` 且 `progress windows=0`（面板打开时不再弹 ProgressWindow，避免抢焦点）。

脚本在 `scripts/selftest.mjs`；Zotero 路径可用 `ZOTERO_EXE` 覆盖。**改面板相关代码后必须先跑它**，
通过后再让用户安装，别再让用户当测试机。
