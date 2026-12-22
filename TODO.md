# TODO

## manifest 分片化（暂缓，待文库变大后做）

当前主源用单个 `manifest.prop` 保存全量对象数据和附件元数据：378 条约 671 KB，平均每条 1.6 KB。每次同步都要完整读取主源和每个备源的 manifest；任意一条修改都会把完整 manifest 重新上传到所有源。

触发条件：个人文库达到 2,000–5,000 条，或 manifest 超过 5 MB。

方案：

- 分片前可先做低风险优化：manifest gzip、ETag/HEAD 跳过未变化读取、按上次推送的 `contentHash` 跳过未变化备源。
- 格式 v2：根 manifest 只保留 generation、分片哈希和 tombstone 索引；对象数据按 kind + key 前缀切成 32–64 个 chunk，只上传/下载变化的分片，根 manifest 用 CAS 原子切换。
- 附件 `files` 元数据按 key 前缀分片。
- 保留 v1 manifest 读取兼容，并补充迁移与并发测试。
