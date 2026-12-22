# Zotero 多源同步

一个为 Zotero 桌面端提供「一主多备」同步能力的插件：以本机个人文库为源头，主源双向合并，多个备源单向推送；支持 WebDAV、S3 兼容对象存储与 360AI云盘，不依赖 zotero.org 进行文献库同步。

- 仓库：<https://cnb.cool/bestzyq/zotero-multisync>
- 发布页：<https://cnb.cool/bestzyq/zotero-multisync/-/releases>

## 功能特性

- **一主多备**
  - 主源：双向同步，基于上次同步基线做三方合并
  - 备源：单向镜像推送，不读取备源变更；备源失败不影响主源同步
- **多种存储后端**
  - WebDAV：坚果云、Nextcloud、中科院数据胶囊等（自动适配 Zotero 当前 User-Agent，自动 MKCOL 建目录）
  - S3 兼容对象存储：AWS S3、MinIO、Cloudflare R2、OSS 等（SigV4，Path-Style / Virtual-Hosted）
  - 360AI云盘：支持官方 OAuth 浏览器授权登录、从本机 360 插件 / Zotero 配置导入；WebDAV 地址、用户名与单文件上限自动获取
- **完整同步范围**（个人文库）
  - 条目、笔记、PDF 批注、分类、标签、关联、保存搜索、同步设置
  - 已存储附件文件（按附件 key 与 MD5 增量同步）
  - 保留 Zotero key 与 `dateModified`，跨设备稳定识别同一对象
- **冲突处理**
  - 对象/附件冲突弹窗人工选择「使用本机版本」或「使用主源版本」
  - 可勾选对本次同步剩余冲突使用相同选择
- **右上角同步按钮**
  - 接管 Zotero 主窗口右上角同步按钮：点击即触发多源同步
  - 悬浮提示显示多源同步状态、上次同步摘要与错误
  - 插件卸载或窗口关闭时恢复 Zotero 原生按钮行为
- **可靠性与安全**
  - 不把 `zotero.sqlite` 放进同步盘，全部通过 Zotero 数据 API 读写
  - 主源 manifest 写前读校验 + 条件写，兼容忽略 `If-Match` / `If-None-Match` 的服务端
  - 并发写冲突自动重拉主源并重试合并
  - 删除通过墓碑传播；备份镜像会清理不再引用的附件
  - 360 源按接口返回的 `max_file_bytes` 校验单文件大小（默认 300 MB）
  - 启动异常写入 `<Zotero 数据目录>/zotero-multisync/startup-error.log`

## 兼容性

- Zotero 桌面版 10.0+（已在本机 Zotero 10.0.11 / Linux 验证）
- 仅桌面端插件：Zotero 官方移动端和 zotero.org 网页版无法使用本插件的同步源
- 仅同步个人文库，不同步群组文库与订阅源

## 安装

