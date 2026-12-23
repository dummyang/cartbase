---
title: CLI 部署
description: 使用本地命令行完整部署 CartBase，部署完成后自动打开安装页。
---

如果你希望部署完成后**自动打开**商城/安装页面，推荐使用 CLI 部署。

```bash
git clone https://github.com/shuo-huge/cartbase.git
cd cartbase
pnpm install
pnpm run deploy:cloudflare -- --new-store --name my-store --check
pnpm run deploy:cloudflare -- --new-store --name my-store
```

推荐使用 Node.js 24。请把 `my-store` 替换为未使用的 Worker 名称。第一条部署命令只检查账户并预览资源和密钥操作。第二条会构建前后台，创建独立 D1，执行迁移并连同新密钥一起部署 Worker。

新店配置保存在 `wrangler.cartbase-my-store.jsonc`。请同时备份该文件和私密的 `.cartbase/deploy-my-store.json`。另开店铺时，自定义路由、R2 和其他绑定需单独配置。

## 更新店铺

```bash
pnpm run deploy:cloudflare -- --name my-store --check
pnpm run deploy:cloudflare -- --name my-store --no-open
```

更新 `wrangler.jsonc` 中的主店时省略 `--name`。已有密钥和自定义绑定会保留。若检查失败，请先核对账户与数据库 ID。若主密钥丢失，应从原备份恢复。直接更换主密钥会导致已有支付配置无法解密。

首次创建管理员之前，默认保留原安装链接。仅在未安装且链接丢失时使用 `--refresh-setup-token` 替换旧链接。

## 手动登录

如果脚本提示未登录：

```bash
npx wrangler login
```

登录后重新执行部署命令。

## 与一键部署的区别

| | 一键部署按钮 | CLI |
|---|---|---|
| 运行位置 | Cloudflare 云端 | 你的电脑 |
| 自动打开浏览器 | 不能 | 可以 |
| 需要本地 Node/pnpm | 不需要 | 需要 |
| 适合 | 快速上线 | 需要自动打开、指定名称、反复部署 |
