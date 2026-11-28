# 照片分享 · Photo Share

一个**本地优先**的照片分享工具：照片留在自己电脑里，只把要分享的几张传到自己的服务器，生成二维码给对方扫。

> **本项目不提供任何公共中转或代理服务。** 服务器、域名、网络入口全部由使用者自备。

## 它做什么

- **桌面端**（Tauri）：选图、压缩、分片上传、生成二维码
- **服务端**（Fastify）：接收文件、生成分享链接、提供分享页和下载
- **分享页**：手机扫码打开，看缩略图、下载原图，可设访问密码

## 为什么是「本地优先」

照片是很私人的东西。这个工具的设计是：

- 管理、压缩、分类都在你自己的电脑上完成，不经过任何第三方
- 服务器只当**传输管道**，存的是临时分享，默认 7 天过期自动清理
- 不提供公共中转，避免把所有人的照片集中到一个服务上

## 架构

```
┌──────────────────────┐          ┌──────────────────────┐
│  桌面端 (Tauri)       │          │ 服务端 (Fastify)      │
│  选图 / 压缩 / 分片    │ ──HTTP──▶│ 存文件 / 发链接        │
│  二维码展示           │          │ 分享页 / 下载          │
└──────────────────────┘          └──────────┬───────────┘
                                              │
                                     ┌────────▼─────────┐
                                     │ 反向代理 + TLS    │
                                     │ (Caddy / Nginx)  │
                                     └──────────────────┘
                                              ▲
                                        手机扫码打开
```

## 服务端部署

要求：Linux、Node.js 20+、一个能公网访问的域名（可选，用 IP 也行）。

```bash
git clone <本仓库地址> photo-share
cd photo-share/server
npm install

# 生成上传密钥
echo "UPLOAD_KEY=$(openssl rand -hex 24)" > .env
chmod 600 .env

# 配置对外地址（二维码里用的就是它）
echo "BASE_URL=https://your-domain.example" >> .env

node --env-file=.env server.js
```

然后用 Caddy 或 Nginx 反代 `127.0.0.1:8788`，配好 HTTPS 即可。

Caddyfile 示例：

```
your-domain.example {
    reverse_proxy 127.0.0.1:8788
}
```

### 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `UPLOAD_KEY` | 是 | 客户端上传密钥，至少 24 位 |
| `BASE_URL` | 是 | 对外地址，用于生成分享链接和二维码 |

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/shares` | 创建分享（可带 `?password=`） |
| POST | `/api/v1/shares/:slug/files/init` | 分片上传：初始化 |
| POST | `/api/v1/shares/:slug/files/part?upload_id=&index=` | 上传一片 |
| POST | `/api/v1/shares/:slug/files/finish` | 合并分片，完成上传 |
| POST | `/api/v1/shares/:slug/files/:fileId/thumb` | 上传缩略图 |
| GET | `/s/:slug` | 分享页 |
| GET | `/qr/:slug` | 二维码 PNG |
| GET | `/d/:slug/:fileId` | 下载（支持 Range） |

## 桌面端

要求：Node.js 20+、Rust stable、Visual Studio Build Tools（C++）、WebView2。

```bash
cd photo-share/desktop
npm install
npm run tauri dev     # 开发
npm run tauri build   # 打包 exe
```

首次打开需要在「设置」里填：

- **服务器地址**：你部署的服务端地址
- **上传密钥**：服务端 `.env` 里的 `UPLOAD_KEY`

## 安全说明

- 上传密钥只存在客户端本地，不写进代码
- 分享页 `noindex`，不会被搜索引擎收录
- slug 为 32 字符集 8 位，不可枚举
- 分享可设密码，密码以 SHA-256 存储
- 默认 7 天过期，服务端每小时清理
- API 限流、文件类型白名单、安全响应头

## 已知限制

- 大文件依赖分片上传（每片 1MB，失败自动重试）
- DNG 缩略图依赖 `exiftool`，服务端需安装
- 无多用户体系，设计上是单人自用

## 合规与责任边界

- 本软件仅提供技术实现，**部署者自行承担所托管内容及由此产生的法律责任**。
- 建议部署时开启上传审核（如内容检测插件）并保留必要的访问与内容留存记录。
- 禁止将本软件用于传播违法或侵害他人权益的内容。

## 许可证

MIT