1. 打开 [Releases](https://cnb.cool/bestzyq/zotero-multisync/-/releases)，下载最新的 `zotero-multisync-<version>.xpi`
2. Zotero：`工具 → 插件 → 齿轮 → 从文件安装插件`，选择该 `.xpi`
3. **完全退出并重启 Zotero**
4. 打开 `设置 → 多源同步`

## 配置与使用

从 0.3.4 起插件通过固定更新清单检查新版本。0.3.3 及更早版本的 `update_url` 无效，需要先手动安装一次 0.3.4，之后才能自动更新。

1. **主源（双向）**：选择存储类型并填写配置，先点「测试连接」，再「保存配置」
2. **备源（单向推送）**：点击「添加备源」，同样填写并测试
3. **同步设置**：可开启自动同步并设置定时间隔，或直接点「立即同步」
4. 工具菜单中也有「同步到多源存储」入口

### 各源配置说明

#### 中国科技云数据胶囊

- 源类型选择「中国科技云数据胶囊」，WebDAV 地址默认预填 `https://data.cstcloud.cn/dav`
- 填写数据胶囊的用户名与密码；如账号提供的是其他胶囊地址，可直接修改

#### WebDAV（自定义）

- URL：例如 `https://dav.jianguoyun.com/dav/` 或 `https://data.cstcloud.cn/dav`
- 用户名 / 密码：坚果云账号或应用密码（其他 WebDAV 服务填对应账号与应用密码）
- 远端目录前缀：留空使用全局前缀（默认 `zotero-multisync`）
- 远端文件布局：`<prefix>/manifest.prop` 与 `<prefix>/files/<附件KEY>.zip`

#### S3 兼容对象存储（自定义）

- Endpoint：例如 `https://s3.amazonaws.com` 或 `http://127.0.0.1:9000`
- Region、Bucket、Access Key ID、Secret Access Key
- Session Token（可选）、Path-Style（MinIO 等自建服务建议开启）

#### 360AI云盘

- 在源类型中选择「360AI云盘」
- **登录 360AI云盘**：浏览器完成 360 官方 OAuth 授权后自动填入 WebDAV 地址、用户名和单文件上限
- **从本机 360/Zotero 导入**：复用本机 360 插件登录会话或 Zotero 当前 WebDAV 配置
- **WebDAV 密码**：360AI云盘的 WebDAV 使用 360 云盘密码（OAuth 授权接口不返回密码）；插件不会清空已保存的密码，并会在 Zotero 当前 WebDAV 配置属于同一 360 账号时自动读取其密码。首次使用如未找到同账号密码，请填写一次并保存；可点击「设置 360 云盘密码」前往 360 账号密码设置页
- 360 源默认目录前缀为 `zotero`；同一账号配置多个源时请为各源设置不同前缀

### 首次同步提示

- 首次同步会上传整个个人文库与附件，耗时取决于文库大小和网络
- 发生冲突会弹出对话框逐项确认
- 建议在「设置 → 同步」中退出 zotero.org 账号并关闭自带同步，避免两套同步同时修改文库；此前已上传到 zotero.org 的数据不会自动删除

### 本地数据

插件配置与状态保存在 Zotero 数据目录下：

```
<Zotero 数据目录>/zotero-multisync/
  config.json          # 同步源配置（WebDAV/S3 凭据为本机明文保存，请注意本机账户安全）
  state.json           # 上次同步基线、MD5 缓存等
  360-session.json     # 360AI云盘 OAuth 会话（如已登录）
  startup-error.log    # 插件启动异常时生成
```

### 本地 HTTP API

本插件在 Zotero 进程内直接调用数据 API，不使用 `http://localhost:23119/api/`，因此无需开启 Zotero「高级 → 杂项」中的「允许此计算机上的其他应用程序与 Zotero 通讯」。该选项只影响外部程序访问本地 API。

## 开发

环境：Node.js 24+，Linux（构建需要 `zip` 命令）

```bash
npm test        # 运行 33 项自动化测试
npm run build   # 生成 dist/zotero-multisync-<version>.xpi
npm run build:updates  # 生成更新清单 updates.json（需先 build）
```

目录结构：

```
addon/
  bootstrap.js              # 插件生命周期入口
  content/
    service.js              # 同步调度、配置/状态、360 云盘登录与导入
    zotero-adapter.js       # Zotero 数据读写适配
    preferences.xhtml/js/css # 设置面板
    lib/
      merge.js              # 三方合并、冲突与墓碑
      repo.js               # RemoteRepo、主源/备源同步流程
      webdav.js             # WebDAV 客户端
      s3.js                 # S3 兼容客户端（SigV4）
      cloud360.js           # 360AI云盘 OAuth / OpenAPI
      http.js               # Zotero.HTTP 封装（Node 下回退 fetch）
      util.js
test/                       # Node 内置测试运行器测试套件
scripts/build.mjs           # XPI 打包脚本
scripts/build-updates.mjs   # 生成插件更新清单 updates.json
```

## 第三方说明

- 360AI云盘 OAuth / OpenAPI 调用逻辑参考了 [Qihoo360/zotero-yunpan-sync](https://github.com/Qihoo360/zotero-yunpan-sync)（MIT License，Copyright (c) 2026 360aiyunpan），相关声明保留在 `addon/content/lib/cloud360.js` 头部。

## 许可证

[MIT License](LICENSE)，Copyright (c) 2026 bestzyq。
