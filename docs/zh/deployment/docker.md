# Docker 镜像（GHCR）

仓库内置了生产可用的 `Dockerfile`，以及一个手动触发的 GitHub Actions
工作流：构建镜像并发布到 **GitHub Container Registry（GHCR）**。

镜像里**不包含任何配置**：所有密钥、接口地址与调优参数，都在容器**启动时**通过
**环境变量**注入。

## 1. 构建并发布

1. 打开仓库的 **Actions** 页面；
2. 在左侧选择 **Docker Image**；
3. 点击 **Run workflow**，按需设置：

| 输入项 | 默认值 | 说明 |
|--------|--------|------|
| `tag` | *(空)* | 额外镜像标签。留空则使用短提交 SHA（`sha-abc1234`）。 |
| `push_latest` | `true` | 同时打上 `latest` 标签。 |
| `platforms` | `linux/amd64` | `linux/amd64` 或 `linux/amd64,linux/arm64`。 |
| `smoke_test` | `true` | 拉取推送后的镜像、启动并检查 `/api/v1/health`。 |

工作流使用内置 `GITHUB_TOKEN`（`packages: write`）登录并推送：

```
ghcr.io/kyuphoenix/ohmycaptcha:sha-abc1234
ghcr.io/kyuphoenix/ohmycaptcha:latest        # 若开启
ghcr.io/kyuphoenix/ohmycaptcha:<your-tag>    # 若填写
```

如果组织限制了包创建，请在 **Settings → Actions → General → Workflow permissions**
中放开权限，或在首次推送后到包设置里授予写入权限。

## 2. 拉取镜像

公开包：

```bash
docker pull ghcr.io/kyuphoenix/ohmycaptcha:latest
```

私有包需要带 `read:packages` 的 PAT：

```bash
echo "$GHCR_PAT" | docker login ghcr.io -u <your-user> --password-stdin
docker pull ghcr.io/kyuphoenix/ohmycaptcha:latest
```

## 3. 通过环境变量启动

```bash
docker run -d --name ohmycaptcha \
  -p 8000:8000 \
  -e CLIENT_KEY=your-client-key \
  -e CLOUD_BASE_URL=https://your-openai-compatible-endpoint/v1 \
  -e CLOUD_API_KEY=sk-... \
  -e CLOUD_MODEL=gpt-5.4 \
  -e LOCAL_BASE_URL=http://localhost:30000/v1 \
  -e LOCAL_MODEL=Qwen/Qwen3.5-2B \
  --restart unless-stopped \
  ghcr.io/kyuphoenix/ohmycaptcha:latest
```

也可以把变量写进 env 文件（参考仓库里的 `.env.example`）：

```bash
cp .env.example .env   # 修改取值
docker run -d --name ohmycaptcha -p 8000:8000 --env-file .env \
  ghcr.io/kyuphoenix/ohmycaptcha:latest
```

Docker Compose —— 仓库已内置 `docker-compose.yml`：

```bash
cp .env.example .env    # 填写 CLIENT_KEY / CLOUD_* / LOCAL_*
docker compose up -d
```

它会从 `.env` 读取全部变量，挂载更大的 `/dev/shm`（Chromium 更稳定），
并复用镜像内置的健康检查。

## 4. 环境变量

### 服务

| 变量 | 说明 | 镜像默认值 |
|------|------|-----------|
| `SERVER_HOST` | 监听地址 | `0.0.0.0` |
| `SERVER_PORT` | 监听端口（同时兼容 `PORT`） | `8000` |

### 鉴权

| 变量 | 说明 | 镜像默认值 |
|------|------|-----------|
| `CLIENT_KEY` | 客户端应携带的 YesCaptcha 风格 `clientKey`。留空则关闭鉴权 | *(未设置)* |

### 云端模型

| 变量 | 说明 | 镜像默认值 |
|------|------|-----------|
| `CLOUD_BASE_URL` | 远程 OpenAI 兼容接口地址 | *(未设置)* |
| `CLOUD_API_KEY` | 云端 API Key | *(未设置)* |
| `CLOUD_MODEL` | 云端模型名 | `gpt-5.4` |

### 本地模型

| 变量 | 说明 | 镜像默认值 |
|------|------|-----------|
| `LOCAL_BASE_URL` | 自建 SGLang / vLLM 接口地址 | `http://localhost:30000/v1` |
| `LOCAL_API_KEY` | 本地服务 API Key | `EMPTY` |
| `LOCAL_MODEL` | 本地模型名 | `Qwen/Qwen3.5-2B` |

### 行为参数

| 变量 | 说明 | 镜像默认值 |
|------|------|-----------|
| `CAPTCHA_RETRIES` | 重试次数 | `3` |
| `CAPTCHA_TIMEOUT` | 模型超时（秒） | `30` |
| `BROWSER_HEADLESS` | 是否无头运行 Chromium | `true` |
| `BROWSER_TIMEOUT` | 页面加载超时（秒） | `30` |
| `XVFB_SCREEN` | 有头模式的虚拟屏幕分辨率 | `1920x1080x24` |

旧变量名（`CAPTCHA_BASE_URL`、`CAPTCHA_API_KEY`、`CAPTCHA_MODEL`、
`CAPTCHA_MULTIMODAL_MODEL`）仍作为回退兼容。

## 5. 有头模式（提高 Turnstile 通过率）

`BROWSER_HEADLESS=true` 是默认值，也是最轻的选择。切到有头模式通常能提高
Cloudflare **managed / 交互式**挑战的通过率，因为真实窗口不带 headless
Chromium 泄漏的那些特征。

容器里没有显示器，所以镜像内置了 `xvfb`，entrypoint 会自动用 `xvfb-run` 包一层：

```bash
docker run -d --name ohmycaptcha -p 8000:8000   -e BROWSER_HEADLESS=false   --env-file .env   ghcr.io/kyuphoenix/ohmycaptcha:latest
```

用 Compose 的话，把 `BROWSER_HEADLESS=false` 写进 `.env`（或在 `docker compose up`
之前 export）。虚拟屏幕默认 `1920x1080x24`，可用 `XVFB_SCREEN` 覆盖。

| | headless | headed + Xvfb |
|---|---|---|
| 启动 / 内存 | 更轻 | 每个 solver 多一个 Chromium 窗口，内存更高 |
| 非交互式挑战 | 通常没问题 | 没问题 |
| managed / 交互式挑战 | 经常失败 | 明显更好 |
| 镜像体积 | 基线 | +约 20 MB（xvfb） |

有头模式**不能**解决出口 IP 差的问题 —— IP 信誉仍然是主导因素。

## 6. 镜像细节


- 基础镜像：`python:3.11-slim-bookworm`（固定 Debian 12 —— playwright 1.49.x 没有 Debian 13 的依赖清单）
- 通过 `playwright install --with-deps chromium` 安装 Chromium 及系统依赖
- 以非特权用户 `app`（UID `10001`）运行
- 内置 `HEALTHCHECK`，探测 `/api/v1/health`
- 通过 `.dockerignore` 排除文档工具、测试与 CI 文件

验证运行中的容器：

```bash
curl http://localhost:8000/api/v1/health
```
