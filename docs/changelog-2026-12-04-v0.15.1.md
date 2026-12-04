# Changelog 2026-12-04 — v0.15.1 发版快照（v0.15.0 → v0.15.1）

> 本文件是发版时点的冻结快照，不是现行契约源；版本号规则见 `docs/milestone-discipline.md` §9，现行契约见各文档的家（`docs/ssot.md`）。

## 主题分组（按用户可感知的能力）

### 反馈收件箱

- `wao feedback submit` / `list` 的帮助与 `docs/usage/host.md`「反馈收件箱」写明：条目只记在本机、不会自动上报，由本机操作的人处理，需要时自己整理后上报。

### 认证规程

- `docs/certification-runbook.md` 新增「升级 harness 时」：`npm run harness-inventory` 盘点本地与官方最新版本，锁版本、用到才升、升了按「delta 认证规程」复认证，结论只有实测能进原语表，改完 `npm run gen:certification` 再生成。

### 仓库脚本与文档

- 去掉 `npm run hygiene` 与 `npm run test:report`；`npm run report` 保留。
- `docs/milestone-discipline.md` §9 改为「版本号与发版门槛」：版本号规则、1.0.0 门槛、发版门槛。
- `AGENTS.md` 更短。

## 升级须知

- 无需动手。脚本里调用 `npm run hygiene` 或 `npm run test:report` 的，删掉那一步。

## 本次发版自带的变化

- `package.json` `version` 0.15.0 → 0.15.1（PATCH：向后兼容的文档与帮助文字修订，只去掉了仓库维护脚本）。
